// @vitest-environment jsdom
// The shell around a made-up view and store.
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BookRef, BookView, Capture, Highlight, HighlightStore, OpenedBook, Placement } from "../src/contract";
import { DEFAULT_APPEARANCE, newHighlight, newId, sha256Hex } from "../src/shared";
import { type Added, Reader, type ReaderOptions } from "../src/shell/reader";
import { FakeBookView, FakeHighlightStore } from "./fakes";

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
  const notify = vi.fn<(message: string) => void>();
  const added: Added[] = [];
  const root = document.body.appendChild(document.createElement("div"));
  const reader = new Reader({
    root, path: "Books/a.epub", name: "a", store, notify, read: async () => DATA.slice(0),
    createView: () => () => view, added: () => added, ...options,
  });
  const button = root.querySelector<HTMLButtonElement>(".ver-highlight")!;
  return {
    root, reader, view, store, notify, added, button, unsubscribe,
    select: (capture: Capture | null) => select(capture),
    changeOutside: (highlights: Highlight[]) => { saved = highlights; changed(); },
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
    expect(s.reader.canRemoveLast()).toBe(false);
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
    store.add.mockImplementationOnce(() => new Promise(resolve => { done = resolve; }));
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
    const removing = s.reader.removeLast();
    await settle();
    await removing;
    expect(s.shown()).toEqual([highlight.id]);
  });

  it("are all removed when the command is given again before the first is gone", async () => {
    const { reader, select, button, store, added } = setup();
    await reader.open();
    for (let i = 0; i < 2; i++) {
      select(CAPTURE);
      button.click();
      await settle();
    }
    expect(added).toHaveLength(2);
    await Promise.all([reader.removeLast(), reader.removeLast(), reader.removeLast()]);
    expect(new Set(store.remove.mock.calls.map(([, { id }]) => id)).size).toBe(2);
    expect(reader.canRemoveLast()).toBe(false);
  });

  it("can be removed, last one first", async () => {
    const s = setup();
    await s.reader.open();
    for (const quote of ["first", "second"]) {
      s.select({ ...CAPTURE, quote });
      s.button.click();
      await settle();
    }
    const [first, second] = s.shown();
    expect(s.reader.canRemoveLast()).toBe(true);
    s.store.remove.mockRejectedValueOnce(new Error("locked"));
    await s.reader.removeLast();
    expect(s.message()).toContain("couldn't be removed: locked");
    await s.reader.removeLast();
    expect(s.store.remove).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ id: second }));
    expect(s.shown()).toEqual([first]);
    await s.reader.removeLast();
    expect(s.shown()).toEqual([]);
    expect(s.reader.canRemoveLast()).toBe(false);
  });
});

it("removes a highlight that the screen doesn't have, and says so if it can't be looked for", async () => {
  const s = setup();
  const hidden = newHighlight(CAPTURE);
  s.added.push({ id: hidden.id, shown: hidden });
  await s.reader.open();
  s.store.load.mockResolvedValueOnce({ highlights: [], problems: ["a.md can't be read"] });
  await s.reader.removeLast();
  expect(s.message()).toContain("couldn't be removed: a.md can't be read");
  s.store.load.mockResolvedValueOnce({ highlights: [hidden], problems: [] });
  await s.reader.removeLast();
  expect(s.store.remove).toHaveBeenLastCalledWith(expect.anything(), hidden);
  expect(s.reader.canRemoveLast()).toBe(false);
});

describe("removing the highlight added last", () => {
  const add = async (s: ReturnType<typeof setup>, quote: string) => {
    s.select({ ...CAPTURE, quote });
    s.button.click();
    await settle();
  };

  it.each([true, false])("refuses if a character of it is another one by now (on screen: %s)", async onScreen => {
    const s = setup();
    await s.reader.open();
    await add(s, "It is nowhere.");
    const shown = s.added[0]!.shown!;
    expect(shown.quote).toBe("It is nowhere.");
    for (const change of [
      { quote: "It is now here." }, { quote: "It is  nowhere." }, { quote: "It is\nnowhere." }, { quote: "It is no\u00adwhere." }, { quote: "Mine" },
      { comment: "From the phone" }, { comment: " " }, { color: "red" },
    ] satisfies Partial<Highlight>[]) {
      const now = { ...shown, ...change };
      s.changeOutside(onScreen ? [now] : []);
      await settle();
      if (!onScreen) s.store.load.mockResolvedValueOnce({ highlights: [now], problems: [] });
      await s.reader.removeLast();
      expect(s.message(), JSON.stringify(change)).toContain("couldn't be removed: it was changed in the note since it was added. Delete it there by hand");
      expect(s.store.remove).not.toHaveBeenCalled();
      expect(s.reader.canRemoveLast()).toBe(true);
    }
  });

  it("hands over what the store returned first, whatever it made of the highlight", async () => {
    const s = setup();
    await s.reader.open();
    const save = s.store.add.getMockImplementation()!;
    s.store.add.mockImplementationOnce((book, highlight) => save(book, { ...highlight, quote: "On one line" }));
    await add(s, "On one\nline");
    const shown = s.added[0]!.shown!;
    expect(shown.quote).toBe("On one line");
    s.changeOutside([{ ...shown, pos: 0.9 }]); // for the store to compare
    await settle();
    await s.reader.removeLast();
    expect(s.store.remove).toHaveBeenLastCalledWith(expect.anything(), shown);
    expect(s.reader.canRemoveLast()).toBe(false);
  });

  it.each(["fails", "doesn't have it"])("refuses if it isn't known how it looked, as the first load after adding %s", async what => {
    const s = setup();
    await s.reader.open();
    if (what === "fails") s.store.load.mockRejectedValueOnce(new Error("locked"));
    else s.store.load.mockResolvedValueOnce({ highlights: [], problems: [] });
    await add(s, "Quote");
    expect(s.shown()).toEqual([s.added[0]!.id]); // it is saved, and shown
    expect(s.message()).toBe("");
    await s.reader.removeLast();
    expect(s.message()).toContain("it isn't known how it looked when it was added");
    expect(s.store.remove).not.toHaveBeenCalled();
    // Once it was deleted by hand, there is nothing left to remove.
    s.changeOutside([]);
    await settle();
    await s.reader.removeLast();
    expect(s.store.remove).not.toHaveBeenCalled();
    expect(s.reader.canRemoveLast()).toBe(false);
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

it("changes the scale in steps, within limits", async () => {
  const s = setup();
  await s.reader.open();
  const [smaller, larger] = s.root.querySelectorAll<HTMLButtonElement>(".ver-scale");
  larger!.click();
  expect(s.view.setAppearance).toHaveBeenLastCalledWith({ ...DEFAULT_APPEARANCE, fontSize: 1.15, zoom: 1.15 });
  smaller!.click();
  expect(s.view.setAppearance).toHaveBeenLastCalledWith({ ...DEFAULT_APPEARANCE, fontSize: 1, zoom: 1 });
  for (let i = 0; i < 20; i++) smaller!.click();
  expect(s.view.setAppearance).toHaveBeenLastCalledWith({ ...DEFAULT_APPEARANCE, fontSize: 0.5, zoom: 0.5 });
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
