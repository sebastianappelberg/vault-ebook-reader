// A made-up book without a file, its view and its file. Positions are "<offset in the whole text>".
import { describeQuote, findQuote, sameText } from "../../src/anchor";
import type {
  Anchor, Appearance, BookFile, BookInfo, BookView, Capture, Highlight, OpenedBook, Place, Placement, Point, SearchHit, Tap, TocItem,
} from "../../src/contract";

export interface FakeBook extends BookInfo {
  /** Each text has a line for each paragraph. The title is in front of it, as a line of its own. */
  chapters: { title: string; text: string }[];
  /** Makes it a PDF of so many pages, equally long. */
  pages?: number;
  cover?: Blob;
}

/** Says something different in every chapter, and "The tide came in twice that day." in the first and the last. */
export const BOOK: FakeBook = {
  title: "The Lighthouse That Wasn't", author: "Nobody at All", language: "en",
  chapters: [
    { title: "Arrival", text: "The boat put in at dusk.\nNobody had lit the lamp, and the café on the quay was closed.\nThe tide came in twice that day." },
    { title: "The Keeper", text: "He counted the steps on the way up, and again on the way down.\nThe numbers never agreed." },
    { title: "Departure", text: "The tide came in twice that day.\nWhen the boat left, the lamp was burning." },
  ],
};

/** Letters without case and accents, with single spaces, and where each was in the text. */
function plain(text: string) {
  let letters = "";
  const from: number[] = [];
  for (let i = 0; i < text.length; i++) {
    const letter = /\s/.test(text[i]!) ? " " : text[i]!.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
    if (letter === " " && letters.endsWith(" ")) continue;
    for (const part of letter) from.push(i), letters += part;
  }
  return { letters, from };
}

class Content {
  readonly text: string;
  readonly starts: number[] = [];
  readonly book: FakeBook;

  constructor(book: FakeBook) {
    this.book = book;
    let text = "";
    for (const chapter of book.chapters) {
      this.starts.push(text.length);
      text += `${chapter.title}\n${chapter.text}\n`;
    }
    this.text = text;
  }

  offsetOf(point: Point): number | null {
    return /^\d+$/.test(point) && Number(point) <= this.text.length ? Number(point) : null;
  }
  pos(offset: number) { return offset / this.text.length; }
  chapterAt(offset: number) { return this.book.chapters[this.starts.findLastIndex(start => start <= offset)]?.title ?? null; }

  span({ start, end }: Anchor): [number, number] | null {
    const [from, to] = [this.offsetOf(start), this.offsetOf(end)];
    return from !== null && to !== null && from < to ? [from, to] : null;
  }

  capture(from: number, to: number): Capture {
    const { before, after } = describeQuote(this.text, from, to);
    const lines = this.text.slice(from, to).split("\n").map(line => line.replace(/\s+/g, " ").trim()).filter(Boolean);
    return {
      quote: lines.join("\n"), before, after, chapter: this.chapterAt(from),
      at: { start: String(from), end: String(to) }, pos: this.pos(from),
    };
  }

  /** Of a passage that a test names. */
  find(quote: string, nth = 0): [number, number] {
    let from = 0;
    for (;; nth--) {
      const match = findQuote(this.text.slice(from), quote);
      if (!match) throw new Error(`"${quote}" isn't in the made-up book`);
      if (!nth) return [from + match.start, from + match.end];
      from += match.end;
    }
  }

  place(highlights: readonly Highlight[]): Placement[] {
    return highlights.map(({ id, at, quote, before, after, pos, area }) => {
      const span = at && this.span(at);
      if (span && (area || sameText(this.text.slice(...span), quote))) return { id, state: "exact" };
      const found = area ? null : findQuote(this.text, quote, { before, after, hint: pos });
      if (!found) return { id, state: "unplaced" };
      return { id, state: "moved", at: { start: String(found.start), end: String(found.end) }, pos: this.pos(found.start) };
    });
  }

  placeAt(offset: number): Place {
    const { pages } = this.book;
    const pos = this.pos(offset);
    return {
      at: String(offset), pos, chapter: this.chapterAt(offset),
      page: pages ? { number: Math.min(pages, Math.floor(pos * pages) + 1), total: pages } : null,
    };
  }

  toc(): TocItem[] {
    return this.book.chapters.map(({ title }, i) => ({ label: title, at: String(this.starts[i]!), children: [] }));
  }
}

/** Listeners as every `on…` of the contract has them. */
export class Listeners<A extends unknown[]> {
  private readonly all = new Set<(...args: A) => void>();
  readonly add = (listener: (...args: A) => void) => {
    const entry = (...args: A) => listener(...args); // the same function may be given twice
    this.all.add(entry);
    return () => { this.all.delete(entry); };
  };
  tell(...args: A) { for (const listener of [...this.all]) listener(...args); }
}

/** A deep copy, so that nothing is shared with whoever asked. */
export const copy = <T>(value: T): T => structuredClone(value);

/**
 * A view of a made-up book. With a container it shows the text there, plainly. What the owner would do with a finger
 * is a method in the second part, for a test to call. To have something fail, use `vi.spyOn(view, "goTo")`.
 */
export class FakeBookView implements BookView {
  readonly content: Content;
  readonly container: HTMLElement | null;
  /** What it was last given. */
  appearance: Appearance | null = null;
  highlights: readonly Highlight[] = [];
  marked: Anchor | null = null;
  /** The highlight with handles. */
  adjusting: string | null = null;
  destroyed = false;

  private element: HTMLElement | null = null;
  private at: number | null = null;
  private selected: Capture | null = null;
  private placed = new Map<string, Anchor>();
  private dropped: (capture: Capture) => void = () => {};
  private drawn: ((capture: Capture | null) => void) | null = null;
  private readonly listeners = {
    selection: new Listeners<[Capture | null]>(), place: new Listeners<[Place]>(), tap: new Listeners<[Tap]>(),
    scroll: new Listeners<[]>(), jump: new Listeners<[Place]>(), zoom: new Listeners<[number]>(),
  };
  readonly onSelection = this.listeners.selection.add;
  readonly onScroll = this.listeners.scroll.add;
  readonly onPlace = this.listeners.place.add;
  readonly onTap = this.listeners.tap.add;
  readonly onJump = this.listeners.jump.add;
  // Only for a PDF, as in the contract.
  readonly pickArea?: BookView["pickArea"];
  readonly onZoom?: BookView["onZoom"];

  constructor(book: FakeBook = BOOK, container: HTMLElement | null = null) {
    this.content = new Content(book);
    this.container = container;
    if (!book.pages) return;
    this.onZoom = this.listeners.zoom.add;
    this.pickArea = signal => new Promise(resolve => {
      const finish = (capture: Capture | null) => { this.drawn = null; resolve(capture); };
      if (signal.aborted) return finish(null);
      signal.addEventListener("abort", () => finish(null), { once: true });
      this.drawn = finish;
    });
  }

  async open(_data: ArrayBuffer, appearance: Appearance): Promise<OpenedBook> {
    await Promise.resolve();
    if (this.destroyed) throw new Error("the book was closed");
    this.appearance = copy(appearance);
    this.at = 0;
    if (this.container) {
      const doc = this.container.ownerDocument;
      this.element = doc.createElement("div");
      this.element.style.cssText = "position: absolute; inset: 0; overflow: auto; padding: 16px";
      for (const { title, text } of this.content.book.chapters) {
        for (const [i, line] of [title, ...text.split("\n")].entries()) {
          this.element.appendChild(doc.createElement(i ? "p" : "h2")).textContent = line;
        }
      }
      this.container.append(this.element);
    }
    const { title, author, language } = this.content.book;
    return { title, author, language, toc: this.content.toc() };
  }

  async chapterMarks() {
    return this.content.toc().map(({ label, at }) => ({ label, pos: this.content.pos(Number(at)) }));
  }

  async setAppearance(appearance: Appearance) { this.appearance = copy(appearance); }

  activeHighlight: string | null = null;
  setActiveHighlight(id: string | null) { this.activeHighlight = id; }

  async setHighlights(highlights: readonly Highlight[]): Promise<Placement[]> {
    const placements = this.content.place(highlights);
    this.highlights = copy(highlights);
    this.placed = new Map(placements.flatMap((placement, i) => {
      const at = placement.state === "moved" ? placement.at : placement.state === "exact" ? highlights[i]!.at : null;
      return at ? [[placement.id, at]] : [];
    }));
    return placements;
  }

  capture() { return copy(this.selected); }
  clearSelection() { if (this.selected) this.setSelection(null); }
  place() { return this.at === null ? null : this.content.placeAt(this.at); }

  async goTo(target: Anchor | Point | number) {
    const offset = typeof target === "number" ? Math.round(Math.min(Math.max(target, 0), 1) * this.content.text.length)
      : this.content.offsetOf(typeof target === "string" ? target : target.start);
    if (offset === null) throw new Error("this place isn't in the book");
    this.moveTo(offset);
  }

  async *search(query: string, signal: AbortSignal): AsyncGenerator<SearchHit> {
    const { letters, from } = plain(this.content.text);
    const wanted = plain(query.trim()).letters;
    if (!wanted) return;
    for (let i = letters.indexOf(wanted); i >= 0; i = letters.indexOf(wanted, i + wanted.length)) {
      await Promise.resolve();
      if (signal.aborted || this.destroyed) return;
      const [start, end] = [from[i]!, from[i + wanted.length - 1]! + 1];
      const { quote, before, after, chapter, at, pos } = this.content.capture(start, end);
      yield { at, pos, chapter, before, match: quote.replaceAll("\n", " "), after };
    }
  }

  mark(at: Anchor | null) { this.marked = copy(at); }

  adjust(id: string, listener: (capture: Capture) => void) {
    if (!this.placed.has(id)) throw new Error("this highlight isn't placed");
    this.adjusting = id;
    this.dropped = listener;
    return { stop: () => { if (this.dropped === listener) { this.adjusting = null; this.dropped = () => {}; } } };
  }

  destroy() {
    this.destroyed = true;
    this.drawn?.(null);
    this.element?.remove();
  }

  // ---- What the owner does

  private setSelection(capture: Capture | null) {
    this.selected = capture;
    this.listeners.selection.tell(copy(capture));
  }
  private moveTo(offset: number) {
    this.at = offset;
    this.listeners.scroll.tell();
    this.listeners.place.tell(this.content.placeAt(offset));
  }

  /** Selects a passage. `nth` counts from 0. */
  select(quote: string, nth = 0): Capture {
    this.setSelection(this.content.capture(...this.content.find(quote, nth)));
    return this.capture()!;
  }
  /** Taps the text, or this highlight. */
  tap(highlight: string | null = null, { x = 100, y = 200 } = {}) {
    this.listeners.tap.tell({ highlight, x, y, box: highlight ? { top: y - 10, bottom: y + 10 } : null });
  }
  /** Scrolls to a part of the book, from 0 to 1. */
  scrollTo(pos: number) { this.moveTo(Math.round(pos * this.content.text.length)); }
  /** Follows a link in the book to this passage. */
  followLink(quote: string) {
    const from = this.place()!;
    this.moveTo(this.content.find(quote)[0]);
    this.listeners.jump.tell(from);
  }
  /** Drops a handle, so that the highlight being adjusted would now be this passage. */
  drop(quote: string, nth = 0) { this.dropped(this.content.capture(...this.content.find(quote, nth))); }
  /** Draws a box on the page of this passage, once `pickArea` waits for one. */
  drawArea(quote: string) {
    if (!this.drawn) throw new Error("nobody has asked for an area");
    const [from, to] = this.content.find(quote);
    const page = this.content.placeAt(from).page!.number;
    this.drawn({ ...this.content.capture(from, to), quote: `Area on page ${page}`, before: "", after: "", area: true });
  }
  pinch(zoom: number) { this.listeners.zoom.tell(zoom); }
}

/** The same book without a view. */
export class FakeBookFile implements BookFile {
  readonly content: Content;
  destroyed = false;
  constructor(book: FakeBook = BOOK) { this.content = new Content(book); }
  async info(): Promise<BookInfo> {
    const { title, author, language } = this.content.book;
    return { title, author, language };
  }
  async cover() { return this.content.book.cover ?? null; }
  async place(highlights: readonly Highlight[]) { return this.content.place(highlights); }
  async pointAt(pos: number) { return String(Math.round(Math.min(Math.max(pos, 0), 1) * this.content.text.length)); }
  destroy() { this.destroyed = true; }
}
