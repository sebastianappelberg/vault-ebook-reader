// @vitest-environment jsdom
// DOM & interaction tests for LibraryUI, cover generation, and state persistence (imports no `obsidian`).
import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BookNote, Highlight, LibraryBook, OpenBookFile } from "../src/contract";
import { coverPalette, renderFallbackCover } from "../src/library/cover";
import { DEFAULT_PREFS, loadPrefs, PREFS_KEY, registerBookGeneration, savePrefs } from "../src/library/state";
import { LibraryUI, type BookFileStamp } from "../src/library/ui";
import { FakeBookFile, FakeHighlightStore, FakeLibrary, FakePlaceStore, fakeServices, libraryBook } from "./fakes";

const sha = (text: string) => createHash("sha256").update(text).digest("hex");

const flush = async (ticks = 10) => {
  for (let i = 0; i < ticks; i++) {
    await new Promise<void>(resolve => setTimeout(resolve, 0));
    await Promise.resolve();
  }
};

const makeHighlight = (overrides: Partial<Highlight> = {}): Highlight => ({
  id: "h123456789",
  quote: "A quoted sentence.",
  comment: "",
  color: "yellow",
  at: { start: "0", end: "18" },
  pos: 0.25,
  before: "",
  after: "",
  chapter: "Chapter 1",
  created: "2026-06-01T12:00:00Z",
  ...overrides,
});

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
  document.body.replaceChildren();
});

describe("prefs & covers", () => {
  it("persists and recovers prefs in localStorage", () => {
    expect(loadPrefs()).toEqual(DEFAULT_PREFS);
    const prefs = { ...DEFAULT_PREFS, tab: "quotes" as const, viewMode: "list" as const, shelf: "favorites" as const, sort: "author" as const, group: "format" as const, quoteSort: "book" as const };
    savePrefs(prefs);
    expect(loadPrefs()).toEqual(prefs);

    localStorage.setItem(PREFS_KEY, "{broken");
    expect(loadPrefs()).toEqual(DEFAULT_PREFS);

    localStorage.setItem(PREFS_KEY, JSON.stringify({ tab: "bogus", viewMode: "grid" }));
    expect(loadPrefs()).toEqual({ ...DEFAULT_PREFS, viewMode: "grid" });
  });

  it("generates deterministic fallback covers", () => {
    const book = { title: "The Odyssey", author: "Homer", format: "epub" as const, path: "Books/odyssey.epub" };
    expect(coverPalette(book)).toEqual(coverPalette(book));
    const el = renderFallbackCover(document, book);
    expect(el.textContent).toContain("The Odyssey");
    expect(el.textContent).toContain("Homer");
    expect(el.textContent).toContain("EPUB");
  });
});

describe("LibraryUI", () => {
  function mountUi(setup: {
    books?: LibraryBook[];
    notes?: BookNote[];
    openBookFile?: OpenBookFile;
    readBook?: (path: string) => Promise<ArrayBuffer>;
    fileStamp?: (path: string) => BookFileStamp | null;
    places?: { sha256: string; title: string; pos: number; time: string }[];
  } = {}) {
    const library = new FakeLibrary(setup.books ?? [
      libraryBook({ path: "Books/Lighthouse.epub", title: "The Lighthouse That Wasn't", author: "Nobody at All", sha256: "a".repeat(64) }),
      libraryBook({ path: "Books/Manual.pdf", title: "Field Manual", author: "Alice", sha256: null }),
    ]);
    const highlights = new FakeHighlightStore(setup.notes ?? []);
    const places = new FakePlaceStore();
    for (const p of setup.places ?? []) {
      places.saveFrom("Phone", { path: "", sha256: p.sha256, title: p.title, author: "" }, { at: "0", pos: p.pos }, p.time);
    }
    const services = fakeServices({
      library,
      highlights,
      places,
      openFile: setup.openBookFile ?? (async () => new FakeBookFile()),
    });
    const openedNotes: string[] = [];
    const revealed: string[] = [];
    const notices: string[] = [];

    const container = document.body.appendChild(document.createElement("div"));
    const ui = new LibraryUI(container, {
      services,
      openNote: async path => { openedNotes.push(path); },
      revealInFiles: async path => { revealed.push(path); },
      readBook: setup.readBook ?? (async () => new TextEncoder().encode("book-bytes").buffer),
      fileStamp: setup.fileStamp,
      notify: message => { notices.push(message); },
    });
    return { container, ui, services, library, highlights, places, openedNotes, revealed, notices };
  }

  it("renders books, filters by shelf/search, preserves search input focus on refresh, and toggles view mode", async () => {
    const m = mountUi({
      notes: [{
        path: "Book notes/Lighthouse.md",
        sha256: "a".repeat(64),
        bookPath: "Books/Lighthouse.epub",
        title: "The Lighthouse That Wasn't",
        author: "Nobody at All",
        shelf: "to-read",
        favorite: true,
        highlights: [makeHighlight({ quote: "The tide came in.", color: "blue", comment: "Ocean note" })],
        problems: [],
      }],
    });
    await flush();

    const search = m.container.querySelector<HTMLInputElement>('input[aria-label="Search books"]')!;
    search.focus();
    search.value = "Manual";
    search.dispatchEvent(new Event("input"));
    expect(m.container.querySelectorAll(".ver-book-card")).toHaveLength(1);

    // Live library change keeps search input element & focus intact
    m.library.learn("Books/Manual.pdf", "b".repeat(64), { title: "Field Manual", author: "Alice", language: "en" });
    await flush();
    expect(document.activeElement).toBe(search);

    // Clear search and filter by Favorites
    m.container.querySelector<HTMLButtonElement>('button[aria-label="Clear book search"]')!.click();
    const tabs = [...m.container.querySelectorAll<HTMLButtonElement>(".ver-shelf-tabs button")];
    expect(tabs.map(tab => tab.textContent)).toEqual(["All", "To Read", "Reading Now", "Have Read", "Favorites"]);
    tabs.find(tab => tab.textContent === "Reading Now")!.click();
    expect(m.container.querySelectorAll(".ver-book-card")).toHaveLength(0);
    tabs.find(tab => tab.textContent === "Favorites")!.click();
    expect(m.container.querySelectorAll(".ver-book-card")).toHaveLength(1);
    expect(m.container.textContent).toContain("The Lighthouse That Wasn't");

    // Toggle list view
    m.container.querySelector<HTMLButtonElement>('button[aria-label="List view"]')!.click();
    expect(m.container.querySelectorAll(".ver-book-row")).toHaveLength(1);

    // Group them, in the menu
    m.container.querySelector<HTMLButtonElement>('button[aria-label="Sort and group"]')!.click();
    expect([...document.querySelectorAll(".ver-menu-heading")].map(e => e.textContent)).toEqual(["Sort by", "Group"]);
    [...document.querySelectorAll<HTMLButtonElement>(".ver-menu-sheet button")].find(b => b.textContent === "By format")!.click();
    await flush();
    expect(m.container.querySelector(".ver-group-heading")!.textContent).toBe("EPUB");
    m.ui.destroy();
  });

  it("hashes unindexed book on shelf action and says so when a shelf can't be saved", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const m = mountUi();
    await flush();

    // Open menu for Manual.pdf (sha256 === null) and set To Read
    m.container.querySelector<HTMLButtonElement>('button[aria-label="Actions for Field Manual"]')!.click();
    const toRead = [...document.querySelectorAll<HTMLButtonElement>(".ver-menu-sheet button")].find(b => b.textContent?.includes("To Read"))!;
    toRead.click();
    await flush();
    expect(m.library.books().find(b => b.path === "Books/Manual.pdf")!.sha256).toBe(sha("book-bytes"));
    expect((await m.highlights.notes())[0]).toMatchObject({ shelf: "to-read", bookPath: "Books/Manual.pdf" });

    vi.spyOn(m.highlights, "setShelf").mockRejectedValueOnce(new Error("The disk is full"));
    m.container.querySelector<HTMLButtonElement>('button[aria-label="Actions for Field Manual"]')!.click();
    const haveRead = [...document.querySelectorAll<HTMLButtonElement>(".ver-menu-sheet button")].find(b => b.textContent?.includes("Have Read"))!;
    haveRead.click();
    await flush();
    expect(m.notices.some(n => n.includes("The disk is full"))).toBe(true);
    m.ui.destroy();
  });

  it("leaves the elements of books and quotes that stay the same, as one may be under a finger", async () => {
    const [one, two] = [libraryBook({ path: "One.epub", title: "One", sha256: "a".repeat(64) }), libraryBook({ path: "Two.epub", title: "Two" })];
    const m = mountUi({ books: [one, two], notes: [{
      path: "Book notes/One.md", sha256: one.sha256, bookPath: one.path, title: "One", author: "", shelf: null, favorite: false,
      highlights: [makeHighlight()], problems: [],
    }] });
    await flush();
    const element = (selector: string) => m.container.querySelector(selector)!;
    const [first, second, quote] = [element('[data-path="One.epub"]'), element('[data-path="Two.epub"]'), element(".ver-quote-card")];
    m.library.set([{ ...two, title: "Now it is known" }, one, libraryBook({ path: "Three.epub", title: "Three" })]);
    await flush();
    expect(element('[data-path="One.epub"]')).toBe(first);
    expect(element(".ver-quote-card")).toBe(quote);
    expect(element('[data-path="Two.epub"]')).not.toBe(second);
    expect([...m.container.querySelectorAll(".ver-book-title")].map(title => title.textContent).sort()).toEqual(["Now it is known", "One", "Three"]);
    m.ui.destroy();
  });

  it("connects a detached imported note via BookFile.place and highlights.attach", async () => {
    const detachedNote: BookNote = {
      path: "Book notes/Imported.md",
      sha256: null,
      bookPath: null,
      title: "The Lighthouse That Wasn't",
      author: "Nobody at All",
      shelf: "have-read",
      favorite: false,
      highlights: [makeHighlight({ id: "imp1", quote: "the lamp", at: null, pos: null })],
      problems: [],
      source: { from: "readera", id: "re-1" },
    };
    const m = mountUi({
      notes: [detachedNote],
      openBookFile: async () => new FakeBookFile(),
    });
    await flush();

    const connectBtn = [...m.container.querySelectorAll<HTMLButtonElement>(".ver-connect-actions button")]
      .find(b => b.textContent === "Connect")!;
    connectBtn.click();
    await flush();

    const attached = (await m.highlights.notes()).find(n => n.path === "Book notes/Imported.md")!;
    expect(attached.sha256).toBe(sha("book-bytes"));
    expect(attached.highlights[0]!.at).not.toBeNull();
    expect(m.notices[0]).toContain("Connected");
    expect(m.container.querySelectorAll(".ver-connect-card")).toHaveLength(0);
    m.ui.destroy();
  });

  describe("connecting a note with ReadEra's progress", () => {
    const progress = { pos: 0.4, time: "2024-01-01T00:00:00Z" };
    const connect = async (before?: (m: ReturnType<typeof mountUi>) => void) => {
      const m = mountUi({ notes: [{
        path: "Book notes/Imported.md", sha256: null, bookPath: null, title: "The Lighthouse That Wasn't", author: "", shelf: "have-read", favorite: false,
        highlights: [makeHighlight({ quote: "the lamp", at: null, pos: null })], problems: [], source: { from: "readera", id: "re-1" }, progress,
      }] });
      before?.(m);
      await flush();
      [...m.container.querySelectorAll<HTMLButtonElement>(".ver-connect-actions button")].find(b => b.textContent === "Connect")!.click();
      await flush();
      return { ...m, note: (await m.highlights.notes())[0]!, place: await m.places.load(sha("book-bytes")) };
    };

    it("makes it the reading place, with its date", async () => {
      const { note, place, notices } = await connect();
      expect(place).toMatchObject({ own: progress, other: null });
      expect(place.own!.at).not.toBeNull();
      expect(note).toMatchObject({ sha256: sha("book-bytes"), shelf: "have-read" });
      expect(note.progress).toBeUndefined();
      expect(notices).toEqual(["Connected The Lighthouse That Wasn't: 1 highlight placed. Reading progress: 40 %."]);
    });

    it("takes newer progress that a sync brings before it is saved", async () => {
      const newer = { pos: 0.7, time: "2024-02-01T00:00:00Z" };
      const { note, place, notices } = await connect(m => {
        const attach = m.highlights.attach.bind(m.highlights);
        vi.spyOn(m.highlights, "attach").mockImplementation((...args) => {
          m.highlights.all[0]!.progress = newer;
          return attach(...args);
        });
      });
      expect(place.own).toMatchObject(newer);
      expect(note.progress).toBeUndefined();
      expect(notices[0]).toContain("Reading progress: 70 %.");
    });

    it("leaves a place that this reader has saved", async () => {
      const { note, place, notices } = await connect(m => m.places.saveFrom(m.places.device, { path: "", sha256: sha("book-bytes"), title: "", author: "" }, { at: "1", pos: 0.1 }, "2020-01-01T00:00:00Z"));
      expect(place.own).toMatchObject({ pos: 0.1, time: "2020-01-01T00:00:00Z" });
      expect(note.progress).toBeUndefined();
      expect(notices[0]).toContain("Your reading place in it stays as it was.");
    });

    it("leaves it in the note and says so if it can't be saved", async () => {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const { note, notices } = await connect(m => vi.spyOn(m.places, "saveImported").mockRejectedValue(new Error("The disk is full.")));
      expect(note).toMatchObject({ sha256: sha("book-bytes"), progress });
      expect(notices[0]).toMatch(/1 highlight placed\. Its reading progress couldn't be saved \(The disk is full\.\)\. It is still in the book's note/);
    });
  });

  it("F2: quote with contradicting sha256 at saved bookPath never opens the replacement book", async () => {
    const m = mountUi({
      books: [
        libraryBook({ path: "Books/Same.epub", title: "Wrong Replacement", author: "Other", sha256: "b".repeat(64) }),
        libraryBook({ path: "Books/Moved.epub", title: "Original Book", author: "Orig", sha256: "a".repeat(64) }),
      ],
      notes: [
        {
          path: "Book notes/Original.md",
          sha256: "a".repeat(64),
          bookPath: "Books/Same.epub",
          title: "Original Book",
          author: "Orig",
          shelf: null,
          favorite: false,
          highlights: [makeHighlight({ id: "orig-q1", quote: "Original passage" })],
          problems: [],
        },
      ],
    });
    await flush();

    const quotesRadio = m.container.querySelector<HTMLInputElement>('input[value="quotes"]')!;
    quotesRadio.checked = true;
    quotesRadio.dispatchEvent(new Event("change"));

    const card = m.container.querySelector<HTMLButtonElement>(".ver-quote-card")!;
    expect(card.textContent).toContain("Original Book");
    expect(card.textContent).not.toContain("Wrong Replacement");

    card.click();
    await flush();
    expect(m.services.opened).toEqual([["book", "Books/Moved.epub", { highlight: "orig-q1" }]]);

    // If the real book isn't in the vault, falls back to the note instead of opening Books/Same.epub
    m.library.set([
      libraryBook({ path: "Books/Same.epub", title: "Wrong Replacement", author: "Other", sha256: "b".repeat(64) }),
    ]);
    await flush();
    m.container.querySelector<HTMLButtonElement>(".ver-quote-card")!.click();
    await flush();
    expect(m.services.opened).toEqual([["book", "Books/Moved.epub", { highlight: "orig-q1" }]]);
    expect(m.openedNotes).toEqual(["Book notes/Original.md"]);
    m.ui.destroy();
  });

  it("F3 & F7: shows file path for single match, selector for multiple editions, and keeps connect list inside scroll container", async () => {
    const m = mountUi({
      books: [
        libraryBook({ path: "Books/Edition1.pdf", title: "Shared Title", author: "Author A", sha256: "1".repeat(64) }),
        libraryBook({ path: "Books/Edition2.pdf", title: "Shared Title", author: "Author A", sha256: "2".repeat(64) }),
        libraryBook({ path: "Books/Unique.epub", title: "Unique Book", author: "Author B", sha256: "3".repeat(64) }),
      ],
      notes: [
        {
          path: "Book notes/DetachedShared.md",
          sha256: null,
          bookPath: null,
          title: "Shared Title",
          author: "Author A",
          shelf: null,
          favorite: false,
          highlights: [makeHighlight({ id: "s1", quote: "the lamp", at: null, pos: null })],
          problems: [],
        },
        {
          path: "Book notes/DetachedUnique.md",
          sha256: null,
          bookPath: null,
          title: "Unique Book",
          author: "Author B",
          shelf: null,
          favorite: false,
          highlights: [makeHighlight({ id: "u1", quote: "the lamp", at: null, pos: null })],
          problems: [],
        },
      ],
    });
    await flush();

    // F7: connect list lives inside the scrollable container alongside book cards
    const scroll = m.container.querySelector(".ver-library-scroll")!;
    const connectList = scroll.querySelector(".ver-connect-list")!;
    expect(connectList).not.toBeNull();
    expect(scroll.querySelector(".ver-books-content")).not.toBeNull();

    // Filtering books preserves connect list
    const search = m.container.querySelector<HTMLInputElement>('input[aria-label="Search books"]')!;
    search.value = "Unique";
    search.dispatchEvent(new Event("input"));
    expect(scroll.querySelectorAll(".ver-connect-card")).toHaveLength(2);

    // Single match shows its path
    const cards = [...connectList.querySelectorAll(".ver-connect-card")];
    const uniqueCard = cards.find(c => c.textContent?.includes("Unique Book"))!;
    expect(uniqueCard.querySelector(".ver-connect-path")?.textContent).toBe("Books/Unique.epub");

    // Multi match shows candidate selector, lets owner choose Edition2, and attaches to Edition2
    const sharedCard = cards.find(c => c.textContent?.includes("Shared Title"))!;
    const select = sharedCard.querySelector<HTMLSelectElement>("select.ver-connect-select")!;
    expect([...select.options].map(o => o.value)).toEqual(["Books/Edition1.pdf", "Books/Edition2.pdf"]);
    select.value = "Books/Edition2.pdf";
    select.dispatchEvent(new Event("change"));

    [...sharedCard.querySelectorAll<HTMLButtonElement>(".ver-connect-actions button")]
      .find(b => b.textContent === "Connect")!.click();
    await flush();

    const attached = (await m.highlights.notes()).find(n => n.path === "Book notes/DetachedShared.md")!;
    expect(attached.bookPath).toBe("Books/Edition2.pdf");
    m.ui.destroy();
  });

  it("F4: connectMatch hashes freshly read bytes instead of reusing a stale cached sha256", async () => {
    const staleHash = "a".repeat(64);
    const replacementHash = sha("book-bytes");
    const m = mountUi({
      books: [
        libraryBook({ path: "Books/Lighthouse.epub", title: "The Lighthouse That Wasn't", author: "Nobody at All", sha256: staleHash }),
      ],
      notes: [
        {
          path: "Book notes/Imported.md",
          sha256: null,
          bookPath: null,
          title: "The Lighthouse That Wasn't",
          author: "Nobody at All",
          shelf: null,
          favorite: false,
          highlights: [makeHighlight({ id: "imp1", quote: "the lamp", at: null, pos: null })],
          problems: [],
        },
      ],
    });
    const attachSpy = vi.spyOn(m.highlights, "attach");
    const learnSpy = vi.spyOn(m.library, "learn");
    await flush();

    const connectBtn = [...m.container.querySelectorAll<HTMLButtonElement>(".ver-connect-actions button")]
      .find(b => b.textContent === "Connect")!;
    connectBtn.click();
    await flush();

    expect(attachSpy).toHaveBeenCalledTimes(1);
    expect(attachSpy.mock.calls[0]![1].sha256).toBe(replacementHash);
    expect(learnSpy).toHaveBeenCalledWith("Books/Lighthouse.epub", replacementHash, expect.anything());
    expect(m.library.books()[0]!.sha256).toBe(replacementHash);
    m.ui.destroy();
  });

  it("F10: connectMatch aborts without attaching or overwriting when the file changes during openBookFile", async () => {
    const oldBytes = new TextEncoder().encode("1").buffer;
    const newHash = sha("22");
    let releaseOpen!: () => void;
    const openGate = new Promise<void>(resolve => { releaseOpen = resolve; });

    const m = mountUi({
      books: [
        libraryBook({ path: "Books/Race.pdf", title: "Race Book", author: "Author", size: 1, sha256: null }),
      ],
      notes: [
        {
          path: "Book notes/Race.md",
          sha256: null,
          bookPath: null,
          title: "Race Book",
          author: "Author",
          shelf: null,
          favorite: false,
          highlights: [makeHighlight({ id: "r1", quote: "the lamp", at: null, pos: null })],
          problems: [],
        },
      ],
      readBook: async () => oldBytes,
      openBookFile: async () => {
        await openGate;
        return new FakeBookFile();
      },
    });
    const attachSpy = vi.spyOn(m.highlights, "attach");
    const learnSpy = vi.spyOn(m.library, "learn");
    await flush();

    [...m.container.querySelectorAll<HTMLButtonElement>(".ver-connect-actions button")]
      .find(b => b.textContent === "Connect")!.click();
    await flush(3);

    // Replace the file and learn its new hash while openBookFile is pending
    m.library.set([
      libraryBook({ path: "Books/Race.pdf", title: "Race Book", author: "Author", size: 2, sha256: newHash }),
    ]);
    releaseOpen();
    await flush();

    expect(attachSpy).not.toHaveBeenCalled();
    expect(learnSpy).not.toHaveBeenCalled();
    expect(m.library.books()[0]).toMatchObject({ size: 2, sha256: newHash });
    expect(m.notices.some(n => n.includes("changed while connecting"))).toBe(true);
    m.ui.destroy();
  });

  it("F10: connectMatch detects a same-size mtime change via fileStamp and aborts cleanly", async () => {
    const bytes = new TextEncoder().encode("same-size").buffer;
    let stamp: BookFileStamp = { size: bytes.byteLength, mtime: 100 };
    let releaseOpen!: () => void;
    const openGate = new Promise<void>(resolve => { releaseOpen = resolve; });

    const m = mountUi({
      books: [
        libraryBook({ path: "Books/SameSize.pdf", title: "Same Size", author: "Author", size: bytes.byteLength, sha256: null }),
      ],
      notes: [
        {
          path: "Book notes/SameSize.md",
          sha256: null,
          bookPath: null,
          title: "Same Size",
          author: "Author",
          shelf: null,
          favorite: false,
          highlights: [makeHighlight({ id: "s1", quote: "the lamp", at: null, pos: null })],
          problems: [],
        },
      ],
      readBook: async () => bytes,
      fileStamp: () => stamp,
      openBookFile: async () => {
        await openGate;
        return new FakeBookFile();
      },
    });
    const attachSpy = vi.spyOn(m.highlights, "attach");
    const learnSpy = vi.spyOn(m.library, "learn");
    await flush();

    [...m.container.querySelectorAll<HTMLButtonElement>(".ver-connect-actions button")]
      .find(b => b.textContent === "Connect")!.click();
    await flush(3);

    stamp = { size: bytes.byteLength, mtime: 200 };
    releaseOpen();
    await flush();

    expect(attachSpy).not.toHaveBeenCalled();
    expect(learnSpy).not.toHaveBeenCalled();
    expect(m.notices.some(n => n.includes("changed while connecting"))).toBe(true);
    m.ui.destroy();
  });

  it("F10: resolveBookRef aborts shelf update when an unindexed file changes during readBook", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const oldBytes = new TextEncoder().encode("1").buffer;
    let stamp: BookFileStamp = { size: 1, mtime: 10 };
    let startedRead!: () => void;
    const readStarted = new Promise<void>(resolve => { startedRead = resolve; });
    let releaseRead!: (data: ArrayBuffer) => void;
    const readGate = new Promise<ArrayBuffer>(resolve => { releaseRead = resolve; });

    const m = mountUi({
      books: [
        libraryBook({ path: "Books/ShelfRace.pdf", title: "Shelf Race", author: "Alice", size: 1, sha256: null }),
      ],
      readBook: () => {
        startedRead();
        return readGate;
      },
      fileStamp: () => stamp,
    });
    const learnSpy = vi.spyOn(m.library, "learn");
    const setShelfSpy = vi.spyOn(m.highlights, "setShelf");
    const actions = () => m.container.querySelector<HTMLButtonElement>('button[aria-label="Actions for Shelf Race"]');
    await expect.poll(actions).not.toBeNull();

    actions()!.click();
    [...document.querySelectorAll<HTMLButtonElement>(".ver-menu-sheet button")]
      .find(b => b.textContent?.includes("To Read"))!.click();
    await readStarted;

    // Replace file before readBook resolves
    stamp = { size: 2, mtime: 20 };
    m.library.set([
      libraryBook({ path: "Books/ShelfRace.pdf", title: "Shelf Race", author: "Alice", size: 2, sha256: null }),
    ]);
    releaseRead(oldBytes);
    // The change check runs after the asynchronous hash of the old bytes.
    await expect.poll(() => m.notices.some(n => n.includes("changed while reading"))).toBe(true);

    expect(learnSpy).not.toHaveBeenCalled();
    expect(setShelfSpy).not.toHaveBeenCalled();
    m.ui.destroy();
  });

  it("F10: resolveBookRef retries on same-stat replacement (and caps retries), while connectMatch aborts", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const oldBytes = new TextEncoder().encode("old").buffer;
    const newBytes = new TextEncoder().encode("new").buffer;
    const oldHash = sha("old");
    const newHash = sha("new");

    // 1. resolveBookRef (shelf action) retries on same-stat replacement during readBook and resolves with 'new'
    let gen1 = 0;
    let readCalls1 = 0;
    let currentBytes1 = oldBytes;
    let releaseRead!: (data: ArrayBuffer) => void;
    let startedRead!: () => void;
    const readStarted = new Promise<void>(resolve => { startedRead = resolve; });
    const readGate = new Promise<ArrayBuffer>(resolve => { releaseRead = resolve; });
    const m1 = mountUi({
      books: [
        libraryBook({ path: "Books/SameStat.pdf", title: "Same Stat", author: "Alice", size: 3, added: 100, sha256: null }),
      ],
      readBook: () => {
        readCalls1++;
        if (readCalls1 === 1) {
          startedRead();
          return readGate;
        }
        return Promise.resolve(currentBytes1);
      },
      fileStamp: () => ({ size: 3, mtime: 10, gen: gen1 }),
    });
    registerBookGeneration(m1.library, () => gen1);
    const learnSpy1 = vi.spyOn(m1.library, "learn");
    const setShelfSpy1 = vi.spyOn(m1.highlights, "setShelf");
    await flush();

    m1.container.querySelector<HTMLButtonElement>('button[aria-label="Actions for Same Stat"]')!.click();
    [...document.querySelectorAll<HTMLButtonElement>(".ver-menu-sheet button")]
      .find(b => b.textContent?.includes("To Read"))!.click();
    await readStarted;

    // Replace file with identical stats (size/mtime/added), emit modify (bump generation, clear hash)
    currentBytes1 = newBytes;
    gen1 = 1;
    m1.library.set([
      libraryBook({ path: "Books/SameStat.pdf", title: "Same Stat", author: "Alice", size: 3, added: 100, sha256: null }),
    ]);
    releaseRead(oldBytes);
    await flush();

    expect(readCalls1).toBe(2);
    expect(learnSpy1).toHaveBeenCalledTimes(1);
    expect(learnSpy1).toHaveBeenCalledWith("Books/SameStat.pdf", newHash, expect.anything());
    expect(setShelfSpy1).toHaveBeenCalledTimes(1);
    expect(setShelfSpy1).toHaveBeenCalledWith(
      expect.objectContaining({ path: "Books/SameStat.pdf", sha256: newHash }),
      { shelf: "to-read" },
    );
    expect(m1.library.books()[0]!.sha256).toBe(newHash);
    expect(await m1.library.find(newHash)).toBe("Books/SameStat.pdf");
    expect(await m1.library.find(oldHash)).toBeNull();
    m1.ui.destroy();

    // 2. resolveBookRef throws cleanly after exceeding max retries (3 consecutive same-stat bumps)
    let genRetry = 0;
    let readCallsRetry = 0;
    const mRetry = mountUi({
      books: [
        libraryBook({ path: "Books/Churn.pdf", title: "Churn", author: "Alice", size: 3, added: 100, sha256: null }),
      ],
      readBook: async () => {
        readCallsRetry++;
        genRetry++;
        return oldBytes;
      },
      fileStamp: () => ({ size: 3, mtime: 10, gen: genRetry }),
    });
    registerBookGeneration(mRetry.library, () => genRetry);
    const learnSpyRetry = vi.spyOn(mRetry.library, "learn");
    const setShelfSpyRetry = vi.spyOn(mRetry.highlights, "setShelf");
    await flush();

    mRetry.container.querySelector<HTMLButtonElement>('button[aria-label="Actions for Churn"]')!.click();
    [...document.querySelectorAll<HTMLButtonElement>(".ver-menu-sheet button")]
      .find(b => b.textContent?.includes("To Read"))!.click();
    await flush();

    expect(readCallsRetry).toBe(3);
    expect(learnSpyRetry).not.toHaveBeenCalled();
    expect(setShelfSpyRetry).not.toHaveBeenCalled();
    expect(mRetry.notices.some(n => n.includes("changed while reading"))).toBe(true);
    mRetry.ui.destroy();

    // 3. connectMatch still aborts on same-stat replacement during openBookFile
    let gen2 = 0;
    let releaseOpen!: () => void;
    const openGate = new Promise<void>(resolve => { releaseOpen = resolve; });
    const m2 = mountUi({
      books: [
        libraryBook({ path: "Books/SameConnect.pdf", title: "Same Connect", author: "Author", size: 3, added: 100, sha256: null }),
      ],
      notes: [
        {
          path: "Book notes/SameConnect.md",
          sha256: null,
          bookPath: null,
          title: "Same Connect",
          author: "Author",
          shelf: null,
          favorite: false,
          highlights: [makeHighlight({ id: "sc1", quote: "the lamp", at: null, pos: null })],
          problems: [],
        },
      ],
      readBook: async () => oldBytes,
      fileStamp: () => ({ size: 3, mtime: 10 }),
      openBookFile: async () => {
        await openGate;
        return new FakeBookFile();
      },
    });
    registerBookGeneration(m2.library, () => gen2);
    const attachSpy2 = vi.spyOn(m2.highlights, "attach");
    const learnSpy2 = vi.spyOn(m2.library, "learn");
    await flush();

    [...m2.container.querySelectorAll<HTMLButtonElement>(".ver-connect-actions button")]
      .find(b => b.textContent === "Connect")!.click();
    await flush(3);

    gen2 = 1;
    releaseOpen();
    await flush();

    expect(attachSpy2).not.toHaveBeenCalled();
    expect(learnSpy2).not.toHaveBeenCalled();
    expect(m2.library.books()[0]!.sha256).not.toBe(oldHash);
    expect(m2.notices.some(n => n.includes("changed while"))).toBe(true);
    m2.ui.destroy();
  });

  it("F13: shelf action rejects an indexed menu snapshot after cache invalidation leaves hash null", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const oldHash = "a".repeat(64);
    const m = mountUi({
      books: [
        libraryBook({ path: "Books/Replaced.pdf", title: "Old Book", author: "Alice", size: 1, sha256: oldHash }),
      ],
    });
    const setShelfSpy = vi.spyOn(m.highlights, "setShelf");
    await flush();

    // Open menu retaining the indexed snapshot (sha256 = oldHash)
    m.container.querySelector<HTMLButtonElement>('button[aria-label="Actions for Old Book"]')!.click();
    const toRead = [...document.querySelectorAll<HTMLButtonElement>(".ver-menu-sheet button")]
      .find(b => b.textContent?.includes("To Read"))!;

    // Simulate sync replacement and cache invalidation (size changed, hash reset to null)
    m.library.set([
      libraryBook({ path: "Books/Replaced.pdf", title: "Replaced", author: "", size: 2, sha256: null }),
    ]);
    toRead.click();
    await flush();

    expect(setShelfSpy).not.toHaveBeenCalled();
    expect(m.notices.some(n => n.includes("changed"))).toBe(true);

    // Same-size invalidation (only sha256 reset to null) must also be rejected
    m.library.set([
      libraryBook({ path: "Books/Replaced.pdf", title: "Old Book", author: "Alice", size: 1, sha256: oldHash }),
    ]);
    await flush();
    m.container.querySelector<HTMLButtonElement>('button[aria-label="Actions for Old Book"]')!.click();
    const haveRead = [...document.querySelectorAll<HTMLButtonElement>(".ver-menu-sheet button")]
      .find(b => b.textContent?.includes("Have Read"))!;
    m.library.set([
      libraryBook({ path: "Books/Replaced.pdf", title: "Old Book", author: "Alice", size: 1, sha256: null }),
    ]);
    haveRead.click();
    await flush();

    expect(setShelfSpy).not.toHaveBeenCalled();
    expect(m.notices.filter(n => n.includes("changed")).length).toBeGreaterThanOrEqual(2);
    m.ui.destroy();
  });

  it("F14: shelf action from a stale unindexed menu preserves metadata extracted while menu was open or reading", async () => {
    const fileBytes = new TextEncoder().encode("book-bytes").buffer;
    const indexedHash = sha("book-bytes");

    // Case 1: indexing completes while the menu is open
    const m1 = mountUi({
      books: [
        libraryBook({ path: "Books/file.pdf", title: "file", author: "", language: "", size: 10, sha256: null }),
      ],
      readBook: async () => fileBytes,
    });
    const learnSpy1 = vi.spyOn(m1.library, "learn");
    const setShelfSpy1 = vi.spyOn(m1.highlights, "setShelf");
    await flush();

    m1.container.querySelector<HTMLButtonElement>('button[aria-label="Actions for file"]')!.click();
    const toRead1 = [...document.querySelectorAll<HTMLButtonElement>(".ver-menu-sheet button")]
      .find(b => b.textContent?.includes("To Read"))!;

    m1.library.set([
      libraryBook({
        path: "Books/file.pdf",
        title: "Actual Title",
        author: "Actual Author",
        language: "en",
        size: 10,
        sha256: indexedHash,
      }),
    ]);
    toRead1.click();
    await flush();

    expect(learnSpy1).not.toHaveBeenCalled();
    expect(m1.library.books()[0]).toMatchObject({
      title: "Actual Title",
      author: "Actual Author",
      language: "en",
      sha256: indexedHash,
    });
    expect(setShelfSpy1).toHaveBeenCalledWith(
      { path: "Books/file.pdf", sha256: indexedHash, title: "Actual Title", author: "Actual Author" },
      { shelf: "to-read" },
    );
    m1.ui.destroy();

    // Case 2: indexing completes while readBook is pending
    let releaseRead!: (data: ArrayBuffer) => void;
    const readGate = new Promise<ArrayBuffer>(resolve => { releaseRead = resolve; });
    const m2 = mountUi({
      books: [
        libraryBook({ path: "Books/file2.pdf", title: "file2", author: "", language: "", size: 10, sha256: null }),
      ],
      readBook: () => readGate,
    });
    const learnSpy2 = vi.spyOn(m2.library, "learn");
    const setShelfSpy2 = vi.spyOn(m2.highlights, "setShelf");
    await flush();

    m2.container.querySelector<HTMLButtonElement>('button[aria-label="Actions for file2"]')!.click();
    [...document.querySelectorAll<HTMLButtonElement>(".ver-menu-sheet button")]
      .find(b => b.textContent?.includes("To Read"))!.click();
    await flush(3);

    m2.library.set([
      libraryBook({
        path: "Books/file2.pdf",
        title: "Actual Title 2",
        author: "Actual Author 2",
        language: "en",
        size: 10,
        sha256: indexedHash,
      }),
    ]);
    releaseRead(fileBytes);
    await flush();

    expect(learnSpy2).not.toHaveBeenCalled();
    expect(m2.library.books()[0]).toMatchObject({
      title: "Actual Title 2",
      author: "Actual Author 2",
      language: "en",
      sha256: indexedHash,
    });
    expect(setShelfSpy2).toHaveBeenCalledWith(
      { path: "Books/file2.pdf", sha256: indexedHash, title: "Actual Title 2", author: "Actual Author 2" },
      { shelf: "to-read" },
    );
    m2.ui.destroy();
  });

  it("F11: keeps Connect disabled across banner rebuilds so a note is only connected once", async () => {
    let openCalls = 0;
    let releaseOpen!: () => void;
    const openGate = new Promise<void>(resolve => { releaseOpen = resolve; });

    const m = mountUi({
      books: [
        libraryBook({ path: "Books/Lighthouse.epub", title: "The Lighthouse That Wasn't", author: "Nobody at All", sha256: "a".repeat(64) }),
      ],
      notes: [
        {
          path: "Book notes/Imported.md",
          sha256: null,
          bookPath: null,
          title: "The Lighthouse That Wasn't",
          author: "Nobody at All",
          shelf: null,
          favorite: false,
          highlights: [makeHighlight({ id: "imp1", quote: "the lamp", at: null, pos: null })],
          problems: [],
        },
      ],
      openBookFile: async () => {
        openCalls++;
        await openGate;
        return new FakeBookFile();
      },
    });
    const attachSpy = vi.spyOn(m.highlights, "attach");
    await flush();

    const firstBtn = [...m.container.querySelectorAll<HTMLButtonElement>(".ver-connect-actions button")]
      .find(b => b.textContent === "Connect")!;
    firstBtn.click();
    await flush(3);

    // Force a full banner re-render via a library change while the connection is still in flight
    m.library.set([
      libraryBook({ path: "Books/Lighthouse.epub", title: "The Lighthouse That Wasn't", author: "Nobody at All", sha256: "a".repeat(64) }),
    ]);
    await flush(3);

    const rebuiltConnect = m.container.querySelector<HTMLButtonElement>(".ver-connect-actions button.mod-cta")!;
    const rebuiltDismiss = [...m.container.querySelectorAll<HTMLButtonElement>(".ver-connect-actions button")]
      .find(b => b.textContent === "Dismiss")!;
    expect(rebuiltConnect.disabled).toBe(true);
    expect(rebuiltConnect.textContent).toBe("Connecting…");
    expect(rebuiltDismiss.disabled).toBe(true);

    // Clicking the rebuilt button does nothing
    rebuiltConnect.click();
    releaseOpen();
    await flush();

    expect(openCalls).toBe(1);
    expect(attachSpy).toHaveBeenCalledTimes(1);
    expect(m.notices.filter(n => n.includes("Connected"))).toHaveLength(1);
    m.ui.destroy();
  });

  it("shows quotes including detached books, filters them, and opens passages or notes", async () => {
    const m = mountUi({
      notes: [
        {
          path: "Book notes/Lighthouse.md",
          sha256: "a".repeat(64),
          bookPath: "Books/Lighthouse.epub",
          title: "The Lighthouse That Wasn't",
          author: "Nobody at All",
          shelf: null,
          favorite: false,
          highlights: [
            makeHighlight({ id: "q1", quote: "Blue ocean quote", color: "blue", comment: "great line", created: "2026-06-02T00:00:00Z" }),
            makeHighlight({ id: "q2", quote: "Yellow sun quote", color: "yellow", created: "2026-06-01T00:00:00Z" }),
          ],
          problems: [],
        },
        {
          path: "Book notes/Missing.md",
          sha256: null,
          bookPath: null,
          title: "Lost Book",
          author: "Ghost",
          shelf: null,
          favorite: false,
          highlights: [makeHighlight({ id: "q3", quote: "Detached quote", color: "green", created: "2026-06-03T00:00:00Z" })],
          problems: [],
        },
      ],
    });
    await flush();

    // Switch to Quotes tab
    const quotesRadio = m.container.querySelector<HTMLInputElement>('input[value="quotes"]')!;
    quotesRadio.checked = true;
    quotesRadio.dispatchEvent(new Event("change"));

    const ids = () => [...m.container.querySelectorAll<HTMLElement>(".ver-quote-card")].map(el => el.dataset["highlightId"]);
    expect(ids()).toEqual(["q3", "q1", "q2"]); // newest first

    // Filter by colour
    [...m.container.querySelectorAll<HTMLButtonElement>(".ver-color-filters button")]
      .find(b => b.textContent?.includes("Blue"))!.click();
    expect(ids()).toEqual(["q1"]);

    // Click blue quote -> opens book at highlight
    m.container.querySelector<HTMLButtonElement>(".ver-quote-card")!.click();
    await flush();
    expect(m.services.opened).toEqual([["book", "Books/Lighthouse.epub", { highlight: "q1" }]]);

    // Filter by detached book & click -> opens note and notifies
    [...m.container.querySelectorAll<HTMLButtonElement>(".ver-color-filters button")]
      .find(b => b.ariaLabel === "All colours" || b.getAttribute("aria-label") === "All colours")!.click();
    const bookSelect = m.container.querySelector<HTMLSelectElement>('select[aria-label="Filter by book"]')!;
    bookSelect.value = "note:Book notes/Missing.md";
    bookSelect.dispatchEvent(new Event("change"));
    expect(ids()).toEqual(["q3"]);

    m.container.querySelector<HTMLButtonElement>(".ver-quote-card")!.click();
    await flush();
    expect(m.openedNotes).toEqual(["Book notes/Missing.md"]);
    expect(m.notices.some(n => n.includes("isn't in the vault"))).toBe(true);

    // Import menu triggers services.startImport()
    m.container.querySelector<HTMLButtonElement>('button[aria-label="Library menu"]')!.click();
    [...document.querySelectorAll<HTMLButtonElement>(".ver-menu-sheet button")]
      .find(b => b.textContent?.includes("Import from ReadEra"))!.click();
    await flush();
    expect(m.services.opened).toContainEqual(["import"]);
    m.ui.destroy();
  });
});
