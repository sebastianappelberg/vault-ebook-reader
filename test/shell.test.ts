// @vitest-environment jsdom
// The shell around a made-up view and store.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BookRef, BookView, Capture, Highlight, HighlightStore, OpenedBook, Placement, SearchHit } from "../src/contract";
import { DEFAULT_APPEARANCE, newHighlight, newId, sha256Hex } from "../src/shared";
import { keeperOf } from "../src/shell/progress";
import { Reader, type ReaderOptions } from "../src/shell/reader";
import { Settings } from "../src/shell/settings";
import { lastErrors, roomOf, THEMES } from "../src/ui";
import { BOOK, FakeBookView, FakeHighlightStore, FakeLibrary, FakePlaceStore } from "./fakes";

const CAPTURE: Capture = { quote: "some words", before: "a", after: "b", chapter: "One", at: { start: "1", end: "9" }, pos: 0.25 };
const DATA = new TextEncoder().encode("a book").buffer;
const opened = (title: string): OpenedBook => ({ title, author: " Its Author ", language: "", toc: [] });
const HASH = createHash("sha256").update("a book").digest("hex");

function setup(options: Partial<ReaderOptions> = {}) {
  let saved: Highlight[] = [];
  let select: (capture: Capture | null) => void = () => {};
  let changed: () => void = () => {};
  const unsubscribe = vi.fn();
  const place = (highlight: Highlight): Placement => ({ id: highlight.id, state: "exact" });
  const view = Object.assign(new FakeBookView(), {
    open: vi.fn<BookView["open"]>(async () => opened("The Title")),
    setHighlights: vi.fn<BookView["setHighlights"]>(async highlights => highlights.map(place)),
    capture: vi.fn<BookView["capture"]>(() => null),
    clearSelection: vi.fn(() => select(null)),
    onSelection: vi.fn<BookView["onSelection"]>(listener => { select = listener; return unsubscribe; }),
    setAppearance: vi.fn<BookView["setAppearance"]>(async () => {}),
    goTo: vi.fn<BookView["goTo"]>(async () => {}),
    destroy: vi.fn<BookView["destroy"]>(),
  });
  const store = Object.assign(new FakeHighlightStore(), {
    load: vi.fn<HighlightStore["load"]>(async () => ({ highlights: [...saved], problems: [] as string[] })),
    add: vi.fn<HighlightStore["add"]>(async (_book, highlight) => { saved = [...saved, highlight]; changed(); }),
    remove: vi.fn<HighlightStore["remove"]>(async (_book, { id }) => { saved = saved.filter(h => h.id !== id); changed(); }),
    searched: vi.fn<HighlightStore["searched"]>(async () => {}),
    onChange: vi.fn<HighlightStore["onChange"]>((_book: BookRef, listener) => { changed = listener; return unsubscribe; }),
  });
  const notify = vi.fn<ReaderOptions["notify"]>();
  const root = document.body.appendChild(document.createElement("div"));
  const reader = new Reader({
    root, path: "Books/a.epub", name: "a", store, notify, read: async () => DATA.slice(0),
    createView: () => () => view, ...options,
  });
  const button = root.querySelector<HTMLButtonElement>(".ver-highlight")!;
  return {
    root, reader, view, store, notify, button, unsubscribe,
    select: (capture: Capture | null) => select(capture),
    changeOutside: (highlights: Highlight[]) => { saved = highlights; changed(); },
    tap: (highlight: string) => (view as unknown as { listeners: { tap: { tell(tap: object): void } } }).listeners.tap.tell({ highlight }),
    press: (label: string) => [...root.querySelectorAll("button")].find(b => (b.getAttribute("aria-label") ?? b.textContent) === label)!.click(),
    message: () => root.querySelector(".ver-message")!.textContent,
    visible: () => !button.classList.contains("is-hidden") && !button.disabled,
    shown: () => view.setHighlights.mock.lastCall?.[0].map(h => h.id) ?? [],
  };
}
const settle = () => vi.advanceTimersByTimeAsync(5000);

beforeEach(() => { vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }); });
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  localStorage.clear();
  document.body.replaceChildren();
});

describe("opening", () => {
  it("hashes the file before the view gets it, and loads the highlights", async () => {
    const s = setup();
    s.view.open.mockImplementation(async data => { structuredClone(data, { transfer: [data] }); return opened(" The Title "); });
    await s.reader.open();
    expect(s.store.load).toHaveBeenCalledWith({ path: "Books/a.epub", sha256: HASH, title: "The Title", author: "Its Author" });
    expect(s.message()).toBe("");
  });

  it("uses the file's name if the book has no title", async () => {
    const s = setup();
    s.view.open.mockResolvedValue(opened("  "));
    await s.reader.open();
    expect(s.reader.book?.title).toBe("a");
  });

  it.each([
    ["the file can't be read", { read: async () => { throw new Error("no such file"); } }, "no such file"],
    ["there is no view", { createView: () => { throw new Error("no PDF support"); } }, "no PDF support"],
  ])("says so if %s", async (_name, options, reason) => {
    const s = setup(options);
    await s.reader.open();
    expect(s.message()).toBe(`This book couldn't be opened: ${reason}`);
    expect(s.notify).toHaveBeenCalledWith(s.message());
  });

  it("knows the new path of a book that was renamed meanwhile", async () => {
    const s = setup();
    let finish = (_: OpenedBook) => {};
    s.view.open.mockReturnValue(new Promise(resolve => { finish = resolve; }));
    const opening = s.reader.open();
    s.reader.moved("Books/b.epub");
    await vi.waitFor(() => expect(s.view.open).toHaveBeenCalled());
    s.reader.moved("Books/c.epub");
    finish(opened(""));
    await opening;
    s.select(CAPTURE);
    s.button.click();
    await settle();
    expect(s.store.load.mock.calls.map(([book]) => book.path)).not.toContain("Books/a.epub");
    expect(s.store.load.mock.calls[0]![0].path).toBe("Books/c.epub");
    expect(s.store.onChange.mock.calls[0]![0].path).toBe("Books/c.epub");
    expect(s.store.add.mock.calls[0]![0].path).toBe("Books/c.epub");
  });

  it("frees a view that couldn't open the book", async () => {
    const s = setup();
    s.view.open.mockRejectedValue(new Error("damaged"));
    await s.reader.open();
    expect(s.message()).toContain("damaged");
    expect(s.view.destroy).toHaveBeenCalled();
    expect(s.store.load).not.toHaveBeenCalled();
  });

  it("stops quietly when closed meanwhile", async () => {
    const s = setup();
    let finish = (_: OpenedBook) => {};
    s.view.open.mockReturnValue(new Promise(resolve => { finish = resolve; }));
    const opening = s.reader.open();
    await vi.waitFor(() => expect(s.view.open).toHaveBeenCalled());
    s.reader.destroy();
    finish(opened(""));
    await opening;
    expect(s.view.destroy).toHaveBeenCalledOnce();
    expect(s.unsubscribe).toHaveBeenCalledOnce();
    expect(s.store.load).not.toHaveBeenCalled();
    expect(s.notify).not.toHaveBeenCalled();
    expect(s.root.children).toHaveLength(0);
  });
});

describe("Highlight", () => {
  it("appears with a selection, saves it and shows it", async () => {
    const s = setup();
    await s.reader.open();
    expect(s.visible()).toBe(false);
    s.select(CAPTURE);
    expect(s.visible()).toBe(true);
    s.button.click();
    await settle();
    const [book, highlight] = s.store.add.mock.calls[0]!;
    expect(book.sha256).toBe(HASH);
    expect(highlight).toMatchObject({ ...CAPTURE, comment: "", color: "yellow" });
    expect(s.shown()).toEqual([highlight.id]);
    expect(s.view.clearSelection).toHaveBeenCalledOnce();
    expect(s.visible()).toBe(false);
  });

  it("works if the tap itself clears the selection", async () => {
    const s = setup();
    await s.reader.open();
    s.select(CAPTURE);
    s.select(null); // before the button hears of the finger
    await vi.advanceTimersByTimeAsync(100);
    s.button.dispatchEvent(new Event("pointerdown"));
    await vi.advanceTimersByTimeAsync(3000); // a slow tap
    expect(s.visible()).toBe(true);
    s.button.dispatchEvent(new Event("pointerup"));
    s.button.click();
    await settle();
    expect(s.store.add).toHaveBeenCalledOnce();
    expect(s.visible()).toBe(false);
  });

  it("goes away a moment after the selection does", async () => {
    const s = setup();
    await s.reader.open();
    s.select(CAPTURE);
    s.select(null);
    await settle();
    expect(s.visible()).toBe(false);
    s.button.dispatchEvent(new MouseEvent("click"));
    await settle();
    expect(s.store.add).not.toHaveBeenCalled();
  });

  it("saves once however often it is tapped, and not before the store is done", async () => {
    const s = setup();
    await s.reader.open();
    let finish = () => {};
    const save = s.store.add.getMockImplementation()!;
    s.store.add.mockImplementation(async (...args) => {
      await new Promise<void>(resolve => { finish = resolve; });
      await save(...args);
    });
    s.select(CAPTURE);
    s.button.click();
    s.button.click();
    void s.reader.highlight();
    await settle();
    expect(s.store.add).toHaveBeenCalledOnce();
    expect(s.shown()).toEqual([]);
    finish();
    await settle();
    expect(s.shown()).toHaveLength(1);
  });

  it("isn't shown as saved if saving fails, and can be tried again", async () => {
    const s = setup();
    await s.reader.open();
    s.store.add.mockRejectedValueOnce(new Error("disk full"));
    s.select(CAPTURE);
    s.button.click();
    s.select(null);
    await settle();
    expect(s.message()).toBe("The highlight was NOT saved: disk full");
    expect(s.notify).toHaveBeenCalledWith(s.message());
    expect(s.shown()).toEqual([]);
    expect(s.visible()).toBe(true);
    s.button.click();
    await settle();
    expect(s.shown()).toHaveLength(1);
    expect(s.message()).toBe("");
  });

  it("says that it is saving when that takes long", async () => {
    const { reader, select, button, store, message } = setup();
    await reader.open();
    let done = () => {};
    const save = store.add.getMockImplementation()!;
    store.add.mockImplementationOnce(async (...args) => {
      await new Promise<void>(resolve => { done = resolve; });
      await save(...args);
    });
    select(CAPTURE);
    button.click();
    await vi.advanceTimersByTimeAsync(400);
    expect(message()).toBe("");
    await vi.advanceTimersByTimeAsync(200);
    expect(message()).toBe("Saving…");
    done();
    await settle();
    expect(message()).toBe("");
  });

  it("leaves alone what was selected while saving", async () => {
    const s = setup();
    await s.reader.open();
    s.select(CAPTURE);
    s.button.click();
    s.select({ ...CAPTURE, quote: "other" });
    await settle();
    expect(s.view.clearSelection).not.toHaveBeenCalled();
    expect(s.visible()).toBe(true);
  });

  it("still tells the owner if saving fails after the book was closed", async () => {
    const s = setup();
    await s.reader.open();
    let fail = (_: Error) => {};
    s.store.add.mockReturnValue(new Promise((_, reject) => { fail = reject; }));
    s.select(CAPTURE);
    s.button.click();
    await settle();
    s.reader.destroy();
    fail(new Error("disk full"));
    await settle();
    expect(s.notify).toHaveBeenCalledWith("The highlight was NOT saved: disk full");
  });
});

describe("the highlights", () => {
  it("are loaded again when the note changes", async () => {
    const s = setup();
    await s.reader.open();
    const other = newHighlight(CAPTURE);
    s.changeOutside([other]);
    s.changeOutside([other]);
    await settle();
    expect(s.shown()).toEqual([other.id]);
    expect(s.store.load).toHaveBeenCalledTimes(2); // both changes in one go
  });

  it("are counted in words when they can't be placed or read", async () => {
    const s = setup();
    const [a, b, c] = [newHighlight(CAPTURE), newHighlight(CAPTURE), newHighlight(CAPTURE)] as const;
    s.store.load.mockResolvedValue({ highlights: [a, b, c], problems: ["line 9: bad JSON"] });
    s.view.setHighlights.mockResolvedValue([{ id: a.id, state: "exact" }, { id: b.id, state: "unplaced" }]); // c is forgotten
    await s.reader.open();
    expect(s.message()).toBe("2 highlights couldn't be placed in the book. 1 highlight in the book's notes couldn't be read.");
  });

  it("stay on screen if loading them again fails", async () => {
    const s = setup();
    await s.reader.open();
    s.store.load.mockRejectedValueOnce(new Error("locked"));
    s.changeOutside([]);
    await settle();
    expect(s.message()).toBe("The highlights couldn't be loaded: locked");
    expect(s.view.setHighlights).toHaveBeenCalledOnce();
  });

  it("are those in the note, also if it changes while one is being added or removed", async () => {
    const s = setup();
    await s.reader.open();
    const { add, remove } = s.store;
    const save = add.getMockImplementation()!;
    add.mockImplementationOnce(async (...args) => {
      await save(...args);
      await Promise.resolve();
      s.changeOutside([]); // deleted by a sync before add is done
      await new Promise(resolve => setTimeout(resolve, 100));
    });
    s.select(CAPTURE);
    s.button.click();
    await settle();
    expect(add).toHaveBeenCalledOnce();
    expect(s.shown()).toEqual([]);

    s.select(CAPTURE);
    s.button.click();
    await settle();
    const highlight = add.mock.calls[1]![1];
    expect(s.shown()).toEqual([highlight.id]);
    remove.mockImplementationOnce(async () => {
      s.changeOutside([]);
      await Promise.resolve();
      s.changeOutside([highlight]); // a sync brought it back
      await new Promise(resolve => setTimeout(resolve, 100));
    });
    s.tap(highlight.id);
    s.press("Delete");
    await settle();
    expect(remove).toHaveBeenCalledOnce();
    expect(s.shown()).toEqual([highlight.id]);
  });
});

it("goes to a part of the book once it is open, and says so if it can't", async () => {
  const s = setup();
  await s.reader.goToPos(0.4);
  expect(s.view.goTo).toHaveBeenLastCalledWith(0.4);
  s.view.goTo.mockRejectedValueOnce(new Error("not there"));
  await s.reader.goToPos(0.5);
  expect(s.message()).toContain("not there");
});

describe("a link to a highlight", () => {
  it("goes where it was placed, once the book is open", async () => {
    const s = setup();
    const [exact, moved, lost] = [newHighlight(CAPTURE), newHighlight(CAPTURE), newHighlight(CAPTURE)] as const;
    const at = { start: "20", end: "29" };
    s.store.load.mockResolvedValue({ highlights: [exact, moved, lost], problems: [] });
    s.view.setHighlights.mockResolvedValue([
      { id: exact.id, state: "exact" }, { id: moved.id, state: "moved", at, pos: 0.5 }, { id: lost.id, state: "unplaced" }]);
    await s.reader.goToHighlight(exact.id);
    expect(s.view.goTo).toHaveBeenLastCalledWith(CAPTURE.at);
    await s.reader.goToHighlight(moved.id);
    expect(s.view.goTo).toHaveBeenLastCalledWith(at);
    await s.reader.goToHighlight(lost.id);
    expect(s.notify).toHaveBeenLastCalledWith("This highlight couldn't be placed in the book.");
    await s.reader.goToHighlight("unknown");
    expect(s.notify).toHaveBeenLastCalledWith("This highlight isn't in the book's note any more.");
    expect(s.view.goTo).toHaveBeenCalledTimes(2);
    expect(s.message()).not.toContain("Looking");
  });

  it("waits for the search if its note isn't known yet", async () => {
    const s = setup();
    const highlight = newHighlight(CAPTURE);
    let found = () => {};
    s.store.searched.mockReturnValue(new Promise(resolve => { found = resolve; }));
    const jump = s.reader.goToHighlight(highlight.id);
    await vi.waitFor(() => expect(s.message()).toBe("Looking for the highlight…"));
    s.store.load.mockResolvedValue({ highlights: [highlight], problems: [] });
    found();
    await jump;
    expect(s.view.goTo).toHaveBeenLastCalledWith(CAPTURE.at);
    expect(s.notify).not.toHaveBeenCalled();
    expect(s.message()).toBe("");
  });

  it("says so if the search fails", async () => {
    const s = setup();
    s.store.searched.mockRejectedValue(new Error("the folder x can't be read"));
    await s.reader.goToHighlight("unknown");
    expect(s.notify).toHaveBeenCalledTimes(1);
    expect(s.message()).toBe("The highlight couldn't be looked for: the folder x can't be read");
  });

  it("tries to place it again, as its page may be readable by now", async () => {
    const s = setup();
    const lost = newHighlight(CAPTURE);
    const at = { start: "20", end: "29" };
    s.store.load.mockResolvedValue({ highlights: [lost], problems: [] });
    s.view.setHighlights.mockResolvedValueOnce([{ id: lost.id, state: "unplaced" }]);
    s.view.setHighlights.mockResolvedValue([{ id: lost.id, state: "moved", at, pos: 0.5 }]);
    await s.reader.open();
    expect(s.message()).toBe("1 highlight couldn't be placed in the book.");
    await s.reader.goToHighlight(lost.id);
    expect(s.view.goTo).toHaveBeenLastCalledWith(at);
    expect(s.message()).toBe("");
    expect(s.notify).not.toHaveBeenCalled();
  });
});

describe("full reader lifecycle", () => {
  function setupFull(options: {
    pdf?: boolean;
    readerOptions?: Partial<ReaderOptions>;
  } = {}) {
    const fakeBook = options.pdf ? { ...BOOK, pages: 10 } : BOOK;
    const store = new FakeHighlightStore();
    const places = new FakePlaceStore("Computer a1b2");
    const library = new FakeLibrary();
    const notify = vi.fn<ReaderOptions["notify"]>();
    const openLibrary = vi.fn(async () => {});
    const openNote = vi.fn(async (_book: BookRef) => {});
    const copyReport = vi.fn(async () => {});
    const openExternal = vi.fn<(url: string) => void>();
    const copyText = vi.fn(async (_text: string) => {});
    const onFullScreen = vi.fn<(active: boolean) => void>();
    let view!: FakeBookView;
    const root = document.body.appendChild(document.createElement("div"));
    const reader = new Reader({
      root,
      path: options.pdf ? "Books/test.pdf" : "Books/test.epub",
      name: "test",
      format: options.pdf ? "pdf" : "epub",
      store,
      places,
      library,
      openLibrary,
      openNote,
      copyReport,
      openExternal,
      copyText,
      onFullScreen,
      language: () => "sv",
      read: async () => DATA.slice(0),
      createView: () => container => (view = new FakeBookView(fakeBook, container)),
      notify,
      ...options.readerOptions,
    });
    const pressBtn = (label: string, scope: ParentNode = document) => {
      const btn = [...scope.querySelectorAll<HTMLElement>("button, label, [role=menuitem]")]
        .find(el => (el.getAttribute("aria-label") ?? el.textContent?.trim()) === label);
      if (!btn) throw new Error(`Button "${label}" not found`);
      btn.click();
      return btn;
    };
    return {
      root, reader, store, places, library, notify, openLibrary, openNote, copyReport,
      openExternal, copyText, onFullScreen, pressBtn,
      view: () => view,
      bookContainer: () => root.querySelector<HTMLElement>(".ver-book")!,
      topBar: () => root.querySelector<HTMLElement>(".ver-top-bar")!,
      bottomBar: () => root.querySelector<HTMLElement>(".ver-bottom-bar")!,
      selectionBar: () => root.querySelector<HTMLElement>(".ver-action-bar.is-selection")!,
      highlightBar: () => root.querySelector<HTMLElement>(".ver-action-bar.is-highlight")!,
      bannerText: () => root.querySelector(".ver-banners")?.textContent ?? "",
    };
  }

  it("reserves room via setRoom even while bars are hidden, and keeps taps independent of full screen", async () => {
    const s = setupFull();
    await s.reader.open();
    const initialRoom = roomOf(s.bookContainer());
    expect(initialRoom.top).toBeGreaterThan(0);
    expect(initialRoom.bottom).toBeGreaterThan(0);

    s.view().tap(null);
    expect(s.topBar().classList.contains("is-hidden")).toBe(true);
    expect(s.bottomBar().classList.contains("is-hidden")).toBe(true);
    expect(s.onFullScreen).not.toHaveBeenCalled();
    expect(roomOf(s.bookContainer())).toEqual(initialRoom);
    s.view().tap(null);
    s.pressBtn("Full screen", s.topBar());
    expect(s.onFullScreen).toHaveBeenLastCalledWith(true);
    s.view().tap(null);
    expect(s.topBar().classList.contains("is-hidden")).toBe(false);
    expect(s.onFullScreen).toHaveBeenCalledTimes(1);
    expect(s.topBar().querySelector('[aria-label="Exit full screen"]')).toBeTruthy();
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    expect(s.onFullScreen).toHaveBeenLastCalledWith(false);
    expect(s.bottomBar().classList.contains("is-hidden")).toBe(false);

    s.reader.toggleFullScreen();
    expect(s.onFullScreen).toHaveBeenLastCalledWith(true);
    s.reader.destroy();
    expect(s.onFullScreen).toHaveBeenLastCalledWith(false);
  });

  it("keeps bars visible on open by default while reserving room", async () => {
    const s = setupFull();
    await s.reader.open();
    const room = roomOf(s.bookContainer());
    expect(room.top).toBeGreaterThan(0);
    expect(room.bottom).toBeGreaterThan(0);
    expect(s.topBar().classList.contains("is-hidden")).toBe(false);
    expect(s.bottomBar().classList.contains("is-hidden")).toBe(false);
    expect(s.onFullScreen).not.toHaveBeenCalled();
  });

  it("handles the top bar's Library button, also when it fails, and the menu's actions", async () => {
    const s = setupFull();
    await s.reader.open();
    s.openLibrary.mockRejectedValueOnce(new Error("no room"));
    s.pressBtn("Library", s.topBar());
    await settle();
    expect(s.notify).toHaveBeenCalledWith("The library couldn't be opened: no room");

    // Fallback menu renders .menu / .menu-item when openMenu is omitted.
    s.pressBtn("More", s.topBar());
    expect(document.querySelector(".menu")).not.toBeNull();
    s.pressBtn("Have Read", document.querySelector(".menu")!);
    await settle();
    expect(s.store.all[0]?.shelf).toBe("have-read");

    s.pressBtn("More", s.topBar());
    s.pressBtn("Reading Now", document.querySelector(".menu")!);
    await settle();
    expect(s.store.all[0]?.shelf).toBe("reading-now");

    s.pressBtn("More", s.topBar());
    s.pressBtn("Favorite", document.querySelector(".menu")!);
    await settle();
    expect(s.store.all[0]).toMatchObject({ shelf: "reading-now", favorite: true });

    s.pressBtn("More", s.topBar());
    s.pressBtn("Open book note", document.querySelector(".menu")!);
    expect(s.openNote).toHaveBeenCalledWith(s.reader.book);

    s.pressBtn("More", s.topBar());
    s.pressBtn("Copy test report", document.querySelector(".menu")!);
    expect(s.copyReport).toHaveBeenCalledOnce();
  });

  it("highlights with 5 colours, remembers last colour, copies with line breaks, and translates only on tap", async () => {
    const s = setupFull();
    await s.reader.open();
    const sel = s.view().select("The boat put in at dusk.\nNobody had lit the lamp");
    expect(s.selectionBar().classList.contains("is-hidden")).toBe(false);
    expect(s.selectionBar().querySelector(".ver-highlight")?.getAttribute("aria-label")).toBe("Yellow");

    s.pressBtn("Copy", s.selectionBar());
    await settle();
    expect(s.copyText).toHaveBeenCalledWith(sel.quote);
    expect(sel.quote).toContain("\n");

    s.pressBtn("Translate", s.selectionBar());
    expect(s.openExternal).toHaveBeenCalledOnce();
    const url = s.openExternal.mock.calls[0]![0];
    expect(url).toMatch(/^https:\/\/translate\.google\.com\/\?sl=auto&tl=sv&op=translate&text=/);
    expect(decodeURIComponent(url.split("&text=")[1]!)).toBe(sel.quote);

    s.pressBtn("Green", s.selectionBar());
    await settle();
    expect(s.store.all[0]?.highlights[0]?.color).toBe("green");
    expect(s.selectionBar().querySelector(".ver-highlight")?.getAttribute("aria-label")).toBe("Green");

    // Long quote gets shortened and warns the owner.
    s.view().select("The boat put in at dusk.");
    const longQuote = "a".repeat(4500);
    Object.assign(s.view(), { capture: () => ({ ...CAPTURE, quote: longQuote }) });
    s.view().tap(null); // dismiss nothing; test direct translate via long capture
    const s2 = setupFull();
    await s2.reader.open();
    s2.view().select("He counted the steps");
    // Fire selection with >4000 char quote.
    const emit = (s2.view() as unknown as { listeners: { selection: { tell(c: Capture): void } } }).listeners.selection;
    emit.tell({ ...CAPTURE, quote: longQuote });
    s2.pressBtn("Translate", s2.selectionBar());
    expect(s2.notify).toHaveBeenCalledWith("The text was shortened for Google Translate.");
    expect(decodeURIComponent(s2.openExternal.mock.calls[0]![0].split("&text=")[1]!).length).toBe(4000);
  });

  describe("action bar mutual exclusion and selection loss", () => {
    const visibleModes = (root: HTMLElement) =>
      [...root.querySelectorAll<HTMLElement>(".ver-action-bar, .ver-mode-bar")]
        .filter(el => !el.classList.contains("is-hidden"));

    it("dismisses the selection bar when Comment closes empty after selection is lost (PDF focus loss)", async () => {
      const s = setupFull({ pdf: true });
      await s.reader.open();
      s.view().select("He counted the steps");
      s.pressBtn("Green", s.selectionBar());
      await settle();
      const id = s.store.all[0]!.highlights[0]!.id;

      // Select another phrase and open Comment; simulate PDF clearing DOM selection on textarea focus.
      s.view().select("The boat put in at dusk");
      s.pressBtn("Comment", s.selectionBar());
      s.view().clearSelection();
      await vi.advanceTimersByTimeAsync(800); // past GRACE while Comment sheet is open
      expect(document.querySelector(".ver-sheet")).not.toBeNull();

      // Close without saving (empty comment on new selection).
      s.pressBtn("Close", document.querySelector(".ver-sheet")!);
      await settle();
      expect(s.selectionBar().classList.contains("is-hidden")).toBe(true);
      expect(visibleModes(s.root)).toEqual([]);

      // Tapping an existing highlight shows only highlightBar, never stacked with selectionBar.
      s.view().tap(id);
      expect(visibleModes(s.root)).toEqual([s.highlightBar()]);
    });

    it("dismisses the selection bar on empty Comment close even if the view lost selection silently (WebKit)", async () => {
      const s = setupFull({ pdf: true });
      await s.reader.open();
      s.view().select("The boat put in at dusk");
      s.pressBtn("Comment", s.selectionBar());
      // Simulate WebKit clearing document.getSelection() without emitting selectionchange.
      vi.spyOn(s.view(), "capture").mockReturnValue(null);
      await vi.advanceTimersByTimeAsync(800);
      s.pressBtn("Close", document.querySelector(".ver-sheet")!);
      await settle();
      expect(s.selectionBar().classList.contains("is-hidden")).toBe(true);
      expect(visibleModes(s.root)).toEqual([]);
    });

    it("clears a grace-period selection bar immediately when tapping a highlight or opening Comment", async () => {
      const s = setupFull({ pdf: true });
      await s.reader.open();
      s.view().select("He counted the steps");
      s.pressBtn("Yellow", s.selectionBar());
      await settle();
      const id = s.store.all[0]!.highlights[0]!.id;

      s.view().select("The boat put in at dusk");
      s.view().clearSelection();
      await vi.advanceTimersByTimeAsync(100); // within 600ms GRACE
      expect(s.selectionBar().classList.contains("is-hidden")).toBe(false);

      s.view().tap(id);
      expect(visibleModes(s.root)).toEqual([s.highlightBar()]);

      s.pressBtn("Comment", s.highlightBar());
      await vi.advanceTimersByTimeAsync(800);
      expect(visibleModes(s.root)).toEqual([s.highlightBar()]);
      s.pressBtn("Close", document.querySelector(".ver-sheet")!);
      await settle();
      expect(visibleModes(s.root)).toEqual([s.highlightBar()]);
    });

    it("clears a stale selection bar on plain-text tap without hiding top/bottom bars", async () => {
      const s = setupFull({ pdf: true });
      await s.reader.open();
      s.view().select("He counted the steps");
      s.pressBtn("Comment", s.selectionBar());
      s.view().clearSelection();
      s.pressBtn("Close", document.querySelector(".ver-sheet")!);
      await settle();
      expect(s.selectionBar().classList.contains("is-hidden")).toBe(true);

      // With a grace-period capture, plain tap dismisses it without toggling chrome bars.
      s.view().select("The boat put in at dusk");
      s.view().clearSelection();
      await vi.advanceTimersByTimeAsync(100);
      s.view().tap(null);
      expect(s.selectionBar().classList.contains("is-hidden")).toBe(true);
      expect(s.topBar().classList.contains("is-hidden")).toBe(false);
    });

    it("dismisses active selection bar on Escape and clears view selection", async () => {
      const s = setupFull({ pdf: true });
      Object.defineProperty(s.root, "offsetWidth", { value: 800, configurable: true });
      Object.defineProperty(s.root, "offsetHeight", { value: 600, configurable: true });
      await s.reader.open();
      s.view().select("He counted the steps");
      expect(s.selectionBar().classList.contains("is-hidden")).toBe(false);
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      expect(s.selectionBar().classList.contains("is-hidden")).toBe(true);
      expect(s.view().capture()).toBeNull();
    });

    it("keeps area pick and highlight bar mutually exclusive, hides Adjust on areas, and restores search nav", async () => {
      const s = setupFull({ pdf: true });
      await s.reader.open();
      s.view().select("He counted the steps");
      s.pressBtn("Yellow", s.selectionBar());
      await settle();
      const textId = s.store.all[0]!.highlights[0]!.id;

      // Start search handoff bar (jsdom width 0 < 600 triggers narrow handoff).
      s.pressBtn("Search", s.topBar());
      const searchInput = document.querySelector<HTMLInputElement>(".ver-search-input")!;
      searchInput.value = "tide came in";
      searchInput.dispatchEvent(new Event("input", { bubbles: true }));
      await vi.advanceTimersByTimeAsync(300);
      s.pressBtn("Next match", document.querySelector(".ver-sheet")!);
      await settle();
      const searchBar = s.root.querySelector<HTMLElement>(".ver-mode-bar.is-search")!;
      expect(visibleModes(s.root)).toEqual([searchBar]);

      // Tapping a highlight hides searchNavBar behind highlightBar; dismissing restores searchNavBar.
      s.view().tap(textId);
      expect(visibleModes(s.root)).toEqual([s.highlightBar()]);
      expect(s.highlightBar().querySelector<HTMLButtonElement>('[aria-label="Adjust"]')!.hidden).toBe(false);
      s.view().tap(null);
      expect(visibleModes(s.root)).toEqual([searchBar]);

      // Starting area pick closes highlightBar and hides searchNavBar behind areaBar.
      s.view().tap(textId);
      const picking = s.reader.startAreaPick();
      const areaBar = s.root.querySelector<HTMLElement>(".ver-mode-bar.is-area")!;
      expect(visibleModes(s.root)).toEqual([areaBar]);
      s.view().drawArea("He counted the steps");
      await picking;
      await settle();
      expect(visibleModes(s.root)).toEqual([searchBar]);

      // Area highlight hides Adjust button.
      const areaId = s.store.all[0]!.highlights.find(h => h.area)!.id;
      s.view().tap(areaId);
      expect(visibleModes(s.root)).toEqual([s.highlightBar()]);
      expect(s.highlightBar().querySelector<HTMLButtonElement>('[aria-label="Adjust"]')!.hidden).toBe(true);
    });

    it("hands off search navigation over an open highlight or adjust bar and focuses Next match (F1)", async () => {
      const s = setupFull({ pdf: true });
      await s.reader.open();
      s.view().select("He counted the steps");
      s.pressBtn("Yellow", s.selectionBar());
      await settle();
      const textId = s.store.all[0]!.highlights[0]!.id;

      // Tap a highlight, then open Search and select a match on a narrow screen.
      s.view().tap(textId);
      expect(visibleModes(s.root)).toEqual([s.highlightBar()]);
      s.pressBtn("Search", s.topBar());
      const searchInput = document.querySelector<HTMLInputElement>(".ver-search-input")!;
      searchInput.value = "tide came in";
      searchInput.dispatchEvent(new Event("input", { bubbles: true }));
      await vi.advanceTimersByTimeAsync(300);
      s.pressBtn("Next match", document.querySelector(".ver-sheet")!);
      await settle();
      const searchBar = s.root.querySelector<HTMLElement>(".ver-mode-bar.is-search")!;
      expect(visibleModes(s.root)).toEqual([searchBar]);
      expect(s.highlightBar().classList.contains("is-hidden")).toBe(true);
      expect(searchBar.textContent).toContain("1 / 2");
      expect(document.activeElement?.getAttribute("aria-label")).toBe("Next match");
      expect(searchBar.contains(document.activeElement)).toBe(true);

      // Also verify search handoff while Adjust is open stops adjustment cleanly.
      s.view().tap(textId);
      s.pressBtn("Adjust", s.highlightBar());
      const adjustBar = s.root.querySelector<HTMLElement>(".ver-mode-bar.is-adjust")!;
      expect(s.view().adjusting).toBe(textId);
      expect(visibleModes(s.root)).toEqual([adjustBar]);
      s.pressBtn("Search", s.topBar());
      const searchInput2 = document.querySelector<HTMLInputElement>(".ver-search-input")!;
      searchInput2.value = "tide came in";
      searchInput2.dispatchEvent(new Event("input", { bubbles: true }));
      await vi.advanceTimersByTimeAsync(300);
      s.pressBtn("Next match", document.querySelector(".ver-sheet")!);
      await settle();
      expect(s.view().adjusting).toBeNull();
      expect(visibleModes(s.root)).toEqual([searchBar]);
      expect(adjustBar.classList.contains("is-hidden")).toBe(true);
      expect(searchBar.textContent).toContain("1 / 2");
      expect(document.activeElement?.getAttribute("aria-label")).toBe("Next match");
      expect(searchBar.contains(document.activeElement)).toBe(true);
    });

    it("stops an active Adjust before starting Highlight area and ignores stray selections (F2)", async () => {
      const s = setupFull({ pdf: true });
      await s.reader.open();
      s.view().select("He counted the steps");
      s.pressBtn("Yellow", s.selectionBar());
      await settle();
      const textId = s.store.all[0]!.highlights[0]!.id;

      s.view().tap(textId);
      s.pressBtn("Adjust", s.highlightBar());
      const adjustBar = s.root.querySelector<HTMLElement>(".ver-mode-bar.is-adjust")!;
      const areaBar = s.root.querySelector<HTMLElement>(".ver-mode-bar.is-area")!;
      expect(s.view().adjusting).toBe(textId);
      expect(visibleModes(s.root)).toEqual([adjustBar]);

      // Stray selection during Adjust must not clear the adjustment or stack selectionBar.
      s.view().select("The boat put in at dusk");
      expect(s.view().adjusting).toBe(textId);
      expect(visibleModes(s.root)).toEqual([adjustBar]);

      // Starting Highlight area from More during Adjust stops Adjust and shows only areaBar.
      const picking = s.reader.startAreaPick();
      expect(s.view().adjusting).toBeNull();
      expect(visibleModes(s.root)).toEqual([areaBar]);
      expect(adjustBar.classList.contains("is-hidden")).toBe(true);
      expect(s.highlightBar().classList.contains("is-hidden")).toBe(true);

      // Stray selection during area pick must not stack selectionBar.
      s.view().select("The boat put in at dusk");
      expect(visibleModes(s.root)).toEqual([areaBar]);

      // Cancelling area pick leaves no orphaned handles or bars.
      s.pressBtn("Cancel", areaBar);
      await picking;
      await settle();
      expect(visibleModes(s.root)).toEqual([]);
      expect(s.view().adjusting).toBeNull();
    });

    it("preserves last measured non-default room heights when mode or chrome hides the bars (F3)", async () => {
      const hasOwnResizeObserver = Object.prototype.hasOwnProperty.call(window, "ResizeObserver");
      const origResizeObserver = window.ResizeObserver;
      const observers: { callback: ResizeObserverCallback; targets: Element[] }[] = [];
      window.ResizeObserver = class {
        private entry: { callback: ResizeObserverCallback; targets: Element[] };
        constructor(callback: ResizeObserverCallback) {
          this.entry = { callback, targets: [] };
          observers.push(this.entry);
        }
        observe(target: Element) { this.entry.targets.push(target); }
        unobserve() {}
        disconnect() {}
      } as unknown as typeof ResizeObserver;
      try {
        const s = setupFull();
        let topH = 68;
        let bottomH = 104;
        Object.defineProperty(s.topBar(), "offsetHeight", { get: () => topH, configurable: true });
        Object.defineProperty(s.bottomBar(), "offsetHeight", { get: () => bottomH, configurable: true });
        await s.reader.open();

        const chromeObserver = observers.find(o => o.targets.includes(s.bottomBar()));
        expect(chromeObserver).toBeDefined();
        chromeObserver!.callback([], {} as ResizeObserver);
        expect(roomOf(s.bookContainer())).toEqual({ top: 68, bottom: 104 });

        // Mode bar hides bottomBar (offsetHeight -> 0); cached room must stay 68/104, not fall back to defaults.
        s.view().select("He counted the steps");
        bottomH = 0;
        chromeObserver!.callback([], {} as ResizeObserver);
        expect(roomOf(s.bookContainer())).toEqual({ top: 68, bottom: 104 });

        // Hiding both chrome bars keeps the cached non-default room heights.
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
        s.view().tap(null);
        topH = 0;
        bottomH = 0;
        chromeObserver!.callback([], {} as ResizeObserver);
        expect(roomOf(s.bookContainer())).toEqual({ top: 68, bottom: 104 });

        // Showing bars again with updated heights refreshes the cached room.
        topH = 72;
        bottomH = 112;
        chromeObserver!.callback([], {} as ResizeObserver);
        expect(roomOf(s.bookContainer())).toEqual({ top: 72, bottom: 112 });
      } finally {
        if (hasOwnResizeObserver) window.ResizeObserver = origResizeObserver;
        else delete (window as Partial<typeof window>).ResizeObserver;
      }
    });

    it("scopes Escape to the owning reader in a split workspace (F4)", async () => {
      const leafA = document.body.appendChild(document.createElement("div"));
      leafA.className = "workspace-leaf";
      const leafB = document.body.appendChild(document.createElement("div"));
      leafB.className = "workspace-leaf";
      const leafOther = document.body.appendChild(document.createElement("div"));
      leafOther.className = "workspace-leaf";
      const sA = setupFull();
      const sB = setupFull({ pdf: true });
      try {
        leafA.append(sA.root);
        leafB.append(sB.root);
        for (const s of [sA, sB]) {
          Object.defineProperty(s.root, "offsetWidth", { value: 600, configurable: true });
          Object.defineProperty(s.root, "offsetHeight", { value: 800, configurable: true });
          await s.reader.open();
        }

        // Reader A (registered first) keeps an active EPUB selection.
        sA.view().select("He counted the steps");
        expect(sA.selectionBar().classList.contains("is-hidden")).toBe(false);
        expect(sA.view().capture()).not.toBeNull();

        // Reader B has a highlight open.
        sB.view().select("The boat put in at dusk");
        sB.pressBtn("Yellow", sB.selectionBar());
        await settle();
        const bId = sB.store.all[0]!.highlights[0]!.id;
        sB.view().tap(bId);
        expect(sB.highlightBar().classList.contains("is-hidden")).toBe(false);

        // Case 1: Escape dispatched inside Reader B (e.g. forwarded from EPUB iframe) affects only B.
        sB.bookContainer().dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
        expect(sA.selectionBar().classList.contains("is-hidden")).toBe(false);
        expect(sA.view().capture()).not.toBeNull();
        expect(sB.highlightBar().classList.contains("is-hidden")).toBe(true);

        // Case 2: Split workspace with .mod-active on Reader B's leaf and Escape on document.
        sB.view().tap(bId);
        sB.reader.toggleFullScreen();
        expect(sB.highlightBar().classList.contains("is-hidden")).toBe(false);
        expect(sB.onFullScreen).toHaveBeenLastCalledWith(true);
        leafB.classList.add("mod-active");

        document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
        expect(sA.selectionBar().classList.contains("is-hidden")).toBe(false);
        expect(sA.view().capture()).not.toBeNull();
        expect(sB.highlightBar().classList.contains("is-hidden")).toBe(true);
        expect(sB.onFullScreen).toHaveBeenLastCalledWith(true);

        document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
        expect(sA.selectionBar().classList.contains("is-hidden")).toBe(false);
        expect(sA.view().capture()).not.toBeNull();
        expect(sB.onFullScreen).toHaveBeenLastCalledWith(false);

        // Case 3: Escape while an unrelated leaf is .mod-active is ignored by Reader A.
        leafB.classList.remove("mod-active");
        leafOther.classList.add("mod-active");
        const ev = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
        document.dispatchEvent(ev);
        expect(ev.defaultPrevented).toBe(false);
        expect(sA.selectionBar().classList.contains("is-hidden")).toBe(false);
        expect(sA.view().capture()).not.toBeNull();
      } finally {
        sA.reader.destroy();
        sB.reader.destroy();
        leafA.remove();
        leafB.remove();
        leafOther.remove();
      }
    });

    it("dismisses the selection bar after a cancelled or unclicked long press once selection is gone (F6)", async () => {
      const s = setupFull({ pdf: true });
      await s.reader.open();
      const yellowBtn = () => s.selectionBar().querySelector<HTMLButtonElement>('[aria-label="Yellow"]')!;

      // Cancelled long press after selection disappears.
      s.view().select("He counted the steps");
      s.view().clearSelection();
      await vi.advanceTimersByTimeAsync(100);
      yellowBtn().dispatchEvent(new Event("pointerdown"));
      await vi.advanceTimersByTimeAsync(1000);
      expect(s.selectionBar().classList.contains("is-hidden")).toBe(false);
      yellowBtn().dispatchEvent(new Event("pointercancel"));
      await vi.advanceTimersByTimeAsync(1000);
      expect(s.selectionBar().classList.contains("is-hidden")).toBe(true);
      expect(visibleModes(s.root)).toEqual([]);

      // Unclicked pointerup after selection disappears.
      s.view().select("The boat put in at dusk");
      s.view().clearSelection();
      await vi.advanceTimersByTimeAsync(100);
      yellowBtn().dispatchEvent(new Event("pointerdown"));
      await vi.advanceTimersByTimeAsync(1000);
      expect(s.selectionBar().classList.contains("is-hidden")).toBe(false);
      yellowBtn().dispatchEvent(new Event("pointerup"));
      await vi.advanceTimersByTimeAsync(1000);
      expect(s.selectionBar().classList.contains("is-hidden")).toBe(true);
      expect(visibleModes(s.root)).toEqual([]);

      // Cancelled long press while selection is still active keeps selectionBar visible.
      s.view().select("He counted the steps");
      yellowBtn().dispatchEvent(new Event("pointerdown"));
      await vi.advanceTimersByTimeAsync(1000);
      yellowBtn().dispatchEvent(new Event("pointercancel"));
      await vi.advanceTimersByTimeAsync(1000);
      expect(s.selectionBar().classList.contains("is-hidden")).toBe(false);
    });
  });

  describe("a comment", () => {
    const sheet = () => document.querySelector<HTMLElement>(".ver-sheet");
    const input = () => document.querySelector<HTMLTextAreaElement>(".ver-comment-input")!;
    const error = () => document.querySelector(".ver-comment-error")!.textContent!;
    /** The comment from elsewhere, if it is shown. */
    const theirs = () => [...document.querySelectorAll<HTMLElement>(".ver-comment-theirs")].find(e => !e.hidden)?.textContent;
    /** The buttons under the text, as far as they are shown. */
    const offered = () => [...document.querySelectorAll<HTMLElement>(".ver-comment-actions button")].filter(b => !b.hidden).map(b => b.textContent);
    const hide = () => {
      const state = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
      document.dispatchEvent(new Event("visibilitychange"));
      window.dispatchEvent(new Event("pagehide"));
      state.mockRestore();
    };

    /** With the sheet open: on a selection, or on a highlight that has a comment. */
    async function write(on: "a selection" | "a highlight", options: Partial<ReaderOptions> = {}) {
      const s = setupFull({ readerOptions: options });
      const { store } = s;
      await s.reader.open();
      s.view().select("He counted the steps");
      if (on === "a highlight") {
        s.pressBtn("Green", s.selectionBar());
        await settle();
        store.all[0]!.highlights[0]!.comment = "Before";
        store.changed(HASH);
        await settle();
        s.view().tap(store.all[0]!.highlights[0]!.id);
      }
      const add = vi.spyOn(store, "add");
      const update = vi.spyOn(store, "update");
      const load = vi.spyOn(store, "load");
      s.pressBtn("Comment", on === "a highlight" ? s.highlightBar() : s.selectionBar());
      return {
        ...s, add, update, load,
        stored: () => store.all.flatMap(note => note.highlights),
        comments: () => store.all.flatMap(note => note.highlights.map(({ comment }) => comment)),
        /** As if by another device or by hand. */
        elsewhere: async (comment: string) => {
          store.all[0]!.highlights[0]!.comment = comment;
          store.changed(HASH);
          await settle();
        },
        press: async (label: string) => {
          s.pressBtn(label, sheet()!);
          await settle();
        },
        /** The next write happens, but is reported as failed, and after an add the note can't be read to find out. */
        loseAnswer: () => {
          const realAdd = FakeHighlightStore.prototype.add.bind(store);
          const realUpdate = FakeHighlightStore.prototype.update.bind(store);
          add.mockImplementationOnce(async (...args) => { await realAdd(...args); load.mockRejectedValueOnce(new Error("busy")); throw new Error("answer lost"); });
          update.mockImplementationOnce(async (...args) => { await realUpdate(...args); throw new Error("answer lost"); });
        },
      };
    }

    it("on a selection gets the focus at once, and adds the highlight only when it is saved", async () => {
      const s = await write("a selection");
      expect(document.activeElement).toBe(input());
      expect(offered()).toEqual(["Save"]);
      await settle();
      expect(s.stored()).toEqual([]);
      input().value = "Mine";
      await s.press("Close");
      expect(sheet()).toBeNull();
      expect(s.stored()).toMatchObject([{ quote: "He counted the steps", comment: "Mine", color: "yellow" }]);
      expect(s.selectionBar().classList.contains("is-hidden")).toBe(true);
    });

    it("on a selection has the colour used last", async () => {
      const s = await write("a highlight"); // green
      await s.press("Close");
      s.view().select("The boat put in at dusk");
      s.pressBtn("Comment", s.selectionBar());
      input().value = "Mine";
      await s.press("Close");
      expect(s.stored()[1]).toMatchObject({ comment: "Mine", color: "green" });
    });

    it("left empty on a selection adds nothing, unless Save is pressed", async () => {
      const s = await write("a selection");
      await s.press("Close");
      expect(sheet()).toBeNull();
      expect(s.stored()).toEqual([]);
      s.pressBtn("Comment", s.selectionBar());
      await s.press("Save");
      expect(s.comments()).toEqual([""]);
    });

    it.each<[string, () => void]>([
      ["Close", () => document.querySelector<HTMLElement>(".ver-sheet [aria-label=Close]")!.click()],
      ["Escape", () => input().dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }))],
      ["Ctrl+Enter", () => input().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true, cancelable: true }))],
      ["Cmd+Enter", () => input().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", metaKey: true, bubbles: true, cancelable: true }))],
    ])("is saved by %s, and written only if it has changed", async (_name, leave) => {
      const s = await write("a highlight");
      leave();
      await settle();
      expect(sheet()).toBeNull();
      expect(s.update).not.toHaveBeenCalled();
      s.pressBtn("Comment", s.highlightBar());
      expect(input().value).toBe("Before");
      input().value = "After";
      leave();
      await settle();
      expect(sheet()).toBeNull();
      expect(s.comments()).toEqual(["After"]);
      expect(s.update).toHaveBeenCalledOnce();
    });

    it("that is changed while it is being saved is saved again before the sheet closes", async () => {
      const s = await write("a highlight");
      let release!: () => void;
      s.update.mockImplementationOnce(async (...args) => {
        await new Promise<void>(resolve => { release = resolve; });
        return FakeHighlightStore.prototype.update.apply(s.store, args);
      });
      input().value = "First";
      s.pressBtn("Close", sheet()!);
      await vi.waitFor(() => expect(s.update).toHaveBeenCalledOnce());
      input().value = "First and more";
      hide(); // comes after the one under way, not into it
      await settle();
      expect(s.update).toHaveBeenCalledOnce();
      release();
      await settle();
      expect(sheet()).toBeNull();
      expect(s.comments()).toEqual(["First and more"]);
      expect(s.update).toHaveBeenCalledTimes(2);
    });

    it.each(["a selection", "a highlight"] as const)("on %s stays on screen if saving fails, and can be saved again", async on => {
      const s = await write(on);
      input().value = "Mine";
      (on === "a selection" ? s.add : s.update).mockRejectedValueOnce(new Error("read-only"));
      await s.press("Close");
      expect(sheet()).not.toBeNull();
      expect(input().value).toBe("Mine");
      expect(document.activeElement).toBe(input());
      expect(error()).toContain("read-only");
      expect(offered()).toEqual(["Copy text", "Close without saving", "Save"]);
      await s.press("Copy text");
      expect(s.copyText).toHaveBeenCalledWith("Mine");
      await s.press("Close");
      expect(sheet()).toBeNull();
      expect(s.comments()).toEqual(["Mine"]);
    });

    it("that can't be saved is given up only by Close without saving", async () => {
      const s = await write("a highlight");
      input().value = "Mine";
      s.update.mockRejectedValue(new Error("read-only"));
      await s.press("Save");
      await s.press("Close");
      expect(sheet()).not.toBeNull();
      const { calls } = s.update.mock;
      const before = calls.length;
      await s.press("Close without saving");
      expect(sheet()).toBeNull();
      hide();
      s.reader.destroy();
      await settle();
      expect(calls).toHaveLength(before);
      expect(s.notify).not.toHaveBeenCalled();
      expect(s.comments()).toEqual(["Before"]);
    });

    it("on a selection is saved if the note has it, although adding it was reported as failed (F54)", async () => {
      const s = await write("a selection");
      s.add.mockImplementationOnce(async (...args) => {
        await FakeHighlightStore.prototype.add.apply(s.store, args);
        throw new Error("answer lost");
      });
      input().value = "Mine";
      await s.press("Save");
      expect(sheet()).toBeNull();
      expect(s.comments()).toEqual(["Mine"]);
      expect(s.notify).not.toHaveBeenCalled();
    });

    it.each(["a selection", "a highlight"] as const)("on %s that was written although it was reported as failed isn't written twice", async on => {
      const s = await write(on);
      s.loseAnswer();
      input().value = "Mine";
      await s.press("Save");
      expect(error()).toContain("answer lost");
      const writes = s.add.mock.calls.length + s.update.mock.calls.length;
      await s.press("Save");
      expect(sheet()).toBeNull();
      expect(s.comments()).toEqual(["Mine"]);
      expect(s.add.mock.calls.length + s.update.mock.calls.length).toBe(writes);
    });

    it.each(["a selection", "a highlight"] as const)("on %s can be changed, or put back, after such a failure", async on => {
      const s = await write(on);
      const original = input().value;
      for (const text of ["Another", original]) {
        s.loseAnswer();
        input().value = "Mine";
        await s.press("Close");
        expect(s.comments()).toEqual(["Mine"]);
        input().value = text;
        hide();
        await settle();
        expect(error()).toBe("");
        expect(offered()).toEqual(["Save"]);
        expect(s.comments()).toEqual([text]);
      }
      expect(s.stored()).toHaveLength(1);
      await s.press("Close");
      expect(sheet()).toBeNull();
    });

    it.each(["a selection", "a highlight"] as const)("on %s that was given up isn't written later, by whichever way the sheet is opened (F42, F43)", async on => {
      const s = await write(on);
      const before = s.comments();
      const failing = on === "a selection" ? s.add : s.update;
      failing.mockRejectedValueOnce(new Error("read-only"));
      input().value = "Mine";
      await s.press("Save");
      await s.press("Close without saving");
      const open = () => s.pressBtn("Comment", on === "a selection" ? s.selectionBar() : s.highlightBar());
      open();
      expect(input().value).toBe(before[0] ?? "");
      hide();
      await s.press("Close");
      expect(sheet()).toBeNull();
      expect(s.comments()).toEqual(before);
      open();
      s.reader.destroy();
      await settle();
      expect(s.comments()).toEqual(before);
      expect(failing).toHaveBeenCalledOnce();
      // Nor after a restart, with the same vault and the same storage of the device.
      const again = setupFull({ readerOptions: { store: s.store } });
      await again.reader.open();
      again.view().select("He counted the steps");
      again.pressBtn("Comment", again.selectionBar());
      expect(input().value).toBe("");
      again.pressBtn("Close", sheet()!);
      await settle();
      expect(s.comments()).toEqual(before);
    });

    it("isn't added again as a second highlight after such a failure was given up", async () => {
      const s = await write("a selection");
      s.loseAnswer();
      input().value = "Mine";
      await s.press("Close");
      await s.press("Close without saving");
      s.pressBtn("Blue", s.highlightBar());
      await settle();
      expect(s.stored()).toMatchObject([{ comment: "Mine", color: "blue" }]);
    });

    /** A selection whose comment is in the note, though saving it was reported as failed and then given up. */
    async function writtenAndGivenUp(reloads: boolean) {
      const s = await write("a selection");
      s.loseAnswer();
      input().value = "Mine";
      await s.press("Save");
      if (!reloads) s.load.mockRejectedValueOnce(new Error("busy"));
      await s.press("Close without saving");
      expect(s.comments()).toEqual(["Mine"]);
      const writes = () => s.add.mock.calls.length + s.update.mock.calls.length;
      return { ...s, writes, open: () => s.pressBtn("Comment", reloads ? s.highlightBar() : s.selectionBar()) };
    }

    it("that was written although it was given up is shown when the sheet is opened again (F44)", async () => {
      const s = await writtenAndGivenUp(true);
      expect(s.selectionBar().classList.contains("is-hidden")).toBe(true);
      s.open();
      expect(input().value).toBe("Mine");
      await s.press("Close");
      expect(sheet()).toBeNull();
      expect(s.comments()).toEqual(["Mine"]);
      expect(s.writes()).toBe(1);
    });

    it("isn't emptied by an untouched sheet that couldn't know of it (F44)", async () => {
      const s = await writtenAndGivenUp(false);
      s.open();
      expect(input().value).toBe("");
      hide();
      await settle();
      await s.press("Save"); // which would add the highlight without a comment
      expect(theirs()).toBe("Mine");
      await s.press("Save");
      expect(s.comments()).toEqual(["Mine"]);
      await s.press("Close");
      expect(sheet()).toBeNull();
      s.open();
      s.reader.destroy();
      await settle();
      expect(s.comments()).toEqual(["Mine"]);
      expect(s.writes()).toBe(1);
      expect(s.notify.mock.calls).toEqual([["The highlights couldn't be loaded: busy"]]);
    });

    it("given up while a retry is loading the note isn't written after all (F45)", async () => {
      const s = await write("a highlight");
      s.update.mockRejectedValueOnce(new Error("read-only"));
      input().value = "Mine";
      await s.press("Save");
      const loaded = await s.store.load({ sha256: HASH } as BookRef);
      let release!: () => void;
      s.load.mockImplementationOnce(() => new Promise(resolve => { release = () => resolve(loaded); }));
      await s.press("Save");
      hide(); // one more that waits
      await s.press("Close without saving");
      expect(sheet()).toBeNull();
      release();
      await settle();
      expect(s.comments()).toEqual(["Before"]);
      expect(s.update).toHaveBeenCalledOnce();
    });

    it("can be given up while the note is slow to load, but not once it is being written", async () => {
      const s = await write("a highlight");
      const leave = () => [...sheet()!.querySelectorAll("button")].find(b => b.textContent === "Close without saving")!;
      const loaded = await s.store.load({ sha256: HASH } as BookRef);
      let release!: () => void;
      s.load.mockImplementationOnce(() => new Promise(resolve => { release = () => resolve(loaded); }));
      let refuse!: () => void;
      s.update.mockImplementationOnce(() => new Promise((_, reject) => { refuse = () => reject(new Error("read-only")); }));
      input().value = "Mine";
      s.pressBtn("Close", sheet()!);
      expect(leave().hidden).toBe(true);
      await settle();
      expect(error()).toBe("Saving…");
      expect([leave().hidden, leave().disabled]).toEqual([false, false]);
      release();
      await settle();
      expect(s.update).toHaveBeenCalledOnce();
      expect(leave().disabled).toBe(true);
      leave().click();
      expect(sheet()).not.toBeNull();
      refuse();
      await settle();
      expect(error()).toContain("read-only");
      expect(leave().disabled).toBe(false);
      await s.press("Close without saving");
      expect(s.comments()).toEqual(["Before"]);
    });

    const swipe = () => {
      const touch = (type: string, y: number) => sheet()!.querySelector(".ver-sheet-header")!.dispatchEvent(
        Object.assign(new Event(type, { bubbles: true, cancelable: true }), { touches: type === "touchend" ? [] : [{ clientX: 0, clientY: y }] }));
      touch("touchstart", 0);
      touch("touchmove", 200);
      touch("touchend", 200);
    };
    const ways = ["Save", "Close", "Escape", "swipe", "hidden", "teardown", "Close without saving"];
    const states = ["untouched", "edited", "loading", "writing", "failed", "still failing", "written but reported as failed"];
    it.each((["a selection", "a highlight"] as const).flatMap(on => states.flatMap(state => ways.map(way => [on, state, way] as const))))(
      "on %s, %s, loses nothing and writes nothing unwanted by %s", async (on, state, way) => {
        // The selection's highlight is in the note already in the first state, which the sheet doesn't know.
        const reopened = on === "a selection" && state === "untouched" ? await writtenAndGivenUp(false) : null;
        reopened?.open();
        const s = reopened ?? await write(on);
        const before = s.comments();
        const text = state === "untouched" ? input().value : "Mine, new";
        input().value = text;
        const written = on === "a selection" ? s.add : s.update;
        const answers: (() => void)[] = [];
        const pause = () => new Promise<void>(resolve => { answers.push(resolve); });
        if (state === "loading") {
          const load = FakeHighlightStore.prototype.load.bind(s.store);
          s.load.mockImplementationOnce(async book => { await pause(); return load(book); });
        } else if (state === "writing") {
          const real = FakeHighlightStore.prototype[on === "a selection" ? "add" : "update"].bind(s.store) as (...args: unknown[]) => Promise<void>;
          written.mockImplementationOnce(async (...args: unknown[]) => { await pause(); await real(...args); });
        } else if (state === "failed") written.mockRejectedValueOnce(new Error("read-only"));
        else if (state === "still failing") written.mockRejectedValue(new Error("read-only"));
        else if (state === "written but reported as failed") s.loseAnswer();
        if (state !== "untouched" && state !== "edited") await s.press("Save");

        const leave = [...sheet()!.querySelectorAll("button")].find(b => b.textContent === "Close without saving")!;
        const gaveUp = way === "Close without saving" && !leave.hidden && !leave.disabled;
        // Only what failed or is slow can be given up, and not what is being written.
        if (way === "Close without saving") expect(gaveUp).toBe(!["untouched", "edited", "writing"].includes(state));
        const atThatTime = s.comments();
        if (way === "Escape") input().dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
        else if (way === "swipe") swipe();
        else if (way === "hidden") hide();
        else if (way === "teardown") s.reader.destroy();
        else if (way !== "Close without saving" || gaveUp) s.pressBtn(way, sheet()!);
        await settle();
        for (const answer of answers) answer();
        await settle();

        expect(s.stored().length).toBeLessThanOrEqual(1);
        if (state === "untouched") expect(s.comments()).toEqual(before);
        else if (gaveUp) {
          expect(sheet()).toBeNull();
          expect(s.comments()).toEqual(atThatTime);
          expect(s.notify).not.toHaveBeenCalled();
        } else if (state === "still failing" || way === "Close without saving" && state === "edited") {
          expect(s.comments()).toEqual(before);
          if (way === "teardown") expect(s.notify.mock.calls).toEqual([["The comment couldn't be saved: read-only", text]]);
          else expect(input().value).toBe(text);
        } else {
          expect(s.comments()).toEqual([text]);
          expect(s.notify).not.toHaveBeenCalled();
        }
      });

    it("changed elsewhere is overwritten only by Replace with mine, and only the one that was on screen (F46)", async () => {
      const s = await write("a highlight");
      await s.elsewhere("Theirs");
      input().value = "Mine";
      for (const way of ["Save", "Save", "Close"]) await s.press(way);
      input().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true, cancelable: true }));
      hide();
      await settle();
      expect(input().value).toBe("Mine");
      expect(error()).toContain("changed in the note meanwhile");
      expect(theirs()).toBe("Theirs");
      expect(offered()).toEqual(["Copy text", "Close without saving", "Replace with mine", "Save"]);
      await s.elsewhere("Theirs again");
      await s.press("Replace with mine");
      expect(s.comments()).toEqual(["Theirs again"]);
      expect(theirs()).toBe("Theirs again");
      await s.press("Replace with mine");
      expect(sheet()).toBeNull();
      expect(s.comments()).toEqual(["Mine"]);
    });

    it("changed elsewhere isn't overwritten by a Save that waited behind the one that found out (F46)", async () => {
      const s = await write("a highlight");
      await s.elsewhere("Theirs");
      input().value = "Mine";
      const loaded = await s.store.load({ sha256: HASH } as BookRef);
      let release!: () => void;
      s.load.mockImplementationOnce(() => new Promise(resolve => { release = () => resolve(loaded); }));
      hide();
      s.pressBtn("Save", sheet()!);
      await settle();
      release();
      await settle();
      expect(s.comments()).toEqual(["Theirs"]);
      expect(theirs()).toBe("Theirs");
    });

    it("is replaced only if the note still has the one on screen, not the one from before either (F46)", async () => {
      const s = await write("a highlight");
      await s.elsewhere("Theirs");
      input().value = "Mine";
      await s.press("Save");
      expect(theirs()).toBe("Theirs");
      await s.elsewhere("Before");
      await s.press("Replace with mine");
      expect(s.comments()).toEqual(["Before"]);
      expect(theirs()).toBe("Before");
      await s.press("Replace with mine");
      expect(sheet()).toBeNull();
      expect(s.comments()).toEqual(["Mine"]);
    });

    it("isn't replaced if the note has an earlier try of this sheet instead of the one on screen (F46)", async () => {
      const s = await write("a highlight");
      s.update.mockRejectedValueOnce(new Error("busy"));
      input().value = "First try";
      await s.press("Save");
      await s.elsewhere("Theirs");
      input().value = "Mine";
      await s.press("Save");
      expect(theirs()).toBe("Theirs");
      await s.elsewhere("First try");
      await s.press("Replace with mine");
      expect(s.comments()).toEqual(["First try"]);
      expect(theirs()).toBe("First try");
    });

    it("is replaced also by the text that the sheet was opened with (F46)", async () => {
      const s = await write("a highlight");
      await s.elsewhere("Theirs");
      input().value = "Mine";
      await s.press("Save");
      input().value = "Before";
      await s.press("Replace with mine");
      expect(sheet()).toBeNull();
      expect(s.comments()).toEqual(["Before"]);
    });

    it("needs no replacing if the note has the text in the box by now, and takes what is typed meanwhile (F46)", async () => {
      const s = await write("a highlight");
      await s.elsewhere("Theirs");
      input().value = "Mine";
      await s.press("Save");
      await s.elsewhere("Mine");
      await s.press("Replace with mine");
      expect(sheet()).toBeNull();
      expect(s.update).not.toHaveBeenCalled();

      s.pressBtn("Comment", s.highlightBar());
      await s.elsewhere("Theirs again");
      input().value = "Mine two";
      await s.press("Save");
      s.pressBtn("Replace with mine", sheet()!);
      input().value = "Mine two, longer";
      await settle();
      expect(sheet()).toBeNull();
      expect(s.comments()).toEqual(["Mine two, longer"]);
    });

    it("written by this sheet and then set back elsewhere counts as changed", async () => {
      const s = await write("a highlight");
      input().value = "Mine";
      hide();
      await settle();
      await s.elsewhere("Before");
      input().value = "Mine, longer";
      await s.press("Save");
      expect(s.comments()).toEqual(["Before"]);
      await s.elsewhere("");
      await s.press("Close");
      expect(theirs()).toBe("(no comment)");
    });

    it("given up after an earlier save leaves the highlight's bar open, unless something else is selected (F47)", async () => {
      for (const busy of [false, true]) {
        const s = await write("a selection");
        input().value = "First";
        hide();
        await settle();
        s.update.mockRejectedValueOnce(new Error("read-only"));
        input().value = "Second";
        await s.press("Save");
        s.pressBtn("Close without saving", sheet()!);
        if (busy) s.view().select("The boat put in at dusk");
        await settle();
        expect(s.comments()).toEqual(["First"]);
        expect(s.highlightBar().classList.contains("is-hidden")).toBe(busy);
        expect(s.selectionBar().classList.contains("is-hidden")).toBe(!busy);
        s.reader.destroy();
      }
    });

    it("leaves alone what else was changed elsewhere, and a comment that the owner didn't touch", async () => {
      const s = await write("a highlight");
      s.store.all[0]!.highlights[0]!.color = "red";
      input().value = "Mine";
      await s.press("Close");
      expect(s.stored()).toMatchObject([{ comment: "Mine", color: "red" }]);
      s.pressBtn("Comment", s.highlightBar());
      await s.elsewhere("Theirs");
      await s.press("Close");
      expect(sheet()).toBeNull();
      expect(s.comments()).toEqual(["Theirs"]);
    });

    it("isn't added again if its highlight was deleted elsewhere, or may be in what can't be read", async () => {
      const s = await write("a highlight");
      s.load.mockResolvedValueOnce({ highlights: [], problems: ["line 7 is damaged"] });
      input().value = "Mine";
      await s.press("Save");
      expect(error()).toContain("line 7 is damaged");
      s.store.all[0]!.highlights.length = 0;
      await s.press("Save");
      expect(error()).toContain("isn't in the note any more");
      expect(input().value).toBe("Mine");
      expect(s.stored()).toEqual([]);
      expect(s.add).not.toHaveBeenCalled();
    });

    it.each(["a selection", "a highlight"] as const)("on %s is saved when the app goes to the background, and stays open", async on => {
      const s = await write(on);
      hide(); // nothing written yet
      await settle();
      expect(s.stored()).toHaveLength(on === "a highlight" ? 1 : 0);
      input().value = "Mine";
      hide();
      await settle();
      expect(sheet()).not.toBeNull();
      expect(document.activeElement).toBe(input());
      expect(s.comments()).toEqual(["Mine"]);
      expect(s.add.mock.calls.length + s.update.mock.calls.length).toBe(1);
      input().value = "Mine, longer";
      await s.press("Close");
      expect(sheet()).toBeNull();
      expect(s.comments()).toEqual(["Mine, longer"]);
      expect(s.selectionBar().classList.contains("is-hidden")).toBe(true);
    });

    it("shows that it couldn't be saved when the app went to the background", async () => {
      const s = await write("a highlight");
      s.update.mockRejectedValue(new Error("read-only"));
      input().value = "Mine";
      hide();
      await settle();
      expect(error()).toContain("read-only");
      expect(offered()).toContain("Close without saving");
    });

    it.each(["a selection", "a highlight"] as const)("on %s is saved once when the reader is closed", async on => {
      const s = await write(on);
      input().value = "Mine";
      s.reader.destroy();
      expect(sheet()).toBeNull();
      await settle();
      expect(s.comments()).toEqual(["Mine"]);
      expect(s.add.mock.calls.length + s.update.mock.calls.length).toBe(1);
      expect(s.notify).not.toHaveBeenCalled();
    });

    it("is handed to the owner if it can't be saved when the reader is closed", async () => {
      const s = await write("a selection");
      input().value = "Mine";
      s.add.mockRejectedValue(new Error("read-only"));
      s.reader.destroy();
      await settle();
      expect(s.add).toHaveBeenCalledOnce();
      expect(s.notify.mock.calls).toEqual([["The comment couldn't be saved: read-only", "Mine"]]);
    });

    it("is saved after a save that fails while the reader is closed", async () => {
      const s = await write("a highlight");
      let refuse!: (error: Error) => void;
      s.update.mockImplementationOnce(() => new Promise((_, reject) => { refuse = reject; }));
      input().value = "Mine";
      s.pressBtn("Close", sheet()!);
      await vi.waitFor(() => expect(s.update).toHaveBeenCalledOnce());
      s.reader.destroy();
      refuse(new Error("busy"));
      await settle();
      expect(s.comments()).toEqual(["Mine"]);
      expect(s.notify).not.toHaveBeenCalled();
    });

    it("is never in the device's storage, whatever fails", async () => {
      const kept = vi.spyOn(Storage.prototype, "setItem");
      const s = await write("a selection");
      input().value = "Secret words";
      s.add.mockRejectedValue(new Error("read-only"));
      s.update.mockRejectedValue(new Error("read-only"));
      await s.press("Save");
      hide();
      await settle();
      await s.press("Close without saving");
      s.pressBtn("Comment", s.selectionBar());
      expect(input().value).toBe("");
      input().value = "Secret words";
      s.reader.destroy();
      await settle();
      expect(JSON.stringify(kept.mock.calls)).not.toContain("Secret");
      expect(JSON.stringify({ ...localStorage })).not.toMatch(/Secret|draft/);
      kept.mockRestore();
    });
  });

  it("shortens a long text for translation without cutting a character in two (F10)", async () => {
    const s = setupFull();
    await s.reader.open();
    s.view().select("He counted the steps");
    const { selection } = (s.view() as unknown as { listeners: { selection: { tell(c: Capture): void } } }).listeners;
    selection.tell({ ...CAPTURE, quote: "a".repeat(3999) + "😀 and more" });
    s.pressBtn("Translate", s.selectionBar());
    expect(new URL(s.openExternal.mock.calls[0]![0]).searchParams.get("text")).toBe("a".repeat(3999));
  });

  it("has failures of the storage and the library in the test report, without any names (F11)", async () => {
    const broken = { getItem() { throw new Error("secret"); }, setItem() { throw new Error("secret"); } } as unknown as Storage;
    const s = setupFull({ readerOptions: { settings: new Settings(broken, null, () => {}), openLibrary: async () => { throw new Error("secret"); } } });
    await s.reader.open();
    s.view().select("He counted the steps");
    s.pressBtn("Green", s.selectionBar());
    s.pressBtn("Library", s.topBar());
    await settle();
    const errors = lastErrors().join("\n");
    for (const where of ["reader settings couldn't be read", "reader settings couldn't be saved", "the library can't be opened"]) expect(errors).toContain(where);
    expect(errors).not.toContain("secret");
  });

  it("shows the moved page range separately and omits the stale page of an unplaced quote", async () => {
    const s = setupFull();
    const { openPanelSheet } = await import("../src/shell/panel");
    const saved = { start: "page=2&char=0", end: "page=2&char=6" };
    const moved = newHighlight({ ...CAPTURE, at: saved, chapter: "Intro" });
    const lost = newHighlight({ ...CAPTURE, at: saved, chapter: null });
    const at = { start: "page=4&char=1", end: "page=5&char=10" };
    const panel = openPanelSheet(s.root, {
      title: "", initialTab: "highlights", toc: [], currentChapter: () => null,
      getHighlights: () => ({ highlights: [lost, moved], problems: [], placements: new Map([
        [moved.id, { id: moved.id, state: "moved", at, pos: 0.4 }],
        [lost.id, { id: lost.id, state: "unplaced" }],
      ]) }),
      onGoToToc() {}, onGoToHighlight() {}, onClearMark() {}, coversText: () => false, onSelectHit() {},
      async *search() {},
    });
    expect([...document.querySelectorAll(".ver-highlight-meta")].map(e => e.textContent)).toEqual(["Pages 4–5 · Intro"]);
    expect(document.querySelector(".ver-highlight-quote")?.textContent).toBe(moved.quote);
    panel.sheet.destroy();
  });

  it("shows what is around a search result as the view gives it, without guessing whether it goes on", async () => {
    const s = setupFull();
    const { openPanelSheet } = await import("../src/shell/panel");
    const [whole, cut] = ["a passage of thirty-five characters", "\u2026short"];
    openPanelSheet(s.root, {
      title: "", initialTab: "search", toc: [], currentChapter: () => null,
      getHighlights: () => ({ highlights: [], placements: new Map(), problems: [] }),
      onGoToToc() {}, onGoToHighlight() {}, onClearMark() {}, coversText: () => false, onSelectHit() {},
      async *search() {
        yield { at: { start: "", end: "" }, pos: 0, chapter: null, before: whole + " ", match: "one", after: " " + whole };
        yield { at: { start: "", end: "" }, pos: 0, chapter: null, before: cut + " ", match: "two", after: "." };
      },
    });
    const input = document.querySelector<HTMLInputElement>(".ver-search-input")!;
    input.value = "x";
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await settle();
    expect([...document.querySelectorAll(".ver-search-snippet")].map(e => e.textContent)).toEqual([`${whole} one ${whole}`, `${cut} two.`]);
  });

  it("neither copies nor goes through all search results for each new one (F25)", async () => {
    const s = setupFull();
    const lists = new Set<unknown>();
    const { openPanelSheet } = await import("../src/shell/panel");
    await s.reader.open();
    let hit!: SearchHit;
    for await (const found of s.view().search("the", new AbortController().signal)) hit = found;
    const toggled = vi.spyOn(DOMTokenList.prototype, "toggle");
    let updates = 0;
    const panel = openPanelSheet(s.root, {
      title: "", initialTab: "search", toc: [], currentChapter: () => null,
      getHighlights: () => ({ highlights: [], placements: new Map(), problems: [] }),
      onGoToToc() {}, onGoToHighlight() {}, onClearMark() {}, coversText: () => false,
      async *search() {
        for (let i = 0; i < 500; i++) {
          if (i === 1) { // as on a phone, where the panel closes and the reader goes on with the list
            panel.sheet.element.parentElement!.classList.add("is-narrow");
            document.querySelector<HTMLElement>(".ver-search-hit")!.click();
          }
          yield hit;
        }
      },
      onSelectHit: hits => { lists.add(hits); },
      onSearchUpdate: hits => { updates++; lists.add(hits); },
    });
    const input = document.querySelector<HTMLInputElement>(".ver-search-input")!;
    input.value = "the";
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await settle();
    expect(updates).toBe(500); // 499 more, and the end
    expect(lists.size).toBe(1);
    expect(toggled.mock.calls.filter(([name]) => name === "is-active")).toEqual([]);
    toggled.mockRestore();
  });

  it("tap-highlight bar recolours, edits comment, adjusts (Done/Cancel), and deletes with Undo", async () => {
    const s = setupFull();
    await s.reader.open();
    s.view().select("He counted the steps");
    s.pressBtn("Blue", s.selectionBar());
    await settle();
    const id = s.reader.highlights[0]!.id;

    s.view().tap(id);
    expect(s.highlightBar().classList.contains("is-hidden")).toBe(false);
    s.pressBtn("Purple", s.highlightBar());
    await settle();
    expect(s.reader.highlights[0]!.color).toBe("purple");

    // Adjust Cancel keeps original quote.
    s.pressBtn("Adjust", s.highlightBar());
    expect(s.view().adjusting).toBe(id);
    s.view().drop("The numbers never agreed.");
    s.pressBtn("Cancel", s.root.querySelector(".ver-mode-bar.is-adjust")!);
    expect(s.view().adjusting).toBeNull();
    expect(s.reader.highlights[0]!.quote).toBe("He counted the steps");

    // Adjust Done updates the highlight.
    s.pressBtn("Adjust", s.highlightBar());
    s.view().drop("The numbers never agreed.");
    s.pressBtn("Done", s.root.querySelector(".ver-mode-bar.is-adjust")!);
    await settle();
    expect(s.reader.highlights[0]!.quote).toBe("The numbers never agreed.");

    // Delete + Undo restores the highlight.
    s.view().tap(id);
    s.pressBtn("Delete", s.highlightBar());
    await settle();
    expect(s.reader.highlights).toHaveLength(0);
    expect(s.bannerText()).toContain("Undo");
    s.pressBtn("Undo", s.root.querySelector(".ver-banners")!);
    await settle();
    expect(s.reader.highlights).toHaveLength(1);
    expect(s.reader.highlights[0]!.id).toBe(id);
  });

  it("supports PDF area highlight via pickArea with cancel and save", async () => {
    const s = setupFull({ pdf: true });
    await s.reader.open();
    s.pressBtn("More", s.topBar());
    s.pressBtn("Highlight area", document.querySelector(".menu")!);
    expect(s.root.querySelector(".ver-mode-bar.is-area")?.classList.contains("is-hidden")).toBe(false);
    s.pressBtn("Cancel", s.root.querySelector(".ver-mode-bar.is-area")!);
    await settle();
    expect(s.reader.highlights).toHaveLength(0);

    s.pressBtn("More", s.topBar());
    s.pressBtn("Highlight area", document.querySelector(".menu")!);
    s.view().drawArea("He counted the steps");
    await settle();
    expect(s.reader.highlights).toHaveLength(1);
    expect(s.reader.highlights[0]!.area).toBe(true);
    expect(s.reader.highlights[0]!.quote).toMatch(/^Area on page \d+$/);
  });

  it("opens Panel with Contents, Highlights (sorted + unplaced with reason) and streaming Search", async () => {
    const s = setupFull();
    await s.reader.open();
    const unplaced = { ...newHighlight({ ...CAPTURE, quote: "Missing sentence everywhere" }), at: null, pos: null };
    const later = newHighlight(s.view().content.capture(...s.view().content.find("When the boat left")));
    const earlier = newHighlight(s.view().content.capture(...s.view().content.find("The boat put in at dusk.")));
    await s.store.addMany(s.reader.book!, [later, unplaced, earlier]);
    await settle();

    // Contents tab marks current chapter.
    s.pressBtn("Contents", s.topBar());
    expect(document.querySelector(".ver-toc-item.is-current")?.textContent).toBe("Arrival");
    s.pressBtn("The Keeper", document.querySelector(".ver-sheet")!);
    await settle();
    expect(s.view().place()?.chapter).toBe("The Keeper");
    expect(s.root.querySelector(".ver-jump-back")?.classList.contains("is-hidden")).toBe(false);
    s.pressBtn("Jump back", s.bottomBar());
    await settle();
    expect(s.view().place()?.chapter).toBe("Arrival");

    // Highlights tab sorts placed highlights by book order and lists unplaced at end.
    s.pressBtn("Contents", s.topBar());
    s.pressBtn("Highlights", document.querySelector(".ver-sheet")!);
    const items = [...document.querySelectorAll(".ver-highlight-item .ver-highlight-quote")].map(el => el.textContent);
    expect(items).toEqual(["The boat put in at dusk.", "When the boat left", "Missing sentence everywhere"]);
    expect(document.querySelector(".ver-highlight-reason")?.textContent).toBe("Not placed yet.");

    // Search streams results, marks active hit, and clears mark on close.
    s.pressBtn("Search", document.querySelector(".ver-sheet")!);
    const input = document.querySelector<HTMLInputElement>(".ver-search-input")!;
    expect(document.activeElement).toBe(input);
    input.value = "tide came in";
    input.dispatchEvent(new Event("input"));
    await settle();
    expect(document.querySelector(".ver-search-status")?.textContent).toBe("2 results");
    // In jsdom clientWidth is 0 (narrow), so selecting a hit closes the sheet and hands off to the search nav bar.
    s.pressBtn("Next match", document.querySelector(".ver-sheet")!);
    await settle();
    expect(document.querySelector(".ver-sheet")).toBeNull();
    expect(s.root.querySelector(".ver-mode-bar.is-search")?.textContent).toContain("1 / 2");
    expect(s.view().marked).not.toBeNull();
    s.pressBtn("Close search", s.root.querySelector(".ver-mode-bar.is-search")!);
    expect(s.view().marked).toBeNull();
  });

  it("opens Appearance sheet (clear: true), updates brightness dimmer, and persists global vs per-book settings", async () => {
    const epub = setupFull();
    await epub.reader.open();
    epub.pressBtn("Appearance", epub.topBar());
    const sheetLayer = document.querySelector(".ver-sheet-layer")!;
    expect(sheetLayer.classList.contains("is-clear")).toBe(true);
    expect(sheetLayer.textContent).toContain("can't make the screen brighter");
    epub.pressBtn("Sepia", sheetLayer);
    expect(epub.root.dataset["theme"]).toBe("sepia");
    expect(epub.view().appearance?.theme).toBe("sepia");

    const brightness = sheetLayer.querySelector<HTMLInputElement>('input[aria-label="Brightness"]')!;
    brightness.value = "60";
    brightness.dispatchEvent(new Event("input"));
    expect(epub.root.style.getPropertyValue("--ver-brightness")).toBe("0.6");
    epub.reader.destroy();

    // Global settings persist to PDF, while PDF zoom/crop persist per book hash.
    const pdf = setupFull({ pdf: true });
    await pdf.reader.open();
    expect(pdf.root.dataset["theme"]).toBe("sepia");
    expect(pdf.root.style.getPropertyValue("--ver-brightness")).toBe("0.6");
    pdf.view().pinch(1.6);
    expect(JSON.parse(localStorage.getItem(`ver-pdf-${HASH}`)!).zoom).toBe(1.6);
    pdf.reader.destroy();

    const pdfAgain = setupFull({ pdf: true });
    await pdfAgain.reader.open();
    expect(pdfAgain.view().appearance?.zoom).toBe(1.6);
  });

  it("pauses library during load and scroll, learns book info, restores places, offers Continue & Have Read, and saves only when changed", async () => {
    const s = setupFull({ pdf: true });
    const learnSpy = vi.spyOn(s.library, "learn");
    const saveSpy = vi.spyOn(s.places, "save");
    s.places.saveFrom("Computer a1b2", { path: "Books/test.pdf", sha256: HASH, title: "test", author: "" }, { at: null, pos: 0.2 }, "2026-01-01T10:00:00Z");
    s.places.saveFrom("iPhone x9z8", { path: "Books/test.pdf", sha256: HASH, title: "test", author: "" }, { at: null, pos: 0.5 }, "2026-01-02T10:00:00Z");

    const opening = s.reader.open();
    expect(s.library.paused).toBe(1);
    await opening;
    expect(s.library.paused).toBe(0);
    expect(learnSpy).toHaveBeenCalledWith("Books/test.pdf", HASH, {
      title: BOOK.title,
      author: BOOK.author,
      language: BOOK.language,
    });
    expect(s.bannerText()).toContain("Go to 50 %, from iPhone x9z8");
    expect(s.root.querySelector(".ver-page")?.textContent).toMatch(/^\d+ \/ 10$/);

    // Go to other device's place pushes jump-back.
    s.pressBtn("Go", s.root.querySelector(".ver-banners")!);
    await settle();
    expect(s.view().place()?.pos).toBeCloseTo(0.5, 2);
    expect(s.root.querySelector(".ver-jump-back")?.classList.contains("is-hidden")).toBe(false);
    expect(saveSpy).toHaveBeenCalledOnce();

    // Scroll to end offers Have Read; visibilitychange flushes immediately.
    s.view().scrollTo(1);
    expect(s.bannerText()).toContain("Have Read");
    Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
    document.dispatchEvent(new Event("visibilitychange"));
    await settle();
    expect(saveSpy).toHaveBeenCalledTimes(2);
    // No extra save if unchanged.
    document.dispatchEvent(new Event("visibilitychange"));
    await settle();
    expect(saveSpy).toHaveBeenCalledTimes(2);
    Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });

    // Dismissing Have Read hides it.
    s.pressBtn("Dismiss", s.root.querySelector(".ver-banners")!);
    expect(s.bannerText()).not.toContain("Have Read");
  });

  it("releases library pause even when opening fails", async () => {
    const s = setupFull({ readerOptions: { read: async () => { throw new Error("boom"); } } });
    const opening = s.reader.open();
    expect(s.library.paused).toBe(1);
    await opening;
    expect(s.library.paused).toBe(0);
  });

  it("retries saving reading place after a rejected places.save (F4)", async () => {
    const s = setupFull();
    await s.reader.open();
    const saveSpy = vi.spyOn(s.places, "save").mockRejectedValueOnce(new Error("transient"));
    s.view().scrollTo(0.4);
    window.dispatchEvent(new Event("pagehide"));
    await settle();
    expect(saveSpy).toHaveBeenCalledTimes(1);

    // Retry at the exact same position without scrolling again.
    window.dispatchEvent(new Event("pagehide"));
    await settle();
    expect(saveSpy).toHaveBeenCalledTimes(2);

    // Once saved, another pagehide at the same position does not save redundantly.
    window.dispatchEvent(new Event("pagehide"));
    await settle();
    expect(saveSpy).toHaveBeenCalledTimes(2);
  });

  it("syncs global settings across open readers without overwriting newer values (F5)", async () => {
    const settings = new Settings(localStorage, null, () => {});
    const a = setupFull({ readerOptions: { settings } });
    const b = setupFull({ readerOptions: { settings } });
    await a.reader.open();
    await b.reader.open();

    // Change theme in reader A -> reader B updates live.
    a.pressBtn("Appearance", a.topBar());
    a.pressBtn("Sepia", document.querySelector(".ver-sheet")!);
    a.pressBtn("Close", document.querySelector(".ver-sheet")!);
    expect(a.root.dataset["theme"]).toBe("sepia");
    expect(b.root.dataset["theme"]).toBe("sepia");
    expect(b.view().appearance?.theme).toBe("sepia");

    // Highlight with green in reader B -> preserves sepia theme in storage and updates reader A's last colour.
    b.view().select("He counted the steps");
    b.pressBtn("Green", b.selectionBar());
    await settle();
    const stored = JSON.parse(localStorage.getItem("ver-reader-settings")!);
    expect(stored.theme).toBe("sepia");
    expect(stored.lastColor).toBe("green");
    expect(a.selectionBar().querySelector(".ver-highlight")?.getAttribute("aria-label")).toBe("Green");

    a.reader.destroy();
    b.reader.destroy();
  });

  it("releases load pause on destroy and scroll pause on failed open (F6)", async () => {
    // Case 1: destroy while read() is unresolved releases load pause immediately.
    let resolveRead!: (data: ArrayBuffer) => void;
    const s = setupFull({ readerOptions: { read: () => new Promise(resolve => { resolveRead = resolve; }) } });
    const opening = s.reader.open();
    expect(s.library.paused).toBe(1);
    s.reader.destroy();
    expect(s.library.paused).toBe(0);
    resolveRead(DATA.slice(0));
    await opening;
    expect(s.library.paused).toBe(0);

    // Case 2: scroll pause acquired before view.open() rejects is released immediately without destroy().
    let scrollListener = () => {};
    const s2 = setupFull({
      readerOptions: {
        createView: () => container => {
          const fake = new FakeBookView(BOOK, container);
          Object.assign(fake, {
            onScroll: (listener: () => void) => { scrollListener = listener; return () => {}; },
            open: async () => {
              scrollListener();
              throw new Error("corrupt");
            },
          });
          return fake;
        },
      },
    });
    await s2.reader.open();
    expect(s2.library.paused).toBe(0);
    expect(s.store.all).toEqual([]);
    expect(s2.store.all).toEqual([]);
  });

  it("runs new search immediately when Enter is pressed during debounce (F7)", async () => {
    const s = setupFull();
    await s.reader.open();
    const searchSpy = vi.spyOn(s.view(), "search");

    s.pressBtn("Search", s.topBar());
    const input = document.querySelector<HTMLInputElement>(".ver-search-input")!;
    input.value = "tide came in";
    input.dispatchEvent(new Event("input"));
    await settle();
    expect(document.querySelector(".ver-search-status")?.textContent).toBe("2 results");

    // Change query and press Enter within the 150 ms debounce window.
    input.value = "lantern";
    input.dispatchEvent(new Event("input"));
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    await settle();

    expect(searchSpy).toHaveBeenLastCalledWith("lantern", expect.any(AbortSignal));
    expect(document.querySelector(".ver-sheet")).not.toBeNull();
  });

  it("keeps streaming search alive after handoff on narrow screens and aborts on close (F8)", async () => {
    const s = setupFull();
    await s.reader.open();
    const hit1 = { at: { start: "1", end: "2" }, pos: 0.1, chapter: "Arrival", before: "", match: "first", after: "" };
    const hit2 = { at: { start: "3", end: "4" }, pos: 0.5, chapter: "Departure", before: "", match: "second", after: "" };
    let yieldSecond!: () => void;
    let searchSignal!: AbortSignal;
    s.view().search = async function* (_q, signal) {
      searchSignal = signal;
      yield hit1;
      await new Promise<void>(resolve => { yieldSecond = resolve; });
      if (!signal.aborted) yield hit2;
    };

    s.pressBtn("Search", s.topBar());
    const input = document.querySelector<HTMLInputElement>(".ver-search-input")!;
    input.value = "stream";
    input.dispatchEvent(new Event("input"));
    await vi.advanceTimersByTimeAsync(200);
    await vi.waitFor(() => expect(document.querySelector(".ver-search-status")?.textContent).toBe("1 result"));

    // Selecting hit 1 on narrow screen hands off without aborting the streaming iterator.
    s.pressBtn("Next match", document.querySelector(".ver-sheet")!);
    await settle();
    expect(document.querySelector(".ver-sheet")).toBeNull();
    expect(searchSignal.aborted).toBe(false);
    expect(s.root.querySelector(".ver-mode-bar.is-search")?.textContent).toContain("1 / 1…");

    // Second match arrives and updates the bottom search nav bar.
    yieldSecond();
    await vi.waitFor(() => expect(s.root.querySelector(".ver-mode-bar.is-search")?.textContent).toContain("1 / 2"));
    expect(s.root.querySelector(".ver-mode-bar.is-search")?.textContent).not.toContain("…");
    s.pressBtn("Next match", s.root.querySelector(".ver-mode-bar.is-search")!);
    await settle();
    expect(s.root.querySelector(".ver-mode-bar.is-search")?.textContent).toContain("2 / 2");

    // Closing search nav aborts an in-flight handed-off search.
    let abortSignal2!: AbortSignal;
    s.view().search = async function* (_q, signal) {
      abortSignal2 = signal;
      yield hit1;
      await new Promise<void>(() => {});
    };
    s.pressBtn("Search", s.topBar());
    const input2 = document.querySelector<HTMLInputElement>(".ver-search-input")!;
    input2.value = "forever";
    input2.dispatchEvent(new Event("input"));
    await vi.advanceTimersByTimeAsync(200);
    await vi.waitFor(() => expect(document.querySelector(".ver-search-status")?.textContent).toBe("1 result"));
    s.pressBtn("Next match", document.querySelector(".ver-sheet")!);
    await settle();
    expect(abortSignal2.aborted).toBe(false);
    s.pressBtn("Close search", s.root.querySelector(".ver-mode-bar.is-search")!);
    expect(abortSignal2.aborted).toBe(true);
  });

  it("shows Have Read when a later copy disagrees with Reading Now", async () => {
    const s = setupFull();
    await s.store.setShelf({ path: "Books/test.epub", sha256: HASH, title: "test", author: "" }, { shelf: "reading-now" });
    s.store.all.push({ ...s.store.all[0]!, path: "Copy.md", shelf: "have-read" });
    await s.reader.open();
    await settle();
    s.pressBtn("More", s.topBar());
    expect(document.querySelector('[role="menuitem"][aria-checked="true"]')?.textContent).toBe("Have Read");
    expect(s.store.all.map(n => n.shelf)).toEqual(["reading-now", "have-read"]);
  });

  it.each([false, true])("moves To Read to Reading Now just once per open (PDF %s)", async pdf => {
    const s = setupFull({ pdf });
    const book = { path: pdf ? "Books/test.pdf" : "Books/test.epub", sha256: HASH, title: "test", author: "" };
    await s.store.setShelf(book, { shelf: "to-read", favorite: true });
    const mark = vi.spyOn(s.store, "markReadingNow");
    await s.reader.open();
    await settle();
    expect(s.store.all[0]).toMatchObject({ shelf: "reading-now", favorite: true });
    await s.store.setShelf(book, { shelf: "to-read" });
    s.view().scrollTo(0.5);
    await s.reader.open();
    await settle();
    expect(mark).toHaveBeenCalledTimes(1);
    expect(s.store.all[0]).toMatchObject({ shelf: "to-read", favorite: true });
  });

  it.each(["to-read", null] as const)("keeps a later shared shelf choice of %s during discovery", async shelf => {
    const s = setupFull();
    let release!: () => void;
    vi.spyOn(s.store, "notes").mockImplementationOnce(() => new Promise(resolve => { release = () => resolve([]); }));
    await s.reader.open();
    await s.store.setShelf(s.reader.book!, { shelf });
    release();
    await settle();
    expect(s.store.all[0]?.shelf).toBe(shelf);
  });

  it("finishes shelving after the tab closes during discovery", async () => {
    const s = setupFull();
    let release!: () => void;
    vi.spyOn(s.store, "notes").mockImplementationOnce(() => new Promise(resolve => { release = () => resolve([]); }));
    await s.reader.open();
    s.reader.destroy();
    expect(s.store.all).toEqual([]);
    release();
    await settle();
    expect(s.store.all[0]?.shelf).toBe("reading-now");
  });

  it("keeps the reader usable if saving Reading Now fails and does not retry on note changes", async () => {
    const s = setupFull();
    const mark = vi.spyOn(s.store, "markReadingNow").mockRejectedValueOnce(new Error("read-only"));
    await s.reader.open();
    s.store.changed(HASH);
    await settle();
    expect(s.notify).toHaveBeenCalledWith("The shelf couldn't be updated: read-only");
    expect(s.reader.book?.sha256).toBe(HASH);
    expect(mark).toHaveBeenCalledTimes(1);
    expect(s.store.all).toEqual([]);
  });

  it("refreshes shelf and favorite on store changes and hides Have Read banner once loaded (F9)", async () => {
    const s = setupFull();
    await s.reader.open();
    // External change marks book as favorite.
    await s.store.setShelf(s.reader.book!, { favorite: true });
    await settle();

    s.pressBtn("More", s.topBar());
    const checked = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"][aria-checked="true"]')];
    expect(checked.map(item => item.textContent)).toEqual(["Reading Now", "Favorite"]);
    checked[1]!.click();
    await settle();
    expect(s.store.all[0]?.favorite).toBe(false);

    // Not offered before the shelf is known, nor once it is Have Read.
    const s2 = setupFull();
    let resolveNotes!: (notes: typeof s2.store.all) => void;
    vi.spyOn(s2.store, "notes").mockImplementationOnce(() => new Promise(resolve => { resolveNotes = resolve; }));
    await s2.reader.open();
    s2.view().scrollTo(1);
    expect(s2.bannerText()).not.toContain("Have Read");
    resolveNotes([{ path: "Book notes/test.md", sha256: HASH, bookPath: "Books/test.epub", title: "test", author: "", shelf: "have-read", favorite: false, highlights: [], problems: [] }]);
    await settle();
    expect(s2.bannerText()).not.toContain("Have Read");
  });

  it("tells of a shelf that can't be read, once, and shows no state and no offer until it is known (F61)", async () => {
    const s = setupFull();
    const notes = vi.spyOn(s.store, "notes").mockRejectedValue(new Error("busy"));
    await s.store.setShelf({ path: "Books/test.epub", sha256: HASH, title: "test", author: "" }, { favorite: true, shelf: "to-read" });
    await s.reader.open();
    await settle();
    s.view().scrollTo(1);
    await settle();
    expect(s.bannerText()).toBe("");
    const closeMenu = () => {
      document.dispatchEvent(new Event("pointerdown", { cancelable: true }));
      document.dispatchEvent(new Event("pointerup", { cancelable: true }));
      document.dispatchEvent(new MouseEvent("click", { cancelable: true, detail: 1 }));
    };
    s.pressBtn("More", s.topBar());
    await settle();
    expect(document.querySelectorAll('[role="menuitem"]').length).toBeGreaterThan(3);
    expect(document.querySelector('[aria-checked="true"]')).toBeNull();
    closeMenu();
    expect(s.notify.mock.calls).toEqual([["This book's shelf couldn't be loaded: busy"]]);

    notes.mockRestore();
    s.pressBtn("More", s.topBar()); // reads it again
    await settle();
    expect([...document.querySelectorAll('[aria-checked="true"]')].map(item => item.textContent)).toEqual(["To Read", "Favorite"]);
    closeMenu();
    expect(s.bannerText()).toContain("Finished reading?");

    // What was known doesn't count after a later failure, and that is told again.
    vi.spyOn(s.store, "notes").mockRejectedValueOnce(new Error("busy"));
    s.store.changed(HASH);
    await settle();
    expect(s.bannerText()).toBe("");
    expect(s.notify).toHaveBeenCalledTimes(2);
    s.view().scrollTo(1); // reads it again
    await settle();
    expect(s.bannerText()).toContain("Finished reading?");
  });

  it("opens the menu also while the shelf is still being read", async () => {
    const s = setupFull();
    vi.spyOn(s.store, "notes").mockReturnValue(new Promise(() => {}));
    await s.reader.open();
    s.pressBtn("More", s.topBar());
    s.pressBtn("More", s.topBar());
    await vi.advanceTimersByTimeAsync(1000);
    expect(document.querySelectorAll(".ver-menu")).toHaveLength(1);
    s.pressBtn("To Read", document.querySelector(".ver-menu")!);
    await settle();
    expect(s.store.all[0]?.shelf).toBe("to-read");
  });

  it("takes over what another window has stored, and doesn't write it back (F5)", async () => {
    const settings = new Settings(localStorage, window, () => {});
    const s = setupFull({ pdf: true, readerOptions: { settings } });
    await s.reader.open();
    const store = (key: string, value: string | null) => {
      if (value === null) localStorage.removeItem(key);
      else localStorage.setItem(key, value);
      window.dispatchEvent(new StorageEvent("storage", { key, newValue: value, storageArea: localStorage }));
    };
    store("ver-reader-settings", JSON.stringify({ theme: "sepia", brightness: 0.5 }));
    store(`ver-pdf-${HASH}`, JSON.stringify({ zoom: 2, crop: true }));
    store("another-plugin", "{}");
    expect(s.root.dataset["theme"]).toBe("sepia");
    expect(s.view().appearance).toMatchObject({ theme: "sepia", zoom: 2, crop: true });
    s.view().select("He counted the steps");
    s.pressBtn("Green", s.selectionBar());
    s.view().pinch(1.5);
    expect(JSON.parse(localStorage.getItem("ver-reader-settings")!)).toMatchObject({ theme: "sepia", brightness: 0.5, lastColor: "green" });
    expect(JSON.parse(localStorage.getItem(`ver-pdf-${HASH}`)!)).toEqual({ zoom: 1.5, crop: true });
    store("ver-reader-settings", null); // nothing to take over
    store("ver-reader-settings", "{");
    expect(settings.global.theme).toBe("sepia");
    settings.destroy();
    store("ver-reader-settings", JSON.stringify({ theme: "console" }));
    expect(settings.global.theme).toBe("sepia");
  });

  it("goes to the last match with Previous or Shift+Enter on a fresh search (F59)", async () => {
    for (const how of ["Previous match", "Shift+Enter"]) {
      const s = setupFull();
      await s.reader.open();
      s.pressBtn("Search", s.topBar());
      const input = document.querySelector<HTMLInputElement>(".ver-search-input")!;
      input.value = "tide came in";
      input.dispatchEvent(new Event("input"));
      await settle();
      if (how === "Previous match") s.pressBtn(how, document.querySelector(".ver-sheet")!);
      else input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", shiftKey: true }));
      await settle();
      expect(s.root.querySelector(".ver-mode-bar.is-search")?.textContent).toContain("2 / 2");
      s.reader.destroy();
    }
  });

  it("tells of a search that breaks off once its panel is closed", async () => {
    const s = setupFull();
    await s.reader.open();
    let breakOff!: () => void;
    const search = s.view().search.bind(s.view());
    vi.spyOn(s.view(), "search").mockImplementation(async function* (query, signal) {
      yield* search(query, signal);
      await new Promise<void>(resolve => { breakOff = resolve; });
      throw new Error("damaged");
    });
    s.pressBtn("Search", s.topBar());
    const input = document.querySelector<HTMLInputElement>(".ver-search-input")!;
    input.value = "tide came in";
    input.dispatchEvent(new Event("input"));
    await settle();
    s.pressBtn("Next match", document.querySelector(".ver-sheet")!);
    await settle();
    breakOff();
    await settle();
    expect(s.notify.mock.calls).toEqual([["The search stopped before the end of the book: damaged"]]);
  });

  it("gives back a comment that couldn't be saved when its tab was moved", async () => {
    const s = setupFull();
    await s.reader.open();
    s.view().select("He counted the steps");
    s.pressBtn("Comment", s.selectionBar());
    document.querySelector<HTMLTextAreaElement>(".ver-comment-input")!.value = "Mine";
    vi.spyOn(s.store, "add").mockRejectedValueOnce(new Error("busy"));
    s.reader.windowChanged();
    await settle();
    expect(document.querySelector(".ver-sheet")).toBeNull();
    expect(s.notify).toHaveBeenLastCalledWith("The comment may not be saved, as the tab was moved to another window", "Mine");
    s.pressBtn("Comment", s.selectionBar()); // can be written again
    expect(document.querySelector(".ver-comment-input")).not.toBeNull();
  });

  it("keeps both bars available in full screen during loading and after failure", async () => {
    const s = setupFull({ readerOptions: { read: async () => { throw new Error("unavailable"); } } });
    const opening = s.reader.open();
    s.reader.toggleFullScreen();
    const check = () => {
      expect(s.topBar().classList.contains("is-hidden")).toBe(false);
      expect(s.bottomBar().classList.contains("is-hidden")).toBe(false);
      expect(s.topBar().querySelector('[aria-label="Exit full screen"]')).toBeTruthy();
    };
    check();
    await opening;
    check();
    s.pressBtn("Exit full screen", s.topBar());
    s.pressBtn("Full screen", s.topBar());
    check();
    s.reader.toggleFullScreen();
    expect(s.onFullScreen).toHaveBeenLastCalledWith(false);
  });

  it("recovers both bars from a blank background or on return from another app without onTap", async () => {
    const s = setupFull();
    await s.reader.open();
    const button = s.pressBtn("Full screen", s.topBar());
    expect(button.parentElement).toBe(s.topBar());
    expect(s.topBar().classList.contains("is-hidden")).toBe(true);
    expect(s.bottomBar().classList.contains("is-hidden")).toBe(true);
    s.bookContainer().firstElementChild!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(s.topBar().classList.contains("is-hidden")).toBe(true);
    s.bookContainer().replaceChildren();
    s.bookContainer().click();
    expect(s.topBar().classList.contains("is-hidden")).toBe(false);
    expect(s.bottomBar().classList.contains("is-hidden")).toBe(false);
    s.view().tap(null);
    expect(s.topBar().classList.contains("is-hidden")).toBe(true);
    document.dispatchEvent(new Event("visibilitychange"));
    expect(s.topBar().classList.contains("is-hidden")).toBe(false);
    expect(s.bottomBar().classList.contains("is-hidden")).toBe(false);
    s.pressBtn("Exit full screen", s.topBar());
    expect(s.onFullScreen).toHaveBeenLastCalledWith(false);
  });

  it("saves the returned-to place when returning to lastSavedPlace while another save is pending (F12)", async () => {
    const s = setupFull();
    await s.reader.open();
    const origSave = s.places.save.bind(s.places);
    const saveSpy = vi.spyOn(s.places, "save");

    // Save position A (0.2).
    s.view().scrollTo(0.2);
    const posA = s.view().place()!.pos;
    await s.reader.flushPlace();
    expect((await s.places.load(HASH)).own?.pos).toBe(posA);
    expect(saveSpy).toHaveBeenCalledTimes(1);

    // Scroll to B (0.6) with a delayed save.
    let resolveB!: () => void;
    saveSpy.mockImplementationOnce(async (book, place) => {
      await new Promise<void>(resolve => { resolveB = resolve; });
      return origSave(book, place);
    });
    s.view().scrollTo(0.6);
    const flushB = s.reader.flushPlace();
    await vi.waitFor(() => expect(saveSpy).toHaveBeenCalledTimes(2));

    // Return to A before B resolves, then resolve B and destroy -> A must be saved after B.
    s.view().scrollTo(0.2);
    resolveB();
    await flushB;
    s.reader.destroy();
    await settle();
    expect(saveSpy).toHaveBeenCalledTimes(3);
    expect((await s.places.load(HASH)).own?.pos).toBe(posA);

    // Also verify destroying while B is still pending queues a follow-up save of A.
    const s2 = setupFull();
    await s2.reader.open();
    const origSave2 = s2.places.save.bind(s2.places);
    const saveSpy2 = vi.spyOn(s2.places, "save");
    s2.view().scrollTo(0.2);
    const posA2 = s2.view().place()!.pos;
    await s2.reader.flushPlace();
    let resolveB2!: () => void;
    saveSpy2.mockImplementationOnce(async (book, place) => {
      await new Promise<void>(resolve => { resolveB2 = resolve; });
      return origSave2(book, place);
    });
    s2.view().scrollTo(0.6);
    const flushB2 = s2.reader.flushPlace();
    await vi.waitFor(() => expect(saveSpy2).toHaveBeenCalledTimes(2));
    s2.view().scrollTo(0.2);
    s2.reader.destroy();
    resolveB2();
    await flushB2;
    await settle();
    expect(saveSpy2).toHaveBeenCalledTimes(3);
    expect((await s2.places.load(HASH)).own?.pos).toBe(posA2);
  });

  it("keeps narrow-screen search nav bar consistent when opening Contents or starting a new search (F14)", async () => {
    const s = setupFull();
    await s.reader.open();

    // Start narrow-screen search and select match 1 -> bottom search nav bar shows "1 / 2".
    s.pressBtn("Search", s.topBar());
    const input = document.querySelector<HTMLInputElement>(".ver-search-input")!;
    input.value = "tide came in";
    input.dispatchEvent(new Event("input"));
    await settle();
    s.pressBtn("Next match", document.querySelector(".ver-sheet")!);
    await settle();
    const searchBar = s.root.querySelector<HTMLElement>(".ver-mode-bar.is-search")!;
    expect(searchBar.classList.contains("is-hidden")).toBe(false);
    expect(searchBar.textContent).toContain("1 / 2");
    const firstMark = s.view().marked;
    expect(firstMark).not.toBeNull();

    // Open Contents and close without searching -> bottom search bar stays active and working.
    s.pressBtn("Contents", s.topBar());
    s.pressBtn("Close", document.querySelector(".ver-sheet")!);
    expect(searchBar.classList.contains("is-hidden")).toBe(false);
    expect(searchBar.textContent).toContain("1 / 2");
    s.pressBtn("Next match", searchBar);
    await settle();
    expect(searchBar.textContent).toContain("2 / 2");
    expect(s.view().marked).not.toEqual(firstMark);

    // Open Contents, switch to Search, run a new search, close without selecting -> bar hides and clears.
    s.pressBtn("Contents", s.topBar());
    s.pressBtn("Search", document.querySelector(".ver-sheet")!);
    const input2 = document.querySelector<HTMLInputElement>(".ver-search-input")!;
    input2.value = "nonexistent phrase xyz";
    input2.dispatchEvent(new Event("input"));
    await settle();
    s.pressBtn("Close", document.querySelector(".ver-sheet")!);
    expect(searchBar.classList.contains("is-hidden")).toBe(true);
    expect(s.view().marked).toBeNull();
  });

  describe("an add that is reported as failed (F54)", () => {
    const text = (s: ReturnType<typeof setupFull>) => {
      s.view().select("He counted the steps");
      s.pressBtn("Yellow", s.selectionBar());
    };
    const area = (s: ReturnType<typeof setupFull>) => {
      s.pressBtn("More", s.topBar());
      s.pressBtn("Highlight area", document.querySelector(".menu")!);
      s.view().drawArea("He counted the steps");
    };
    const message = (s: ReturnType<typeof setupFull>) => s.root.querySelector(".ver-message")!.textContent;
    /** Whether the note has it nevertheless. */
    const failing = (s: ReturnType<typeof setupFull>, isWritten: boolean) => {
      const real = s.store.add.bind(s.store);
      return vi.spyOn(s.store, "add").mockImplementationOnce(async (...args) => {
        if (isWritten) await real(...args);
        throw new Error("ack");
      });
    };

    it.each([["text", text], ["an area", area]] as const)("has worked if the note has %s", async (_name, draw) => {
      const s = setupFull({ pdf: true });
      await s.reader.open();
      const add = failing(s, true);
      draw(s);
      await settle();
      expect(add).toHaveBeenCalledOnce();
      expect(s.reader.highlights).toHaveLength(1);
      expect(s.selectionBar().classList.contains("is-hidden")).toBe(true);
      expect(message(s)).toBe("");
      expect(s.notify).not.toHaveBeenCalled();
    });

    it.each([["text", text], ["an area", area]] as const)("is called unsaved if the note doesn't have %s", async (_name, draw) => {
      const s = setupFull({ pdf: true });
      await s.reader.open();
      failing(s, false);
      draw(s);
      await settle();
      expect(message(s)).toMatch(/was NOT saved: ack$/);
      expect(s.store.all.flatMap(note => note.highlights)).toEqual([]);
    });

    it.each([["text", text], ["an area", area]] as const)("isn't called saved or unsaved if the note can't be read for %s", async (_name, draw) => {
      const s = setupFull({ pdf: true });
      await s.reader.open();
      failing(s, true);
      vi.spyOn(s.store, "load").mockRejectedValueOnce(new Error("busy"));
      draw(s);
      await settle();
      expect(message(s)).toBe("It isn't known whether the highlight was saved: ack");
      if (draw !== text) return;
      text(s); // tried again, it is still the same one
      await settle();
      expect(s.store.all[0]!.highlights).toHaveLength(1);
      expect(message(s)).toBe("");
    });
  });

  it("a choice in the menu changes what the menu showed, whatever a sync brings meanwhile", async () => {
    const s = setupFull();
    await s.reader.open();
    s.pressBtn("More", s.topBar());
    await s.store.setShelf(s.reader.book!, { favorite: true, shelf: "to-read" });
    s.store.changed(HASH);
    await settle();
    s.pressBtn("Favorite");
    await settle();
    expect(s.store.all[0]).toMatchObject({ favorite: true, shelf: "to-read" });
  });

  it("saves returned-to place when in-flight save persisted B before rejecting (F12)", async () => {
    const s = setupFull();
    await s.reader.open();
    const origSave = s.places.save.bind(s.places);
    const saveSpy = vi.spyOn(s.places, "save");

    // Save A (0.2).
    s.view().scrollTo(0.2);
    const posA = s.view().place()!.pos;
    await s.reader.flushPlace();
    expect((await s.places.load(HASH)).own?.pos).toBe(posA);
    expect(saveSpy).toHaveBeenCalledTimes(1);

    // Scroll to B (0.6); persist B then hold its ack and reject.
    let rejectB!: (error: Error) => void;
    saveSpy.mockImplementationOnce(async (book, place) => {
      await origSave(book, place);
      await new Promise<void>((_, reject) => { rejectB = reject; });
    });
    s.view().scrollTo(0.6);
    const flushB = s.reader.flushPlace();
    await vi.waitFor(() => expect(saveSpy).toHaveBeenCalledTimes(2));

    // Return to A, destroy, then reject B's ack -> A must still be written over B.
    s.view().scrollTo(0.2);
    s.reader.destroy();
    rejectB(new Error("ack lost"));
    await flushB;
    await settle();
    expect(saveSpy).toHaveBeenCalledTimes(3);
    expect((await s.places.load(HASH)).own?.pos).toBe(posA);
  });

  it("keeps Undo banner and recovery state when restoring a deleted highlight fails (F18)", async () => {
    const s = setupFull();
    await s.reader.open();
    s.view().select("He counted the steps");
    s.pressBtn("Comment", s.selectionBar());
    const textarea = document.querySelector<HTMLTextAreaElement>(".ver-comment-input")!;
    textarea.value = "Keep me";
    s.pressBtn("Save", document.querySelector(".ver-sheet")!);
    await settle();
    const id = s.reader.highlights[0]!.id;

    s.view().tap(id);
    s.pressBtn("Delete", s.highlightBar());
    await settle();
    expect(s.store.all[0]?.highlights).toHaveLength(0);
    expect(s.bannerText()).toContain("Undo");

    let rejectRestore!: (error: Error) => void;
    const origAdd = s.store.add.bind(s.store);
    const addSpy = vi.spyOn(s.store, "add").mockImplementationOnce(
      () => new Promise<void>((_, reject) => { rejectRestore = reject; }),
    );
    const banners = s.root.querySelector<HTMLElement>(".ver-banners")!;
    const undoBtn = () => [...banners.querySelectorAll("button")].find(b => b.textContent === "Undo")!;

    undoBtn().click();
    await vi.waitFor(() => expect(addSpy).toHaveBeenCalledTimes(1));
    expect(undoBtn().disabled).toBe(true);
    // Clicking again while in flight does not trigger a second store.add.
    undoBtn().click();
    expect(addSpy).toHaveBeenCalledTimes(1);

    rejectRestore(new Error("transient failure"));
    await settle();
    expect(s.bannerText()).toContain("Undo");
    expect(undoBtn().disabled).toBe(false);
    expect(s.root.querySelector(".ver-message")?.textContent ?? "").toContain("couldn't be restored");

    addSpy.mockImplementationOnce(origAdd);
    undoBtn().click();
    await settle();
    expect(s.bannerText()).not.toContain("Undo");
    expect(s.store.all[0]?.highlights).toHaveLength(1);
    expect(s.store.all[0]?.highlights[0]?.id).toBe(id);
    expect(s.store.all[0]?.highlights[0]?.comment).toBe("Keep me");
  });

  it("does not overwrite selectedHighlight on note changes so Delete protects unseen concurrent edits (F19)", async () => {
    const s = setupFull();
    await s.reader.open();
    s.view().select("He counted the steps");
    s.pressBtn("Yellow", s.selectionBar());
    await settle();
    const id = s.reader.highlights[0]!.id;

    s.view().tap(id);
    expect(s.highlightBar().classList.contains("is-hidden")).toBe(false);
    s.store.all[0]!.highlights[0]!.comment = "Owner edit";
    s.store.changed(HASH);
    await settle();

    s.pressBtn("Delete", s.highlightBar());
    await settle();
    expect(s.store.all[0]?.highlights).toHaveLength(1);
    expect(s.store.all[0]?.highlights[0]?.comment).toBe("Owner edit");
    expect(s.root.querySelector(".ver-message")?.textContent ?? "").toContain("couldn't be removed");
    expect(s.bannerText()).not.toContain("Undo");

    s.pressBtn("Delete", s.highlightBar());
    await settle();
    expect(s.store.all[0]?.highlights).toHaveLength(1);
    expect(s.store.all[0]?.highlights[0]?.comment).toBe("Owner edit");

    // Own sequential recolor + comment edits on the still-open bar still allow Delete and Undo with updated state.
    const s2 = setupFull();
    await s2.reader.open();
    s2.view().select("He counted the steps");
    s2.pressBtn("Yellow", s2.selectionBar());
    await settle();
    const id2 = s2.reader.highlights[0]!.id;

    s2.view().tap(id2);
    s2.pressBtn("Purple", s2.highlightBar());
    await settle();
    s2.pressBtn("Comment", s2.highlightBar());
    const ta = document.querySelector<HTMLTextAreaElement>(".ver-comment-input")!;
    ta.value = "My note";
    s2.pressBtn("Save", document.querySelector(".ver-sheet")!);
    await settle();

    s2.pressBtn("Delete", s2.highlightBar());
    await settle();
    expect(s2.store.all[0]?.highlights).toHaveLength(0);
    expect(s2.bannerText()).toContain("Undo");

    s2.pressBtn("Undo", s2.root.querySelector(".ver-banners")!);
    await settle();
    expect(s2.store.all[0]?.highlights).toHaveLength(1);
    expect(s2.store.all[0]?.highlights[0]?.color).toBe("purple");
    expect(s2.store.all[0]?.highlights[0]?.comment).toBe("My note");
  });

  it("offers Undo when store.remove commits but its acknowledgement is lost (F20)", async () => {
    // Case 1: remove persists then rejects once -> offers Undo without error banner.
    const s = setupFull();
    await s.reader.open();
    s.view().select("He counted the steps");
    s.pressBtn("Comment", s.selectionBar());
    const ta = document.querySelector<HTMLTextAreaElement>(".ver-comment-input")!;
    ta.value = "Keep me";
    s.pressBtn("Save", document.querySelector(".ver-sheet")!);
    await settle();
    const id = s.reader.highlights[0]!.id;

    s.view().tap(id);
    const origRemove = s.store.remove.bind(s.store);
    vi.spyOn(s.store, "remove").mockImplementationOnce(async (book, shown) => {
      await origRemove(book, shown);
      throw new Error("ack lost");
    });
    s.pressBtn("Delete", s.highlightBar());
    await settle();
    expect(s.store.all[0]?.highlights).toHaveLength(0);
    expect(s.highlightBar().classList.contains("is-hidden")).toBe(true);
    expect(s.root.querySelector(".ver-message")?.textContent ?? "").not.toContain("couldn't be removed");
    expect(s.bannerText()).toContain("Undo");

    s.pressBtn("Undo", s.root.querySelector(".ver-banners")!);
    await settle();
    expect(s.bannerText()).not.toContain("Undo");
    expect(s.store.all[0]?.highlights).toHaveLength(1);
    expect(s.store.all[0]?.highlights[0]?.id).toBe(id);
    expect(s.store.all[0]?.highlights[0]?.comment).toBe("Keep me");

  });

  it("jumps back from any match to where the search began, in one step", async () => {
    const s = setupFull();
    await s.reader.open();
    const pos0 = s.view().place()!.pos;

    s.pressBtn("Search", s.topBar());
    const input = document.querySelector<HTMLInputElement>(".ver-search-input")!;
    input.value = "tide came in";
    input.dispatchEvent(new Event("input"));
    await settle();

    s.pressBtn("Next match", document.querySelector(".ver-sheet")!);
    await settle();
    const searchBar = s.root.querySelector<HTMLElement>(".ver-mode-bar.is-search")!;
    const pos1 = s.view().place()!.pos;
    expect(pos1).not.toBe(pos0);
    expect(searchBar.textContent).toContain("1 / 2");
    expect(document.activeElement?.getAttribute("aria-label")).toBe("Next match"); // for Enter
    expect(searchBar.contains(document.activeElement)).toBe(true);

    s.pressBtn("Next match", searchBar);
    await settle();
    const pos2 = s.view().place()!.pos;
    expect(pos2).not.toBe(pos1);
    expect(searchBar.textContent).toContain("2 / 2");

    s.pressBtn("Previous match", searchBar);
    await settle();
    expect(s.view().place()!.pos).toBe(pos1);
    expect(searchBar.textContent).toContain("1 / 2");

    s.pressBtn("Close search", searchBar);
    s.pressBtn("Jump back", s.bottomBar());
    await settle();
    expect(s.view().place()!.pos).toBe(pos0);
    expect(s.root.querySelector(".ver-jump-back")?.classList.contains("is-hidden")).toBe(true);
  });

  describe("a search after another one", () => {
    /** Searches for this, and goes to its first match, and on from there this often. */
    async function search(s: ReturnType<typeof setupFull>, query: string, further = 0) {
      s.pressBtn("Search", s.topBar());
      const input = document.querySelector<HTMLInputElement>(".ver-search-input")!;
      input.value = query;
      input.dispatchEvent(new Event("input"));
      await settle();
      s.pressBtn("Next match", document.querySelector(".ver-sheet")!);
      await settle();
      for (; further; further--) s.pressBtn("Next match", s.root.querySelector(".ver-mode-bar.is-search")!);
      await settle();
    }
    async function jumpsBack(s: ReturnType<typeof setupFull>) {
      const places: number[] = [];
      if (!s.root.querySelector(".ver-mode-bar.is-search")!.classList.contains("is-hidden")) s.pressBtn("Close search", s.root);
      while (!s.root.querySelector(".ver-jump-back")!.classList.contains("is-hidden")) {
        s.pressBtn("Jump back", s.bottomBar());
        await settle();
        places.push(Number(s.view().place()!.pos.toFixed(2)));
      }
      return places;
    }

    it("is the same jump if the owner hasn't moved", async () => {
      const s = setupFull();
      await s.reader.open();
      s.view().scrollTo(0.1);
      await search(s, "lamp", 1);
      await search(s, "tide");
      expect(await jumpsBack(s)).toEqual([0.1]);
    });

    it("begins anew from where the owner has scrolled to", async () => {
      const s = setupFull();
      await s.reader.open();
      s.view().scrollTo(0.1);
      await search(s, "lamp");
      s.view().scrollTo(0.5);
      s.pressBtn("Next match", s.root.querySelector(".ver-mode-bar.is-search")!); // of the same search
      await settle();
      s.view().scrollTo(0.6);
      await search(s, "tide");
      expect(await jumpsBack(s)).toEqual([0.6, 0.1]);
    });

    it("begins anew if the owner scrolls before the view has settled at the match", async () => {
      const s = setupFull({
        pdf: true,
        readerOptions: {
          // Like the real one of a PDF, which tells the place once nothing has scrolled for a while.
          createView: () => container => {
            const view = new FakeBookView({ ...BOOK, pages: 10 }, container);
            const { onPlace } = view;
            let waiting: ReturnType<typeof setTimeout> | undefined;
            Object.assign(view, {
              onPlace: (listener: Parameters<typeof onPlace>[0]) => onPlace(place => {
                clearTimeout(waiting);
                waiting = setTimeout(() => listener(place), 150);
              }),
            });
            return slow = view;
          },
        },
      });
      let slow!: FakeBookView;
      await s.reader.open();
      slow.scrollTo(0.1);
      await settle();
      await search(s, "lamp");
      s.pressBtn("Next match", s.root.querySelector(".ver-mode-bar.is-search")!);
      await vi.advanceTimersByTimeAsync(50);
      slow.scrollTo(0.6);
      await settle();
      await search({ ...s, view: () => slow }, "tide");
      expect(await jumpsBack({ ...s, view: () => slow })).toEqual([0.6, 0.1]);
    });

    it("begins anew if the owner scrolls away while the page of the match still loads", async () => {
      const s = setupFull();
      await s.reader.open();
      s.view().scrollTo(0.1);
      await search(s, "lamp");
      let load!: () => void;
      vi.spyOn(s.view(), "goTo").mockImplementationOnce(() => {
        s.view().scrollTo(0.9); // where the page will be
        return new Promise(resolve => { load = resolve; });
      });
      s.pressBtn("Next match", s.root.querySelector(".ver-mode-bar.is-search")!);
      s.bookContainer().dispatchEvent(new Event("wheel"));
      s.view().scrollTo(0.6);
      load();
      await settle();
      await search(s, "tide");
      expect(await jumpsBack(s)).toEqual([0.6, 0.1]);
    });

    it("begins anew after another jump, and once the last one was taken back", async () => {
      const s = setupFull();
      await s.reader.open();
      s.view().scrollTo(0.1);
      await search(s, "lamp");
      const match = Number(s.view().place()!.pos.toFixed(2));
      s.view().followLink("The numbers never agreed.");
      await search(s, "tide");
      const places = await jumpsBack(s);
      expect(places).toHaveLength(3);
      expect(places.slice(1)).toEqual([match, 0.1]);
      await search(s, "boat", 1);
      expect(await jumpsBack(s)).toEqual([0.1]);
    });
  });

  it("asks whether a book is finished only after a sign of reading", async () => {
    // At its end as it opens, like one that fits on the screen.
    const open = async () => {
      const s = setupFull();
      s.places.saveFrom("Computer a1b2", { path: "Books/test.epub", sha256: HASH, title: "test", author: "" }, { at: null, pos: 1 }, "2026-01-01T10:00:00Z");
      await s.reader.open();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(s.view().place()!.pos).toBe(1);
      expect(s.bannerText()).toBe("");
      return s;
    };
    const scrolled = await open();
    scrolled.view().scrollTo(1);
    await settle();
    expect(scrolled.bannerText()).toContain("Finished reading?");

    const waited = await open();
    Object.defineProperty(waited.bookContainer(), "offsetHeight", { value: 800, configurable: true });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(waited.bannerText()).toContain("Finished reading?");

    const hidden = await open(); // in a tab behind another one
    await vi.advanceTimersByTimeAsync(60_000);
    expect(hidden.bannerText()).toBe("");

    const linked = await open();
    await linked.reader.goToPos(1);
    await settle();
    expect(linked.bannerText()).toBe("");
  });

  it("ignores PDF canvas swaps and unchanged ResizeObserver notifications when watching layout", async () => {
    const hasOwnResizeObserver = Object.prototype.hasOwnProperty.call(window, "ResizeObserver");
    const origResizeObserver = window.ResizeObserver;
    const observers: { callback: ResizeObserverCallback; targets: Element[] }[] = [];
    window.ResizeObserver = class {
      private entry: { callback: ResizeObserverCallback; targets: Element[] };
      constructor(callback: ResizeObserverCallback) {
        this.entry = { callback, targets: [] };
        observers.push(this.entry);
      }
      observe(target: Element) { this.entry.targets.push(target); }
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
    try {
      const s = setupFull({ pdf: true });
      await s.reader.open();
      Object.defineProperty(s.bookContainer(), "offsetHeight", { value: 800, configurable: true });

      const pdf = s.bookContainer().appendChild(document.createElement("div"));
      pdf.className = "ver-pdf";
      const pages = pdf.appendChild(document.createElement("div"));
      pages.className = "ver-pdf-pages";
      const slot = pages.appendChild(document.createElement("div"));
      slot.className = "ver-pdf-slot";
      slot.dataset.page = "1";
      const pageEl = slot.appendChild(document.createElement("div"));
      pageEl.className = "ver-pdf-page";
      const oldCanvas = pageEl.appendChild(document.createElement("canvas"));

      let rect = { width: 600, height: 800 };
      vi.spyOn(pages, "getBoundingClientRect").mockImplementation(() => ({
        x: 0, y: 0, top: 0, left: 0, right: rect.width, bottom: rect.height,
        width: rect.width, height: rect.height, toJSON: () => ({}),
      }));

      // Trigger waitForReading() -> lookForEnd() -> watchLayout().
      await vi.advanceTimersByTimeAsync(20_000);
      const layoutObserver = observers.find(o => o.targets.includes(pages));
      expect(layoutObserver).toBeDefined();

      const placeSpy = vi.spyOn(s.view(), "place");

      // Initial ResizeObserver callback with unchanged bounding rect must not call place().
      layoutObserver!.callback([], {} as ResizeObserver);
      await vi.advanceTimersByTimeAsync(500);
      expect(placeSpy).toHaveBeenCalledTimes(0);

      // Swapping a <canvas> inside .ver-pdf-page must not call place().
      const newCanvas = document.createElement("canvas");
      oldCanvas.remove();
      pageEl.prepend(newCanvas);
      await vi.advanceTimersByTimeAsync(500);
      expect(placeSpy).toHaveBeenCalledTimes(0);

      // Appending .ver-pdf-text must trigger lookForEnd() -> place().
      const textLayer = document.createElement("div");
      textLayer.className = "ver-pdf-text";
      pageEl.append(textLayer);
      await vi.advanceTimersByTimeAsync(500);
      expect(placeSpy).toHaveBeenCalledTimes(1);

      // Resizing .ver-pdf-pages must trigger lookForEnd() -> place().
      rect = { width: 600, height: 1000 };
      layoutObserver!.callback([], {} as ResizeObserver);
      await vi.advanceTimersByTimeAsync(500);
      expect(placeSpy).toHaveBeenCalledTimes(2);
    } finally {
      if (hasOwnResizeObserver) window.ResizeObserver = origResizeObserver;
      else delete (window as Partial<typeof window>).ResizeObserver;
    }
  });

  it("saves comment cleanly when opened while a recolour update is in flight (F23)", async () => {
    // Case 1: recolour resolves before Save is pressed.
    const s1 = setupFull();
    await s1.reader.open();
    s1.view().select("He counted the steps");
    s1.pressBtn("Yellow", s1.selectionBar());
    await settle();
    const id1 = s1.reader.highlights[0]!.id;

    s1.view().tap(id1);
    const origUpdate1 = s1.store.update.bind(s1.store);
    let releaseUpdate1!: () => void;
    const updateSpy1 = vi.spyOn(s1.store, "update").mockImplementationOnce(async (book, shown, change) => {
      await new Promise<void>(resolve => { releaseUpdate1 = resolve; });
      return origUpdate1(book, shown, change);
    });
    s1.pressBtn("Green", s1.highlightBar());
    await vi.waitFor(() => expect(updateSpy1).toHaveBeenCalledTimes(1));

    s1.pressBtn("Comment", s1.highlightBar());
    const ta1 = document.querySelector<HTMLTextAreaElement>(".ver-comment-input")!;
    ta1.value = "After recolor";
    releaseUpdate1();
    await settle();

    s1.pressBtn("Save", document.querySelector(".ver-sheet")!);
    await settle();
    expect(document.querySelector(".ver-sheet")).toBeNull();
    expect(s1.store.all[0]?.highlights[0]?.color).toBe("green");
    expect(s1.store.all[0]?.highlights[0]?.comment).toBe("After recolor");

    // Case 2: Save is pressed while recolour is still in flight.
    const s2 = setupFull();
    await s2.reader.open();
    s2.view().select("He counted the steps");
    s2.pressBtn("Yellow", s2.selectionBar());
    await settle();
    const id2 = s2.reader.highlights[0]!.id;

    s2.view().tap(id2);
    const origUpdate2 = s2.store.update.bind(s2.store);
    let releaseUpdate2!: () => void;
    const updateSpy2 = vi.spyOn(s2.store, "update").mockImplementationOnce(async (book, shown, change) => {
      await new Promise<void>(resolve => { releaseUpdate2 = resolve; });
      return origUpdate2(book, shown, change);
    });
    s2.pressBtn("Green", s2.highlightBar());
    await vi.waitFor(() => expect(updateSpy2).toHaveBeenCalledTimes(1));

    s2.pressBtn("Comment", s2.highlightBar());
    const ta2 = document.querySelector<HTMLTextAreaElement>(".ver-comment-input")!;
    ta2.value = "During recolor";
    s2.pressBtn("Save", document.querySelector(".ver-sheet")!);
    releaseUpdate2();
    await settle();
    expect(document.querySelector(".ver-sheet")).toBeNull();
    expect(s2.store.all[0]?.highlights[0]?.color).toBe("green");
    expect(s2.store.all[0]?.highlights[0]?.comment).toBe("During recolor");

    // Case 3: lost-ack recolour reconciles cleanly so subsequent Comment save succeeds.
    const s3 = setupFull();
    await s3.reader.open();
    s3.view().select("He counted the steps");
    s3.pressBtn("Yellow", s3.selectionBar());
    await settle();
    const id3 = s3.reader.highlights[0]!.id;

    s3.view().tap(id3);
    const origUpdate3 = s3.store.update.bind(s3.store);
    vi.spyOn(s3.store, "update").mockImplementationOnce(async (book, shown, change) => {
      await origUpdate3(book, shown, change);
      throw new Error("ack lost");
    });
    s3.pressBtn("Green", s3.highlightBar());
    await settle();

    s3.pressBtn("Comment", s3.highlightBar());
    const ta3 = document.querySelector<HTMLTextAreaElement>(".ver-comment-input")!;
    ta3.value = "After lost-ack recolor";
    s3.pressBtn("Save", document.querySelector(".ver-sheet")!);
    await settle();
    expect(document.querySelector(".ver-sheet")).toBeNull();
    expect(s3.store.all[0]?.highlights[0]?.color).toBe("green");
    expect(s3.store.all[0]?.highlights[0]?.comment).toBe("After lost-ack recolor");
  });

  it("does not let delayed places.load override user scrolling or cancel saving the new place (F24)", async () => {
    const s = setupFull();
    s.places.saveFrom("Computer a1b2", { path: "Books/test.epub", sha256: HASH, title: "test", author: "" }, { at: null, pos: 0.2 }, "2026-01-01T10:00:00Z");

    const origLoad = s.places.load.bind(s.places);
    let resolveLoad!: () => void;
    const loadSpy = vi.spyOn(s.places, "load").mockImplementationOnce(async sha256 => {
      const result = await origLoad(sha256);
      await new Promise<void>(resolve => { resolveLoad = resolve; });
      return result;
    });

    const opening = s.reader.open();
    await vi.waitFor(() => expect(loadSpy).toHaveBeenCalledTimes(1));

    s.view().scrollTo(0.6);
    const pos60 = s.view().place()!.pos;
    expect(pos60).toBeGreaterThan(0.5);

    resolveLoad();
    await opening;
    expect(s.view().place()!.pos).toBe(pos60);

    // What was saved is offered first, and only what the owner does after that overwrites it.
    await s.reader.flushPlace();
    expect((await s.places.load(HASH)).own?.pos).toBe(0.2);
    expect(s.bannerText()).toContain("Go to 20 %, where you were");
    s.view().scrollTo(0.6);
    await s.reader.flushPlace();
    expect((await s.places.load(HASH)).own?.pos).toBe(0.2);
    s.pressBtn("Dismiss", s.root.querySelector(".ver-banners")!);
    await s.reader.flushPlace();
    expect((await s.places.load(HASH)).own?.pos).toBe(pos60);

    // Initial onPlace emitted when view.place() was null after open does not block restoring own place.
    const s2 = setupFull();
    s2.places.saveFrom("Computer a1b2", { path: "Books/test.epub", sha256: HASH, title: "test", author: "" }, { at: null, pos: 0.2 }, "2026-01-01T10:00:00Z");

    const origLoad2 = s2.places.load.bind(s2.places);
    let resolveLoad2!: () => void;
    const loadSpy2 = vi.spyOn(s2.places, "load").mockImplementationOnce(async sha256 => {
      const result = await origLoad2(sha256);
      await new Promise<void>(resolve => { resolveLoad2 = resolve; });
      return result;
    });

    let emitInitialPlace!: (place: NonNullable<ReturnType<ReturnType<typeof s2.view>["place"]>>) => void;
    const origOpen2 = s2.reader.open.bind(s2.reader);
    // Stub place() to null until the initial layout onPlace fires.
    let placeSpy2: ReturnType<typeof vi.spyOn> | undefined;
    const origViewPlace = FakeBookView.prototype.place;
    let firstView: FakeBookView | null = null;
    placeSpy2 = vi.spyOn(FakeBookView.prototype, "place").mockImplementation(function (this: FakeBookView) {
      if (!firstView) firstView = this;
      if (this === firstView && !emitInitialPlace) return null;
      return origViewPlace.call(this);
    });
    const opening2 = origOpen2();
    try {
      await vi.waitFor(() => expect(loadSpy2).toHaveBeenCalledTimes(1));
      const initialPlace = { at: "0", pos: 0, chapter: "Arrival", page: null };
      emitInitialPlace = place => {
        (s2.view() as unknown as { listeners: { place: { tell(p: typeof place): void } } }).listeners.place.tell(place);
      };
      emitInitialPlace(initialPlace);
      resolveLoad2();
      await opening2;
      expect(s2.view().place()!.pos).toBeCloseTo(0.2, 1);
    } finally {
      placeSpy2.mockRestore();
    }
  });

  it("does not overwrite saved reading place on initial layout onPlace while places.load is pending (F27)", async () => {
    const runCase = async (layoutPlace: { at: string; pos: number; chapter: string; page: null }) => {
      const s = setupFull();
      s.places.saveFrom("Computer a1b2", { path: "Books/test.epub", sha256: HASH, title: "test", author: "" }, { at: null, pos: 0.6 }, "2026-01-01T10:00:00Z");

      const origLoad = s.places.load.bind(s.places);
      let resolveLoad!: () => void;
      const loadSpy = vi.spyOn(s.places, "load").mockImplementationOnce(async sha256 => {
        const result = await origLoad(sha256);
        await new Promise<void>(resolve => { resolveLoad = resolve; });
        return result;
      });

      const opening = s.reader.open();
      await vi.waitFor(() => expect(loadSpy).toHaveBeenCalledTimes(1));

      (s.view() as unknown as { listeners: { place: { tell(p: typeof layoutPlace): void } } }).listeners.place.tell(layoutPlace);
      await s.reader.flushPlace();

      resolveLoad();
      await opening;
      expect(s.view().place()!.pos).toBeCloseTo(0.6, 1);
      expect((await s.places.load(HASH)).own?.pos).toBe(0.6);

      await s.reader.flushPlace();
      expect((await s.places.load(HASH)).own?.pos).toBe(0.6);
    };

    // Same anchor as open (anchor 0, pos 0)
    await runCase({ at: "0", pos: 0, chapter: "Arrival", page: null });
    // Different anchor emitted by layout without onScroll or user navigation (anchor 1, pos ~0.32%)
    await runCase({ at: "1", pos: 0.0032, chapter: "Arrival", page: null });
  });

  describe("a place", () => {
    const book = { path: "Books/test.epub", sha256: HASH, title: "test", author: "" };
    const layout = (view: FakeBookView, pos: number) =>
      (view as unknown as { listeners: { place: { tell(p: object): void } } }).listeners.place.tell({ at: "9", pos, chapter: null, page: null });

    it("isn't written for a change of the layout, whether the saved ones could be read or not (F27)", async () => {
      for (const works of [true, false]) {
        const s = setupFull();
        s.places.saveFrom("Computer a1b2", book, { at: null, pos: 0.6 });
        if (!works) vi.spyOn(s.places, "load").mockRejectedValueOnce(new Error("busy"));
        const save = vi.spyOn(s.places, "save");
        await s.reader.open();
        layout(s.view(), 0.0032);
        await settle();
        window.dispatchEvent(new Event("pagehide"));
        s.reader.destroy();
        await settle();
        expect(save).not.toHaveBeenCalled();
      }
    });

    it("that couldn't be read is offered before it is overwritten, and never while that still fails (F27)", async () => {
      const s = setupFull();
      s.places.saveFrom("Computer a1b2", book, { at: null, pos: 0.6 });
      const load = vi.spyOn(s.places, "load").mockRejectedValue(new Error("busy"));
      const saved = () => s.places.devices.get("Computer a1b2")!.get(HASH)!.pos;
      await s.reader.open();
      s.view().scrollTo(0.1);
      await settle();
      await s.reader.flushPlace();
      expect(saved()).toBe(0.6);
      expect(s.bannerText()).toBe("");
      load.mockRestore();
      await s.reader.flushPlace();
      await s.reader.flushPlace();
      expect(saved()).toBe(0.6);
      expect(s.bannerText()).toContain("Go to 60 %, where you were");
      s.view().scrollTo(0.12);
      window.dispatchEvent(new Event("pagehide"));
      await settle();
      expect(saved()).toBe(0.6);
      s.view().scrollTo(0.3); // the owner has read on, so it is of no use any more
      expect(s.bannerText()).toBe("");
      await settle();
      expect(saved()).toBeCloseTo(0.3, 1);
    });

    it("that a link leads away from can still be gone back to", async () => {
      const s = setupFull();
      s.places.saveFrom("Computer a1b2", book, { at: null, pos: 0.6 });
      await s.reader.goToPos(0.1);
      await settle();
      expect(s.view().place()!.pos).toBeCloseTo(0.1, 1);
      expect((await s.places.load(HASH)).own!.pos).toBe(0.6);
      s.pressBtn("Go", s.root.querySelector(".ver-banners")!);
      await settle();
      expect((await s.places.load(HASH)).own!.pos).toBeCloseTo(0.6, 1);
    });

    it("of this device is offered before a newer one of another, if they could be read only later (F51)", async () => {
      for (const answer of ["Dismiss", "Go"]) {
        const s = setupFull();
        s.places.saveFrom("Computer a1b2", book, { at: null, pos: 0.6 }, "2026-01-01T10:00:00Z");
        s.places.saveFrom("iPhone x9z8", book, { at: null, pos: 0.8 }, "2026-01-02T10:00:00Z");
        const saved = () => s.places.devices.get("Computer a1b2")!.get(HASH)!.pos;
        const banners = s.root.querySelector(".ver-banners")!;
        vi.spyOn(s.places, "load").mockRejectedValueOnce(new Error("busy"));
        await s.reader.open();
        s.view().scrollTo(0.1);
        await settle();
        expect(s.bannerText()).toContain("Go to 60 %, where you were");
        s.view().scrollTo(0.12);
        await s.reader.flushPlace();
        expect(saved()).toBe(0.6);
        s.pressBtn(answer, banners);
        expect(s.bannerText()).toContain("Go to 80 %, from iPhone x9z8");
        await settle();
        expect(saved()).toBeCloseTo(answer === "Go" ? 0.6 : 0.12, 1);
        s.pressBtn("Go", banners);
        await settle();
        expect(s.bannerText()).toBe("");
        expect(saved()).toBeCloseTo(0.8, 1);
        s.reader.destroy();
      }
    });

    it("of another device is still offered after this device's own, wherever the owner goes meanwhile (F56)", async () => {
      const setup = async (other: number) => {
        const s = setupFull();
        s.places.saveFrom("Computer a1b2", book, { at: null, pos: 0.6 }, "2026-01-01T10:00:00Z");
        s.places.saveFrom("iPhone x9z8", book, { at: null, pos: other }, "2026-01-02T10:00:00Z");
        vi.spyOn(s.places, "load").mockRejectedValueOnce(new Error("busy"));
        await s.reader.open();
        s.view().scrollTo(0.1);
        await settle();
        return { ...s, banners: s.root.querySelector(".ver-banners")! };
      };
      // Another tab opens before the answer.
      const a = await setup(0.8);
      const b = setupFull({ readerOptions: { places: a.places } });
      await b.reader.open();
      expect(a.bannerText()).toContain("Go to 60 %, where you were");
      a.pressBtn("Dismiss", a.banners);
      expect(a.bannerText()).toContain("Go to 80 %, from iPhone x9z8");
      // And one while only the second is left.
      const c = setupFull({ readerOptions: { places: a.places } });
      await c.reader.open();
      expect(c.bannerText()).toContain("Go to 80 %, from iPhone x9z8");
      a.pressBtn("Dismiss", a.banners);
      expect(a.bannerText()).toBe("");

      // It is where the owner was until they went to the first.
      const near = await setup(0.1);
      near.pressBtn("Go", near.banners);
      await settle();
      expect(near.bannerText()).toContain("Go to 10 %, from iPhone x9z8");
      // But not if they stay there.
      const stays = await setup(0.1);
      stays.pressBtn("Dismiss", stays.banners);
      expect(stays.bannerText()).toBe("");
      // Reading on ends only the offer that is shown.
      const readsOn = await setup(0.8);
      readsOn.view().scrollTo(0.11);
      readsOn.view().scrollTo(0.3);
      expect(readsOn.bannerText()).toContain("Go to 80 %, from iPhone x9z8");
    });

    it("that can't be read or saved is told to the owner, once until it works again (F58)", async () => {
      const s = setupFull();
      const load = vi.spyOn(s.places, "load").mockRejectedValue(new Error("busy"));
      await s.reader.open();
      s.view().scrollTo(0.4);
      await s.reader.flushPlace();
      expect(s.notify.mock.calls).toEqual([["Your saved reading place couldn't be loaded: busy"]]);
      load.mockRestore();
      s.notify.mockClear();
      const save = vi.spyOn(s.places, "save").mockRejectedValue(new Error("full"));
      await s.reader.flushPlace();
      await s.reader.flushPlace();
      expect(save).toHaveBeenCalledTimes(2);
      expect(s.notify.mock.calls).toEqual([["Your reading place couldn't be saved: full"]]);
      save.mockRestore();
      await s.reader.flushPlace();
      expect(s.notify).toHaveBeenCalledOnce();
      // Also if the tab is closed by then.
      vi.spyOn(s.places, "save").mockRejectedValueOnce(new Error("full"));
      s.view().scrollTo(0.5);
      s.reader.destroy();
      await settle();
      expect(s.notify).toHaveBeenCalledTimes(2);
    });

    describe("in two tabs (F52)", () => {
      const open = async () => {
        const a = setupFull();
        const b = setupFull({ readerOptions: { places: a.places } });
        await a.reader.open();
        await b.reader.open();
        return { a, b, saved: () => a.places.devices.get("Computer a1b2")!.get(HASH)!.pos };
      };

      it("isn't replaced by an older one that couldn't be written", async () => {
        const { a, b, saved } = await open();
        vi.spyOn(a.places, "save").mockRejectedValueOnce(new Error("busy"));
        a.view().scrollTo(0.2);
        await a.reader.flushPlace();
        b.view().scrollTo(0.8);
        await b.reader.flushPlace();
        expect(saved()).toBeCloseTo(0.8, 1);
        await a.reader.flushPlace();
        a.reader.destroy();
        await settle();
        expect(saved()).toBeCloseTo(0.8, 1);
      });

      it("is written if the last movement led back to where that tab was before", async () => {
        const { a, b, saved } = await open();
        a.view().scrollTo(0.2);
        await a.reader.flushPlace();
        b.view().scrollTo(0.8);
        await b.reader.flushPlace();
        a.view().scrollTo(0.5);
        a.view().scrollTo(0.2);
        await a.reader.flushPlace();
        expect(saved()).toBeCloseTo(0.2, 1);
      });

      it("isn't replaced by an earlier movement that settles only later (F57)", async () => {
        const { a, b, saved } = await open();
        const { place } = (a.view() as unknown as { listeners: { place: { tell(p: object): void } } }).listeners;
        const tell = place.tell.bind(place);
        const late = vi.spyOn(place, "tell").mockImplementation(() => {});
        a.view().scrollTo(0.2);
        b.view().scrollTo(0.8);
        await b.reader.flushPlace();
        tell(a.view().place()!);
        await a.reader.flushPlace();
        expect(saved()).toBeCloseTo(0.8, 1);
        late.mockRestore();
        a.view().scrollTo(0.3);
        await a.reader.flushPlace();
        expect(saved()).toBeCloseTo(0.3, 1);
      });

      it("stays offered if the book is opened in another one, and isn't overwritten from there", async () => {
        const a = setupFull();
        a.places.saveFrom("Computer a1b2", book, { at: null, pos: 0.6 });
        vi.spyOn(a.places, "load").mockRejectedValueOnce(new Error("busy"));
        await a.reader.open();
        a.view().scrollTo(0.1);
        await settle();
        const b = setupFull({ readerOptions: { places: a.places } });
        await b.reader.open();
        b.view().scrollTo(0.11);
        await b.reader.flushPlace();
        expect(b.bannerText()).toContain("Go to 60 %, where you were");
        expect(a.places.devices.get("Computer a1b2")!.get(HASH)!.pos).toBe(0.6);
        b.pressBtn("Dismiss", b.root.querySelector(".ver-banners")!);
        expect(a.bannerText()).toBe("");
      });
    });

    it("that is still being written is where the book opens again", async () => {
      const s = setupFull();
      await s.reader.open();
      let release!: () => void;
      vi.spyOn(s.places, "save").mockImplementationOnce(async (...args) => {
        await new Promise<void>(resolve => { release = resolve; });
        return FakePlaceStore.prototype.save.apply(s.places, args);
      });
      s.view().scrollTo(0.7);
      s.reader.destroy();
      const next = setupFull({ readerOptions: { places: s.places } });
      await next.reader.open();
      expect(next.view().place()!.pos).toBeCloseTo(0.7, 1);
      release();
      await settle();
      expect((await s.places.load(HASH)).own!.pos).toBeCloseTo(0.7, 1);
    });

    it("isn't overwritten by a jump that fails", async () => {
      const s = setupFull();
      s.places.saveFrom("Computer a1b2", book, { at: null, pos: 0.6 });
      const goTo = vi.spyOn(FakeBookView.prototype, "goTo").mockRejectedValue(new Error("no such page"));
      try {
        await s.reader.open();
        expect(s.bannerText()).toContain("Go to 60 %, where you were"); // as it couldn't be restored
        expect(s.notify).toHaveBeenLastCalledWith("The place where you were couldn't be opened: no such page");
        await s.reader.goToPos(0.3);
        s.reader.destroy();
        await settle();
        expect((await s.places.load(HASH)).own!.pos).toBe(0.6);
      } finally {
        goTo.mockRestore();
      }
    });
  });

  it("keeps settings that can't be stored, for this book and the next (F48)", async () => {
    const full = { getItem: (key: string) => localStorage.getItem(key), setItem() { throw new Error("full"); } } as unknown as Storage;
    const tell = vi.fn();
    const settings = new Settings(full, null, tell);
    const s = setupFull({ pdf: true, readerOptions: { settings } });
    await s.reader.open();
    s.pressBtn("Appearance", s.topBar());
    s.pressBtn("Sepia", document.querySelector(".ver-sheet")!);
    s.view().pinch(1.6);
    const brightness = document.querySelector<HTMLInputElement>('input[aria-label="Brightness"]')!;
    brightness.value = "60";
    brightness.dispatchEvent(new Event("input"));
    s.pressBtn("On", document.querySelector(".ver-sheet")!); // Crop margins
    expect(tell.mock.calls).toEqual([["Your reader settings couldn't be saved, and are lost when Obsidian closes: full"]]);
    Object.defineProperty(full, "setItem", { value: (key: string, value: string) => localStorage.setItem(key, value) });
    s.reader.destroy();

    const next = setupFull({ pdf: true, readerOptions: { settings } });
    await next.reader.open();
    expect(next.view().appearance).toMatchObject({ theme: "sepia", zoom: 1.6, crop: true });
    expect(next.root.style.getPropertyValue("--ver-brightness")).toBe("0.6");
    next.view().select("He counted the steps");
    next.pressBtn("Green", next.selectionBar());
    expect(JSON.parse(localStorage.getItem("ver-reader-settings")!)).toMatchObject({ theme: "sepia", brightness: 0.6, lastColor: "green" });
  });

  it("uses what is chosen in Appearance while the book is still being read", async () => {
    let arrive!: () => void;
    const s = setupFull({ pdf: true, readerOptions: { read: () => new Promise(resolve => { arrive = () => resolve(DATA.slice(0)); }) } });
    const opening = s.reader.open();
    s.pressBtn("Appearance", s.topBar());
    s.pressBtn("On", document.querySelector(".ver-sheet")!); // Crop margins
    arrive();
    await opening;
    expect(s.view().appearance).toMatchObject({ crop: true });
    expect(JSON.parse(localStorage.getItem(`ver-pdf-${HASH}`)!).crop).toBe(true);
  });

  it("opens a book that couldn't be read once it can, and has no contents or search before", async () => {
    const read = vi.fn(async () => DATA.slice(0)).mockRejectedValueOnce(new Error("not downloaded"));
    const s = setupFull({ readerOptions: { read } });
    const button = () => s.topBar().querySelector<HTMLButtonElement>("[aria-label=Contents]")!;
    await s.reader.open();
    expect(s.root.querySelector(".ver-message")!.textContent).toContain("not downloaded");
    expect(button().disabled).toBe(true);
    await s.reader.open();
    expect(s.reader.book).not.toBeNull();
    expect(s.root.querySelector(".ver-message")!.textContent).toBe("");
    expect(button().disabled).toBe(false);
    await s.reader.open();
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("doesn't add a highlight twice if the view tells of the same selection again after a failure", async () => {
    const s = setupFull();
    await s.reader.open();
    const add = FakeHighlightStore.prototype.add.bind(s.store);
    vi.spyOn(s.store, "add").mockImplementationOnce(async (...args) => {
      await add(...args);
      vi.spyOn(s.store, "load").mockRejectedValueOnce(new Error("busy"));
      throw new Error("answer lost");
    });
    s.view().select("He counted the steps");
    s.pressBtn("Yellow", s.selectionBar());
    await settle();
    s.view().select("He counted the steps");
    s.pressBtn("Yellow", s.selectionBar());
    await settle();
    expect(s.store.all[0]!.highlights).toHaveLength(1);
  });

  it("lets go of a selection that can't be saved with a tap on the text", async () => {
    const s = setupFull();
    await s.reader.open();
    vi.spyOn(s.store, "add").mockRejectedValue(new Error("read-only"));
    s.view().select("He counted the steps");
    s.pressBtn("Yellow", s.selectionBar());
    await settle();
    s.view().clearSelection();
    await settle();
    expect(s.selectionBar().classList.contains("is-hidden")).toBe(false);
    s.view().tap();
    expect(s.selectionBar().classList.contains("is-hidden")).toBe(true);
    expect(s.topBar().classList.contains("is-hidden")).toBe(false);
  });

  it("can change a highlight again after a refusal because the note had another one", async () => {
    const s = setupFull();
    await s.reader.open();
    s.view().select("He counted the steps");
    s.pressBtn("Yellow", s.selectionBar());
    await settle();
    const stored = s.store.all[0]!.highlights[0]!;
    s.view().tap(stored.id);
    stored.color = "red";
    s.store.changed(HASH);
    await settle();
    for (const color of ["green", "green"]) {
      s.view().tap(stored.id);
      s.pressBtn("Green", s.highlightBar());
      await settle();
      if (stored.color !== color) expect(s.highlightBar().classList.contains("is-hidden")).toBe(true);
    }
    expect(s.store.all[0]!.highlights[0]!.color).toBe("green");
  });

  it("offers Undo until it has worked or was dismissed, once it has failed", async () => {
    const s = setupFull();
    await s.reader.open();
    const remove = async (quote: string) => {
      s.view().select(quote);
      s.pressBtn("Yellow", s.selectionBar());
      await settle();
      s.view().tap(s.reader.highlights[0]!.id);
      s.pressBtn("Delete", s.highlightBar());
      await vi.advanceTimersByTimeAsync(1000);
    };
    const banners = () => s.root.querySelector(".ver-banners")!;
    await remove("He counted the steps");
    const add = vi.spyOn(s.store, "add").mockRejectedValueOnce(new Error("busy"));
    s.pressBtn("Undo", banners());
    await vi.advanceTimersByTimeAsync(60_000);
    s.pressBtn("Undo", banners());
    await vi.advanceTimersByTimeAsync(1000);
    expect(s.reader.highlights).toHaveLength(1);
    expect(s.bannerText()).toBe("");
    s.view().tap(s.reader.highlights[0]!.id);
    s.pressBtn("Delete", s.highlightBar());
    await vi.advanceTimersByTimeAsync(1000);
    add.mockRejectedValueOnce(new Error("busy"));
    s.pressBtn("Undo", banners());
    await settle();
    s.pressBtn("Dismiss", banners());
    expect(s.bannerText()).toBe("");
  });

  it("keeps a deletion that couldn't be undone, whatever happens to a later one, and each has its own time (F18)", async () => {
    const s = setupFull();
    await s.reader.open();
    const banners = s.root.querySelector<HTMLElement>(".ver-banners")!;
    const remove = async (quote: string) => {
      s.view().select(quote);
      s.pressBtn("Yellow", s.selectionBar());
      await vi.advanceTimersByTimeAsync(0);
      s.view().tap(s.reader.highlights.find(h => h.quote === quote)!.id);
      s.pressBtn("Delete", s.highlightBar());
      await vi.advanceTimersByTimeAsync(0);
    };
    await remove("He counted the steps");
    vi.spyOn(s.store, "add").mockRejectedValueOnce(new Error("busy"));
    s.pressBtn("Undo", banners);
    await vi.advanceTimersByTimeAsync(0);
    await remove("The boat put in at dusk");
    s.pressBtn("Undo", banners.querySelector(".ver-banner")!); // the later one's
    await vi.advanceTimersByTimeAsync(10_000);
    expect(s.reader.highlights.map(h => h.quote)).toEqual(["The boat put in at dusk"]);
    expect(s.bannerText()).toBe("A deleted highlight couldn't be restored.UndoDismiss");
    s.pressBtn("Undo", banners);
    await vi.advanceTimersByTimeAsync(0);
    expect(s.reader.highlights).toHaveLength(2);
    expect(s.bannerText()).toBe("");

    await remove("The boat put in at dusk");
    await vi.advanceTimersByTimeAsync(4000);
    await remove("He counted the steps");
    expect(s.bannerText()).toContain("2 highlights deleted.");
    await vi.advanceTimersByTimeAsync(3000);
    expect(s.bannerText()).toContain("Highlight deleted.");
    await vi.advanceTimersByTimeAsync(3000);
    expect(s.bannerText()).toBe("");
  });

  /** A highlight with this comment, just deleted. */
  const removeWith = async (comment: string) => {
    const s = setupFull();
    await s.reader.open();
    const highlight = { ...newHighlight(s.view().content.capture(...s.view().content.find("He counted the steps"))), comment };
    await s.store.add(s.reader.book!, highlight);
    await settle();
    s.view().tap(highlight.id);
    s.pressBtn("Delete", s.highlightBar());
    await vi.advanceTimersByTimeAsync(0);
    const undo = async () => {
      s.pressBtn("Undo", s.root.querySelector(".ver-banners")!);
      await vi.advanceTimersByTimeAsync(0);
    };
    const comments = () => s.store.all[0]!.highlights.map(h => h.comment);
    return { ...s, highlight, undo, comments };
  };

  it("restores a deleted highlight beside the one that another device has brought back (F60)", async () => {
    const other = await removeWith("Mine");
    await other.store.add(other.reader.book!, { ...other.highlight, comment: "From sync" });
    // Written, but reported as failed, and then the note can't be read either: trying again adds no third.
    const { load, add } = { load: other.store.load.bind(other.store), add: other.store.add.bind(other.store) };
    vi.spyOn(other.store, "add").mockImplementationOnce(async (...args) => { await add(...args); throw new Error("ack"); });
    let loads = 0;
    const loading = vi.spyOn(other.store, "load").mockImplementation(async book => {
      if (++loads === 2) throw new Error("busy");
      return load(book);
    });
    await other.undo();
    loading.mockRestore();
    expect(other.bannerText()).toContain("couldn't be restored");
    await other.undo();
    expect(other.comments()).toEqual(["From sync", "Mine"]);
    expect(new Set(other.store.all[0]!.highlights.map(h => h.id)).size).toBe(2);
    expect(other.notify).toHaveBeenLastCalledWith("The highlight was back already, with another comment. Both are there now.");
    expect(other.bannerText()).toBe("");

    for (const [mine, theirs] of [["Mine", "Mine"], ["", "From sync"]] as const) {
      const same = await removeWith(mine);
      await same.store.add(same.reader.book!, { ...same.highlight, comment: theirs });
      await same.undo();
      expect(same.comments()).toEqual([theirs]);
      expect(same.notify).not.toHaveBeenCalled();
      expect(same.bannerText()).toBe("");
    }
  });

  it.each([
    ["Mine", "From sync"],
    ["    code", "code"],
  ])("restores %j beside %j if a sync brings that back during Undo (F60)", async (mine, theirs) => {
    for (const moment of ["before the add", "between the add and the load"]) {
      const s = await removeWith(mine);
      const { add, load } = { add: s.store.add.bind(s.store), load: s.store.load.bind(s.store) };
      if (moment === "before the add") {
        vi.spyOn(s.store, "add").mockImplementationOnce(async (book, highlight) => {
          await add(book, { ...s.highlight, comment: theirs });
          await add(book, highlight);
        });
      } else {
        vi.spyOn(s.store, "load").mockImplementationOnce(async book => {
          s.store.all[0]!.highlights[0]!.comment = theirs;
          return load(book);
        });
      }
      await s.undo();
      expect(s.comments(), moment).toEqual([theirs, mine]);
      expect(s.notify.mock.calls).toEqual([["The highlight was back already, with another comment. Both are there now."]]);
      expect(s.bannerText()).toBe("");
    }
  });

  it("keeps Undo until the note shows the highlight, and adds none twice (F60)", async () => {
    const s = await removeWith("Mine");
    const message = () => s.root.querySelector(".ver-message")!.textContent;
    const load = vi.spyOn(s.store, "load").mockRejectedValueOnce(new Error("busy"));
    await s.undo();
    expect(message()).toMatch(/^It isn't known whether the highlight was saved/);
    expect(s.bannerText()).toContain("couldn't be restored");
    await s.undo();
    expect(s.comments()).toEqual(["Mine"]);
    expect(s.bannerText()).toBe("");
    expect(message()).toBe("");
    load.mockRestore();

    const gone = await removeWith("Mine");
    vi.spyOn(gone.store, "add").mockResolvedValueOnce();
    await gone.undo();
    expect(gone.root.querySelector(".ver-message")!.textContent).toMatch(/^The highlight couldn't be restored/);
    await gone.undo();
    expect(gone.comments()).toEqual(["Mine"]);
  });

  it("takes a comment for the same one if only the store has changed it in writing (F60)", async () => {
    const s = await removeWith("one\r\ntwo\rthree \ud83d");
    const add = s.store.add.bind(s.store);
    vi.spyOn(s.store, "add").mockImplementation((book, highlight) => add(book, { ...highlight, comment: "one\ntwo\nthree \ufffd" }));
    await s.undo();
    expect(s.comments()).toEqual(["one\ntwo\nthree \ufffd"]);
    expect(s.notify).not.toHaveBeenCalled();
  });

  it("gives a highlight the colour chosen last, also if an earlier try was saved after all (F60)", async () => {
    const s = setupFull();
    await s.reader.open();
    const add = s.store.add.bind(s.store);
    vi.spyOn(s.store, "add").mockImplementationOnce(async (...args) => {
      await add(...args);
      vi.spyOn(s.store, "load").mockRejectedValueOnce(new Error("busy"));
      throw new Error("ack");
    });
    s.view().select("He counted the steps");
    s.pressBtn("Yellow", s.selectionBar());
    await settle();
    s.pressBtn("Green", s.selectionBar());
    await settle();
    expect(s.store.all[0]!.highlights).toMatchObject([{ color: "green" }]);
    expect(s.reader.highlights).toMatchObject([{ color: "green" }]);
  });

  it("doesn't take a comment for saved if the note got the highlight with another one meanwhile (F60)", async () => {
    const s = setupFull();
    await s.reader.open();
    const add = s.store.add.bind(s.store);
    vi.spyOn(s.store, "add").mockImplementationOnce(async (book, highlight) => {
      await add(book, { ...highlight, comment: "From sync" });
      await add(book, highlight);
    });
    s.view().select("He counted the steps");
    s.pressBtn("Comment", s.selectionBar());
    document.querySelector<HTMLTextAreaElement>(".ver-comment-input")!.value = "Mine";
    s.pressBtn("Save", document.querySelector(".ver-sheet")!);
    await settle();
    expect(document.querySelector(".ver-comment-theirs")!.textContent).toBe("From sync");
    expect(document.querySelector<HTMLTextAreaElement>(".ver-comment-input")!.value).toBe("Mine");
    s.pressBtn("Replace with mine", document.querySelector(".ver-sheet")!);
    await settle();
    expect(s.store.all[0]!.highlights).toMatchObject([{ comment: "Mine" }]);
  });

  it.each([false, true])("shows in the open Appearance sheet what another window has changed (F62), PDF: %s", async pdf => {
    const settings = new Settings(localStorage, window, () => {});
    const s = setupFull({ pdf, readerOptions: { settings } });
    await s.reader.open();
    s.pressBtn("Appearance", s.topBar());
    const sheet = document.querySelector(".ver-sheet")!;
    const shown = () => Object.fromEntries([
      ...[...sheet.querySelectorAll('[role="radiogroup"]')].map(group => [group.getAttribute("aria-label"), group.querySelector<HTMLInputElement>("input:checked")?.value]),
      ...[...sheet.querySelectorAll('input[type="range"]')].map(input => [input.getAttribute("aria-label"), input.getAttribute("aria-valuetext")]),
    ]);
    const focused = sheet.querySelector<HTMLInputElement>('input[value="obsidian"]')!;
    focused.focus();
    const store = (key: string, value: object) => {
      localStorage.setItem(key, JSON.stringify(value));
      window.dispatchEvent(new StorageEvent("storage", { key }));
    };
    store("ver-reader-settings", {
      theme: "sepia", brightness: 0.5, fontSize: 1.5, font: "serif", weight: 600, lineSpacing: 1.8, margin: 0.2, hyphenate: true, originalColors: true,
    });
    store(`ver-pdf-${HASH}`, { zoom: 2, crop: true });
    const written = vi.spyOn(Storage.prototype, "setItem");
    expect(shown()).toEqual({
      "Theme": "sepia", "Brightness": "50 %",
      ...pdf ? { "Zoom": "200 %", "Crop margins": "on", "Original colours": "on" }
        : { "Font size": "150 %", "Font": "serif", "Weight": "600", "Line spacing": "1.8", "Margins": "20 %", "Hyphenation": "on" },
    });
    expect(document.activeElement).toBe(focused);
    expect(written).not.toHaveBeenCalled();
    written.mockRestore();
    settings.destroy();
  });

  it("listens to the window that its tab was moved to, and no more to the first (F53)", async () => {
    const s = setupFull();
    await s.reader.open();
    s.view().select("He counted the steps");
    s.pressBtn("Comment", s.selectionBar());
    document.querySelector<HTMLTextAreaElement>(".ver-comment-input")!.value = "Mine";
    const frame = document.body.appendChild(document.createElement("iframe"));
    const [win, doc] = [frame.contentWindow!, frame.contentDocument!];
    doc.body.append(s.root);
    s.reader.windowChanged();
    await settle();
    expect(document.querySelector(".ver-sheet")).toBeNull();
    expect(s.reader.highlights).toMatchObject([{ comment: "Mine" }]);

    const save = vi.spyOn(s.places, "save");
    s.view().scrollTo(0.4);
    window.dispatchEvent(new Event("pagehide"));
    await vi.advanceTimersByTimeAsync(0);
    expect(save).not.toHaveBeenCalled();
    win.dispatchEvent(new Event("pagehide"));
    await vi.advanceTimersByTimeAsync(0);
    expect(save).toHaveBeenCalledOnce();

    s.reader.toggleFullScreen();
    expect(s.onFullScreen).toHaveBeenLastCalledWith(true);
    Object.defineProperty(s.root, "offsetWidth", { value: 100 });
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(s.onFullScreen).toHaveBeenLastCalledWith(true);
    doc.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(s.onFullScreen).toHaveBeenLastCalledWith(false);
    s.reader.destroy();
  });

  it("applies queued recolour before finishing Adjust when another store op is pending (F30)", async () => {
    const s = setupFull();
    await s.reader.open();
    s.view().select("He counted the steps");
    s.pressBtn("Yellow", s.selectionBar());
    await settle();
    const id = s.reader.highlights[0]!.id;

    s.view().tap(id);
    const origLoad = s.store.load.bind(s.store);
    let releaseReload!: () => void;
    const loadSpy = vi.spyOn(s.store, "load").mockImplementationOnce(async book => {
      await new Promise<void>(resolve => { releaseReload = resolve; });
      return origLoad(book);
    });

    // Trigger a reload that holds the serialized store queue open.
    s.store.changed(HASH);
    await vi.waitFor(() => expect(loadSpy).toHaveBeenCalledTimes(1));

    // Queue a recolour to Green, start Adjust, drop a handle, and press Done before the reload resolves.
    s.pressBtn("Green", s.highlightBar());
    s.pressBtn("Adjust", s.highlightBar());
    s.view().drop("The numbers never agreed.");
    const adjustBar = s.root.querySelector<HTMLElement>(".ver-mode-bar.is-adjust")!;
    s.pressBtn("Done", adjustBar);

    releaseReload();
    await settle();
    expect(s.store.all[0]?.highlights[0]?.color).toBe("green");
    expect(s.store.all[0]?.highlights[0]?.quote).toBe("The numbers never agreed.");
  });

  it("keeps highlight bar hidden and saves adjustment when started during a pending recolour (F28)", async () => {
    const runCase = async (releaseBeforeDone: boolean) => {
      const s = setupFull();
      await s.reader.open();
      s.view().select("He counted the steps");
      s.pressBtn("Yellow", s.selectionBar());
      await settle();
      const id = s.reader.highlights[0]!.id;

      s.view().tap(id);
      const origUpdate = s.store.update.bind(s.store);
      let releaseUpdate!: () => void;
      const updateSpy = vi.spyOn(s.store, "update").mockImplementationOnce(async (book, shown, change) => {
        await new Promise<void>(resolve => { releaseUpdate = resolve; });
        return origUpdate(book, shown, change);
      });

      s.pressBtn("Green", s.highlightBar());
      await vi.waitFor(() => expect(updateSpy).toHaveBeenCalledTimes(1));

      s.pressBtn("Adjust", s.highlightBar());
      s.view().drop("The numbers never agreed.");

      const adjustBar = s.root.querySelector<HTMLElement>(".ver-mode-bar.is-adjust")!;
      if (releaseBeforeDone) {
        releaseUpdate();
        await settle();
        expect(s.highlightBar().classList.contains("is-hidden")).toBe(true);
        expect(adjustBar.classList.contains("is-hidden")).toBe(false);
        s.pressBtn("Done", adjustBar);
      } else {
        s.pressBtn("Done", adjustBar);
        releaseUpdate();
      }
      await settle();
      expect(s.store.all[0]?.highlights[0]?.color).toBe("green");
      expect(s.store.all[0]?.highlights[0]?.quote).toBe("The numbers never agreed.");
    };

    await runCase(true);
    await runCase(false);
  });

  it("deletes the highlight even if the highlight bar closes while an earlier store op is pending (F31)", async () => {
    const s = setupFull();
    await s.reader.open();
    s.view().select("He counted the steps");
    s.pressBtn("Yellow", s.selectionBar());
    await settle();
    const id = s.reader.highlights[0]!.id;

    s.view().tap(id);
    const origLoad = s.store.load.bind(s.store);
    let releaseReload!: () => void;
    const loadSpy = vi.spyOn(s.store, "load").mockImplementationOnce(async book => {
      await new Promise<void>(resolve => { releaseReload = resolve; });
      return origLoad(book);
    });

    s.store.changed(HASH);
    await vi.waitFor(() => expect(loadSpy).toHaveBeenCalledTimes(1));

    s.pressBtn("Delete", s.highlightBar());
    s.view().tap(null);
    expect(s.highlightBar().classList.contains("is-hidden")).toBe(true);

    releaseReload();
    await settle();
    expect(s.store.all[0]?.highlights).toHaveLength(0);
    expect(s.bannerText()).toContain("Undo");

    s.pressBtn("Undo", s.root.querySelector(".ver-banners")!);
    await settle();
    expect(s.store.all[0]?.highlights).toHaveLength(1);
    expect(s.store.all[0]?.highlights[0]?.id).toBe(id);
  });

  it("deletes both highlights when deleting a second highlight while a first delete is queued and restores both via Undo (F31, F35)", async () => {
    const s = setupFull();
    await s.reader.open();
    s.view().select("He counted the steps");
    s.pressBtn("Comment", s.selectionBar());
    document.querySelector<HTMLTextAreaElement>(".ver-comment-input")!.value = "First note";
    s.pressBtn("Save", document.querySelector(".ver-sheet")!);
    await settle();
    s.view().select("The boat put in at dusk");
    s.pressBtn("Comment", s.selectionBar());
    document.querySelector<HTMLTextAreaElement>(".ver-comment-input")!.value = "Second note";
    s.pressBtn("Save", document.querySelector(".ver-sheet")!);
    await settle();
    expect(s.reader.highlights).toHaveLength(2);
    const [first, second] = s.reader.highlights;

    const origLoad = s.store.load.bind(s.store);
    let releaseReload!: () => void;
    const loadSpy = vi.spyOn(s.store, "load").mockImplementationOnce(async book => {
      await new Promise<void>(resolve => { releaseReload = resolve; });
      return origLoad(book);
    });

    s.store.changed(HASH);
    await vi.waitFor(() => expect(loadSpy).toHaveBeenCalledTimes(1));

    s.view().tap(first!.id);
    s.pressBtn("Delete", s.highlightBar());
    s.view().tap(second!.id);
    s.pressBtn("Delete", s.highlightBar());

    releaseReload();
    await vi.advanceTimersByTimeAsync(1000);
    expect(s.store.all[0]?.highlights).toHaveLength(0);
    expect(s.bannerText()).toContain("2 highlights deleted.");
    expect(s.bannerText()).toContain("Undo");

    s.pressBtn("Undo", s.root.querySelector(".ver-banners")!);
    await vi.advanceTimersByTimeAsync(1000);
    expect(s.store.all[0]?.highlights).toHaveLength(1);
    expect(s.store.all[0]?.highlights[0]?.id).toBe(second!.id);
    expect(s.store.all[0]?.highlights[0]?.comment).toBe("Second note");
    expect(s.bannerText()).toContain("Undo");

    s.pressBtn("Undo", s.root.querySelector(".ver-banners")!);
    await vi.advanceTimersByTimeAsync(1000);
    expect(s.store.all[0]?.highlights).toHaveLength(2);
    expect(s.store.all[0]?.highlights.find(h => h.id === first!.id)?.comment).toBe("First note");
    expect(s.store.all[0]?.highlights.find(h => h.id === second!.id)?.comment).toBe("Second note");
    expect(s.bannerText()).not.toContain("Undo");
  });

  it("never substitutes a reloaded selectedHighlight in queued Delete or Recolour (F19)", async () => {
    // Case 1: queued Delete must fail conflict check instead of deleting an unseen owner edit.
    const s = setupFull();
    await s.reader.open();
    s.view().select("He counted the steps");
    s.pressBtn("Yellow", s.selectionBar());
    await settle();
    const id = s.reader.highlights[0]!.id;

    s.view().tap(id);
    s.store.all[0]!.highlights[0]!.comment = "Owner edit";
    s.store.changed(HASH);
    await settle();

    const origLoad = s.store.load.bind(s.store);
    let releaseReload!: () => void;
    const loadSpy = vi.spyOn(s.store, "load").mockImplementationOnce(async book => {
      await new Promise<void>(resolve => { releaseReload = resolve; });
      return origLoad(book);
    });
    s.store.changed(HASH);
    await vi.waitFor(() => expect(loadSpy).toHaveBeenCalledTimes(1));

    s.pressBtn("Delete", s.highlightBar());
    s.view().tap(null);
    s.view().tap(id);
    releaseReload();
    await settle();

    expect(s.store.all[0]?.highlights).toHaveLength(1);
    expect(s.store.all[0]?.highlights[0]?.comment).toBe("Owner edit");
    expect(s.bannerText()).not.toContain("Undo");

    // Case 2: queued Recolour must fail conflict check instead of overwriting an unseen owner edit.
    const s2 = setupFull();
    await s2.reader.open();
    s2.view().select("He counted the steps");
    s2.pressBtn("Yellow", s2.selectionBar());
    await settle();
    const id2 = s2.reader.highlights[0]!.id;

    s2.view().tap(id2);
    s2.store.all[0]!.highlights[0]!.comment = "Owner edit";
    s2.store.changed(HASH);
    await settle();

    const origLoad2 = s2.store.load.bind(s2.store);
    let releaseReload2!: () => void;
    const loadSpy2 = vi.spyOn(s2.store, "load").mockImplementationOnce(async book => {
      await new Promise<void>(resolve => { releaseReload2 = resolve; });
      return origLoad2(book);
    });
    s2.store.changed(HASH);
    await vi.waitFor(() => expect(loadSpy2).toHaveBeenCalledTimes(1));

    s2.pressBtn("Green", s2.highlightBar());
    s2.view().tap(null);
    s2.view().tap(id2);
    releaseReload2();
    await settle();

    expect(s2.store.all[0]?.highlights[0]?.color).toBe("yellow");
    expect(s2.store.all[0]?.highlights[0]?.comment).toBe("Owner edit");
  });

  it("samples live view place on destroy before a debounced onPlace settles (F38)", async () => {
    let suppressPlace = false;
    const rawView = new FakeBookView();
    const origOnPlace = rawView.onPlace.bind(rawView);
    vi.spyOn(rawView, "onPlace").mockImplementation(listener => origOnPlace(place => {
      if (!suppressPlace) listener(place);
    }));

    const s = setupFull({ readerOptions: { createView: () => () => rawView } });
    await s.reader.open();
    suppressPlace = true;

    rawView.scrollTo(0.8);
    expect(rawView.place()!.pos).toBeCloseTo(0.8, 1);

    s.reader.destroy();
    await settle();

    expect((await s.places.load(HASH)).own?.pos).toBeCloseTo(0.8, 1);
  });

  it("saves live place after goToPos(0) before onPlace settles (F38)", async () => {
    let suppressPlace = false;
    const rawView = new FakeBookView();
    const origOnPlace = rawView.onPlace.bind(rawView);
    vi.spyOn(rawView, "onPlace").mockImplementation(listener => origOnPlace(place => {
      if (!suppressPlace) listener(place);
    }));

    const places = new FakePlaceStore();
    await places.save({ path: "Books/sample.epub", sha256: HASH, title: "Sample", author: "" }, { at: null, pos: 0.5 });

    const s = setupFull({ readerOptions: { places, createView: () => () => rawView } });
    suppressPlace = true;
    await s.reader.goToPos(0);
    expect(rawView.place()?.pos).toBe(0);
    await s.reader.flushPlace();
    s.pressBtn("Dismiss", s.root.querySelector(".ver-banners")!);

    s.reader.destroy();
    await settle();

    expect((await places.load(HASH)).own?.pos).toBe(0);
  });

  it("does not dismiss the other-device reading-place offer on layout-only onPlace reports (F32)", async () => {
    const s = setupFull();
    s.places.saveFrom("Computer a1b2", { path: "Books/test.epub", sha256: HASH, title: "test", author: "" }, { at: null, pos: 0 }, "2026-01-01T10:00:00Z");
    s.places.saveFrom("iPhone x9z8", { path: "Books/test.epub", sha256: HASH, title: "test", author: "" }, { at: null, pos: 0.6 }, "2026-01-02T10:00:00Z");

    await s.reader.open();
    expect(s.bannerText()).toContain("Go to 60 %, from iPhone x9z8");

    const layoutPlace = { at: "0", pos: 0, chapter: "Arrival", page: null };
    const tellPlace = (place: typeof layoutPlace) => {
      (s.view() as unknown as { listeners: { place: { tell(p: typeof place): void } } }).listeners.place.tell(place);
    };
    tellPlace(layoutPlace);
    tellPlace(layoutPlace);
    tellPlace(layoutPlace);
    expect(s.bannerText()).toContain("Go to 60 %, from iPhone x9z8");

    s.view().scrollTo(0.2);
    expect(s.bannerText()).not.toContain("Go to 60 %, from iPhone x9z8");
  });

  describe("a newer place of another device that is synced after opening", () => {
    const book = { path: "Books/test.epub", sha256: HASH, title: "test", author: "" };
    const at = (hour: number) => `2026-01-02T${hour}:00:00Z`;
    const opened = async () => {
      const s = setupFull();
      s.places.saveFrom("Computer a1b2", book, { at: null, pos: 0.2 }, at(10));
      await s.reader.open();
      expect(s.bannerText()).toBe("");
      return s;
    };

    it("is offered in the open book, then an even newer one, and not again once dismissed", async () => {
      const s = await opened();
      s.places.saveFrom("iPhone x9z8", book, { at: null, pos: 0.5 }, at(11));
      await settle();
      expect(s.bannerText()).toContain("Go to 50 %, from iPhone x9z8");
      s.places.saveFrom("iPhone x9z8", book, { at: null, pos: 0.6 }, at(12));
      await settle();
      expect(s.bannerText()).toContain("Go to 60 %");
      expect(s.root.querySelectorAll(".ver-banner")).toHaveLength(1);

      s.pressBtn("Dismiss", s.root);
      s.places.saveFrom("iPhone x9z8", { ...book, sha256: "0".repeat(64) }, { at: null, pos: 0.7 }, at(13));
      await settle();
      expect(s.bannerText()).toBe("");
      s.places.saveFrom("iPhone x9z8", book, { at: null, pos: 0.8 }, at(14));
      await settle();
      s.pressBtn("Go", s.root);
      await settle();
      expect(s.view().place()!.pos).toBeCloseTo(0.8, 1);
      expect(s.bannerText()).toBe("");
    });

    it("isn't if it is older than this device's or near it", async () => {
      const s = await opened();
      s.places.saveFrom("iPhone x9z8", book, { at: null, pos: 0.5 }, "2026-01-01T10:00:00Z");
      await settle();
      s.places.saveFrom("iPhone x9z8", book, { at: null, pos: 0.205 }, at(11));
      await settle();
      expect(s.bannerText()).toBe("");
    });

    it("that can't be read is told to the owner, once, and offered as soon as it can be", async () => {
      const s = await opened();
      const load = vi.spyOn(s.places, "load").mockRejectedValue(new Error("busy"));
      for (const hour of [11, 12]) {
        s.places.saveFrom("iPhone x9z8", book, { at: null, pos: 0.5 }, at(hour));
        await settle();
      }
      expect(load).toHaveBeenCalledTimes(2);
      expect(s.bannerText()).toBe("");
      expect(s.notify.mock.calls).toEqual([["Your saved reading place couldn't be loaded: busy"]]);
      load.mockRestore();
      s.places.saveFrom("iPhone x9z8", { ...book, sha256: "0".repeat(64) }, { at: null, pos: 0.7 }, at(13));
      await settle();
      expect(s.bannerText()).toContain("Go to 50 %, from iPhone x9z8");
    });

    it("is offered, after this device's own, if the places couldn't be read at opening", async () => {
      for (const own of [null, 0.4]) {
        const s = setupFull();
        if (own) s.places.saveFrom("Computer a1b2", book, { at: null, pos: own }, at(10));
        vi.spyOn(s.places, "load").mockRejectedValueOnce(new Error("busy"));
        await s.reader.open();
        expect(s.bannerText()).toBe("");
        s.places.saveFrom("iPhone x9z8", book, { at: null, pos: 0.7 }, at(11));
        await settle();
        if (own) {
          expect(s.bannerText()).toContain("Go to 40 %, where you were");
          s.pressBtn("Dismiss", s.root.querySelector(".ver-banners")!);
        }
        expect(s.bannerText()).toContain("Go to 70 %, from iPhone x9z8");
        expect(s.notify).toHaveBeenCalledOnce();
      }
    });

    it("is the newest one, however slowly and in whatever order the store answers", async () => {
      for (const isOpen of [true, false]) {
        const places = new FakePlaceStore();
        const answers: (() => void)[] = [];
        let atOnce = true;
        const { load } = places;
        places.load = async sha256 => {
          const found = await load.call(places, sha256);
          if (!atOnce) await new Promise<void>(resolve => { answers.push(resolve); });
          return found;
        };
        const keeper = keeperOf(places, HASH);
        keeper.join(() => {}, () => {});
        await keeper.open();
        if (isOpen) keeper.arrived(0);
        atOnce = false;
        places.saveFrom("iPhone x9z8", book, { at: null, pos: 0.6 }, at(11));
        await settle();
        places.saveFrom("iPhone x9z8", book, { at: null, pos: 0.8 }, at(12));
        await settle();
        while (answers.length) { // the last one first
          answers.pop()!();
          await settle();
        }
        if (!isOpen) keeper.arrived(0);
        expect(keeper.offer?.place.pos).toBe(0.8);
      }
    });

    it("waits for the next opening once the owner has moved, also while it is being read", async () => {
      for (const moveFirst of [true, false]) {
        const s = await opened();
        if (moveFirst) s.view().scrollTo(0.3);
        s.places.saveFrom("iPhone x9z8", book, { at: null, pos: 0.6 }, "2099-01-01T10:00:00Z");
        if (!moveFirst) s.view().scrollTo(0.3);
        await settle();
        expect(s.bannerText()).toBe("");
        s.reader.destroy();
        await settle();
        const next = setupFull({ readerOptions: { places: s.places } });
        await next.reader.open();
        expect(next.bannerText()).toContain("Go to 60 %");
        next.reader.destroy();
      }
    });

    it("is still the only one offered if the view shows text far above the place it opened at", async () => {
      const s = setupFull({ readerOptions: { createView: () => container => {
        const view = new FakeBookView(BOOK, container);
        const { place } = view;
        view.place = () => { const seen = place.call(view); return seen && { ...seen, pos: Math.max(0, seen.pos - 0.1) }; };
        return view;
      } } });
      s.places.saveFrom("Computer a1b2", book, { at: null, pos: 0.5 }, at(10));
      await s.reader.open();
      expect(s.bannerText()).toBe(""); // not this device's own
      s.places.saveFrom("iPhone x9z8", book, { at: null, pos: 0.8 }, at(11));
      await settle();
      expect(s.bannerText()).toContain("Go to 80 %");
    });

    it("is offered where the book opens if it comes while the first places are still being read", async () => {
      const s = setupFull();
      s.places.saveFrom("Computer a1b2", book, { at: null, pos: 0.2 }, at(10));
      const { load } = s.places;
      let answer = () => {};
      const answered = new Promise<void>(resolve => { answer = resolve; });
      const first = vi.spyOn(s.places, "load").mockImplementationOnce(async sha256 => {
        const found = await load.call(s.places, sha256);
        await answered;
        return found;
      });
      const opening = s.reader.open();
      await vi.waitFor(() => expect(first).toHaveBeenCalled());
      s.places.saveFrom("iPhone x9z8", book, { at: null, pos: 0.6 }, at(11));
      answer();
      await opening;
      await settle();
      expect(s.view().place()!.pos).toBeCloseTo(0.2, 1);
      expect(s.bannerText()).toContain("Go to 60 %");
    });
  });
});

it("has the colours of THEMES in its stylesheet", () => {
  const css = readFileSync("src/shell/shell.css", "utf8");
  for (const [name, { background, text, link }] of Object.entries(THEMES)) {
    expect(css.match(new RegExp(`data-theme="${name}"\\] \\{([^}]*)`))![1]).toMatch(new RegExp(`--ver-page: ${background};\\s+--ver-ink: ${text};\\s+--ver-link: ${link};`));
  }
});

describe("hashes and ids", () => {
  it("gives the same hash without crypto.subtle", async () => {
    expect(await sha256Hex(DATA)).toBe(HASH);
    vi.stubGlobal("crypto", { getRandomValues: crypto.getRandomValues.bind(crypto) });
    expect(await sha256Hex(DATA)).toBe(HASH);
  });

  it("makes ids and times in the agreed form", () => {
    const ids = Array.from({ length: 500 }, newId);
    expect(new Set(ids).size).toBe(500);
    for (const id of ids) expect(id).toMatch(/^[0-9a-z]{10}$/);
    expect(newHighlight(CAPTURE).created).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
  });
});

it("commits one position jump and returns to the pre-drag point despite a late place event", async () => {
  const s = setup();
  await s.reader.open();
  s.view.scrollTo(0.12);
  const from = s.view.place()!;
  const input = s.root.querySelector<HTMLInputElement>('input[aria-label="Position"]')!;
  for (const value of [200, 400, 800]) {
    input.valueAsNumber = value;
    input.dispatchEvent(new Event("input"));
  }
  s.view.scrollTo(0.15);
  expect(s.root.querySelector(".ver-percent")!.textContent).toBe("80 %");
  expect(s.view.goTo).not.toHaveBeenCalled();
  input.dispatchEvent(new Event("change"));
  expect(s.view.goTo.mock.calls).toEqual([[0.8]]);
  s.press("Jump back");
  expect(s.view.goTo.mock.calls).toEqual([[0.8], [from.at]]);
  s.reader.destroy();
});
