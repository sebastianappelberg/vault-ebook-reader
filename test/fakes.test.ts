// @vitest-environment jsdom
// The fakes keep to src/contract.ts, so that what works with them works with the real parts.
import { describe, expect, it, vi } from "vitest";
import type { BookRef, SearchHit } from "../src/contract";
import { DEFAULT_APPEARANCE, newHighlight } from "../src/shared";
import { BOOK, FakeBookFile, FakeBookView, FakeHighlightStore, FakeLibrary, FakePlaceStore, fakeServices, libraryBook } from "./fakes";

const REF: BookRef = { path: "Books/a.epub", sha256: "ab".repeat(32), title: "A", author: "Someone" };
const DATA = new ArrayBuffer(0);
const opened = async (book = BOOK) => {
  const view = new FakeBookView(book);
  await view.open(DATA, DEFAULT_APPEARANCE);
  return view;
};

describe("the view", () => {
  it("captures with line breaks, and places what it captured", async () => {
    const view = await opened();
    const listener = vi.fn();
    const stop = view.onSelection(listener);
    const capture = view.select("on the quay was closed. The tide came in twice");
    expect(capture).toMatchObject({ quote: "on the quay was closed.\nThe tide came in twice", chapter: "Arrival" });
    expect(listener).toHaveBeenLastCalledWith(capture);
    view.clearSelection();
    expect(listener).toHaveBeenLastCalledWith(null);
    stop();
    view.select("the lamp");
    expect(listener).toHaveBeenCalledTimes(2);

    const highlight = newHighlight(capture);
    const lost = { ...highlight, id: "lost", quote: "Not in the book" };
    const moved = { ...newHighlight(view.select("The tide came in twice", 1)), at: null };
    expect(await view.setHighlights([highlight, lost, moved])).toEqual([
      { id: highlight.id, state: "exact" }, { id: "lost", state: "unplaced" },
      { id: moved.id, state: "moved", at: view.capture()!.at, pos: moved.pos },
    ]);
  });

  it("goes to places, says so, and tells of jumps, taps and handles", async () => {
    const view = await opened();
    expect(new FakeBookView().place()).toBeNull();
    const [onPlace, onJump, onTap, onDrop] = [vi.fn(), vi.fn(), vi.fn(), vi.fn()];
    const told: string[] = [];
    view.onScroll(() => told.push("scroll"));
    view.onPlace(() => told.push("place"));
    view.onPlace(onPlace);
    view.onJump(onJump);
    view.onTap(onTap);
    await view.goTo(0.5);
    expect(onPlace.mock.lastCall![0]).toMatchObject({ chapter: "The Keeper", page: null });
    expect(told).toEqual(["scroll", "place"]);
    const from = view.place();
    view.followLink("When the boat left");
    expect(onJump).toHaveBeenCalledWith(from);
    expect(view.place()!.chapter).toBe("Departure");
    await expect(view.goTo("nonsense")).rejects.toThrow("isn't in the book");

    const highlight = newHighlight(view.select("the lamp"));
    await view.setHighlights([highlight]);
    view.tap(highlight.id);
    expect(onTap.mock.lastCall![0]).toMatchObject({ highlight: highlight.id, box: { top: 190, bottom: 210 } });
    const { stop } = view.adjust(highlight.id, onDrop);
    view.drop("lit the lamp");
    stop();
    view.drop("the lamp");
    expect(onDrop.mock.calls.map(([{ quote }]) => quote)).toEqual(["lit the lamp"]);
  });

  it("searches without case and accents, and stops when told", async () => {
    const view = await opened();
    const search = async (query: string, limit = Infinity) => {
      const hits: SearchHit[] = [];
      const stop = new AbortController();
      for await (const hit of view.search(query, stop.signal)) if (hits.push(hit) >= limit) stop.abort();
      return hits;
    };
    expect(await search("CAFE  on")).toMatchObject([{ match: "café on", chapter: "Arrival" }]);
    expect((await search("the tide came")).map(({ chapter }) => chapter)).toEqual(["Arrival", "Departure"]);
    expect(await search("the tide came", 1)).toHaveLength(1);
    expect(await search(" ")).toEqual([]);
  });

  it("has pages, areas and pinching only as a PDF", async () => {
    expect((await opened()).pickArea).toBeUndefined();
    const view = await opened({ ...BOOK, pages: 4 });
    expect(view.place()!.page).toEqual({ number: 1, total: 4 });
    const area = view.pickArea!(new AbortController().signal);
    view.drawArea("When the boat left");
    const capture = (await area)!;
    expect(capture).toMatchObject({ quote: "Area on page 4", area: true });
    expect(await view.setHighlights([newHighlight(capture)])).toMatchObject([{ state: "exact" }]);
    const stop = new AbortController();
    const cancelled = view.pickArea!(stop.signal);
    stop.abort();
    expect(await cancelled).toBeNull();
  });

  it("shows its text in a container, and nothing once it is destroyed", async () => {
    const view = new FakeBookView(BOOK, document.body);
    await view.open(DATA, DEFAULT_APPEARANCE);
    expect(document.body.textContent).toContain("He counted the steps");
    view.destroy();
    view.destroy();
    expect(document.body.childElementCount).toBe(0);
    await expect(view.open(DATA, DEFAULT_APPEARANCE)).rejects.toThrow("closed");
  });
});

describe("the highlight store", () => {
  const make = async (quote = "the lamp") => newHighlight((await opened()).select(quote));

  it("changes and removes only what reads as it was shown", async () => {
    const store = new FakeHighlightStore();
    const [own, other, any] = [vi.fn(), vi.fn(), vi.fn()];
    store.onChange(REF, own);
    store.onChange({ ...REF, sha256: "other" }, other);
    store.onAnyChange(any);
    const highlight = await make();
    await store.add(REF, highlight);
    await store.update(REF, highlight, { color: "blue" });
    await expect(store.remove(REF, highlight)).rejects.toThrow("changed");
    const { highlights: [shown] } = await store.load(REF);
    expect(shown).toEqual({ ...highlight, color: "blue" });
    shown!.comment = "mine alone"; // a copy
    expect((await store.load(REF)).highlights[0]!.comment).toBe("");
    await store.remove(REF, { ...highlight, color: "blue" });
    expect((await store.load(REF)).highlights).toEqual([]);
    expect([own, other, any].map(listener => listener.mock.calls.length)).toEqual([3, 0, 3]);
  });

  it("refuses to remove what is there more than once, as the real one does", async () => {
    const highlight = await make();
    const store = new FakeHighlightStore();
    await store.add(REF, highlight);
    store.all.push({ ...(await store.notes())[0]!, path: "Copy.md" });
    await expect(store.remove(REF, highlight)).rejects.toThrow("more than once, in Book notes/A.md and Copy.md");
    expect(store.all.map(({ highlights }) => highlights.length)).toEqual([1, 1]);
    store.all.pop();
    store.all[0]!.highlights.push(highlight);
    await expect(store.remove(REF, highlight)).rejects.toThrow("more than once, in Book notes/A.md");
    store.all[0]!.highlights.pop();
    await store.remove(REF, highlight);
    expect(store.all[0]!.highlights).toEqual([]);
  });

  it("gives a new note the book's title and author, whoever creates it", async () => {
    const highlight = await make();
    const creates = [
      (store: FakeHighlightStore) => store.add(REF, highlight), (store: FakeHighlightStore) => store.addMany(REF, [highlight]),
      (store: FakeHighlightStore) => store.setShelf(REF, { shelf: "to-read" }),
    ];
    for (const create of creates) {
      const store = new FakeHighlightStore();
      await create(store);
      expect(await store.notes()).toMatchObject([{ title: "A", author: "Someone", bookPath: REF.path }]);
    }
  });

  it("adds what is imported once, also to a book without a file, and connects it", async () => {
    const store = new FakeHighlightStore();
    const imported = { ...await make(), at: null, pos: null, source: { from: "readera", id: "1" } };
    expect(await store.addMany(REF, [imported, { ...imported, id: "again" }])).toEqual([imported.id]);
    expect(await store.addMany(REF, [imported])).toEqual([]);

    const source = { from: "readera", id: "book" };
    expect(await store.addDetached(BOOK, source, [imported])).toEqual([imported.id]);
    expect(await store.addDetached(BOOK, source, [imported])).toEqual([]);
    const progress = { pos: 0.5, time: "2026-01-02T00:00:00Z" };
    await store.keepDetached(source, { favorite: true, progress });
    await store.keepDetached(source, { progress: { pos: 0.1, time: null } });
    await expect(store.keepDetached({ ...source, id: "other" }, {})).rejects.toThrow();
    const note = (await store.notes()).find(({ sha256 }) => !sha256)!;
    expect(note).toMatchObject({ favorite: true, progress });
    expect(await store.setProgress({ ...note, source: { ...source, id: "other" } }, null)).toBe(false);
    expect(await store.setProgress(note, null)).toBe(true);
    expect((await store.notes()).every(({ progress }) => !progress)).toBe(true);
    const book = { ...REF, sha256: "cd".repeat(32) };
    await store.attach(note, book, await new FakeBookFile().place(note.highlights));
    const { highlights: [placed] } = await store.load(book);
    expect(placed!.at).not.toBeNull();
    await store.setShelf(book, { favorite: true });
    await store.setShelf(book, { shelf: "have-read" });
    expect(await store.notes()).toMatchObject([{ shelf: null }, { shelf: "have-read", favorite: true }]);
    expect(await store.fillShelf(book, { shelf: "to-read", favorite: true })).toEqual({ shelf: null, favorite: false });
    expect(await store.fillShelf(REF, { shelf: "to-read", favorite: true })).toEqual({ shelf: "to-read", favorite: true });
  });
});

it("the place store tells this device's place from the others'", async () => {
  const store = new FakePlaceStore();
  const changed = vi.fn();
  store.onChange(changed);
  expect(await store.load(REF.sha256)).toEqual({ own: null, other: null });
  await store.save(REF, { at: "5", pos: 0.1 }, "2026-01-01T00:00:00Z");
  store.saveFrom("iPhone a1b2", REF, { at: "9", pos: 0.4 }, "2026-01-03T00:00:00Z");
  store.saveFrom("Tablet c3d4", REF, { at: "7", pos: 0.3 }, "2026-01-02T00:00:00Z");
  expect(await store.load(REF.sha256)).toMatchObject({ own: { pos: 0.1 }, other: { device: "iPhone a1b2" } });
  expect((await store.all()).get(REF.sha256)!.pos).toBe(0.4);
  expect(changed).toHaveBeenCalledTimes(3);

  const other = { ...REF, sha256: "cd".repeat(32) }, time = "2026-01-01T00:00:00Z";
  expect(await store.saveImported(other, { at: null, pos: 0.2 }, time)).toBe(true);
  expect(await store.saveImported(other, { at: null, pos: 0.3 }, time)).toBe(false);
  expect((await store.load(other.sha256)).own).toMatchObject({ pos: 0.2, time });
});

it("the library and the services", async () => {
  const library = new FakeLibrary([libraryBook({ path: "Books/a.pdf" })]);
  expect(library.books()).toMatchObject([{ title: "a", format: "pdf", sha256: null }]);
  library.learn("Books/a.pdf", REF.sha256, { title: "Known", author: "Someone", language: "" });
  expect(await library.find(REF.sha256)).toBe("Books/a.pdf");
  const [loading, scrolling] = [library.pause(), library.pause()];
  loading();
  loading();
  expect(library.paused).toBe(1);
  scrolling();
  expect(library.paused).toBe(0);
  const services = fakeServices({ library });
  const file = await (await services.openBookFile("epub"))(DATA);
  expect((await file.info()).title).toBe(BOOK.title);
  await services.openBook("Books/a.pdf", { pos: 0.5 });
  expect(services.opened).toEqual([["book", "Books/a.pdf", { pos: 0.5 }]]);
});
