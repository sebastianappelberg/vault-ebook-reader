// The book's note in a real vault: files, editors, the metadata cache and how it looks.
import { createHash } from "node:crypto";
import { renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import type { Highlight } from "../../src/contract.ts";
import { insertHighlight, newNote, parseNote } from "../../src/notes/format.ts";
import { EPUB, fixture, UNIQUE } from "../fixtures/books.ts";
import { openApp, type App } from "./app.ts";

const PATH = "Books/" + EPUB.file;
const NOTE = `Book notes/${EPUB.title}.md`;
const SHA = createHash("sha256").update(fixture(EPUB.file)).digest("hex");
const BOOK = { path: PATH, sha256: SHA, title: EPUB.title, author: EPUB.author };
/** Another sentence of the book. */
const SECOND = "So the first chapter ends here.";

const make = (id: string, more: Partial<Highlight> = {}): Highlight => ({
  id, quote: UNIQUE, comment: "", color: "yellow", at: null, pos: null, before: "", after: "", chapter: null, created: "2026-12-28T20:00:00Z", ...more,
});
const noteWith = (...highlights: Highlight[]) => highlights.reduce((text, h) => insertHighlight(text, SHA, h), newNote(BOOK));
const ids = (text: string | null) => parseNote(text ?? "").entries.map(entry => entry.highlight.id);
/** Every Markdown file but the reading places, which the reader may save at any time. */
const markdown = () => app.files().filter(path => path.endsWith(".md") && !path.startsWith("Book notes/Reading places/"));
const shown = (count: number) => app.until(`${count} highlights`, `return Object.keys(testing.highlights()).length === ${count}`);

let app: App;
afterEach(() => {
  expect(app.errors).toEqual([]);
  expect(app.requests).toEqual([]);
});

/** Taps a highlight on this text, which shows its bar. */
async function tapHighlight(text: string) {
  const { start } = await app.locate(text);
  await app.click({ x: start.x + 20, y: start.y });
  await app.until("the bar of the highlight", `return !document.querySelector(".ver-action-bar.is-highlight").classList.contains("is-hidden")`);
}

/** Opens a note beside the book, and waits until its text is there. */
async function openNote(path: string, mode: "source" | "preview") {
  await app.until("Obsidian to know the note", `return !!app.vault.getFileByPath(${JSON.stringify(path)})`);
  await app.run(`
    const leaf = window.noteLeaf = app.workspace.getLeaf("split");
    await leaf.openFile(app.vault.getFileByPath(${JSON.stringify(path)}), { state: { mode: "${mode}" } });`);
  await app.until("the note's text", `return noteLeaf.view.getViewData().includes("book-sha256")`);
}

it("a highlight is in the note at once, and survives a crash and a restart", async () => {
  app = await openApp({ books: [EPUB.file] });
  await app.openBook(PATH, UNIQUE);
  const id = await app.highlight(UNIQUE);
  expect(markdown()).toEqual([NOTE]);
  expect(parseNote(app.read(NOTE)!)).toMatchObject({ entries: [{ highlight: { id, quote: UNIQUE } }], problems: [] });

  await app.kill();
  await app.start();
  await app.openBook(PATH, UNIQUE);
  await app.until("the highlight", `return !!testing.highlights()["${id}"]`);
  const second = await app.highlight(SECOND);
  await app.restart();
  await app.until("the book's text", `return testing.has(${JSON.stringify(UNIQUE)})`);
  await shown(2);
  expect(ids(app.read(NOTE)).sort()).toEqual([id, second].sort());
  expect(markdown()).toEqual([NOTE]);
});

it("the note looks right in reading view, and its link opens the book", async () => {
  const hostile = "*a* %% b %% [[c]] <b>d</b> #tag $e$ https://x.y/z_z_z ==f== `g`";
  const comment = "My **comment**\n\n- one\n- two\n\n> [!note] Nested\n> inside";
  app = await openApp({
    books: [EPUB.file],
    files: { [NOTE]: noteWith(
      make("aaaaaaaaaa", { at: { start: "x", end: "y" }, pos: 0.1, chapter: "Plain Beginnings", comment }),
      make("bbbbbbbbbb", { quote: hostile, at: { start: "x", end: "y" }, pos: 0.2, chapter: "Plain Beginnings", before: "[[Ghost]] #ghost" }),
      make("cccccccccc", { quote: "1. كانت المدينة هادئة 😀", at: { start: "x", end: "y" }, pos: 0.3, chapter: "Two" }),
    ) },
  });
  await app.until("Obsidian to index the note", `return !!app.metadataCache.getCache(${JSON.stringify(NOTE)})?.frontmatter`);
  await app.run(`await app.workspace.getLeaf().openFile(app.vault.getFileByPath(${JSON.stringify(NOTE)}), { state: { mode: "preview" } })`);
  // Only what is near the screen is rendered.
  const titles = (n: number) => app.until<string[]>(`${n} callouts`, `
    const all = [...document.querySelectorAll('.callout[data-callout-metadata="yellow"] > .callout-title .callout-title-inner')];
    return all.length >= ${n} && all.map(e => e.innerText.trim())`);
  expect((await titles(2)).slice(0, 2)).toEqual([UNIQUE, hostile]);
  const text = await app.run<string>(`return document.querySelector(".markdown-preview-view").innerText`);
  expect(text).not.toMatch(/%% \{|"id"|created/);
  expect(await app.run(`return [...document.querySelectorAll(".callout .callout-title-inner")].map(e => e.innerText.trim()).includes("Nested")`)).toBe(true);
  const cache = await app.run<{ links: number; tags: number }>(`
    const cache = app.metadataCache.getCache(${JSON.stringify(NOTE)});
    return { links: cache.links?.length ?? 0, tags: cache.tags?.length ?? 0 }`);
  expect(cache).toEqual({ links: 0, tags: 0 });
  const background = () => app.run<string>(`return getComputedStyle(document.querySelector(".callout")).backgroundColor`);
  expect(await background()).toBe("rgba(255, 208, 0, 0.18)");
  await app.screenshot("notes-reading-light");
  await app.run(`document.querySelector(".markdown-preview-view").scrollTop = 1e6`);
  await app.until("the last callout", `return [...document.querySelectorAll(".callout-title-inner")].some(e => e.innerText.trim() === "1. كانت المدينة هادئة 😀")`);
  await app.run(`app.changeTheme("obsidian")`);
  await app.until("the dark theme", `return document.body.classList.contains("theme-dark")`);
  await app.screenshot("notes-reading-dark");
  await app.run(`await app.workspace.activeLeaf.setViewState({ type: "markdown", state: { file: ${JSON.stringify(NOTE)}, mode: "source", source: false } })`);
  await app.until("the editor", `return !!document.querySelector(".cm-content")`);
  await app.screenshot("notes-editing");

  const link = await app.run<string>(`
    await app.workspace.activeLeaf.setViewState({ type: "markdown", state: { file: ${JSON.stringify(NOTE)}, mode: "preview" } });
    await sleep(300);
    return [...document.querySelectorAll(".markdown-preview-view a.external-link")].find(a => a.innerText === "Open in book").href`);
  await app.followLink(link);
  await app.until("the highlight in the book", `return !!testing.highlights()["aaaaaaaaaa"]`);
});

const TYPED = "Typed just now, not saved yet.";
it.each([
  ["at the end of the note", "end"],
  ["right below the last highlight, where the new one goes", "close"],
  ["in the comment of a highlight", "comment"],
])("keeps what is being typed %s", async (_name, place) => {
  app = await openApp({ books: [EPUB.file], files: { [NOTE]: noteWith(make("aaaaaaaaaa", { comment: "Mine" })) + (place === "end" ? "\nOwn text\n\n\n" : "") } });
  await app.openBook(PATH, UNIQUE);
  await shown(1);
  await openNote(NOTE, "source");
  await app.select(SECOND);
  await app.run(`
    const { editor } = noteLeaf.view;
    const lines = editor.getValue().split("\\n");
    const line = ${place === "comment" ? `lines.indexOf("> Mine")` : "lines.length - 1"};
    const at = { line, ch: lines[line].length };
    editor.replaceRange(${JSON.stringify((place === "comment" ? " " : "") + TYPED)}, at);`);
  expect(app.read(NOTE)).not.toContain(TYPED); // so this really is unsaved
  await app.click(await app.button());
  await expect.poll(() => ids(app.read(NOTE)).length).toBe(2);
  // Longer than the editor waits before it saves: neither may undo the other.
  await new Promise(resolve => setTimeout(resolve, 3000));
  const text = app.read(NOTE)!;
  expect(text.split(TYPED)).toHaveLength(2);
  expect(ids(text)).toHaveLength(2);
  expect(parseNote(text).problems).toEqual([]);
  if (place === "comment") expect(parseNote(text).entries.find(e => e.highlight.id === "aaaaaaaaaa")!.highlight.comment).toBe("Mine " + TYPED);
  expect(await app.run(`return noteLeaf.view.getViewData()`)).toBe(text);

  expect(await app.run(`app.workspace.setActiveLeaf(app.workspace.getLeavesOfType("vault-ebook-reader")[0]); return true`)).toBe(true);
  await tapHighlight(SECOND);
  await app.press("Delete");
  await expect.poll(() => ids(app.read(NOTE))).toEqual(["aaaaaaaaaa"]);
  expect(app.read(NOTE)).toContain(TYPED);
});

it("keeps typing that goes on while highlights are added", async () => {
  app = await openApp({ books: [EPUB.file], files: { [NOTE]: noteWith(make("aaaaaaaaaa")) + "\n# My notes\n\n" } });
  await app.openBook(PATH, UNIQUE);
  await openNote(NOTE, "source");
  await app.select(SECOND);
  const button = await app.button();
  await app.run(`
    window.typing = (async () => {
      const { editor } = noteLeaf.view;
      editor.setCursor({ line: editor.lastLine(), ch: 0 });
      for (let i = 0; i < 100; i++) { editor.replaceSelection("w" + i + " "); await sleep(15); }
    })();`);
  await app.click(button);
  await app.run(`await typing`);
  await new Promise(resolve => setTimeout(resolve, 3000));
  const text = app.read(NOTE)!;
  expect(ids(text)).toHaveLength(2);
  expect(text).toContain(Array.from({ length: 100 }, (_, i) => `w${i} `).join(""));
  expect(await app.run(`return noteLeaf.view.getViewData()`)).toBe(text);
});

it("keeps typing in a note that was switched to reading view, which then shows the new highlight", async () => {
  app = await openApp({ books: [EPUB.file], files: { [NOTE]: noteWith(make("aaaaaaaaaa")) } });
  await app.openBook(PATH, UNIQUE);
  await openNote(NOTE, "source");
  await app.select(SECOND);
  const button = await app.button();
  const unsaved = await app.run<boolean>(`
    const { view } = noteLeaf, { editor } = view;
    editor.replaceRange(${JSON.stringify("\n" + TYPED)}, { line: editor.lastLine(), ch: 0 });
    await view.setState({ ...view.getState(), mode: "preview" }, {});
    return view.getMode() === "preview" && view.getViewData().includes(${JSON.stringify(TYPED)})`);
  expect(unsaved).toBe(true);
  await app.click(button);
  await expect.poll(() => ids(app.read(NOTE)).length).toBe(2);
  await new Promise(resolve => setTimeout(resolve, 3000));
  expect(app.read(NOTE)!.split(TYPED)).toHaveLength(2);
  expect(ids(app.read(NOTE))).toHaveLength(2);
  await app.until("the new highlight in reading view", `return noteLeaf.view.contentEl.querySelector(".markdown-preview-view").innerText.includes(${JSON.stringify(SECOND)})`);
});

it("shows what a sync brings, changes, renames and deletes, while the book is open", async () => {
  app = await openApp({ books: [EPUB.file] });
  await app.openBook(PATH, UNIQUE);
  await shown(0);
  await expect.poll(() => app.read(NOTE)).toContain("status: reading-now");
  rmSync(join(app.vault, NOTE));
  app.write("Book notes/From the tablet.md", noteWith(make("aaaaaaaaaa")));
  await shown(1);
  app.write("Book notes/From the tablet.md", noteWith(make("aaaaaaaaaa"), make("bbbbbbbbbb", { quote: SECOND })));
  await shown(2);
  renameSync(join(app.vault, "Book notes/From the tablet.md"), join(app.vault, "Renamed.md"));
  await app.until("the new name", `return !!app.vault.getFileByPath("Renamed.md") && !app.vault.getFileByPath("Book notes/From the tablet.md")`);
  await shown(2);
  const id = await app.highlight("Words can sit inside other words.");
  expect(markdown()).toEqual(["Renamed.md"]);
  expect(ids(app.read("Renamed.md"))).toContain(id);
  rmSync(join(app.vault, "Renamed.md"));
  await shown(0);
  app.write("Elsewhere/Outside our folder.md", noteWith(make("aaaaaaaaaa")));
  await shown(1);
});

it("adds to a note that a sync wrote just before, and makes no second one", async () => {
  app = await openApp({ books: [EPUB.file] });
  await app.openBook(PATH, UNIQUE);
  await app.select(SECOND);
  const button = await app.button();
  app.write(NOTE, noteWith(make("aaaaaaaaaa")));
  await app.click(button);
  await expect.poll(() => ids(app.read(NOTE)).length).toBe(2);
  await shown(2);
  expect(markdown()).toEqual([NOTE]);
});

it("refuses to remove a highlight that is also in another note, and names both", async () => {
  app = await openApp({ books: [EPUB.file], files: { "Elsewhere/Copy.md": "Mine\n" + noteWith() } });
  await app.openBook(PATH, UNIQUE);
  const id = await app.highlight(UNIQUE);
  const text = app.read("Elsewhere/Copy.md")!;
  expect(ids(text)).toEqual([id]);
  app.write("Other copy.md", text);
  await app.until("Obsidian to know the copy", `return !!app.vault.getFileByPath("Other copy.md")`);
  await tapHighlight(UNIQUE);
  await app.press("Delete");
  await expect.poll(() => app.message()).toMatch(/more than once, in Elsewhere\/Copy\.md and Other copy\.md\./);
  expect(app.read("Elsewhere/Copy.md")).toBe(text);
  expect(app.read("Other copy.md")).toBe(text);
  rmSync(join(app.vault, "Other copy.md"));
  await app.until("the copy to be gone", `return !app.vault.getFileByPath("Other copy.md")`);
  await tapHighlight(UNIQUE);
  await app.press("Delete");
  await expect.poll(() => ids(app.read("Elsewhere/Copy.md"))).toEqual([]);
  // The note is still the book's.
  await app.highlight(SECOND);
  expect(markdown()).toEqual(["Elsewhere/Copy.md"]);
});

it("searches a vault of 4,000 notes for one that Obsidian's index doesn't know, without holding up the book", async () => {
  // Text above the properties: for the index, this note has none.
  const files: Record<string, string> = { "Elsewhere/My book.md": "Mine\n" + noteWith(make("aaaaaaaaaa")) };
  for (let i = 0; i < 4000; i++) files[`Notes/${i % 40}/${i}.md`] = `---\ntags: [a]\n---\nNote ${i}\n\n${"Some words. ".repeat(300)}`;
  app = await openApp({ books: [EPUB.file], files });
  await app.until("Obsidian to know the book", `return !!app.vault.getFileByPath("${PATH}")`);
  const times = await app.run<{ book: number; highlight: number }>(`
    const start = performance.now();
    const passed = async done => { while (!done()) await sleep(5); return Math.round(performance.now() - start); };
    void app.workspace.getLeaf().openFile(app.vault.getFileByPath("${PATH}"));
    const [book, highlight] = await Promise.all([
      passed(() => testing.has(${JSON.stringify(UNIQUE)})), passed(() => Object.keys(testing.highlights()).length === 1)]);
    return { book, highlight };`);
  // On the computer this was written on: 0.2 s and 1.8 to 2 s. A note that the index knows takes no search.
  expect(times.book).toBeLessThan(times.highlight);
  expect(times.highlight).toBeLessThan(15000);
  await app.highlight(SECOND);
  expect(markdown().filter(path => !path.startsWith("Notes/"))).toEqual(["Elsewhere/My book.md"]);
  expect(ids(app.read("Elsewhere/My book.md"))).toHaveLength(2);
});

it("follows a link to a highlight whose note only the search finds, right after a start", async () => {
  const files: Record<string, string> = { "Elsewhere/My book.md": "Mine\n" + noteWith(make("aaaaaaaaaa", { at: { start: "x", end: "y" }, pos: 0.1 })) };
  for (let i = 0; i < 2000; i++) files[`Notes/${i}.md`] = `Note ${i}\n\n${"Some words. ".repeat(300)}`;
  app = await openApp({ books: [EPUB.file], files });
  await app.until("Obsidian to know the book", `return !!app.vault.getFileByPath("${PATH}")`);
  await app.followLink(`obsidian://vault-ebook-reader?book=${SHA}&highlight=aaaaaaaaaa`);
  await shown(1);
  await expect.poll(() => app.read("Elsewhere/My book.md")).toContain("status: reading-now");
  expect(await app.notices()).not.toContainEqual(expect.stringContaining("any more"));
});

it("leaves a comment alone that was written since, and removes it only for whoever has seen it", async () => {
  app = await openApp({ books: [EPUB.file] });
  await app.openBook(PATH, UNIQUE);
  await app.highlight(UNIQUE);
  await tapHighlight(UNIQUE);
  const text = app.read(NOTE)!;
  const quote = text.split("\n").find(line => line.startsWith("> [!quote"))!;
  app.write(NOTE, text.replace(quote, quote + "\n> My comment"));
  await app.until("the reader to have the comment", `return app.workspace.getLeavesOfType("vault-ebook-reader")[0].view.reader.highlights[0]?.comment === "My comment"`);
  const edited = app.read(NOTE);
  await app.press("Delete"); // of the highlight as its bar was opened for, before the comment
  await expect.poll(() => app.message()).toContain("couldn't be removed: it has changed in the note meanwhile");
  expect(app.read(NOTE)).toBe(edited);
  await app.run(`
    const { highlights } = app.plugins.plugins["vault-ebook-reader"].services;
    const book = { path: ${JSON.stringify(PATH)}, sha256: "${SHA}", title: "", author: "" };
    await highlights.remove(book, (await highlights.load(book)).highlights[0]);`);
  // Whoever writes a file empties it first. So neither the reader nor the file can be judged by a single look.
  const left = text.slice(0, text.indexOf(quote)) + "\n"; // the empty line stays, as the entry was edited
  await expect.poll(() => app.read(NOTE)).toBe(left);
  await shown(0);
});

it("keeps the same note when the book is renamed, and Obsidian updates the link in it", async () => {
  app = await openApp({ books: [EPUB.file], files: { ".obsidian/app.json": `{"alwaysUpdateLinks":true}` } });
  await app.openBook(PATH, UNIQUE);
  const id = await app.highlight(UNIQUE);
  const before = app.read(NOTE)!;
  await app.until("the link to be indexed", `return app.metadataCache.getCache(${JSON.stringify(NOTE)})?.frontmatterLinks?.length`);
  await app.run(`await app.fileManager.renameFile(app.vault.getFileByPath(${JSON.stringify(PATH)}), "Moved book.epub")`);
  await expect.poll(() => app.read(NOTE)).toContain("Moved book");
  // Only the property has changed.
  const body = (text: string) => text.slice(text.indexOf("\n## "));
  expect(body(app.read(NOTE)!)).toBe(body(before));
  const second = await app.highlight(SECOND);
  expect(ids(app.read(NOTE)).sort()).toEqual([id, second].sort());
  expect(markdown()).toEqual([NOTE]);
});

it("keeps both a sync and what is being typed when a highlight is added at that moment", async () => {
  app = await openApp({ books: [EPUB.file], files: { [NOTE]: "Intro\n" } });
  app.write(NOTE, noteWith(make("aaaaaaaaaa")) + "\n# My notes\n\n");
  await app.openBook(PATH, UNIQUE);
  await shown(1);
  await openNote(NOTE, "source");
  await app.select(SECOND);
  const button = await app.button();
  await app.run(`
    const { editor } = noteLeaf.view;
    editor.replaceRange(${JSON.stringify(TYPED)}, { line: editor.lastLine(), ch: 0 });`);
  // As a sync tool does it: behind Obsidian's back.
  app.write(NOTE, insertHighlight(app.read(NOTE)!, SHA, make("bbbbbbbbbb", { quote: "Synced" })));
  await app.click(button);
  await expect.poll(() => ids(app.read(NOTE)).length).toBe(3);
  await new Promise(resolve => setTimeout(resolve, 3000));
  const text = app.read(NOTE)!;
  expect(ids(text)).toHaveLength(3);
  expect(text.split(TYPED)).toHaveLength(2);
  expect(await app.run(`return noteLeaf.view.getViewData()`)).toBe(text);
});

it("finds a note outside its folder that a sync has just made this book's", async () => {
  app = await openApp({ books: [EPUB.file], files: { "Elsewhere/Mine.md": "Mine\n" } });
  await app.until("the note to be indexed", `
    const file = app.vault.getFileByPath("Elsewhere/Mine.md");
    return file && app.metadataCache.getFileCache(file)`);
  await app.openBook(PATH, UNIQUE);
  await app.select(SECOND);
  const button = await app.button();
  await expect.poll(() => app.read(NOTE)).toContain("status: reading-now");
  rmSync(join(app.vault, NOTE));
  app.write("Elsewhere/Mine.md", noteWith(make("aaaaaaaaaa")));
  await shown(1);
  await app.click(button);
  await expect.poll(() => ids(app.read("Elsewhere/Mine.md")).length).toBe(2);
  expect(markdown()).toEqual(["Elsewhere/Mine.md"]);
});

it("removes a highlight from a note that was moved, although Obsidian hasn't noticed", async () => {
  app = await openApp({ books: [EPUB.file], files: { "Deep/er/Mine.md": "Mine\n" } });
  await app.openBook(PATH, UNIQUE);
  await app.highlight(UNIQUE);
  // The desktop app hears of changes on the disk here.
  expect(await app.run(`
    const { adapter } = app.vault;
    const known = typeof adapter.onFileChange === "function";
    adapter.onFileChange = () => {};
    return known;`)).toBe(true);
  const moved = "Deep/er/Moved.md";
  renameSync(join(app.vault, NOTE), join(app.vault, moved));
  await new Promise(resolve => setTimeout(resolve, 500));
  expect(await app.run(`return [!!app.vault.getFileByPath(${JSON.stringify(NOTE)}), !!app.vault.getFileByPath("${moved}")]`)).toEqual([true, false]);
  await tapHighlight(UNIQUE);
  await app.press("Delete");
  await expect.poll(() => ids(app.read(moved))).toEqual([]);
  expect(await app.message()).toBe("");
  await shown(0);
  expect(markdown().sort()).toEqual(["Deep/er/Mine.md", moved].sort());
});

it("renders multi-line quotes and all 5 callout colours in light and dark themes", async () => {
  const colors = ["yellow", "green", "blue", "red", "purple"] as const;
  const note = noteWith(
    make("c100000000", { color: "yellow", at: { start: "a", end: "b" }, pos: 0.1, quote: "First line.\nSecond line.", comment: "My **comment**" }),
    make("c200000000", { color: "green", at: { start: "a", end: "b" }, pos: 0.2, quote: "Green quote." }),
    make("c300000000", { color: "blue", at: { start: "a", end: "b" }, pos: 0.3, quote: "Blue quote." }),
    make("c400000000", { color: "red", at: { start: "a", end: "b" }, pos: 0.4, quote: "Red quote." }),
    make("c500000000", { color: "purple", at: { start: "a", end: "b" }, pos: 0.5, quote: "Purple quote." }),
  );
  app = await openApp({ books: [EPUB.file], files: { [NOTE]: note } });
  await app.until("Obsidian to know the note", `return !!app.vault.getFileByPath(${JSON.stringify(NOTE)})`);
  await app.run(`await app.workspace.getLeaf().openFile(app.vault.getFileByPath(${JSON.stringify(NOTE)}), { state: { mode: "preview" } })`);
  await app.until("first callout", `return !!document.querySelector('.callout[data-callout="quote"][data-callout-metadata="yellow"]')`);

  // Reading view only renders sections near the viewport, so read each colour after scrolling down as needed.
  const readStyles = async () => {
    const out: Record<string, { bg: string; border: string }> = {};
    for (const color of colors) {
      await app.until(`${color} callout`, `
        const el = document.querySelector('.callout[data-callout="quote"][data-callout-metadata="${color}"]');
        if (el) return true;
        const scroller = document.querySelector('.markdown-preview-view');
        if (scroller) scroller.scrollTop += 400;
        return false;`);
      out[color] = await app.run<{ bg: string; border: string }>(`
        const el = document.querySelector('.callout[data-callout="quote"][data-callout-metadata="${color}"]');
        const s = getComputedStyle(el);
        return { bg: s.backgroundColor, border: s.borderInlineStartColor };`);
    }
    return out;
  };

  const yellowInfo = await app.run<{ text: string; hasHr: boolean; html: string }>(`
    const el = document.querySelector('.callout[data-callout="quote"][data-callout-metadata="yellow"]');
    const content = el.querySelector('.callout-content');
    return { text: el.innerText, hasHr: !!content?.querySelector('hr'), html: content?.innerHTML ?? "" };`);
  expect(yellowInfo.text).toContain("First line.");
  expect(yellowInfo.text).toContain("Second line.");
  expect(yellowInfo.text).toContain("My comment");
  expect(yellowInfo.text).not.toMatch(/%% \{|"lines"/);
  expect(yellowInfo.hasHr).toBe(true);

  const light = await readStyles();
  expect(light).toEqual({
    yellow: { bg: "rgba(255, 208, 0, 0.18)", border: "rgb(224, 172, 0)" },
    green: { bg: "rgba(62, 207, 94, 0.18)", border: "rgb(46, 175, 76)" },
    blue: { bg: "rgba(61, 165, 255, 0.18)", border: "rgb(40, 140, 230)" },
    red: { bg: "rgba(255, 92, 92, 0.18)", border: "rgb(224, 68, 68)" },
    purple: { bg: "rgba(176, 115, 255, 0.18)", border: "rgb(148, 86, 230)" },
  });

  await app.run(`
    const scroller = document.querySelector('.markdown-preview-view');
    if (scroller) scroller.scrollTop = 0;
    app.changeTheme("obsidian");`);
  await app.until("dark theme", `return document.body.classList.contains("theme-dark")`);
  const dark = await readStyles();
  expect(dark).toEqual({
    yellow: { bg: "rgba(255, 208, 0, 0.18)", border: "rgb(224, 172, 0)" },
    green: { bg: "rgba(62, 207, 94, 0.18)", border: "rgb(62, 207, 94)" },
    blue: { bg: "rgba(61, 165, 255, 0.18)", border: "rgb(61, 165, 255)" },
    red: { bg: "rgba(255, 92, 92, 0.18)", border: "rgb(255, 92, 92)" },
    purple: { bg: "rgba(176, 115, 255, 0.18)", border: "rgb(176, 115, 255)" },
  });
});

it("hides %% JSON lines in Live Preview on book notes and reading-places notes, and keeps them in Source mode", async () => {
  const PLACE_NOTE = "Book notes/Reading places/iPhone k3f9.md";
  const placeText = [
    "Where this device last was in each book. Managed by Vault Ebook Reader.",
    "",
    `- ${EPUB.title} — 42 % %% ${JSON.stringify({ sha256: SHA, title: EPUB.title, at: "p1", pos: 0.42, time: "2026-12-28T12:00:00Z" })} %%`,
    "",
  ].join("\n");
  const noteText = noteWith(make("lp12345678", { at: { start: "a", end: "b" }, pos: 0.2, quote: "Live preview check." })) + "\nLine below.\n";
  app = await openApp({ books: [EPUB.file], files: { [NOTE]: noteText, [PLACE_NOTE]: placeText } });

  const pressKey = async (key: string, vk: number) => {
    await app.cdp("Input.dispatchKeyEvent", { type: "keyDown", key, code: key, windowsVirtualKeyCode: vk });
    await app.cdp("Input.dispatchKeyEvent", { type: "keyUp", key, code: key, windowsVirtualKeyCode: vk });
  };

  // Book note: Live Preview
  await app.until("Obsidian to know the book note", `return !!app.vault.getFileByPath(${JSON.stringify(NOTE)})`);
  await app.run(`
    const leaf = window.lpLeaf = app.workspace.getLeaf();
    await leaf.openFile(app.vault.getFileByPath(${JSON.stringify(NOTE)}), { state: { mode: "source", source: false } });`);
  await app.until("Live Preview editor", `return !!document.querySelector(".cm-content")`);
  const contentText = () => app.run<string>(`return document.querySelector(".cm-content").innerText`);
  expect(await contentText()).not.toContain("lp12345678");
  expect(await contentText()).not.toContain("%% {");

  // Place cursor on the link line (right above the hidden %% line), step with arrows and Delete.
  const original = await app.run<string>(`
    const { editor } = lpLeaf.view;
    editor.focus();
    const lines = editor.getValue().split("\\n");
    const jsonLine = lines.findIndex(l => l.startsWith('%% {"id":"lp12345678"'));
    editor.setCursor({ line: jsonLine - 1, ch: lines[jsonLine - 1].length });
    return editor.getValue();`);
  expect(await contentText()).not.toContain("%% {");
  await pressKey("ArrowRight", 39);
  await pressKey("ArrowLeft", 37);
  await pressKey("Delete", 46);
  await app.run(`await sleep(100)`);
  expect(await app.run<string>(`return lpLeaf.view.editor.getValue()`)).toBe(original);

  // Place cursor on line below the hidden %% line, press Backspace and ArrowUp.
  await app.run(`
    const { editor } = lpLeaf.view;
    editor.focus();
    const lines = editor.getValue().split("\\n");
    const jsonLine = lines.findIndex(l => l.startsWith('%% {"id":"lp12345678"'));
    editor.setCursor({ line: jsonLine + 1, ch: 0 });`);
  expect(await contentText()).not.toContain("%% {");
  await pressKey("Backspace", 8);
  await pressKey("ArrowUp", 38);
  await pressKey("ArrowDown", 40);
  await app.run(`await sleep(100)`);
  expect(await app.run<string>(`return lpLeaf.view.editor.getValue()`)).toBe(original);

  // Book note: Source mode shows the %% line
  await app.run(`await lpLeaf.setViewState({ type: "markdown", state: { file: ${JSON.stringify(NOTE)}, mode: "source", source: true } })`);
  await app.until("Source mode to show JSON", `return document.querySelector(".cm-content").innerText.includes("lp12345678")`);

  // Reading-places note: Live Preview hides JSON suffix, keeps readable text; Source mode shows JSON
  await app.run(`await lpLeaf.setViewState({ type: "markdown", state: { file: ${JSON.stringify(PLACE_NOTE)}, mode: "source", source: false } })`);
  await app.until("reading-places Live Preview", `return document.querySelector(".cm-content").innerText.includes("42 %")`);
  expect(await contentText()).not.toContain('"sha256"');
  expect(await contentText()).not.toContain("%% {");

  await app.run(`await lpLeaf.setViewState({ type: "markdown", state: { file: ${JSON.stringify(PLACE_NOTE)}, mode: "source", source: true } })`);
  await app.until("reading-places Source mode", `return document.querySelector(".cm-content").innerText.includes('"sha256"')`);
});

it("supports update, addMany, setShelf, notes, onAnyChange, addDetached, attach and places across restart", async () => {
  app = await openApp({ books: [EPUB.file] });
  const result = await app.run<any>(`
    const { highlights, places } = app.plugins.plugins["vault-ebook-reader"].services;
    const book = { path: ${JSON.stringify(PATH)}, sha256: ${JSON.stringify(SHA)}, title: ${JSON.stringify(EPUB.title)}, author: ${JSON.stringify(EPUB.author)} };
    let anyEvents = 0;
    const stopAny = highlights.onAnyChange(() => anyEvents++);

    const h1 = { id: "m100000000", quote: "One", comment: "", color: "yellow", at: { start: "a", end: "b" }, pos: 0.1, before: "", after: "", chapter: "Ch 1", created: "2026-12-28T10:00:00Z", source: { from: "readera", id: "s1" } };
    const h1Dup = { ...h1, id: "m1dup00000" };
    const h2 = { ...h1, id: "m200000000", quote: "Two", pos: 0.2, source: { from: "readera", id: "s2" } };
    const addedMany = await highlights.addMany(book, [h1, h1Dup, h2]);

    const loaded1 = (await highlights.load(book)).highlights;
    await highlights.update(book, loaded1.find(h => h.id === "m100000000"), { color: "purple", comment: "Edited", quote: "Line A\\nLine B", pos: 0.9 });
    await highlights.setShelf(book, { shelf: "to-read", favorite: true });

    const detSrc = { from: "readera", id: "orphan-1" };
    const detAdded = await highlights.addDetached({ title: "Orphan Book", author: "Orphan Author", language: "" }, detSrc, [
      { id: "d100000000", quote: "Lost quote", comment: "Keep comment", color: "blue", at: null, pos: null, before: "", after: "", chapter: null, created: "2026-12-28T11:00:00Z", source: { from: "readera", id: "ds1" } },
    ]);
    const allNotesBefore = await highlights.notes();
    const detached = allNotesBefore.find(n => n.sha256 === null);

    const otherSha = "cd".repeat(32);
    const otherBook = { path: "Books/other.epub", sha256: otherSha, title: "Other Book", author: "Someone" };
    await highlights.attach(detached, otherBook, [{ id: "d100000000", state: "moved", at: { start: "x1", end: "x2" }, pos: 0.55 }]);
    const loadedOther = (await highlights.load(otherBook)).highlights;
    stopAny();

    let placeEvents = 0;
    const stopPlaces = places.onChange(() => placeEvents++);
    await places.save(book, { at: "p1", pos: 0.25 }, "2026-12-28T12:00:00Z");
    await sleep(100);
    stopPlaces();

    return {
      addedMany,
      detAdded,
      anyEvents,
      updated: (await highlights.load(book)).highlights.find(h => h.id === "m100000000"),
      bookNote: (await highlights.notes()).find(n => n.sha256 === book.sha256),
      otherLoaded: loadedOther,
      placeEvents,
      ownPlace: (await places.load(book.sha256)).own,
    };`);

  expect(result.addedMany).toEqual(["m100000000", "m200000000"]);
  expect(result.detAdded).toEqual(["d100000000"]);
  expect(result.anyEvents).toBeGreaterThan(0);
  expect(result.updated).toMatchObject({ color: "purple", comment: "Edited", quote: "Line A\nLine B", pos: 0.9 });
  expect(result.bookNote).toMatchObject({ shelf: "to-read", favorite: true, title: EPUB.title, author: EPUB.author });
  expect(result.otherLoaded).toMatchObject([{ id: "d100000000", at: { start: "x1", end: "x2" }, pos: 0.55, comment: "Keep comment" }]);
  expect(result.placeEvents).toBeGreaterThan(0);
  expect(result.ownPlace).toMatchObject({ sha256: SHA, pos: 0.25, at: "p1" });

  // Sync in another device's reading-places file, then verify load() and all() across restart.
  const otherPlacePath = "Book notes/Reading places/iPhone k3f9.md";
  app.write(otherPlacePath, [
    "Where this device last was in each book. Managed by Vault Ebook Reader.",
    "",
    `- ${EPUB.title} — 67 % %% ${JSON.stringify({ sha256: SHA, title: EPUB.title, at: "ip", pos: 0.67, time: "2026-12-28T15:00:00Z" })} %%`,
    "",
  ].join("\n"));

  await app.restart();
  const after = await app.run<{ load: any; allPos: number }>(`
    const { places } = app.plugins.plugins["vault-ebook-reader"].services;
    const load = await places.load(${JSON.stringify(SHA)});
    const all = await places.all();
    return { load, allPos: all.get(${JSON.stringify(SHA)})?.pos };`);
  expect(after.load.own).toMatchObject({ pos: 0.25, at: "p1" });
  expect(after.load.other).toMatchObject({ pos: 0.67, at: "ip", device: "iPhone k3f9" });
  expect(after.allPos).toBe(0.67);
});
