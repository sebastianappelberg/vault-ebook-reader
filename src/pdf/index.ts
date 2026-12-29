// The PDF view: the real pages in one vertical scroll, with invisible text over them for selecting.
//
// Only pages near the screen, and those that hold the selection, are in the document. Every page keeps its
// place in the scroll. Positions count in the text of the file, so they don't depend on any of this.
import { findQuote, indexText, sameText, type TextIndex } from "../anchor";
import type {
  Anchor, Appearance, BookFile, BookInfo, BookView, Capture, CreateView, Highlight, OpenBookFile, OpenedBook, Place as ReadingPlace, Placement, Point, SearchHit,
} from "../contract";
import { notBuilt } from "../shared";
import { createHighlightLayer, logError, type HighlightLayer } from "../ui";
import { createMeasure, printedWidths } from "./fonts";
import { layoutPage, whereIs, type PageContent } from "./layout";
import { Painter, type Target } from "./painter";
import { AROUND, describe, fromPoint, pageText, toPoint, type Place } from "./text";
import { createTextLayer, type TextLayer } from "./textLayer";

/** Around each page, in CSS pixels. */
const MARGIN = 8;
/** How far down the screen the reading place is measured. */
const EYE = 0.5;
const SETTLE = 100;
/** Frees PDF.js's fonts and pictures once nothing has happened for this long. */
const REST = 30_000;
/** The shape of a page while none has been loaded. */
const A4 = Math.SQRT2;
/** Stands for the text of a page that couldn't be loaded. No text has it, so no quote is found across it. */
const MISSING = "\uffff";

/** What PDF.js delivers of a page. Only ever all of it. */
interface Loaded { proxy: any; content: PageContent }

/**
 * What is kept of a page: its height by its width, and its text. Undefined if it hasn't been loaded, and null if
 * that failed. Nothing is known of such a page, and it is loaded again when it is needed.
 */
type Page = { readonly ratio: number; readonly text: string } | null | undefined;

/** The place of a page in the document. */
interface Frame {
  readonly number: number;
  readonly element: HTMLElement;
  /** The page and the space around it. */
  readonly outer: HTMLElement;
}

/** A page that is ready. */
interface Slot extends Target, Frame, Loaded {
  readonly proxy: any;
  text: TextLayer | null;
  highlights: HighlightLayer;
}

/** The text of the book. Without `texts` of the pages that couldn't be loaded. */
interface Book { index: TextIndex; starts: number[]; texts: (string | undefined)[] }

interface Span { start: Place; end: Place }
interface Shown extends Span { highlight: Highlight }

const limited = (zoom: number) => Math.min(Math.max(zoom, 0.25), 8);
const compare = (a: Place, b: Place) => a.page - b.page || a.char - b.char;

/** Why a file can't be opened. The shell writes "This book couldn't be opened: " before it. */
function readable(error: any): Error {
  const reasons: Record<string, string> = {
    PasswordException: "It is protected with a password. Protected PDFs can't be read here yet.",
    InvalidPDFException: "The file is damaged, or it isn't a PDF.",
    FormatError: "The file is damaged.",
  };
  return new Error(reasons[error?.name] ?? `The PDF can't be read (${error?.message || error || "unknown reason"}).`, { cause: error });
}

/** Has PDF.js open a file. The bytes go to its worker, so that nothing is left here and there is only ever one copy. */
function load(pdfjs: any, doc: Document, data: ArrayBuffer): any {
  const local = (folder: string) => new URL(`/lib/pdfjs/${folder}/`, doc.baseURI).href;
  return pdfjs.getDocument({
    data: new Uint8Array(data),
    cMapUrl: local("cmaps"), cMapPacked: true, standardFontDataUrl: local("standard_fonts"),
    wasmUrl: local("wasm"), iccUrl: local("iccs"),
    fontExtraProperties: true, // the widths of the characters
    isEvalSupported: false, enableXfa: false, verbosity: 0, ownerDocument: doc,
  });
}

async function readInfo(pdf: any): Promise<BookInfo> {
  const info = (await pdf.getMetadata().catch(() => null))?.info;
  const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");
  return { title: text(info?.Title), author: text(info?.Author), language: text(info?.Language) };
}

// PDF.js has types only in pdfjs-dist, and Obsidian's copy is another version. Hence `any`.
export const createPdfView = (pdfjs: any): CreateView => container => new PdfView(pdfjs, container);

export const openPdfFile = (pdfjs: any): OpenBookFile => async (data): Promise<BookFile> => {
  const task = load(pdfjs, document, data);
  const destroy = () => { void task.destroy().catch(() => {}); };
  try {
    const pdf = await task.promise;
    return {
      info: () => readInfo(pdf),
      cover: async () => null, // STAND-IN (PDF)
      place: async () => { throw notBuilt("Placing highlights in a closed PDF"); }, // STAND-IN (PDF)
      pointAt: async () => null, // STAND-IN (PDF)
      destroy,
    };
  } catch (error) {
    destroy();
    throw readable(error);
  }
};

class PdfView implements BookView {
  private readonly pdfjs: any;
  private readonly doc: Document;
  private readonly scroller: HTMLElement;
  private readonly content: HTMLElement;
  private readonly painter: Painter;
  private readonly measure: ReturnType<typeof createMeasure>;
  private readonly resized: ResizeObserver;
  private readonly listeners = new Set<(capture: Capture | null) => void>();
  private readonly slots = new Map<number, Slot>();
  /** Pages near the screen that couldn't be loaded, with a message in their place. */
  private readonly failed = new Map<number, Frame>();

  private task: any = null;
  private pdf: any = null;
  private destroyed = false;
  private count = 0;

  private pages: Page[] = [];
  private readonly loading = new Map<number, Promise<Loaded | null>>();
  /** Height by width of the first page that was loaded. Taken for those that aren't known. */
  private guess: number | null = null;
  /** Where each page's slot starts, and where the last one ends. */
  private tops: Float64Array = new Float64Array(1);
  private zoom = 1;
  private wide = 0;
  private tall = 0;
  /** The place kept when anything changes size, as parts of a page. */
  private kept = { page: 1, x: 0.5, y: 0 };
  /** Where a link leads, until its page is loaded or the reader scrolls. */
  private target: Place | null = null;
  /** Where the scroll was when the place was noted. */
  private seen = { top: -1, left: -1 };

  private book: Promise<Book> | null = null;
  private shown: Shown[] = [];
  private turn = 0;

  private bound: Document | null = null;
  private frame = 0;
  private settling: ReturnType<typeof setTimeout> | undefined;
  private resting: ReturnType<typeof setTimeout> | undefined;
  private firstDrawn!: () => void;
  /** The first page is on screen, or it won't be. */
  private readonly started = new Promise<void>(resolve => { this.firstDrawn = resolve; });

  constructor(pdfjs: any, container: HTMLElement) {
    this.pdfjs = pdfjs;
    const doc = this.doc = container.ownerDocument;
    this.scroller = doc.createElement("div");
    this.scroller.className = "ver-pdf";
    this.content = doc.createElement("div");
    this.content.className = "ver-pdf-pages";
    this.scroller.append(this.content);
    container.append(this.scroller);
    this.measure = createMeasure(doc);
    this.painter = new Painter({
      doc,
      density: () => this.scroller.ownerDocument.defaultView?.devicePixelRatio || 1,
      onDone: (target, error) => this.onDrawn(target as Slot, error),
    });
    this.scroller.addEventListener("scroll", this.scrolled, { passive: true });
    this.scroller.addEventListener("copy", this.onCopy);
    this.resized = new ResizeObserver(() => this.onResize());
    this.resized.observe(this.scroller);
    this.bind();
  }

  async open(data: ArrayBuffer, appearance: Appearance): Promise<OpenedBook> {
    let info: BookInfo;
    this.zoom = limited(appearance.zoom);
    let first: Loaded | null;
    try {
      if (this.destroyed) throw new Error("closed");
      this.task = load(this.pdfjs, this.doc, data);
      const pdf = await this.task.promise;
      if (!pdf.numPages) throw new Error("it has no pages");
      info = await readInfo(pdf);
      if (this.destroyed) throw new Error("closed");
      this.pdf = pdf;
      this.count = pdf.numPages;
      this.pages = new Array<Page>(this.count).fill(undefined);
      // For its size. Like any other page it can fail, and the rest of the book can still be read.
      first = await this.load(1);
    } catch (error) {
      if (this.destroyed) throw new Error("The book was closed.");
      this.destroy();
      throw readable(error);
    }
    this.arrange();
    if (first) void this.show(1, first).catch(() => {});
    this.update();
    // A hidden tab draws nothing, and its highlights still have to be found.
    setTimeout(this.firstDrawn, 3000);
    void this.started.then(() => this.readAll()).catch(() => {});
    return { ...info, toc: [] }; // STAND-IN (PDF): the table of contents
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.firstDrawn();
    cancelAnimationFrame(this.frame);
    clearTimeout(this.settling);
    clearTimeout(this.resting);
    this.resized.disconnect();
    this.scroller.removeEventListener("scroll", this.scrolled);
    this.unbind();
    this.painter.destroy();
    this.slots.clear();
    this.failed.clear();
    this.listeners.clear();
    this.shown = [];
    this.scroller.remove();
    void this.task?.destroy().catch(() => {});
  }

  // Where the pages are

  private widthOf() { return Math.max(1, Math.round((this.wide - 2 * MARGIN) * this.zoom)); }
  /** Where a page starts: in the middle if it is narrower than the screen. */
  private leftOf() { return Math.max(MARGIN, Math.floor((this.wide - this.widthOf()) / 2)); }
  private heightOf(page: number) { return this.widthOf() * (this.pages[page - 1]?.ratio ?? this.guess ?? A4); }
  private textOf(page: number) { return this.pages[page - 1]?.text; }

  /** Gives every page its place, and scrolls so that the reading place stays where it is. */
  private arrange() {
    const wide = this.scroller.clientWidth;
    if (!this.count || !wide) return;
    const first = !this.wide;
    this.wide = wide;
    this.tall = this.scroller.clientHeight;
    this.tops = new Float64Array(this.count + 1);
    for (let i = 0; i < this.count; i++) this.tops[i + 1] = this.tops[i]! + Math.round(this.heightOf(i + 1)) + 2 * MARGIN;
    // The last page's text also answers for what is below it.
    this.tops[this.count] = Math.max(this.tops[this.count]!, this.scroller.clientHeight);
    this.content.style.width = this.widthOf() + 2 * MARGIN + "px";
    this.content.style.height = this.tops[this.count] + "px";
    for (const slot of this.slots.values()) this.fit(slot);
    for (const frame of this.failed.values()) this.fitFrame(frame);
    this.restore();
    if (first && !this.kept.y) {
      this.seen.top = -1;
      this.remember();
    }
  }

  private fitFrame({ number, element, outer }: Frame) {
    outer.style.top = this.tops[number - 1] + "px";
    outer.style.height = this.tops[number]! - this.tops[number - 1]! + "px";
    element.style.top = MARGIN + "px";
    element.style.left = this.leftOf() + "px";
    element.style.width = this.widthOf() + "px";
    element.style.height = this.heightOf(number) + "px";
  }

  private fit(slot: Slot) {
    slot.width = this.widthOf();
    slot.height = this.heightOf(slot.number);
    this.fitFrame(slot);
    // What is drawn is stretched until it is drawn again.
    for (const drawn of [slot.canvas, slot.detail]) {
      if (!drawn) continue;
      const factor = slot.width / drawn.width;
      const { left, top, right, bottom } = drawn.area;
      Object.assign(drawn.canvas.style, {
        left: left * factor + "px", top: top * factor + "px",
        width: (right - left) * factor + "px", height: (bottom - top) * factor + "px",
      });
    }
    this.fitText(slot);
    this.drawHighlights(slot);
  }

  private fitText({ text, number, proxy, width, element }: Slot) {
    if (!text) return;
    const scale = width / proxy.getViewport({ scale: 1 }).width;
    const left = parseFloat(element.style.left);
    text.fit(scale, {
      left: -left / scale, top: -MARGIN / scale,
      right: (Math.max(this.wide, width + 2 * MARGIN) - left) / scale,
      bottom: (this.tops[number]! - this.tops[number - 1]! - MARGIN) / scale,
    });
  }

  private pageAt(y: number): number {
    let [low, high] = [1, this.count];
    while (low < high) {
      const middle = (low + high + 1) >> 1;
      if (this.tops[middle - 1]! <= y) low = middle;
      else high = middle - 1;
    }
    return low;
  }

  /** Notes the reading place. Call it before anything changes size, as the scroll event can still be on its way. */
  private remember() {
    const { scrollTop, scrollLeft, clientHeight, clientWidth } = this.scroller;
    if (!clientWidth || clientWidth !== this.wide) return; // the resize is still to be handled
    if (scrollTop === this.seen.top && scrollLeft === this.seen.left) return;
    this.seen = { top: scrollTop, left: scrollLeft };
    this.target = null;
    const y = scrollTop + clientHeight * EYE;
    const page = this.pageAt(y);
    this.kept = {
      page,
      x: (scrollLeft + clientWidth / 2 - this.leftOf()) / this.widthOf(),
      y: (y - this.tops[page - 1]! - MARGIN) / this.heightOf(page),
    };
  }

  private restore() {
    const { page, x, y } = this.kept;
    const { clientHeight, clientWidth } = this.scroller;
    this.scroller.scrollTop = this.tops[page - 1]! + MARGIN + y * this.heightOf(page) - clientHeight * EYE;
    this.scroller.scrollLeft = this.leftOf() + x * this.widthOf() - clientWidth / 2;
    // At the start and the end of the book this can't quite reach the place, which is kept all the same.
    this.seen = { top: this.scroller.scrollTop, left: this.scroller.scrollLeft };
  }

  private readonly scrolled = () => {
    this.remember();
    this.later();
  };

  private onResize() {
    if (this.destroyed || !this.count) return;
    this.bind();
    const [page, was] = this.selectionStart() ?? [];
    const seen = was && was.y > this.seen.top && was.y < this.seen.top + this.tall;
    this.arrange();
    const now = seen && this.selectionStart()?.[1];
    // Turning a phone can push the text that is being selected off the screen. Then that is the reading place.
    if (now && (now.y < this.seen.top || now.y > this.seen.top + this.tall)) {
      this.kept = { page: page!, x: now.across, y: now.down };
      this.restore();
    }
    this.update();
  }

  /** The page on which the selection starts, and where: down the scroll, and as parts of the page. */
  private selectionStart(): [number, { y: number; across: number; down: number }] | null {
    const start = this.selection()?.start;
    const slot = start && this.slots.get(start.page);
    if (!slot) return null;
    const { width, height, transform } = slot.proxy.getViewport({ scale: 1 });
    const found = whereIs(slot.content, transform, start.char);
    if (!found) return null;
    const [across, down] = [found.x / width, found.y / height];
    return [start.page, { y: this.tops[start.page - 1]! + MARGIN + down * this.heightOf(start.page), across, down }];
  }

  // Which pages are there

  private later() {
    if (!this.frame) {
      this.frame = requestAnimationFrame(() => {
        this.frame = 0;
        this.update();
      });
    }
  }

  private update() {
    if (this.destroyed || !this.pdf) return;
    const { scrollTop, scrollLeft, clientHeight, clientWidth } = this.scroller;
    const wanted = new Set<number>();
    if (clientWidth && clientHeight) {
      // The pages on screen, then those within a screen's height.
      const [first, last] = [this.pageAt(scrollTop), this.pageAt(scrollTop + clientHeight - 1)];
      for (let page = first; page <= last; page++) wanted.add(page);
      for (let page = this.pageAt(scrollTop - clientHeight); page <= this.pageAt(scrollTop + 2 * clientHeight); page++) wanted.add(page);
    }
    const selected = this.selectedPages();
    for (const [page, slot] of this.slots) {
      if (wanted.has(page)) continue;
      this.painter.release(slot);
      // Only its canvas goes while it holds a part of the selection.
      if (selected && page >= selected[0] && page <= selected[1]) continue;
      slot.outer.remove();
      this.slots.delete(page);
      this.waiting.delete(slot);
    }
    for (const [page, { outer }] of this.failed) {
      if (wanted.has(page)) continue;
      outer.remove();
      this.failed.delete(page); // tried again when it comes back
    }
    for (const page of wanted) if (!this.slots.has(page) && !this.failed.has(page)) void this.add(page).catch(() => {});

    const targets: Slot[] = [];
    for (const page of wanted) {
      const slot = this.slots.get(page);
      if (!slot) continue;
      const left = scrollLeft - parseFloat(slot.element.style.left);
      const top = scrollTop - this.tops[page - 1]! - MARGIN;
      const visible = {
        left: Math.max(0, left), top: Math.max(0, top),
        right: Math.min(slot.width, left + clientWidth), bottom: Math.min(slot.height, top + clientHeight),
      };
      slot.visible = visible.right > visible.left && visible.bottom > visible.top ? visible : null;
      slot.distance = Math.abs(top + clientHeight / 2 - slot.height / 2);
      targets.push(slot);
    }
    this.painter.update(targets);
    clearTimeout(this.resting);
    this.resting = setTimeout(() => this.rest(), REST);
  }

  private readonly adding = new Set<number>();

  private async add(page: number) {
    if (this.adding.has(page)) return;
    this.adding.add(page);
    const loaded = await this.load(page).finally(() => this.adding.delete(page));
    if (this.slots.has(page) || this.failed.has(page)) return; // since the page was loaded
    if (loaded) return this.show(page, loaded);
    const frame = this.frameFor(page);
    this.failed.set(page, frame);
    this.fitFrame(frame);
    this.say(frame, "This page couldn't be loaded.");
    this.firstDrawn();
    this.later();
  }

  /** Loads a page from the start: all of it, or it has failed. */
  private load(page: number): Promise<Loaded | null> {
    let loading = this.loading.get(page);
    if (!loading) {
      loading = (async () => {
        let loaded: Loaded | null = null;
        let state: Page = null;
        try {
          const proxy = await this.pdf.getPage(page);
          const content: PageContent = await proxy.getTextContent();
          const { width, height } = proxy.getViewport({ scale: 1 });
          state = { ratio: height / width, text: pageText(content.items) };
          loaded = { proxy, content };
        } catch (error) { // state stays null: it has failed
          if (!this.destroyed) logError(`page ${page} can't be loaded`, error);
        }
        this.loading.delete(page);
        if (this.destroyed) throw new Error("The book was closed.");
        this.setPage(page, state);
        if (loaded && this.target?.page === page) this.reach(loaded, this.target);
        if (loaded && this.failed.has(page)) void this.show(page, loaded).catch(() => {});
        return loaded;
      })();
      this.loading.set(page, loading);
    }
    return loading;
  }

  private setPage(page: number, state: Page) {
    const before = this.pages[page - 1];
    const height = this.heightOf(page);
    this.remember();
    this.pages[page - 1] = state;
    const first = state && this.guess === null;
    if (first) this.guess = state.ratio;
    if (first || Math.abs(this.heightOf(page) - height) > 1e-3) {
      this.arrange();
      this.later();
    }
    // It was made with the page, or without. Only the next setHighlights looks again: until then, what is drawn
    // is what the last one said.
    if (before !== undefined && !before !== !state) this.book = null;
  }

  private frameFor(number: number): Frame {
    const outer = this.doc.createElement("div");
    outer.className = "ver-pdf-slot";
    outer.dataset.page = String(number);
    const element = this.doc.createElement("div");
    element.className = "ver-pdf-page";
    outer.append(element);
    // In the order of the pages, as a selection follows the order in the document.
    const next = [...this.content.children].find(other => Number((other as HTMLElement).dataset.page) > number);
    this.content.insertBefore(outer, next ?? null);
    return { number, element, outer };
  }

  private say({ element }: Frame, words: string) {
    const message = this.doc.createElement("div");
    message.className = "ver-pdf-failed";
    message.textContent = words;
    element.append(message);
  }

  /** Puts a page into the document, in place of the message if there is one. */
  private async show(number: number, { proxy, content }: Loaded) {
    this.failed.get(number)?.outer.remove();
    this.failed.delete(number);
    const frame = this.frameFor(number);
    const slot: Slot = {
      ...frame, proxy, content, width: 0, height: 0, visible: null, distance: Infinity,
      canvas: null, detail: null, glyphs: null, failed: 0, text: null,
      highlights: createHighlightLayer(frame.element, { blend: "multiply" }),
    };
    this.slots.set(number, slot);
    this.fit(slot);
    this.later(); // draws it, or removes it if it is far away by now
    // Drawing brings the fonts, with the widths of the characters, and shows where each one is printed.
    await new Promise<void>(resolve => { this.waiting.set(slot, resolve); });
    this.waiting.delete(slot);
    if (this.destroyed || this.slots.get(number) !== slot) return;
    const viewport = proxy.getViewport({ scale: 1 });
    const lines = layoutPage(content, {
      transform: viewport.transform, glyphs: slot.glyphs ?? [],
      printed: name => printedWidths(proxy.commonObjs?.has(name) ? proxy.commonObjs.get(name) : null),
      shown: this.measure,
    });
    slot.text = createTextLayer(this.doc, lines);
    this.fitText(slot);
    slot.element.append(slot.text.element);
    this.drawHighlights(slot);
  }

  /** Pages whose text waits for them to be drawn. */
  private readonly waiting = new Map<Slot, () => void>();

  private onDrawn(slot: Slot, error: unknown) {
    this.waiting.get(slot)?.();
    this.firstDrawn();
    slot.element.querySelector(".ver-pdf-failed")?.remove();
    if (error) logError(`page ${slot.number} can't be drawn`, error);
    if (error && !slot.canvas) this.say(slot, "This page couldn't be drawn.");
  }

  private rest() {
    if (this.destroyed || this.painter.busy || this.waiting.size || this.adding.size) return;
    Promise.resolve(this.pdf.cleanup()).catch(() => {}); // it refuses while something is being drawn
  }

  // Text and positions

  /** Loads a page if it isn't ready. */
  private async need(page: number) {
    if (!this.pages[page - 1]) await this.load(page);
  }

  /** Reads the whole book, one page after the other, and lets pages on screen be drawn in between. */
  private readAll(): Promise<Book> {
    return this.book ??= (async () => {
      for (let page = 1; page <= this.count; page++) {
        if (this.destroyed) throw new Error("The book was closed.");
        if (this.pages[page - 1]) continue;
        await this.painter.idle;
        await this.need(page);
      }
      const texts = this.pages.map(page => page?.text);
      const starts: number[] = [];
      let all = "";
      for (const text of texts) {
        starts.push(all.length);
        all += (text ?? MISSING) + "\n";
      }
      return { index: indexText(all), starts, texts };
    })();
  }

  private posOf({ page, char }: Place) {
    return (page - 1 + Math.min(1, char / Math.max(1, this.textOf(page)?.length ?? 1))) / this.count;
  }

  /** The text between two places, or null if a page of it hasn't been read yet. */
  private between(start: Place, end: Place, textOf = (page: number) => this.textOf(page)): string | null {
    const parts: string[] = [];
    for (let page = start.page; page <= end.page; page++) {
      const text = textOf(page);
      if (text === undefined) return null;
      parts.push(text.slice(page === start.page ? start.char : 0, page === end.page ? end.char : undefined));
    }
    return parts.join("\n");
  }

  /** `failed` has the pages that couldn't be loaded for the highlights before. */
  private async exact({ at, quote }: Highlight, failed: Set<number>): Promise<Span | null> {
    const start = at && fromPoint(at.start);
    const end = at && fromPoint(at.end);
    if (!start || !end || compare(start, end) >= 0 || end.page > this.count) return null;
    // No quote is this long, but a damaged entry could ask for the whole book.
    if (end.page - start.page > 50) return null;
    // Kept here, as a page read first can be loaded again, and fail, while a later one is being read.
    const texts = new Map<number, string>();
    for (let page = start.page; page <= end.page; page++) {
      if (!failed.has(page)) await this.need(page);
      const text = this.textOf(page);
      if (text === undefined) {
        failed.add(page);
        return null;
      }
      texts.set(page, text);
    }
    if (start.char > texts.get(start.page)!.length || end.char > texts.get(end.page)!.length) return null;
    return sameText(this.between(start, end, page => texts.get(page))!, quote) ? { start, end } : null;
  }

  /**
   * Whether a highlight belongs to a page that couldn't be loaded, by its position or by where it starts and how
   * long it is. The same words elsewhere would then be the wrong ones.
   */
  private uncertain({ at, pos, quote }: Highlight, { texts }: Book): boolean {
    const missing = (page: number) => page <= this.count && texts[page - 1] === undefined;
    const start = at && fromPoint(at.start);
    const end = at && fromPoint(at.end);
    if ((start && missing(start.page)) || (end && missing(end.page))) return true;
    for (let page = start?.page ?? Infinity; end && page < Math.min(end.page, this.count); page++) if (missing(page)) return true;
    if (pos === null) return false;
    const letters = (text: string) => text.replace(/[\s\u00ad]+/g, "").length;
    const place = Math.max(0, pos) * this.count;
    let page = Math.min(Math.floor(place), this.count - 1) + 1;
    let char = Math.round((place - page + 1) * (texts[page - 1]?.length ?? 0));
    for (let left = letters(quote); left > 0 && page <= this.count; page++, char = 0) {
      if (missing(page)) return true;
      left -= letters(texts[page - 1]!.slice(char));
    }
    return false;
  }

  private async find(highlight: Highlight): Promise<Span | null> {
    const book = await this.readAll();
    if (this.uncertain(highlight, book)) return null;
    const { index, starts, texts } = book;
    const { quote, before, after, pos } = highlight;
    let hint: number | null = null;
    if (pos !== null) {
      const page = Math.min(Math.floor(Math.max(0, pos) * this.count), this.count - 1);
      hint = (starts[page]! + (pos * this.count - page) * (texts[page]?.length ?? 0)) / index.text.length;
    }
    const found = findQuote(index, quote, { before, after, hint });
    if (!found) return null;
    const place = (offset: number): Place => {
      const page = starts.findLastIndex(start => start <= offset) + 1;
      return { page, char: offset - starts[page - 1]! };
    };
    const last = place(found.end - 1);
    return { start: place(found.start), end: { page: last.page, char: last.char + 1 } };
  }

  // STAND-IN (PDF): areas aren't known, and so not placed
  async setHighlights(highlights: readonly Highlight[]): Promise<Placement[]> {
    const turn = ++this.turn;
    if (this.pages.includes(null)) this.book = null; // tries those pages again
    const failed = new Set<number>();
    await this.started; // the first page comes first
    const placements: Placement[] = [];
    const shown: Shown[] = [];
    let paused = performance.now();
    const breathe = async () => {
      if (performance.now() - paused < 12) return;
      await new Promise(resolve => setTimeout(resolve));
      paused = performance.now();
    };
    const show = () => {
      if (turn !== this.turn || this.destroyed) return;
      this.shown = [...shown];
      for (const slot of this.slots.values()) this.drawHighlights(slot);
    };
    const lost: number[] = [];
    for (const [i, highlight] of highlights.entries()) {
      if (this.destroyed) throw new Error("The book was closed.");
      const span = await this.exact(highlight, failed);
      if (span) {
        placements[i] = { id: highlight.id, state: "exact" };
        shown.push({ ...span, highlight });
      } else lost.push(i);
      await breathe();
    }
    show();
    for (const i of lost) {
      const highlight = highlights[i]!;
      const span = await this.find(highlight);
      if (span) {
        const at = { start: toPoint(span.start), end: toPoint(span.end) };
        placements[i] = { id: highlight.id, state: "moved", at, pos: this.posOf(span.start) };
        shown.push({ ...span, highlight });
      } else placements[i] = { id: highlight.id, state: "unplaced" };
      await breathe();
    }
    if (lost.length) show();
    return placements;
  }

  private drawHighlights({ number, text, highlights }: Slot) {
    highlights.clear();
    if (!text) return;
    for (const { start, end, highlight: { id, color } } of this.shown) {
      if (start.page > number || end.page < number) continue;
      highlights.draw(id, color, text.boxes(start.page === number ? start.char : 0, end.page === number ? end.char : Infinity));
    }
  }

  // Selection

  /** The document changes if Obsidian moves the tab to a window of its own. */
  private bind() {
    const doc = this.scroller.ownerDocument;
    if (doc === this.bound) return;
    this.unbind();
    this.bound = doc;
    doc.addEventListener("selectionchange", this.onSelectionChange);
    doc.addEventListener("visibilitychange", this.onVisible);
  }

  private unbind() {
    this.bound?.removeEventListener("selectionchange", this.onSelectionChange);
    this.bound?.removeEventListener("visibilitychange", this.onVisible);
  }

  /** The app is back. A phone can have emptied the canvases to save memory, and doesn't say so. */
  private readonly onVisible = () => {
    if (this.bound?.visibilityState === "visible") this.painter.redraw();
  };

  private readonly onSelectionChange = () => {
    clearTimeout(this.settling);
    this.settling = setTimeout(() => void this.settle(), SETTLE);
  };

  private async settle() {
    // What is between the ends may not have been read yet, nor the page before, for the context.
    const span = this.selection();
    if (span) {
      const missing: Promise<unknown>[] = [];
      for (let page = Math.max(1, span.start.page - 1); page <= Math.min(this.count, span.end.page + 1); page++) {
        if (!this.pages[page - 1]) missing.push(this.load(page));
      }
      if (missing.length) await Promise.all(missing).catch(() => {});
    }
    if (this.destroyed) return;
    const capture = this.capture();
    for (const listener of [...this.listeners]) listener(capture);
    if (!capture) this.later(); // pages that were kept for it
  }

  private readonly onCopy = (event: ClipboardEvent) => {
    const text = this.bound?.getSelection()?.toString();
    if (!text || !event.clipboardData) return;
    event.clipboardData.setData("text/plain", text); // without the invisible colour
    event.preventDefault();
  };

  private range(): Range | null {
    const selection = this.scroller.ownerDocument.getSelection();
    const range = selection?.rangeCount ? selection.getRangeAt(0) : null;
    return range && !range.collapsed && range.intersectsNode(this.content) ? range : null;
  }

  private selectedPages(): [number, number] | null {
    const range = this.range();
    if (!range) return null;
    const pages = [...this.slots.values()].filter(({ outer }) => range.intersectsNode(outer)).map(({ number }) => number);
    return pages.length ? [Math.min(...pages), Math.max(...pages)] : null;
  }

  /** What is selected, without whitespace at its ends. */
  private selection(): Span | null {
    const range = this.range();
    if (!range) return null;
    const slots = [...this.slots.values()].filter(({ outer }) => range.intersectsNode(outer)).sort((a, b) => a.number - b.number);
    const [first, last] = [slots[0], slots.at(-1)];
    if (!first || !last) return null;
    // An end that isn't in the text of its page is before or after it.
    const start = first.text?.charAt(range.startContainer, range.startOffset) ?? 0;
    const end = last.text?.charAt(range.endContainer, range.endOffset)
      ?? (last.outer.contains(range.endContainer) ? 0 : this.textOf(last.number)?.length ?? 0);
    const span = { start: { page: first.number, char: start }, end: { page: last.number, char: end } };
    return this.trim(span);
  }

  private trim({ start, end }: Span): Span | null {
    let [from, to] = [start, end];
    while (compare(from, to) < 0) {
      const rest = this.textOf(from.page)?.slice(from.char, from.page === to.page ? to.char : undefined);
      if (rest === undefined) break;
      if (rest.trim()) {
        from = { page: from.page, char: from.char + rest.length - rest.trimStart().length };
        break;
      }
      if (from.page === to.page) return null;
      from = { page: from.page + 1, char: 0 };
    }
    while (compare(from, to) < 0) {
      const rest = this.textOf(to.page)?.slice(from.page === to.page ? from.char : 0, to.char);
      if (rest === undefined) break;
      if (rest.trim()) {
        to = { page: to.page, char: to.char - rest.length + rest.trimEnd().length };
        break;
      }
      to = { page: to.page - 1, char: this.textOf(to.page - 1)?.length ?? 0 };
    }
    return compare(from, to) < 0 ? { start: from, end: to } : null;
  }

  // STAND-IN (PDF): the quote is one line, without its line breaks
  capture(): Capture | null {
    const span = this.selection();
    if (!span) return null;
    const { start, end } = span;
    const quote = this.between(start, end);
    if (!quote?.trim()) return null;
    const before = (this.textOf(start.page - 1)?.slice(-AROUND) ?? "") + "\n" + this.textOf(start.page)!.slice(0, start.char);
    const after = this.textOf(end.page)!.slice(end.char) + "\n" + (this.textOf(end.page + 1)?.slice(0, AROUND) ?? "");
    return {
      ...describe(before.slice(-AROUND), quote, after.slice(0, AROUND)),
      chapter: null, at: { start: toPoint(start), end: toPoint(end) }, pos: this.posOf(start),
    };
  }

  clearSelection() {
    if (this.range()) this.scroller.ownerDocument.getSelection()?.removeAllRanges();
  }

  onSelection(listener: (capture: Capture | null) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  async setAppearance({ zoom }: Appearance) { // STAND-IN (PDF): all but the zoom
    this.remember();
    this.zoom = limited(zoom);
    this.arrange();
    this.update();
  }

  // STAND-IN (PDF): from here to `adjust`, nothing happens and nothing is ever told. `pickArea` and `onZoom` are missing.

  place(): ReadingPlace | null { return null; }
  onScroll(): () => void { return () => {}; }
  onPlace(): () => void { return () => {}; }
  onTap(): () => void { return () => {}; }
  onJump(): () => void { return () => {}; }
  search(): AsyncIterable<SearchHit> { throw notBuilt("Searching a PDF"); }
  mark() {}
  adjust(): { stop(): void } { throw notBuilt("Adjusting a highlight in a PDF"); }

  async goTo(target: Anchor | Point | number) {
    if (typeof target === "number") throw notBuilt("Going to a part of a PDF"); // STAND-IN (PDF)
    const start = fromPoint(typeof target === "string" ? target : target.start);
    if (!start || start.page > this.count) throw new Error("This place isn't in the book.");
    const slot = this.slots.get(start.page);
    if (slot) return this.reach(slot, start);
    this.target = start;
    this.kept = { page: start.page, x: 0.5, y: 0.4 }; // where the message is if the page can't be loaded
    this.restore();
    this.update();
    await this.load(start.page); // usually the update has begun it
  }

  /** Scrolls to a character of a page that is loaded. */
  private reach({ proxy, content }: Loaded, { page, char }: Place) {
    const { width, height, transform } = proxy.getViewport({ scale: 1 });
    const found = whereIs(content, transform, char);
    this.target = null;
    this.kept = { page, x: found ? found.x / width : 0.5, y: found ? found.y / height : 0 };
    this.restore();
    this.update();
  }
}
