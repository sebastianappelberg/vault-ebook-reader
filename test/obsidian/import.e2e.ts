// The import from ReadEra in a real Obsidian. Backups here are made up: a real one is never committed.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { strToU8, zipSync } from "fflate";
import { afterEach, expect, it } from "vitest";
import { EPUB, UNIQUE } from "../fixtures/books.ts";
import { openApp, type App } from "./app.ts";

let app: App;
afterEach(() => {
  expect(app.errors).toEqual([]);
  expect(app.requests).toEqual([]);
});

const writeBackup = (vaultDir: string, path: string, payload: unknown) => {
  const bytes = zipSync({ "library.json": strToU8(JSON.stringify(payload)) });
  writeFileSync(join(vaultDir, path), bytes);
};

it("writes nothing by itself", async () => {
  app = await openApp({ files: { "Mine.md": "Mine" } });
  await app.until("Obsidian to know the note", `return !!app.vault.getFileByPath("Mine.md")`);
  expect(app.files()).toEqual(["Mine.md"]);
});

it("previews, copies sanitized structure, and imports with real EPUB placement in Obsidian", async () => {
  app = await openApp({ books: [EPUB.file] });
  const backupPath = "readera-sample.bak";
  const payload = {
    docs: [
      {
        data: {
          doc_title: EPUB.title,
          doc_author: EPUB.author,
          doc_position: 0.25,
          doc_last_read_time: 1735400000000,
          doc_have_read_time: 1735403600000,
        },
        citations: [
          { note_body: UNIQUE, note_extra: "SECRET_COMMENT_FOR_E2E", note_color: "green", note_index: 0.1 },
          { note_body: "Quote absent from the sample epub.", note_extra: "UNPLACED_NOTE", note_index: 0.8 },
        ],
      },
      {
        data: {
          doc_title: "Missing Book Not In Vault",
          doc_author: "Nobody",
        },
        citations: [
          { note_body: "SECRET_DETACHED_QUOTE", note_extra: "Detached comment", note_index: 0.3 },
        ],
      },
    ],
  };
  writeBackup(app.vault, backupPath, payload);
  await app.until("Obsidian to know the backup and epub", `
    return !!app.vault.getFileByPath("${backupPath}") && !!app.vault.getFileByPath("Books/${EPUB.file}")`);

  // In-memory stores, for the import's UI and the real openEpubFile alone, and a clipboard to look into.
  // collection.e2e.ts has the whole of it.
  await app.run(`
    window.copiedText = "";
    navigator.clipboard.writeText = async text => { window.copiedText = text; };

    const plugin = app.plugins.plugins["vault-ebook-reader"];
    const { services } = plugin;
    window.testNotes = [];
    window.testPlaces = new Map();
    const sourceOf = h => h.source?.id === undefined ? null : JSON.stringify([h.source.from, h.source.id]);

    services.library.books = () => [{
      path: "Books/${EPUB.file}",
      format: "epub",
      size: app.vault.getFileByPath("Books/${EPUB.file}").stat.size,
      added: 0,
      title: ${JSON.stringify(EPUB.title)},
      author: ${JSON.stringify(EPUB.author)},
      language: "en",
      sha256: null,
      cover: null,
      problem: null,
    }];
    services.highlights = {
      async load(book) {
        const note = window.testNotes.find(n => n.sha256 === book.sha256);
        return { highlights: note ? structuredClone(note.highlights) : [], problems: [] };
      },
      async add() {},
      async remove() {},
      async update() {},
      async addMany(book, highlights) {
        let note = window.testNotes.find(n => n.sha256 === book.sha256);
        if (!note) {
          note = { path: "Book notes/" + book.title + ".md", sha256: book.sha256, bookPath: book.path, title: book.title, author: book.author, shelf: null, favorite: false, highlights: [], problems: [] };
          window.testNotes.push(note);
        }
        const known = new Set(note.highlights.map(sourceOf));
        const added = [];
        for (const h of highlights) {
          const s = sourceOf(h);
          if (s && known.has(s)) continue;
          if (s) known.add(s);
          note.highlights.push(structuredClone(h));
          added.push(h.id);
        }
        return added;
      },
      async setShelf(book, change) {
        let note = window.testNotes.find(n => n.sha256 === book.sha256);
        if (!note) {
          note = { path: "Book notes/" + book.title + ".md", sha256: book.sha256, bookPath: book.path, title: book.title, author: book.author, shelf: null, favorite: false, highlights: [], problems: [] };
          window.testNotes.push(note);
        }
        if (change.shelf !== undefined) note.shelf = change.shelf;
        if (change.favorite !== undefined) note.favorite = change.favorite;
      },
      async fillShelf(book, kept) { await this.setShelf(book, kept); return kept; },
      async notes() { return structuredClone(window.testNotes); },
      async searched() {},
      onChange() { return () => {}; },
      onAnyChange() { return () => {}; },
      async addDetached(info, source, highlights) {
        let note = window.testNotes.find(n => n.source?.from === source.from && n.source.id === source.id);
        if (!note) {
          note = { path: "Book notes/" + info.title + ".md", sha256: null, bookPath: null, title: info.title, author: info.author, shelf: null, favorite: false, highlights: [], problems: [], source };
          window.testNotes.push(note);
        }
        const known = new Set(note.highlights.map(sourceOf));
        const added = [];
        for (const h of highlights) {
          const s = sourceOf(h);
          if (s && known.has(s)) continue;
          if (s) known.add(s);
          note.highlights.push(structuredClone(h));
          added.push(h.id);
        }
        return added;
      },
      async attach() {},
    };
    services.places = {
      async load(sha256) { return { own: window.testPlaces.get(sha256) ?? null, other: null }; },
      async save(book, place, time) { window.testPlaces.set(book.sha256, { sha256: book.sha256, title: book.title, at: place.at, pos: place.pos, time: time ?? "", device: "test" }); },
      async saveImported(book, place, time) {
        if (window.testPlaces.has(book.sha256)) return false;
        await this.save(book, place, time ?? undefined);
        return true;
      },
      async all() { return window.testPlaces; },
      onChange() { return () => {}; },
    };
  `);

  expect(await app.command("import-readera")).toBe(true);
  await app.sheet();
  const backupPlace = await app.until<{ x: number; y: number }>(`backup button ${backupPath}`, `
    const row = [...document.querySelectorAll(".ver-import-vault-item")]
      .find(el => el.querySelector(".ver-import-vault-name")?.textContent === ${JSON.stringify(backupPath)});
    if (!row) return null;
    const r = row.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };`);
  await app.click(backupPlace);
  await app.until("preview to load", `return !!document.querySelector(".ver-import-book-list")`);

  // Touch targets must be >= 44px.
  const small = await app.run<string[]>(`
    return [...document.querySelectorAll(".ver-sheet :is(button, select)")]
      .filter(el => { const r = el.getBoundingClientRect(); return r.width < 44 || r.height < 44; })
      .map(el => el.outerHTML);`);
  expect(small).toEqual([]);

  await app.press("Copy backup structure");
  const copied = await app.until<string>("clipboard structure", `return window.copiedText`);
  expect(copied).toContain("note_body");
  expect(copied).not.toContain(UNIQUE);
  expect(copied).not.toContain("SECRET_COMMENT_FOR_E2E");
  expect(copied).not.toContain("SECRET_DETACHED_QUOTE");

  await app.press("Start import");
  await app.until("report to appear", `return !!document.querySelector(".ver-import-totals")`);

  const stats = await app.run<[string, string][]>(`
    return [...document.querySelectorAll(".ver-import-stat")].map(s => [
      s.querySelector(".ver-import-stat-label").textContent,
      s.querySelector(".ver-import-stat-value").textContent,
    ]);`);
  expect(stats).toEqual([
    ["Found", "3"],
    ["Placed", "1"],
    ["Not placed", "2"],
    ["Already there", "0"],
  ]);

  const saved = await app.run<{ notes: any[]; places: any[] }>(`
    return { notes: window.testNotes, places: [...window.testPlaces.values()] };`);
  const matchedNote = saved.notes.find(n => n.sha256 !== null)!;
  expect(matchedNote.shelf).toBe("have-read");
  expect(matchedNote.highlights.find((h: any) => h.quote === UNIQUE).at).not.toBeNull();
  expect(matchedNote.highlights.find((h: any) => h.quote.includes("Quote absent")).at).toBeNull();
  expect(saved.notes.find(n => n.sha256 === null)).toBeTruthy();
  expect(saved.places).toHaveLength(1);
  expect(saved.places[0].pos).toBe(0.25);

  await app.press("Done");
  await app.noSheet();

  // Edit the imported comment, then re-run import: existing highlights must be skipped and the edited comment preserved.
  await app.run(`
    const note = window.testNotes.find(n => n.sha256 !== null);
    note.highlights.find(h => h.quote === ${JSON.stringify(UNIQUE)}).comment = "OWNER_EDITED_COMMENT";`);
  expect(await app.command("import-readera")).toBe(true);
  await app.sheet();
  const backupPlace2 = await app.until<{ x: number; y: number }>(`backup button ${backupPath} (rerun)`, `
    const row = [...document.querySelectorAll(".ver-import-vault-item")]
      .find(el => el.querySelector(".ver-import-vault-name")?.textContent === ${JSON.stringify(backupPath)});
    if (!row) return null;
    const r = row.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };`);
  await app.click(backupPlace2);
  await app.until("preview to load again", `return !!document.querySelector(".ver-import-book-list")`);
  await app.press("Start import");
  await app.until("second report to appear", `return !!document.querySelector(".ver-import-totals")`);
  const rerunStats = await app.run<[string, string][]>(`
    return [...document.querySelectorAll(".ver-import-stat")].map(s => [
      s.querySelector(".ver-import-stat-label").textContent,
      s.querySelector(".ver-import-stat-value").textContent,
    ]);`);
  expect(rerunStats).toEqual([
    ["Found", "3"],
    ["Placed", "0"],
    ["Not placed", "0"],
    ["Already there", "3"],
  ]);
  const commentAfterRerun = await app.run<string>(`
    const note = window.testNotes.find(n => n.sha256 !== null);
    return note.highlights.find(h => h.quote === ${JSON.stringify(UNIQUE)}).comment;`);
  expect(commentAfterRerun).toBe("OWNER_EDITED_COMMENT");
  await app.press("Done");
  await app.noSheet();
});

it("keeps controls reachable with 44px+ touch targets on phone emulation", async () => {
  app = await openApp({ books: [EPUB.file] });
  await app.emulateMobile("phone");
  const backupPath = "phone-sample.bak";
  writeBackup(app.vault, backupPath, {
    docs: [
      { data: { doc_title: EPUB.title, doc_author: "Different Author" }, citations: [{ note_body: UNIQUE }] },
      { data: { doc_title: EPUB.title, doc_author: EPUB.author }, citations: [{ note_body: UNIQUE }] },
    ],
  });
  await app.until("Obsidian to know phone backup", `return !!app.vault.getFileByPath("${backupPath}") && !!app.vault.getFileByPath("Books/${EPUB.file}")`);
  await app.run(`
    const plugin = app.plugins.plugins["vault-ebook-reader"];
    plugin.services.library.books = () => [{
      path: "Books/${EPUB.file}", format: "epub", size: 1000, added: 0,
      title: ${JSON.stringify(EPUB.title)}, author: ${JSON.stringify(EPUB.author)},
      language: "en", sha256: null, cover: null, problem: null,
    }];`);
  expect(await app.command("import-readera")).toBe(true);
  const sheet = await app.sheet();
  expect(sheet.narrow).toBe(true);
  const phoneBackupPlace = await app.until<{ x: number; y: number }>(`phone backup button ${backupPath}`, `
    const row = [...document.querySelectorAll(".ver-import-vault-item")]
      .find(el => el.querySelector(".ver-import-vault-name")?.textContent === ${JSON.stringify(backupPath)});
    if (!row) return null;
    const r = row.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };`);
  await app.tap(phoneBackupPlace);
  await app.until("phone preview", `return !!document.querySelector(".ver-import-book-list")`);
  const firstBadge = await app.run<string>(`return document.querySelector(".ver-import-book .ver-import-badge")?.textContent ?? ""`);
  expect(firstBadge).toBe("Check match");
  const small = await app.run<string[]>(`
    return [...document.querySelectorAll(".ver-sheet :is(button, select)")]
      .filter(el => { const r = el.getBoundingClientRect(); return r.width < 44 || r.height < 44; })
      .map(el => el.outerHTML);`);
  expect(small).toEqual([]);
  await app.press("Close");
  await app.noSheet();
});
