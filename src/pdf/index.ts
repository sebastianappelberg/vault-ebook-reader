// The PDF view: the real pages in one vertical scroll, with invisible text over them for selecting.
//
// Only pages near the screen, and those that hold the selection, are in the document. Every page keeps its
// place in the scroll. Positions count in the text of the file, so they don't depend on any of this.
import { hitContext } from "../anchor";
import type {
  Anchor, Appearance, BookFile, BookInfo, BookView, Capture, Color, CreateView, Highlight, OpenBookFile, OpenedBook,
  Place as ReadingPlace, Placement, Point, SearchHit, Tap, TocItem,
} from "../contract";
import { DEFAULT_APPEARANCE } from "../shared";
import { createHighlightLayer, logError, roomOf, THEMES, type Box, type HighlightLayer, type Room } from "../ui";
import { createMeasure, printedWidths } from "./fonts";
import { cropFromPixels, findFirstCharBelow, layoutPage, probeCanvasSize, textBounds, whereIs, type PageContent, type Rect } from "./layout";
import { MAX_CANVAS, Painter, type Target } from "./painter";
import {
  buildBookIndex, chapterForPage, destToPagePoint, flattenToc, placeHighlights, readInfo, readToc, resolveDest,
  type BookIndex, type FlatTocEntry, type PlacedEntry, type ResolvedDest,
} from "./place";
import {
  AROUND, describe, fromAreaAnchor, fromAreaPoint, fromPoint, normalizeForSearch, normalizeQuery, pageText, pdfPageAt,
  toAreaPoint, toPoint, type AreaSpan, type Place,
} from "./text";
import { createTextLayer, type TextLayer } from "./textLayer";

/** Around each page, in CSS pixels. */
const MARGIN = 8;
/** How far down the screen the reading place is measured. */
const EYE = 0.5;
const SETTLE = 100;
const PLACE_SETTLE = 150;
/** Frees PDF.js's fonts and pictures once nothing has happened for this long. */
const REST = 30_000;
/** The shape of a page while none has been loaded. */
const A4 = Math.SQRT2;
/** Minimum drag distance in CSS px to treat a pointer movement as a drag rather than a tap. */
const TAP_SLOP = 10;
/** Maximum duration in ms for a tap. */
const TAP_TIME = 700;
/** Minimum area box dimension in CSS px. */
const MIN_PICK_PX = 4;
/** Minimum normalized dimension of an adjusted area highlight. */
const MIN_AREA_FRAC = 0.01;

/** What PDF.js delivers of a page. Only ever all of it. */
interface Loaded { proxy: any; content: PageContent }

/** Dimensions and transform of an upright scale-1 page. */
interface PageDims { width: number; height: number; transform: number[] }

/**
 * What is kept of a page: its uncropped dimensions/ratio, text, and optional cached crop box.
 * Undefined if it hasn't been loaded, and null if that failed.
 */
type Page = {
  readonly width: number;
  readonly height: number;
  readonly ratio: number;
  readonly text: string;
  cropBox?: Rect;
} | null | undefined;

/** The place of a page in the document. */
interface Frame {
  readonly number: number;
  readonly element: HTMLElement;
  /** The page and the space around it. */
  readonly outer: HTMLElement;
}

interface LinkBox { rect: Rect; dest: string | readonly any[] }

/** A page that is ready. */
interface Slot extends Target, Frame, Loaded {
  readonly proxy: any;
  text: TextLayer | null;
  highlights: HighlightLayer;
  marks: HTMLElement;
  links: LinkBox[];
}

interface Span { start: Place; end: Place }

type Marked =
  | { kind: "text"; start: Place; end: Place }
  | { kind: "area"; area: AreaSpan };

interface AdjustSession {
  id: string;
  draft: PlacedEntry;
  listener: (capture: Capture) => void;
  dragging: "start" | "end" | null;
  capturedHandle: "start" | "end" | null;
  pointerId: number | null;
  areaAnchor: { x: number; y: number } | null;
  beforeDrag: PlacedEntry | null;
  handles: Map<"start" | "end", HTMLElement>;
  stop(): void;
}

const limited = (zoom: number) => Math.min(Math.max(zoom, 0.25), 8);
const compare = (a: Place, b: Place) => a.page - b.page || a.char - b.char;
const clamp01 = (v: number) => Math.min(1, Math.max(0, v));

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
    // Match Obsidian's Android viewer. Elsewhere leave PDF.js defaults alone.
    useSystemFonts: /\bAndroid\b/i.test(doc.defaultView?.navigator.userAgent ?? "") ? false : undefined,
    fontExtraProperties: true, // the widths of the characters
    isEvalSupported: false, enableXfa: false, verbosity: 0, ownerDocument: doc,
  });
}

function collapseSpaces(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function isRectHit(rect: { left: number; top: number; right: number; bottom: number }, x: number, y: number, tol = 0): boolean {
  return x >= rect.left - tol && x <= rect.right + tol && y >= rect.top - tol && y <= rect.bottom + tol;
}

// PDF.js has types only in pdfjs-dist, and Obsidian's copy is another version. Hence `any`.
export const createPdfView = (pdfjs: any): CreateView => container => new PdfView(pdfjs, container);

export const openPdfFile = (pdfjs: any): OpenBookFile => async (data): Promise<BookFile> => {
  const task = load(pdfjs, document, data);
  let destroyed = false;
  let coverTask: any = null;
  const destroy = () => {
    if (destroyed) return;
    destroyed = true;
    coverTask?.cancel?.();
    coverTask = null;
    void task.destroy().catch(() => {});
  };
  try {
    const pdf = await task.promise;
    const count: number = pdf.numPages || 0;
    const texts: (string | undefined)[] = new Array(count).fill(undefined);
    const failed = new Set<number>();
    let bookIndex: BookIndex | null = null;

    const loadPageText = async (page: number): Promise<void> => {
      if (destroyed || page < 1 || page > count) return;
      if (texts[page - 1] !== undefined || failed.has(page)) return;
      let proxy: any = null;
      try {
        proxy = await pdf.getPage(page);
        const content: PageContent = await proxy.getTextContent();
        if (!destroyed) texts[page - 1] = pageText(content.items);
      } catch (error) {
        if (!destroyed) {
          failed.add(page);
          logError(`file page ${page} can't be read`, error);
        }
      } finally {
        proxy?.cleanup?.();
      }
    };

    const readAll = async (): Promise<BookIndex> => {
      if (!bookIndex) {
        for (let page = 1; page <= count; page++) {
          if (destroyed) throw new Error("The book was closed.");
          await loadPageText(page);
        }
        const built = buildBookIndex(texts);
        if (!texts.includes(undefined)) bookIndex = built;
        return built;
      }
      return bookIndex;
    };

    return {
      info: () => readInfo(pdf),
      async cover(width: number): Promise<Blob | null> {
        if (destroyed || !count || !Number.isFinite(width) || width <= 0) return null;
        let proxy: any = null;
        let canvas: HTMLCanvasElement | null = null;
        try {
          proxy = await pdf.getPage(1);
          if (destroyed) return null;
          const base = proxy.getViewport({ scale: 1 });
          if (!base.width || !base.height) return null;
          let scale = width / base.width;
          if (base.width * base.height * scale * scale > MAX_CANVAS) {
            scale = Math.sqrt(MAX_CANVAS / (base.width * base.height));
          }
          const viewport = proxy.getViewport({ scale });
          const cw = Math.max(1, Math.min(Math.floor(width), Math.round(viewport.width)));
          const ch = Math.max(1, Math.round(viewport.height));
          canvas = document.createElement("canvas");
          canvas.width = cw;
          canvas.height = ch;
          const ctx = canvas.getContext("2d", { alpha: false });
          if (!ctx) return null;
          ctx.fillStyle = "#fff";
          ctx.fillRect(0, 0, cw, ch);
          const taskRender = proxy.render({ canvasContext: ctx, viewport, background: "#fff" });
          coverTask = taskRender;
          await taskRender.promise;
          coverTask = null;
          if (destroyed) return null;
          const toBlob = (type: string, quality?: number) =>
            new Promise<Blob | null>(resolve => canvas!.toBlob(resolve, type, quality));
          return (await toBlob("image/jpeg", 0.85)) ?? (await toBlob("image/png"));
        } catch (error) {
          if (!destroyed) logError("cover can't be drawn", error);
          return null;
        } finally {
          coverTask = null;
          if (canvas) { canvas.width = 0; canvas.height = 0; }
          proxy?.cleanup?.();
        }
      },
      async place(highlights: readonly Highlight[]): Promise<Placement[]> {
        if (destroyed || !count) return highlights.map(({ id }) => ({ id, state: "unplaced" as const }));
        failed.clear();
        const { placements } = await placeHighlights({
          count,
          highlights,
          textOf: page => texts[page - 1],
          loadPage: loadPageText,
          readAll,
          isCancelled: () => destroyed,
        });
        return placements;
      },
      async pointAt(pos: number): Promise<Point | null> {
        if (destroyed || !count || !Number.isFinite(pos)) return null;
        const clamped = clamp01(pos);
        const page = clamped >= 1 ? count : Math.min(count, Math.floor(clamped * count) + 1);
        const frac = clamped >= 1 ? 1 : clamped * count - (page - 1);
        if (texts[page - 1] === undefined) failed.delete(page);
        await loadPageText(page);
        if (destroyed) return null;
        const text = texts[page - 1];
        if (text === undefined) return null;
        if (!text.trim()) return toAreaPoint({ page, x: 0.5, y: frac });
        const char = Math.min(text.length, Math.max(0, Math.round(frac * text.length)));
        return toPoint({ page, char });
      },
      destroy,
    };
  } catch (error) {
    destroy();
    throw readable(error);
  }
};

class PdfView implements BookView {
  private readonly pdfjs: any;
  private readonly container: HTMLElement;
  private readonly doc: Document;
  private readonly scroller: HTMLElement;
  private readonly content: HTMLElement;
  private readonly painter: Painter;
  private readonly measure: ReturnType<typeof createMeasure>;
  private readonly resized: ResizeObserver;
  private readonly listeners = new Set<(capture: Capture | null) => void>();
  private readonly scrollListeners = new Set<() => void>();
  private readonly placeListeners = new Set<(place: ReadingPlace) => void>();
  private readonly tapListeners = new Set<(tap: Tap) => void>();
  private readonly jumpListeners = new Set<(from: ReadingPlace) => void>();
  private readonly zoomListeners = new Set<(zoom: number) => void>();
  private readonly slots = new Map<number, Slot>();
  /** Pages near the screen that couldn't be loaded, with a message in their place. */
  private readonly failed = new Map<number, Frame>();

  private task: any = null;
  private pdf: any = null;
  private destroyed = false;
  private count = 0;
  private readonly destinations: { label: string; dest: ResolvedDest }[] = [];
  private toc: TocItem[] = [];
  private flatToc: FlatTocEntry[] = [];

  private pages: Page[] = [];
  private readonly loading = new Map<number, Promise<Loaded | null>>();
  private readonly probing = new Map<number, Promise<void>>();
  private probeQueue: Promise<void> = Promise.resolve();
  /** Height by width of the first page that was loaded. Taken for those that aren't known. */
  private guess: number | null = null;
  /** Where each page's slot starts (including room.top at index 0), and where the last one ends. */
  private tops: Float64Array = new Float64Array(1);
  private appearance: Appearance = { ...DEFAULT_APPEARANCE };
  private zoom = 1;
  private room: Room = { top: 0, bottom: 0 };
  private wide = 0;
  private tall = 0;
  private ready = false;
  /** The place kept when anything changes size, in normalized 0..1 uncropped upright page coordinates (or cropped when `cropped` is true). */
  private kept: { page: number; x: number; y: number; cropped?: boolean; pageStart?: boolean } = { page: 1, x: 0.5, y: 0, cropped: true };
  /** Screen Y offset (inside scroller) where `kept` stays pinned. */
  private keptAnchor = 0;
  /** Screen X offset (inside scroller) where `kept` stays pinned, or null for the viewport center. */
  private keptAnchorX: number | null = null;
  /** Area targeted by goTo so crop expands to keep it visible even when it lies in a margin. */
  private revealedArea: AreaSpan | null = null;
  /** Where a link leads, until its page is loaded or the reader scrolls. */
  private target: { page: number; char?: number; destX?: number; destY?: number } | null = null;
  /** Where the scroll was when the place was noted. */
  private seen = { top: -1, left: -1 };

  private book: Promise<BookIndex> | null = null;
  private shown: PlacedEntry[] = [];
  private marked: Marked | null = null;
  private turn = 0;
  private appearanceTurn = 0;
  private lastEmittedPlace: string | null = null;
  private placeNeedsSlot = false;
  private explicitEnd = false;
  private adjusting: AdjustSession | null = null;
  private cancelPick: (() => void) | null = null;

  private bound: Document | null = null;
  private frame = 0;
  private settling: ReturnType<typeof setTimeout> | undefined;
  private placeTimer: ReturnType<typeof setTimeout> | undefined;
  private resting: ReturnType<typeof setTimeout> | undefined;
  private firstDrawn!: () => void;
  /** The first page is on screen, or it won't be. */
  private readonly started = new Promise<void>(resolve => { this.firstDrawn = resolve; });

  // Pointer tap tracking
  private tapState: { x: number; y: number; time: number; hadSelection: boolean; pointerId: number } | null = null;
  // Pinch tracking
  private pinchState: {
    startDist: number;
    startZoom: number;
    nextZoom: number;
    originX: number;
    originY: number;
    anchorClientX: number;
    anchorClientY: number;
  } | null = null;
  private pinchCooldown = 0;

  constructor(pdfjs: any, container: HTMLElement) {
    this.pdfjs = pdfjs;
    this.container = container;
    const doc = this.doc = container.ownerDocument;
    this.room = roomOf(container);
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
    this.scroller.addEventListener("pointerdown", this.onPointerDown);
    this.scroller.addEventListener("pointermove", this.onPointerMove);
    this.scroller.addEventListener("pointerup", this.onPointerUp);
    this.scroller.addEventListener("pointercancel", this.onPointerCancel);
    this.scroller.addEventListener("touchstart", this.onTouchStart, { passive: true });
    this.resized = new ResizeObserver(() => this.onResize());
    this.resized.observe(this.scroller);
    this.applyTheme();
    this.bind();
  }

  async open(data: ArrayBuffer, appearance: Appearance): Promise<OpenedBook> {
    let info: BookInfo;
    this.appearance = { ...appearance };
    this.zoom = limited(appearance.zoom);
    this.room = roomOf(this.container);
    this.applyTheme();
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
      this.toc = await readToc(pdf, this.count, this.destinations);
      this.flatToc = flattenToc(this.toc);
      if (this.destroyed) throw new Error("closed");
      // For its size. Like any other page it can fail, and the rest of the book can still be read.
      first = await this.load(1);
      if (first && this.appearance.crop) {
        await this.ensureCrop(1, first.proxy, first.content, false);
        if (this.destroyed) throw new Error("closed");
      }
    } catch (error) {
      if (this.destroyed) throw new Error("The book was closed.");
      this.destroy();
      throw readable(error);
    }
    this.ready = true;
    this.explicitEnd = false;
    this.kept = { page: 1, x: 0.5, y: 0, cropped: true };
    this.keptAnchor = this.room.top + MARGIN;
    this.keptAnchorX = null;
    this.arrange();
    if (first) void this.show(1, first).catch(() => {});
    this.update();
    // A hidden tab draws nothing, and its highlights still have to be found.
    setTimeout(this.firstDrawn, 3000);
    void this.started.then(() => this.readAll()).catch(() => {});
    return { ...info, toc: this.toc };
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.firstDrawn();
    this.adjusting?.stop();
    this.cancelPick?.();
    this.endPinch(false);
    cancelAnimationFrame(this.frame);
    clearTimeout(this.settling);
    clearTimeout(this.placeTimer);
    clearTimeout(this.resting);
    this.resized.disconnect();
    this.scroller.removeEventListener("scroll", this.scrolled);
    this.scroller.removeEventListener("copy", this.onCopy);
    this.scroller.removeEventListener("pointerdown", this.onPointerDown);
    this.scroller.removeEventListener("pointermove", this.onPointerMove);
    this.scroller.removeEventListener("pointerup", this.onPointerUp);
    this.scroller.removeEventListener("pointercancel", this.onPointerCancel);
    this.scroller.removeEventListener("touchstart", this.onTouchStart);
    this.unbind();
    this.painter.destroy();
    this.probing.clear();
    this.slots.clear();
    this.failed.clear();
    this.listeners.clear();
    this.scrollListeners.clear();
    this.placeListeners.clear();
    this.tapListeners.clear();
    this.jumpListeners.clear();
    this.zoomListeners.clear();
    this.shown = [];
    this.marked = null;
    this.revealedArea = null;
    this.lastEmittedPlace = null;
    this.placeNeedsSlot = false;
    this.explicitEnd = false;
    this.scroller.remove();
    void this.task?.destroy().catch(() => {});
  }

  // Theme & appearance helpers

  private isDarkPage(): boolean {
    if (this.appearance.originalColors) return false;
    if (this.appearance.theme === "console") return true;
    if (this.appearance.theme === "sepia") return false;
    return this.doc.body?.classList.contains("theme-dark") ?? false;
  }

  private blendMode(): "normal" | "multiply" {
    return this.isDarkPage() ? "normal" : "multiply";
  }

  private applyTheme() {
    const { theme, originalColors } = this.appearance;
    this.scroller.dataset.theme = theme;
    this.scroller.classList.toggle("is-original-colors", originalColors);
    if (theme === "obsidian") {
      this.scroller.style.removeProperty("--ver-pdf-page-bg");
      this.scroller.style.removeProperty("--ver-pdf-fg");
      this.scroller.style.removeProperty("--ver-pdf-link");
    } else {
      const colors = THEMES[theme];
      this.scroller.style.setProperty("--ver-pdf-page-bg", colors.background);
      this.scroller.style.setProperty("--ver-pdf-fg", colors.text);
      this.scroller.style.setProperty("--ver-pdf-link", colors.link);
    }
    const blend = this.blendMode();
    for (const slot of this.slots.values()) {
      slot.highlights.element.style.mixBlendMode = blend;
    }
  }

  // Where the pages are

  private dimsOf(page: number): { width: number; height: number } | null {
    const state = this.pages[page - 1];
    return state ? { width: state.width, height: state.height } : null;
  }

  private cropOf(page: number): Rect | null {
    const state = this.pages[page - 1];
    if (!state) return null;
    const full: Rect = { left: 0, top: 0, right: state.width, bottom: state.height };
    if (!this.appearance.crop || !state.cropBox) return full;
    let { left, top, right, bottom } = state.cropBox;
    let expanded = false;
    const pad = Math.min(12, 0.02 * Math.min(state.width, state.height));
    const eps = 0.1;
    const include = (area: AreaSpan) => {
      if (area.page !== page) return;
      const ax1 = area.x1 * state.width;
      const ay1 = area.y1 * state.height;
      const ax2 = area.x2 * state.width;
      const ay2 = area.y2 * state.height;
      if (ax1 < left - eps) { left = Math.max(0, ax1 - pad); expanded = true; }
      if (ay1 < top - eps) { top = Math.max(0, ay1 - pad); expanded = true; }
      if (ax2 > right + eps) { right = Math.min(state.width, ax2 + pad); expanded = true; }
      if (ay2 > bottom + eps) { bottom = Math.min(state.height, ay2 + pad); expanded = true; }
    };
    for (const entry of this.shown) {
      if (entry.kind === "area") include(entry.area);
    }
    if (this.marked?.kind === "area") include(this.marked.area);
    if (this.revealedArea) include(this.revealedArea);
    return expanded ? { left, top, right, bottom } : state.cropBox;
  }

  private cropsSnapshot(): Map<number, Rect> {
    const map = new Map<number, Rect>();
    if (!this.appearance.crop) return map;
    for (let page = 1; page <= this.count; page++) {
      if (this.pages[page - 1]?.cropBox) map.set(page, this.cropOf(page)!);
    }
    return map;
  }

  private cropsChanged(before: Map<number, Rect>): boolean {
    if (!this.appearance.crop) return false;
    for (const [page, prev] of before) {
      const next = this.cropOf(page);
      if (!next || Math.abs(prev.left - next.left) > 0.5 || Math.abs(prev.top - next.top) > 0.5
        || Math.abs(prev.right - next.right) > 0.5 || Math.abs(prev.bottom - next.bottom) > 0.5) {
        return true;
      }
    }
    return false;
  }

  private clearRevealedArea(): boolean {
    if (!this.revealedArea) return false;
    const before = this.cropsSnapshot();
    this.revealedArea = null;
    return this.cropsChanged(before);
  }

  private ratioOf(page: number): number {
    const state = this.pages[page - 1];
    if (!state) return this.guess ?? A4;
    const crop = this.cropOf(page);
    if (crop) {
      const w = Math.max(1, crop.right - crop.left);
      const h = Math.max(1, crop.bottom - crop.top);
      return h / w;
    }
    return state.ratio;
  }

  private widthOf() { return Math.max(1, Math.round((this.wide - 2 * MARGIN) * this.zoom)); }
  /** Where a page starts: in the middle if it is narrower than the screen. */
  private leftOf() { return Math.max(MARGIN, Math.floor((this.wide - this.widthOf()) / 2)); }
  private heightOf(page: number) { return this.widthOf() * this.ratioOf(page); }
  private textOf(page: number) { return this.pages[page - 1]?.text; }

  /** How far the book is scrolled, and how much of it shows. While its tab is hidden, the scroller itself says 0 to all. */
  private get port() {
    const { scrollTop, scrollLeft, scrollHeight, clientHeight, clientWidth } = this.scroller;
    if (clientWidth || !this.wide) return { scrollTop, scrollLeft, scrollHeight, clientHeight, clientWidth };
    const { top, left } = this.seen;
    return { scrollTop: top, scrollLeft: left, scrollHeight: parseFloat(this.content.style.height), clientHeight: this.tall, clientWidth: this.wide };
  }

  /** Desired Y inside the scroller viewport for a `goTo` target: upper third, clear of bars. */
  private targetY(): number {
    const usable = Math.max(0, this.port.clientHeight - this.room.top - this.room.bottom);
    return this.room.top + usable * 0.25;
  }

  /** Gives every page its place, and scrolls so that the reading place stays where it is. */
  private arrange() {
    const wide = this.scroller.clientWidth;
    if (!this.count || !wide) return;
    this.room = roomOf(this.container);
    const first = !this.wide;
    this.wide = wide;
    this.tall = this.scroller.clientHeight;
    this.tops = new Float64Array(this.count + 1);
    this.tops[0] = this.room.top;
    for (let i = 0; i < this.count; i++) {
      this.tops[i + 1] = this.tops[i]! + Math.round(this.heightOf(i + 1)) + 2 * MARGIN;
    }
    const bottomTail = Math.max(this.room.bottom, this.scroller.clientHeight - this.targetY());
    const totalHeight = Math.max(this.tops[this.count]! + bottomTail, this.scroller.clientHeight);
    this.content.style.width = this.widthOf() + 2 * MARGIN + "px";
    this.content.style.height = totalHeight + "px";
    for (const slot of this.slots.values()) this.fit(slot);
    for (const frame of this.failed.values()) this.fitFrame(frame);
    this.restore();
    if (first && this.kept.page === 1 && !this.kept.y) {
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
    const crop = this.cropOf(slot.number);
    const dims = this.dimsOf(slot.number);
    slot.crop = crop && dims && (crop.left > 0.5 || crop.top > 0.5 || crop.right < dims.width - 0.5 || crop.bottom < dims.height - 0.5)
      ? { ...crop }
      : undefined;
    this.fitFrame(slot);
    this.painter.syncCrop(slot);
    // What is drawn is stretched until it is drawn again (same crop only; stale-crop canvases were cleared above).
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
    this.drawMark(slot);
    if (this.adjusting) this.positionHandles();
  }

  private fitText({ text, number, proxy, width, element }: Slot) {
    if (!text) return;
    const base = proxy.getViewport({ scale: 1 });
    const crop = this.cropOf(number) ?? { left: 0, top: 0, right: base.width, bottom: base.height };
    const cropW = Math.max(1, crop.right - crop.left);
    const scale = width / cropW;
    const left = parseFloat(element.style.left);
    text.fit(scale, {
      left: crop.left - left / scale,
      top: crop.top - MARGIN / scale,
      right: crop.left + (Math.max(this.wide, width + 2 * MARGIN) - left) / scale,
      bottom: crop.top + (this.tops[number]! - this.tops[number - 1]! - MARGIN) / scale,
    }, { x: crop.left, y: crop.top });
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

  private pointAtAnchor(anchorY: number, anchorX = this.scroller.clientWidth / 2): { page: number; x: number; y: number } {
    const { scrollTop, scrollLeft } = this.scroller;
    const y = scrollTop + anchorY;
    const page = this.pageAt(y);
    const cx = (scrollLeft + anchorX - this.leftOf()) / this.widthOf();
    const cy = (y - this.tops[page - 1]! - MARGIN) / Math.max(1, this.heightOf(page));
    const dims = this.dimsOf(page);
    const crop = this.cropOf(page);
    if (dims && crop) {
      return {
        page,
        x: (crop.left + cx * (crop.right - crop.left)) / dims.width,
        y: (crop.top + cy * (crop.bottom - crop.top)) / dims.height,
      };
    }
    return { page, x: cx, y: cy };
  }

  private adjustKeptForCrop(
    beforeScrollTop: number,
    topPoint: { page: number; x: number; y: number } | null,
    affectedPage?: number,
  ) {
    if (affectedPage !== undefined && affectedPage !== this.kept.page && !(beforeScrollTop <= 1 && affectedPage === 1)) {
      return;
    }
    if (beforeScrollTop <= 1) {
      const dims = this.dimsOf(1);
      const crop = this.cropOf(1);
      const onPage1 = this.kept.page === 1;
      if (onPage1 && this.kept.cropped) {
        this.kept = { page: 1, x: this.kept.x, y: 0, cropped: true };
      } else if (dims && crop) {
        const x = onPage1 ? this.kept.x : topPoint?.page === 1 ? topPoint.x : 0.5;
        this.kept = { page: 1, x, y: crop.top / dims.height };
      } else {
        const x = onPage1 ? this.kept.x : 0.5;
        this.kept = { page: 1, x, y: 0, cropped: true };
      }
      this.keptAnchor = this.room.top + MARGIN;
      if (!onPage1) this.keptAnchorX = null;
      return;
    }
    if (this.kept.cropped) return;
    const { page, y } = this.kept;
    const dims = this.dimsOf(page);
    const crop = this.cropOf(page);
    if (!dims || !crop) return;
    const py = y * dims.height;
    if (py < crop.top || py > crop.bottom) {
      this.kept = topPoint && topPoint.page === page
        ? { page: topPoint.page, x: this.kept.x, y: topPoint.y }
        : { page, x: this.kept.x, y: crop.top / dims.height };
      this.keptAnchor = this.room.top + MARGIN;
    }
  }

  /** Converts a screen Y coordinate inside the scroller to uncropped page fraction. */
  private rememberAt(anchorY: number, anchorX?: number) {
    this.kept = this.pointAtAnchor(anchorY, anchorX);
    this.keptAnchor = anchorY;
    this.keptAnchorX = anchorX ?? null;
  }

  /** Notes the reading place. Call it before anything changes size, as the scroll event can still be on its way. */
  private remember() {
    const { scrollTop, scrollLeft, clientHeight, clientWidth } = this.scroller;
    if (!clientWidth || clientWidth !== this.wide) return; // the resize is still to be handled
    if (scrollTop === this.seen.top && scrollLeft === this.seen.left) return;
    this.seen = { top: scrollTop, left: scrollLeft };
    this.target = null;
    this.rememberAt(clientHeight * EYE);
  }

  private restore() {
    const { page, x, y, cropped } = this.kept;
    const { clientWidth } = this.scroller;
    let cx = x;
    let cy = y;
    if (!cropped) {
      const dims = this.dimsOf(page);
      const crop = this.cropOf(page);
      if (dims && crop) {
        const cropW = Math.max(1, crop.right - crop.left);
        const cropH = Math.max(1, crop.bottom - crop.top);
        const isCropped = crop.left > 0.5 || crop.top > 0.5 || crop.right < dims.width - 0.5 || crop.bottom < dims.height - 0.5;
        cx = (x * dims.width - crop.left) / cropW;
        cy = (y * dims.height - crop.top) / cropH;
        if (isCropped) {
          cx = clamp01(cx);
          cy = clamp01(cy);
        }
      }
    }
    const anchorX = this.keptAnchorX ?? clientWidth / 2;
    const pageTop = this.tops[page - 1]! + MARGIN;
    const top = pageTop + cy * this.heightOf(page) - this.keptAnchor;
    // Keep the first character's horizontal anchor without bringing the
    // preceding footer into view when the character is near the top.
    this.scroller.scrollTop = Math.round(this.kept.pageStart ? Math.max(top, pageTop - this.room.top) : top);
    this.scroller.scrollLeft = Math.round(this.leftOf() + cx * this.widthOf() - anchorX);
    // At the start and the end of the book this can't quite reach the place, which is kept all the same.
    this.seen = { top: this.scroller.scrollTop, left: this.scroller.scrollLeft };
  }

  private emitScroll() {
    this.lastEmittedPlace = null;
    this.placeNeedsSlot = false;
    for (const listener of [...this.scrollListeners]) listener();
    clearTimeout(this.placeTimer);
    this.placeTimer = setTimeout(() => this.emitPlace(), PLACE_SETTLE);
  }

  private emitPlace(onlyIfChanged = false) {
    if (this.destroyed || !this.pdf) return;
    const result = this.computePlace();
    if (!result) return;
    this.placeNeedsSlot = result.provisional;
    const { place } = result;
    const key = `${place.at}|${place.pos}|${place.chapter ?? ""}|${place.page?.number ?? ""}`;
    if (onlyIfChanged && key === this.lastEmittedPlace) return;
    this.lastEmittedPlace = key;
    for (const listener of [...this.placeListeners]) listener(place);
  }

  private isAtBottom(bottomY?: number): boolean {
    if (!this.count) return false;
    const { port } = this;
    const lastPageBottom = this.tops[this.count - 1]! + MARGIN + this.heightOf(this.count);
    const maxScroll = Math.max(0, port.scrollHeight - port.clientHeight);
    const topY = port.scrollTop + this.room.top;
    const usableBottom = port.scrollTop + port.clientHeight - this.room.bottom;
    const viewBottom = bottomY ?? Math.max(
      topY + 1,
      usableBottom > topY ? usableBottom : port.scrollTop + port.clientHeight,
    );
    return port.scrollTop + this.targetY() >= lastPageBottom - 1
      || (port.scrollTop >= maxScroll - 2 && lastPageBottom <= viewBottom + 1);
  }

  private readonly scrolled = () => {
    const { scrollTop, scrollLeft } = this.scroller;
    const changed = scrollTop !== this.seen.top || scrollLeft !== this.seen.left;
    if (changed && !this.isAtBottom()) this.explicitEnd = false;
    this.remember();
    if (changed) this.emitScroll();
    this.later();
  };

  private onResize() {
    if (this.destroyed || !this.count || !this.ready) return;
    this.bind();
    const [page, was] = this.selectionStart() ?? [];
    const seen = was && was.y > this.seen.top && was.y < this.seen.top + this.tall;
    if (this.keptAnchorX !== null && this.wide) {
      this.keptAnchorX = (this.keptAnchorX / this.wide) * this.scroller.clientWidth;
    }
    this.arrange();
    const now = seen && this.selectionStart()?.[1];
    // Turning a phone can push the text that is being selected off the screen. Then that is the reading place.
    if (now && (now.y < this.seen.top || now.y > this.seen.top + this.tall)) {
      this.kept = { page: page!, x: now.across, y: now.down };
      this.keptAnchor = this.scroller.clientHeight * EYE;
      this.keptAnchorX = null;
      this.restore();
    }
    this.update();
  }

  /** The page on which the selection starts, and where: down the scroll, and as parts of the uncropped page. */
  private selectionStart(): [number, { y: number; across: number; down: number }] | null {
    const start = this.selection()?.start;
    const slot = start && this.slots.get(start.page);
    if (!slot) return null;
    const { width, height, transform } = slot.proxy.getViewport({ scale: 1 });
    const found = whereIs(slot.content, transform, start.char);
    if (!found) return null;
    const [across, down] = [found.x / width, found.y / height];
    const crop = this.cropOf(start.page) ?? { left: 0, top: 0, right: width, bottom: height };
    const cropY = (found.y - crop.top) / Math.max(1, crop.bottom - crop.top);
    return [start.page, { y: this.tops[start.page - 1]! + MARGIN + cropY * this.heightOf(start.page), across, down }];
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

  private lastWanted = new Set<number>();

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
    this.lastWanted = wanted;
    const selected = this.selectedPages();
    const keepForAdjust = this.adjusting
      ? this.adjusting.draft.kind === "text"
        ? [this.adjusting.draft.start.page, this.adjusting.draft.end.page] as const
        : [this.adjusting.draft.area.page, this.adjusting.draft.area.page] as const
      : null;

    for (const [page, slot] of this.slots) {
      if (wanted.has(page)) continue;
      this.painter.release(slot);
      // Only its canvas goes while it holds a part of the selection or adjust handles.
      if (selected && page >= selected[0] && page <= selected[1]) continue;
      if (keepForAdjust && page >= keepForAdjust[0] && page <= keepForAdjust[1]) continue;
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
    let loaded: Loaded | null = null;
    try {
      loaded = await this.load(page);
      if (this.destroyed || this.slots.has(page) || this.failed.has(page)) return; // since the page was loaded
      if (!this.lastWanted.has(page) && this.target?.page !== page) return; // scrolled away while loading
      if (loaded && this.appearance.crop && !this.pages[page - 1]?.cropBox) {
        await this.ensureCrop(page, loaded.proxy, loaded.content, true);
        if (this.destroyed || this.slots.has(page) || this.failed.has(page)) return;
        if (!this.lastWanted.has(page) && this.target?.page !== page) return;
      }
    } finally {
      this.adding.delete(page);
    }
    if (loaded) {
      void this.show(page, loaded).catch(() => {});
      return;
    }
    const frame = this.frameFor(page);
    this.failed.set(page, frame);
    this.fitFrame(frame);
    this.say(frame, "This page couldn't be loaded.");
    this.firstDrawn();
    this.later();
  }

  private async probeCrop(proxy: any, content: PageContent, dims: PageDims): Promise<Rect | null> {
    const textBox = textBounds(content, dims.transform, dims.width, dims.height);
    let canvas: HTMLCanvasElement | null = null;
    try {
      const { width: cw, height: ch } = probeCanvasSize(dims.width, dims.height);
      const sx = cw / Math.max(1, dims.width);
      const sy = ch / Math.max(1, dims.height);
      canvas = this.doc.createElement("canvas");
      canvas.width = cw;
      canvas.height = ch;
      const ctx = canvas.getContext("2d", { alpha: false });
      if (!ctx) return null;
      ctx.fillStyle = "#fff";
      ctx.fillRect(0, 0, cw, ch);
      const task = proxy.render({
        canvasContext: ctx,
        viewport: proxy.getViewport({ scale: sx }),
        transform: Math.abs(sy - sx) > 1e-6 ? [1, 0, 0, sy / sx, 0, 0] : undefined,
        background: "#fff",
      });
      await task.promise;
      if (this.destroyed) return null;
      const { data } = ctx.getImageData(0, 0, cw, ch);
      return cropFromPixels(data, cw, ch, dims.width, dims.height, textBox);
    } catch {
      return null;
    } finally {
      if (canvas) { canvas.width = 0; canvas.height = 0; }
    }
  }

  private queueProbe(page: number, proxy: any, content: PageContent, shouldRun: () => boolean): Promise<Rect | null> {
    const run = async (): Promise<Rect | null> => {
      if (!shouldRun()) return null;
      const current = this.pages[page - 1];
      if (!current || current.cropBox) return current?.cropBox ?? null;
      const dims = proxy.getViewport({ scale: 1 });
      return this.probeCrop(proxy, content, { width: dims.width, height: dims.height, transform: dims.transform });
    };
    const result = this.probeQueue.then(run, run);
    this.probeQueue = result.then(() => {}, () => {});
    return result;
  }

  private ensureCrop(page: number, proxy?: any, content?: PageContent, rearrange = false): Promise<void> {
    const state = this.pages[page - 1];
    if (!state || state.cropBox) return Promise.resolve();
    let pending = this.probing.get(page);
    if (!pending) {
      const slot = this.slots.get(page);
      const useProxy = proxy ?? slot?.proxy;
      const useContent = content ?? slot?.content;
      if (!useProxy || !useContent) return Promise.resolve();
      const shouldRun = () =>
        !this.destroyed && this.appearance.crop
        && (!this.ready || this.slots.has(page) || this.lastWanted.has(page) || this.target?.page === page || this.kept.page === page);
      pending = this.queueProbe(page, useProxy, useContent, shouldRun).then(box => {
        if (this.destroyed || !box) return;
        const latest = this.pages[page - 1];
        if (!latest || latest.cropBox) return;
        const beforeScrollTop = this.scroller.scrollTop;
        const topPoint = rearrange && this.appearance.crop && this.wide ? this.pointAtAnchor(this.room.top + MARGIN) : null;
        if (rearrange) this.remember();
        latest.cropBox = box;
        if (rearrange && this.appearance.crop) {
          this.adjustKeptForCrop(beforeScrollTop, topPoint, page);
          this.arrange();
          this.later();
        }
      }).finally(() => this.probing.delete(page));
      this.probing.set(page, pending);
    }
    return pending;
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
          const dims = proxy.getViewport({ scale: 1 });
          state = { width: dims.width, height: dims.height, ratio: dims.height / dims.width, text: pageText(content.items) };
          loaded = { proxy, content };
        } catch (error) { // state stays null: it has failed
          if (!this.destroyed) logError(`page ${page} can't be loaded`, error);
        }
        this.loading.delete(page);
        if (this.destroyed) throw new Error("The book was closed.");
        this.setPage(page, state);
        if (loaded && this.target?.page === page) this.reach(loaded, this.target);
        if (loaded && this.failed.has(page)) {
          void (async () => {
            if (this.appearance.crop && !this.pages[page - 1]?.cropBox) {
              await this.ensureCrop(page, loaded.proxy, loaded.content, true);
            }
            if (!this.destroyed && this.failed.has(page)) await this.show(page, loaded);
          })().catch(() => {});
        }
        return loaded;
      })();
      this.loading.set(page, loading);
    }
    return loading;
  }

  private setPage(page: number, state: Page) {
    const before = this.pages[page - 1];
    if (state && before?.cropBox && !state.cropBox) state.cropBox = before.cropBox;
    const height = this.heightOf(page);
    this.remember();
    this.pages[page - 1] = state;
    const first = state && this.guess === null;
    if (first) this.guess = state.ratio;
    if (this.ready && (first || Math.abs(this.heightOf(page) - height) > 1e-3)) {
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
    const marks = this.doc.createElement("div");
    marks.className = "ver-pdf-mark-layer";
    marks.setAttribute("aria-hidden", "true");
    frame.element.append(marks);
    const slot: Slot = {
      ...frame, proxy, content, width: 0, height: 0, visible: null, distance: Infinity,
      canvas: null, detail: null, glyphs: null, failed: null, text: null,
      highlights: createHighlightLayer(frame.element, { blend: this.blendMode() }),
      marks, links: [],
    };
    this.slots.set(number, slot);
    this.fit(slot);
    if (this.placeNeedsSlot) this.emitPlace(true);
    this.later(); // draws it, or removes it if it is far away by now

    // Read internal link annotations in parallel without blocking rendering.
    void proxy.getAnnotations({ intent: "display" }).then((annotations: any[]) => {
      if (this.destroyed || this.slots.get(number) !== slot || !Array.isArray(annotations)) return;
      const viewport = proxy.getViewport({ scale: 1 });
      const links: LinkBox[] = [];
      for (const annot of annotations) {
        if (!annot || annot.subtype !== "Link" || !annot.dest || annot.url || !Array.isArray(annot.rect) || annot.rect.length !== 4) continue;
        const [x1, y1, x2, y2] = viewport.convertToViewportRectangle(annot.rect);
        links.push({
          rect: { left: Math.min(x1, x2), top: Math.min(y1, y2), right: Math.max(x1, x2), bottom: Math.max(y1, y2) },
          dest: annot.dest,
        });
      }
      slot.links = links;
    }).catch(() => {});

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
    this.drawMark(slot);
    if (this.adjusting) this.positionHandles();
  }

  /** Pages whose text waits for them to be drawn. */
  private readonly waiting = new Map<Slot, () => void>();

  private onDrawn(slot: Slot, error: unknown) {
    this.waiting.get(slot)?.();
    this.firstDrawn();
    slot.element.querySelector(".ver-pdf-failed")?.remove();
    if (error) logError(`page ${slot.number} can't be drawn`, error);
    if (error && !slot.canvas) this.say(slot, "This page couldn't be drawn.");
    if (!error && slot.canvas && this.slots.get(slot.number) === slot && this.appearance.crop && !this.pages[slot.number - 1]?.cropBox) {
      void this.ensureCrop(slot.number, slot.proxy, slot.content, true).catch(() => {});
    }
  }

  private rest() {
    if (this.destroyed || this.painter.busy || this.waiting.size || this.adding.size) return;
    Promise.resolve(this.pdf.cleanup()).catch(() => {}); // it refuses while something is being drawn
  }

  // Coordinate conversions for a loaded slot

  private appliedCrop(slot: Slot): Rect | null {
    const dims = this.dimsOf(slot.number);
    if (!dims) return null;
    return slot.crop ?? { left: 0, top: 0, right: dims.width, bottom: dims.height };
  }

  private areaToClientBoxes(slot: Slot, area: AreaSpan): Box[] {
    const dims = this.dimsOf(slot.number);
    const crop = this.appliedCrop(slot);
    if (!dims || !crop) return [];
    const cropW = Math.max(1, crop.right - crop.left);
    const cropH = Math.max(1, crop.bottom - crop.top);
    const rect = slot.element.getBoundingClientRect();
    const sx = rect.width / cropW;
    const sy = rect.height / cropH;
    const px1 = area.x1 * dims.width;
    const py1 = area.y1 * dims.height;
    const px2 = area.x2 * dims.width;
    const py2 = area.y2 * dims.height;
    return [{
      left: rect.left + (px1 - crop.left) * sx,
      top: rect.top + (py1 - crop.top) * sy,
      right: rect.left + (px2 - crop.left) * sx,
      bottom: rect.top + (py2 - crop.top) * sy,
    }];
  }

  private clientToNormalized(slot: Slot, clientX: number, clientY: number): { x: number; y: number } | null {
    const dims = this.dimsOf(slot.number);
    const crop = this.appliedCrop(slot);
    if (!dims || !crop) return null;
    const rect = slot.element.getBoundingClientRect();
    if (!rect.width || !rect.height) return null;
    const fx = (clientX - rect.left) / rect.width;
    const fy = (clientY - rect.top) / rect.height;
    const px = crop.left + fx * (crop.right - crop.left);
    const py = crop.top + fy * (crop.bottom - crop.top);
    return { x: clamp01(px / dims.width), y: clamp01(py / dims.height) };
  }

  private clientToUpright(slot: Slot, clientX: number, clientY: number): { x: number; y: number } | null {
    const crop = this.appliedCrop(slot);
    if (!crop) return null;
    const rect = slot.element.getBoundingClientRect();
    if (!rect.width || !rect.height) return null;
    const fx = (clientX - rect.left) / rect.width;
    const fy = (clientY - rect.top) / rect.height;
    return { x: crop.left + fx * (crop.right - crop.left), y: crop.top + fy * (crop.bottom - crop.top) };
  }

  // Text and positions

  /** Loads a page if it isn't ready. */
  private async need(page: number) {
    if (!this.pages[page - 1]) await this.load(page);
  }

  /** Reads the whole book, one page after the other, and lets pages on screen be drawn in between. */
  private readAll(): Promise<BookIndex> {
    return this.book ??= (async () => {
      for (let page = 1; page <= this.count; page++) {
        if (this.destroyed) throw new Error("The book was closed.");
        if (this.pages[page - 1]) continue;
        await this.painter.idle;
        await this.need(page);
      }
      return buildBookIndex(this.pages.map(page => page?.text));
    })();
  }

  private posOf({ page, char }: Place) {
    return (page - 1 + Math.min(1, char / Math.max(1, this.textOf(page)?.length ?? 1))) / this.count;
  }

  private chapterFor(page: number): string | null {
    return chapterForPage(this.flatToc, page);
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

  private activeHighlight: string | null = null;

  setActiveHighlight(id: string | null) {
    this.activeHighlight = id;
    for (const slot of this.slots.values()) slot.highlights.outline(id);
  }

  async setHighlights(highlights: readonly Highlight[]): Promise<Placement[]> {
    const turn = ++this.turn;
    if (this.pages.includes(null)) this.book = null; // tries those pages again
    await this.started; // the first page comes first
    let paused = performance.now();
    const breathe = async () => {
      if (performance.now() - paused < 12) return;
      await new Promise(resolve => setTimeout(resolve));
      paused = performance.now();
    };
    const show = (entries: readonly PlacedEntry[]) => {
      if (turn !== this.turn || this.destroyed) return;
      const before = this.cropsSnapshot();
      this.shown = [...entries];
      if (this.cropsChanged(before)) {
        this.remember();
        this.arrange();
        this.update();
      } else {
        for (const slot of this.slots.values()) this.drawHighlights(slot);
      }
    };
    const { placements, shown } = await placeHighlights({
      count: this.count,
      highlights,
      textOf: page => this.textOf(page),
      loadPage: page => this.need(page),
      readAll: () => this.readAll(),
      onBatch: show,
      breathe,
      isCancelled: () => this.destroyed,
    });
    show(shown);
    return placements;
  }

  private activeEntries(): readonly PlacedEntry[] {
    if (!this.adjusting) return this.shown;
    const { id, draft } = this.adjusting;
    return this.shown.map(entry => (entry.highlight.id === id ? draft : entry));
  }

  private drawHighlights(slot: Slot) {
    const { number, text, highlights } = slot;
    highlights.clear();
    for (const entry of this.activeEntries()) {
      const { id, color } = entry.highlight;
      if (entry.kind === "area") {
        if (entry.area.page !== number) continue;
        highlights.draw(id, color as Color, this.areaToClientBoxes(slot, entry.area));
      } else {
        if (!text || entry.start.page > number || entry.end.page < number) continue;
        const boxes = text.boxes(
          entry.start.page === number ? entry.start.char : 0,
          entry.end.page === number ? entry.end.char : Infinity,
        );
        highlights.draw(id, color as Color, boxes);
      }
    }
    highlights.outline(this.activeHighlight);
  }

  private drawMark(slot: Slot) {
    slot.marks.replaceChildren();
    const mark = this.marked;
    if (!mark) return;
    let boxes: Box[] = [];
    if (mark.kind === "area") {
      if (mark.area.page !== slot.number) return;
      boxes = this.areaToClientBoxes(slot, mark.area);
    } else {
      if (!slot.text || mark.start.page > slot.number || mark.end.page < slot.number) return;
      boxes = slot.text.boxes(
        mark.start.page === slot.number ? mark.start.char : 0,
        mark.end.page === slot.number ? mark.end.char : Infinity,
      );
    }
    if (!boxes.length) return;
    const origin = slot.marks.getBoundingClientRect();
    const sx = origin.width / slot.marks.offsetWidth || 1;
    const sy = origin.height / slot.marks.offsetHeight || 1;
    for (const { left, top, right, bottom } of boxes) {
      const el = this.doc.createElement("div");
      el.className = "ver-pdf-mark";
      Object.assign(el.style, {
        left: (left - origin.left) / sx + "px",
        top: (top - origin.top) / sy + "px",
        width: (right - left) / sx + "px",
        height: (bottom - top) / sy + "px",
      });
      slot.marks.append(el);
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

  private captureSpan({ start, end }: Span): Capture | null {
    const quote = this.between(start, end);
    if (!quote?.trim()) return null;
    const before = (this.textOf(start.page - 1)?.slice(-AROUND) ?? "") + "\n" + (this.textOf(start.page)?.slice(0, start.char) ?? "");
    const after = (this.textOf(end.page)?.slice(end.char) ?? "") + "\n" + (this.textOf(end.page + 1)?.slice(0, AROUND) ?? "");
    return {
      ...describe(before.slice(-AROUND), quote, after.slice(0, AROUND)),
      chapter: this.chapterFor(start.page),
      at: { start: toPoint(start), end: toPoint(end) },
      pos: this.posOf(start),
    };
  }

  capture(): Capture | null {
    const span = this.selection();
    return span ? this.captureSpan(span) : null;
  }

  clearSelection() {
    if (this.range()) this.scroller.ownerDocument.getSelection()?.removeAllRanges();
  }

  onSelection(listener: (capture: Capture | null) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  // Appearance, room, place, scrolling

  async setAppearance(appearance: Appearance) {
    if (this.destroyed) return;
    const turn = ++this.appearanceTurn;
    const cropEnabling = appearance.crop && !this.appearance.crop;
    if (this.pdf && cropEnabling) {
      const probed = new Map<number, Rect>();
      const visited = new Set<number>();
      while (true) {
        const next = [...new Set([...this.slots.keys(), this.kept.page])]
          .find(p => !visited.has(p) && this.pages[p - 1] && !this.pages[p - 1]!.cropBox && this.slots.has(p));
        if (next === undefined) break;
        visited.add(next);
        if (this.destroyed || turn !== this.appearanceTurn) return;
        const slot = this.slots.get(next);
        if (!slot) continue;
        const box = await this.queueProbe(next, slot.proxy, slot.content, () => !this.destroyed && turn === this.appearanceTurn);
        if (box) probed.set(next, box);
      }
      if (this.destroyed || turn !== this.appearanceTurn) return;
      this.remember();
      const beforeScrollTop = this.scroller.scrollTop;
      const topPoint = this.wide ? this.pointAtAnchor(this.room.top + MARGIN) : null;
      for (const [page, box] of probed) {
        const state = this.pages[page - 1];
        if (state && !state.cropBox) state.cropBox = box;
      }
      this.appearance = { ...appearance };
      this.zoom = limited(appearance.zoom);
      this.applyTheme();
      this.adjustKeptForCrop(beforeScrollTop, topPoint);
      this.arrange();
      this.update();
      return;
    }
    this.remember();
    this.appearance = { ...appearance };
    this.zoom = limited(appearance.zoom);
    this.applyTheme();
    this.arrange();
    this.update();
  }

  place(): ReadingPlace | null {
    return this.computePlace()?.place ?? null;
  }

  private computePlace(): { place: ReadingPlace; provisional: boolean } | null {
    if (this.destroyed || !this.pdf) return null;
    const { port } = this;
    const topY = port.scrollTop + this.room.top;
    // Several short pages can share the maximum scroll offset. Until the
    // reader scrolls, honour the requested page even at that limit.
    const pageStart = this.kept.pageStart && port.scrollTop === this.seen.top;
    const firstPage = pageStart ? this.kept.page : this.pageAt(topY);
    const usableBottom = port.scrollTop + port.clientHeight - this.room.bottom;
    const bottomY = Math.max(topY + 1, usableBottom > topY ? usableBottom : port.scrollTop + port.clientHeight);
    const hasHorizontal = port.clientWidth > 0;

    const findCharOnSlot = (slot: Slot, page: number, withHorizontal: boolean): number | null => {
      const dims = this.dimsOf(page);
      const crop = this.appliedCrop(slot);
      if (!dims || !crop) return null;
      const pageTop = this.tops[page - 1]! + MARGIN;
      const localY = Math.max(0, topY - pageTop);
      const scale = slot.width / Math.max(1, crop.right - crop.left);
      const uprightY = crop.top + localY / scale;
      if (!withHorizontal) {
        return findFirstCharBelow(slot.content, slot.proxy.getViewport({ scale: 1 }).transform, uprightY);
      }
      const parsedLeft = parseFloat(slot.element.style.left);
      const pageLeft = Number.isFinite(parsedLeft) ? parsedLeft : this.leftOf();
      const localLeft = port.scrollLeft - pageLeft;
      const bounds = {
        left: crop.left + localLeft / scale,
        right: crop.left + (localLeft + port.clientWidth) / scale,
        bottom: crop.top + Math.max(0, bottomY - pageTop) / scale,
      };
      return findFirstCharBelow(slot.content, slot.proxy.getViewport({ scale: 1 }).transform, uprightY, bounds);
    };

    const areaPlace = (page: number, frac: number, pos: number, provisional = false): { place: ReadingPlace; provisional: boolean } => {
      const slot = this.slots.get(page);
      const parsedLeft = slot ? parseFloat(slot.element.style.left) : NaN;
      const pageLeft = Number.isFinite(parsedLeft) ? parsedLeft : this.leftOf();
      const pageWidth = Math.max(1, slot?.width || this.widthOf());
      const cx = port.clientWidth > 0
        ? clamp01((port.scrollLeft + port.clientWidth / 2 - pageLeft) / pageWidth)
        : 0.5;
      const dims = this.dimsOf(page);
      const crop = slot ? this.appliedCrop(slot) : this.cropOf(page);
      const ux = dims && crop ? clamp01((crop.left + cx * (crop.right - crop.left)) / dims.width) : cx;
      const uy = dims && crop ? clamp01((crop.top + frac * (crop.bottom - crop.top)) / dims.height) : frac;
      return {
        place: {
          at: toAreaPoint({ page, x: ux, y: uy }),
          pos,
          chapter: this.chapterFor(page),
          page: { number: page, total: this.count },
        },
        provisional,
      };
    };

    const atBottom = this.isAtBottom(bottomY);
    if (!atBottom) this.explicitEnd = false;
    const atEnd = !pageStart && (port.scrollTop > 0 || this.explicitEnd) && atBottom;

    if (atEnd && (firstPage < this.count || (this.explicitEnd && port.scrollTop <= 0))) {
      return areaPlace(this.count, 1, 1, !this.slots.has(this.count));
    }

    for (let page = firstPage; page <= this.count; page++) {
      if (page > firstPage && this.tops[page - 1]! >= bottomY) break;
      const slot = this.slots.get(page);
      if (slot) {
        const char = findCharOnSlot(slot, page, hasHorizontal);
        if (char !== null) {
          return {
            place: {
              at: toPoint({ page, char }),
              pos: atEnd ? 1 : this.posOf({ page, char }),
              chapter: this.chapterFor(page),
              page: { number: page, total: this.count },
            },
            provisional: false,
          };
        }
        // At the top of a scan or blank page, keep its area point even
        // when the next page already has text in view.
        if (page === firstPage && topY <= this.tops[page - 1]! + MARGIN + 1) break;
        continue; // no matching text on this page; try next visible page
      }
      const frac = clamp01((topY - this.tops[page - 1]! - MARGIN) / Math.max(1, this.heightOf(page)));
      const textLen = this.textOf(page)?.length ?? 0;
      const char = Math.min(textLen, Math.round(frac * textLen));
      return {
        place: {
          at: toPoint({ page, char }),
          pos: atEnd ? 1 : (page - 1 + frac) / this.count,
          chapter: this.chapterFor(page),
          page: { number: page, total: this.count },
        },
        provisional: true,
      };
    }

    const frac = clamp01((topY - this.tops[firstPage - 1]! - MARGIN) / Math.max(1, this.heightOf(firstPage)));
    return areaPlace(firstPage, frac, atEnd ? 1 : (firstPage - 1 + frac) / this.count);
  }

  onScroll(listener: () => void): () => void {
    this.scrollListeners.add(listener);
    return () => { this.scrollListeners.delete(listener); };
  }

  async chapterMarks() {
    const marks = [];
    for (const { label, dest } of this.destinations) {
      if (this.destroyed) break;
      const { page, x, y } = dest;
      let fraction = 0;
      if (x !== undefined || y !== undefined) {
        try {
          const proxy = await this.pdf.getPage(page);
          fraction = destToPagePoint(proxy.getViewport({ scale: 1 }), x, y).y;
        } catch (error) {
          if (!this.destroyed) logError("outline destination unavailable", error);
          continue;
        }
      }
      marks.push({ label, pos: (page - 1 + fraction) / this.count });
    }
    return marks;
  }

  onPlace(listener: (place: ReadingPlace) => void): () => void {
    this.placeListeners.add(listener);
    return () => { this.placeListeners.delete(listener); };
  }

  onTap(listener: (tap: Tap) => void): () => void {
    this.tapListeners.add(listener);
    return () => { this.tapListeners.delete(listener); };
  }

  onJump(listener: (from: ReadingPlace) => void): () => void {
    this.jumpListeners.add(listener);
    return () => { this.jumpListeners.delete(listener); };
  }

  onZoom(listener: (zoom: number) => void): () => void {
    this.zoomListeners.add(listener);
    return () => { this.zoomListeners.delete(listener); };
  }

  async goTo(target: Anchor | Point | number) {
    if (this.destroyed || !this.pdf) throw new Error("The book isn't open.");
    if (typeof target === "number") {
      if (!Number.isFinite(target)) throw new Error("This place isn't in the book.");
      const pos = clamp01(target);
      const needsArrange = this.clearRevealedArea();
      this.target = null;
      this.explicitEnd = pos >= 1;
      if (pos <= 0) {
        this.kept = { page: 1, x: 0.5, y: 0, cropped: true };
        this.keptAnchor = this.room.top + MARGIN;
        this.keptAnchorX = null;
      } else if (pos >= 1) {
        this.kept = { page: this.count, x: 0.5, y: 1, cropped: true };
        this.keptAnchor = this.targetY();
        this.keptAnchorX = null;
      } else {
        const { page, fraction } = pdfPageAt(pos, this.count);
        this.kept = { page, x: 0.5, y: fraction, cropped: true, pageStart: fraction === 0 && page > 1 };
        this.keptAnchor = fraction === 0 ? (page === 1 ? this.room.top + MARGIN : this.room.top) : this.targetY();
        this.keptAnchorX = null;
      }
      if (needsArrange) this.arrange();
      else this.restore();
      this.emitScroll();
      this.update();
      return;
    }

    const area = typeof target === "string" ? fromAreaPoint(target) : fromAreaAnchor(target);
    if (area) {
      if (area.page > this.count) throw new Error("This place isn't in the book.");
      this.target = null;
      const before = this.cropsSnapshot();
      this.revealedArea = "x" in area
        ? { page: area.page, x1: area.x, y1: area.y, x2: area.x, y2: area.y }
        : { page: area.page, x1: area.x1, y1: area.y1, x2: area.x2, y2: area.y2 };
      const x = "x" in area ? area.x : (area.x1 + area.x2) / 2;
      const y = "y" in area ? area.y : area.y1;
      const dims = this.dimsOf(area.page);
      const crop = this.cropOf(area.page);
      const atTop = "x" in area && (area.y === 0 || (dims !== null && crop !== null && area.y * dims.height <= crop.top + 0.5));
      const atFirstTop = atTop && area.page === 1;
      this.kept = { page: area.page, x, y, pageStart: atTop && !atFirstTop };
      const atLastBottom = "x" in area && area.page === this.count
        && (area.y >= 1 - 1e-4 || (dims !== null && crop !== null && area.y * dims.height >= crop.bottom - 0.5));
      this.explicitEnd = atLastBottom && !atFirstTop;
      this.keptAnchor = "x" in area
        ? (atFirstTop ? this.room.top + MARGIN : this.room.top)
        : this.targetY();
      this.keptAnchorX = null;
      if (this.cropsChanged(before)) this.arrange();
      else this.restore();
      this.emitScroll();
      this.update();
      return;
    }

    const start = fromPoint(typeof target === "string" ? target : target.start);
    if (!start || start.page > this.count) throw new Error("This place isn't in the book.");
    this.explicitEnd = false;
    const needsArrange = this.clearRevealedArea();
    const slot = this.slots.get(start.page);
    if (slot) {
      this.reach(slot, start, needsArrange);
      return;
    }
    this.target = start;
    this.kept = { page: start.page, x: 0.5, y: 0.4, cropped: true }; // where the message is if the page can't be loaded
    this.keptAnchor = this.scroller.clientHeight * EYE;
    this.keptAnchorX = null;
    if (needsArrange) this.arrange();
    else this.restore();
    this.emitScroll();
    this.update();
    await this.load(start.page); // usually the update has begun it
  }

  private goToDest(dest: ResolvedDest) {
    this.explicitEnd = false;
    const needsArrange = this.clearRevealedArea();
    const slot = this.slots.get(dest.page);
    const target = { page: dest.page, destX: dest.x, destY: dest.y };
    if (slot) {
      this.reach(slot, target, needsArrange);
      return;
    }
    this.target = target;
    this.kept = { page: dest.page, x: 0.5, y: 0, cropped: true };
    this.keptAnchor = this.targetY();
    this.keptAnchorX = null;
    if (needsArrange) this.arrange();
    else this.restore();
    this.emitScroll();
    this.update();
    void this.load(dest.page).catch(() => {});
  }

  /** Scrolls to a character or PDF destination of a page that is loaded. */
  private reach({ proxy, content }: Loaded, target: { page: number; char?: number; destX?: number; destY?: number }, needsArrange = false) {
    const viewport = proxy.getViewport({ scale: 1 });
    const { width, height, transform } = viewport;
    let x = 0.5;
    let y = 0;
    if (target.destY !== undefined || target.destX !== undefined) {
      ({ x, y } = destToPagePoint(viewport, target.destX, target.destY));
    } else {
      const found = whereIs(content, transform, target.char ?? 0);
      if (found) {
        x = found.x / width;
        y = found.y / height;
      }
    }
    this.target = null;
    this.kept = { page: target.page, x, y, pageStart: target.char === 0 && target.page > 1 };
    this.keptAnchor = this.targetY();
    this.keptAnchorX = null;
    if (needsArrange) this.arrange();
    else this.restore();
    this.emitScroll();
    this.update();
  }

  // Search & mark

  async *search(query: string, signal: AbortSignal): AsyncGenerator<SearchHit> {
    if (this.destroyed || !this.pdf || signal.aborted) return;
    const wanted = normalizeQuery(query);
    if (!wanted) return;

    interface Segment { page: number; baseChar: number; text: string; startInFull: number; endInFull: number }
    let tail: { page: number; baseChar: number; text: string }[] = [];
    let lastYieldedEnd: Place | null = null;
    const keepChars = Math.max(wanted.length * 4 + 200, 400);

    for (let page = 1; page <= this.count; page++) {
      if (signal.aborted || this.destroyed) return;
      if (!this.pages[page - 1]) {
        await this.painter.idle;
        if (signal.aborted || this.destroyed) return;
        await this.need(page);
      }
      if (signal.aborted || this.destroyed) return;
      const text = this.textOf(page);
      if (text === undefined) {
        // Never match across a page that failed to load.
        tail = [];
        continue;
      }

      const combined = [...tail, { page, baseChar: 0, text }];
      const segments: Segment[] = [];
      let full = "";
      for (const seg of combined) {
        if (segments.length) full += "\n";
        const startInFull = full.length;
        full += seg.text;
        segments.push({ ...seg, startInFull, endInFull: full.length });
      }

      const { plain, starts, ends } = normalizeForSearch(full);
      const mapOffset = (offset: number): Place | null => {
        for (const seg of segments) {
          if (offset >= seg.startInFull && offset < seg.endInFull) {
            return { page: seg.page, char: seg.baseChar + (offset - seg.startInFull) };
          }
        }
        return null;
      };

      for (let idx = plain.indexOf(wanted); idx !== -1; idx = plain.indexOf(wanted, idx + wanted.length)) {
        if (signal.aborted || this.destroyed) return;
        let origStart = starts[idx]!;
        let origEnd = ends[idx + wanted.length - 1]!;
        // Trim any stray separator newline at edges.
        while (origStart < origEnd && /\s/.test(full[origStart]!)) origStart++;
        while (origEnd > origStart && /\s/.test(full[origEnd - 1]!)) origEnd--;
        if (origStart >= origEnd) continue;
        const start = mapOffset(origStart);
        const last = mapOffset(origEnd - 1);
        if (!start || !last) continue;
        const end: Place = { page: last.page, char: last.char + 1 };
        if (lastYieldedEnd && compare(start, lastYieldedEnd) < 0) continue;
        lastYieldedEnd = end;
        const match = collapseSpaces(full.slice(origStart, origEnd));
        yield {
          at: { start: toPoint(start), end: toPoint(end) },
          pos: this.posOf(start),
          chapter: this.chapterFor(start.page),
          match,
          ...hitContext(full.slice(0, origStart), full.slice(origEnd)),
        };
      }

      // Trim tail to keep only enough trailing chars for cross-page matches on the next page.
      tail = combined;
      let total = tail.reduce((sum, seg) => sum + seg.text.length + 1, 0);
      while (tail.length && total - (tail[0]!.text.length + 1) >= keepChars) {
        total -= tail[0]!.text.length + 1;
        tail.shift();
      }
      if (tail.length === 1 && tail[0]!.text.length > keepChars) {
        const seg = tail[0]!;
        const drop = seg.text.length - keepChars;
        tail[0] = { page: seg.page, baseChar: seg.baseChar + drop, text: seg.text.slice(drop) };
      }
    }
  }

  mark(at: Anchor | null) {
    const before = this.cropsSnapshot();
    if (!at) {
      this.marked = null;
    } else {
      const area = fromAreaAnchor(at);
      if (area) {
        this.marked = { kind: "area", area };
      } else {
        const start = fromPoint(at.start);
        const end = fromPoint(at.end);
        this.marked = start && end && compare(start, end) < 0 ? { kind: "text", start, end } : null;
      }
    }
    if (this.cropsChanged(before)) {
      this.remember();
      this.arrange();
      this.update();
    } else {
      for (const slot of this.slots.values()) this.drawMark(slot);
    }
  }

  // Adjust handles

  adjust(id: string, listener: (capture: Capture) => void): { stop(): void } {
    const entry = this.shown.find(item => item.highlight.id === id);
    if (!entry) throw new Error("This highlight isn't placed in the book.");
    this.adjusting?.stop();

    const handles = new Map<"start" | "end", HTMLElement>();
    let dropTurn = 0;
    /** How far the finger is from the end that it moves, which then doesn't jump to the finger. */
    let grip = { x: 0, y: 0 };
    const draft: PlacedEntry = entry.kind === "area"
      ? { kind: "area", area: { ...entry.area }, highlight: entry.highlight }
      : { kind: "text", start: { ...entry.start }, end: { ...entry.end }, highlight: entry.highlight };

    const cloneEntry = (value: PlacedEntry): PlacedEntry => (
      value.kind === "area"
        ? { kind: "area", area: { ...value.area }, highlight: value.highlight }
        : { kind: "text", start: { ...value.start }, end: { ...value.end }, highlight: value.highlight }
    );

    const endDrag = (pointerId: number) => {
      this.doc.removeEventListener("pointermove", onHandleMove);
      this.doc.removeEventListener("pointerup", onHandleUp);
      this.doc.removeEventListener("pointercancel", onHandleCancel);
      if (session.capturedHandle) {
        try { handles.get(session.capturedHandle)?.releasePointerCapture?.(pointerId); } catch {}
      }
      session.dragging = null;
      session.capturedHandle = null;
      session.pointerId = null;
      session.areaAnchor = null;
    };

    const pickEnd = (hitEnd: "start" | "end", clientX: number, clientY: number): "start" | "end" => {
      const otherEnd: "start" | "end" = hitEnd === "start" ? "end" : "start";
      const hitEl = handles.get(hitEnd);
      const otherEl = handles.get(otherEnd);
      if (!hitEl?.isConnected || !otherEl?.isConnected) return hitEnd;
      const hr = hitEl.getBoundingClientRect();
      const or = otherEl.getBoundingClientRect();
      if (clientX < or.left || clientX > or.right || clientY < or.top || clientY > or.bottom) return hitEnd;
      const hdx = clientX - (hr.left + hr.width / 2);
      const hdy = clientY - (hr.top + hr.height / 2);
      const odx = clientX - (or.left + or.width / 2);
      const ody = clientY - (or.top + or.height / 2);
      return odx * odx + ody * ody < hdx * hdx + hdy * hdy ? otherEnd : hitEnd;
    };

    const onHandleDown = (hitEnd: "start" | "end", event: PointerEvent) => {
      if (!session || session.dragging || event.button !== 0) return;
      event.preventDefault();
      event.stopPropagation();
      const end = pickEnd(hitEnd, event.clientX, event.clientY);
      session.beforeDrag = cloneEntry(session.draft);
      session.dragging = end;
      session.capturedHandle = hitEnd;
      const box = handles.get(end)!.getBoundingClientRect();
      grip = { x: event.clientX - (box.left + box.right) / 2, y: event.clientY - (box.top + box.bottom) / 2 };
      session.pointerId = event.pointerId;
      if (session.draft.kind === "area") {
        const { area } = session.draft;
        session.areaAnchor = end === "start" ? { x: area.x2, y: area.y2 } : { x: area.x1, y: area.y1 };
      } else {
        session.areaAnchor = null;
      }
      try { handles.get(hitEnd)?.setPointerCapture?.(event.pointerId); } catch {}
      this.doc.addEventListener("pointermove", onHandleMove);
      this.doc.addEventListener("pointerup", onHandleUp);
      this.doc.addEventListener("pointercancel", onHandleCancel);
    };

    const onHandleMove = (event: PointerEvent) => {
      if (!session || !session.dragging || event.pointerId !== session.pointerId) return;
      event.preventDefault();
      if (session.draft.kind === "area") {
        const slot = this.slots.get(session.draft.area.page);
        const anchor = session.areaAnchor;
        if (!slot || !anchor) return;
        const norm = this.clientToNormalized(slot, event.clientX - grip.x, event.clientY - grip.y);
        if (!norm) return;
        const enforceMin = (fixed: number, moved: number): [number, number] => {
          if (Math.abs(moved - fixed) >= MIN_AREA_FRAC) {
            return moved >= fixed ? [fixed, moved] : [moved, fixed];
          }
          if (moved >= fixed) {
            const hi = Math.min(1, fixed + MIN_AREA_FRAC);
            return [Math.max(0, hi - MIN_AREA_FRAC), hi];
          }
          const lo = Math.max(0, fixed - MIN_AREA_FRAC);
          return [lo, Math.min(1, lo + MIN_AREA_FRAC)];
        };
        const [x1, x2] = enforceMin(anchor.x, norm.x);
        const [y1, y2] = enforceMin(anchor.y, norm.y);
        session.draft.area = { ...session.draft.area, x1, y1, x2, y2 };
        this.drawHighlights(slot);
        this.positionHandles();
        return;
      }

      const [x, y] = [event.clientX - grip.x, event.clientY - grip.y];
      const slot = this.slotAtY(y);
      if (!slot?.text) return;
      const char = slot.text.charAtPoint(x, y);
      if (char === null) return;
      const next: Place = { page: slot.number, char };
      let { start, end } = session.draft;
      if (session.dragging === "start") {
        if (compare(next, end) > 0) {
          start = end;
          end = next;
          session.dragging = "end";
        } else if (compare(next, end) < 0) {
          start = next;
        }
      } else {
        if (compare(next, start) < 0) {
          end = start;
          start = next;
          session.dragging = "start";
        } else if (compare(next, start) > 0) {
          end = next;
        }
      }
      session.draft.start = start;
      session.draft.end = end;
      for (const s of this.slots.values()) this.drawHighlights(s);
      this.positionHandles();
    };

    const onHandleCancel = (event: PointerEvent) => {
      if (!session || event.pointerId !== session.pointerId) return;
      endDrag(event.pointerId);
      if (session.beforeDrag) {
        session.draft = session.beforeDrag;
        session.beforeDrag = null;
      }
      for (const s of this.slots.values()) this.drawHighlights(s);
      this.positionHandles();
    };

    const onHandleUp = (event: PointerEvent) => {
      if (!session || event.pointerId !== session.pointerId) return;
      endDrag(event.pointerId);
      session.beforeDrag = null;

      if (session.draft.kind === "area") {
        const { page, x1, y1, x2, y2 } = session.draft.area;
        session.listener({
          quote: `Area on page ${page}`,
          before: "",
          after: "",
          chapter: this.chapterFor(page),
          area: true,
          at: { start: toAreaPoint({ page, x: x1, y: y1 }), end: toAreaPoint({ page, x: x2, y: y2 }) },
          pos: (page - 1 + y1) / this.count,
        });
        return;
      }

      const trimmed = this.trim({ start: session.draft.start, end: session.draft.end });
      if (!trimmed) return;
      const myDrop = ++dropTurn;
      session.draft.start = trimmed.start;
      session.draft.end = trimmed.end;
      for (const s of this.slots.values()) this.drawHighlights(s);
      this.positionHandles();
      const emit = () => {
        if (this.destroyed || this.adjusting !== session || myDrop !== dropTurn) return;
        const capture = this.captureSpan(trimmed);
        if (capture) session.listener(capture);
      };
      const missing: Promise<unknown>[] = [];
      for (let p = Math.max(1, trimmed.start.page - 1); p <= Math.min(this.count, trimmed.end.page + 1); p++) {
        if (!this.pages[p - 1]) missing.push(this.load(p));
      }
      if (missing.length) void Promise.all(missing).then(emit, () => {});
      else emit();
    };

    for (const end of ["start", "end"] as const) {
      const el = this.doc.createElement("div");
      el.className = "ver-pdf-handle";
      el.dataset.handle = end;
      el.setAttribute("role", "slider");
      el.setAttribute("aria-label", end === "start" ? "Adjust start" : "Adjust end");
      const pin = this.doc.createElement("div");
      pin.className = "ver-pdf-handle-pin";
      el.append(pin);
      el.addEventListener("pointerdown", event => onHandleDown(end, event));
      handles.set(end, el);
    }

    const stop = () => {
      if (this.adjusting !== session) return;
      this.adjusting = null;
      this.doc.removeEventListener("pointermove", onHandleMove);
      this.doc.removeEventListener("pointerup", onHandleUp);
      this.doc.removeEventListener("pointercancel", onHandleCancel);
      for (const el of handles.values()) el.remove();
      handles.clear();
      for (const slot of this.slots.values()) this.drawHighlights(slot);
    };

    const session: AdjustSession = {
      id, draft, listener, dragging: null, capturedHandle: null, pointerId: null,
      areaAnchor: null, beforeDrag: null, handles, stop,
    };
    this.adjusting = session;
    this.positionHandles();
    return { stop };
  }

  private positionHandles() {
    const session = this.adjusting;
    if (!session) return;
    const { draft, handles } = session;
    const startEl = handles.get("start")!;
    const endEl = handles.get("end")!;

    if (draft.kind === "area") {
      const slot = this.slots.get(draft.area.page);
      if (!slot) { startEl.remove(); endEl.remove(); return; }
      const [box] = this.areaToClientBoxes(slot, draft.area);
      if (!box) { startEl.remove(); endEl.remove(); return; }
      const origin = slot.element.getBoundingClientRect();
      const sx = origin.width / slot.element.offsetWidth || 1;
      const sy = origin.height / slot.element.offsetHeight || 1;
      Object.assign(startEl.style, { left: (box.left - origin.left) / sx + "px", top: (box.top - origin.top) / sy + "px" });
      Object.assign(endEl.style, { left: (box.right - origin.left) / sx + "px", top: (box.bottom - origin.top) / sy + "px" });
      if (startEl.parentElement !== slot.element) slot.element.append(startEl);
      if (endEl.parentElement !== slot.element) slot.element.append(endEl);
      return;
    }

    const startSlot = this.slots.get(draft.start.page);
    if (startSlot?.text) {
      const boxes = startSlot.text.boxes(draft.start.char, draft.start.page === draft.end.page ? draft.end.char : Infinity);
      const first = boxes[0];
      if (first) {
        const { vertical, reverse } = startSlot.text.orientationAt(draft.start.char, "start");
        const origin = startSlot.element.getBoundingClientRect();
        const sx = origin.width / startSlot.element.offsetWidth || 1;
        const sy = origin.height / startSlot.element.offsetHeight || 1;
        const x = vertical ? (first.left + first.right) / 2 : reverse ? first.right : first.left;
        const y = vertical ? (reverse ? first.bottom : first.top) : (first.top + first.bottom) / 2;
        Object.assign(startEl.style, { left: (x - origin.left) / sx + "px", top: (y - origin.top) / sy + "px" });
        if (startEl.parentElement !== startSlot.element) startSlot.element.append(startEl);
      } else startEl.remove();
    } else startEl.remove();

    const endSlot = this.slots.get(draft.end.page);
    if (endSlot?.text) {
      const boxes = endSlot.text.boxes(draft.start.page === draft.end.page ? draft.start.char : 0, draft.end.char);
      const last = boxes.at(-1);
      if (last) {
        const { vertical, reverse } = endSlot.text.orientationAt(draft.end.char, "end");
        const origin = endSlot.element.getBoundingClientRect();
        const sx = origin.width / endSlot.element.offsetWidth || 1;
        const sy = origin.height / endSlot.element.offsetHeight || 1;
        const x = vertical ? (last.left + last.right) / 2 : reverse ? last.left : last.right;
        const y = vertical ? (reverse ? last.top : last.bottom) : (last.top + last.bottom) / 2;
        Object.assign(endEl.style, { left: (x - origin.left) / sx + "px", top: (y - origin.top) / sy + "px" });
        if (endEl.parentElement !== endSlot.element) endSlot.element.append(endEl);
      } else endEl.remove();
    } else endEl.remove();
  }

  // Area selection

  pickArea(signal: AbortSignal): Promise<Capture | null> {
    if (this.destroyed || !this.pdf || signal.aborted) return Promise.resolve(null);
    this.cancelPick?.();
    this.clearSelection();

    return new Promise<Capture | null>(resolve => {
      const overlay = this.doc.createElement("div");
      overlay.className = "ver-pdf-pick";
      this.container.append(overlay);

      let boxEl: HTMLElement | null = null;
      let activeSlot: Slot | null = null;
      let pageRect: DOMRect | null = null;
      let startX = 0;
      let startY = 0;
      let curX = 0;
      let curY = 0;
      let pointerId: number | null = null;
      let done = false;

      const finish = (result: Capture | null) => {
        if (done) return;
        done = true;
        if (this.cancelPick === cancel) this.cancelPick = null;
        signal.removeEventListener("abort", cancel);
        overlay.removeEventListener("pointerdown", onDown);
        overlay.removeEventListener("pointermove", onMove);
        overlay.removeEventListener("pointerup", onUp);
        overlay.removeEventListener("pointercancel", onCancel);
        overlay.remove();
        resolve(result);
      };

      const cancel = () => finish(null);
      this.cancelPick = cancel;
      signal.addEventListener("abort", cancel, { once: true });

      const clampToPage = (x: number, y: number) => ({
        x: Math.min(pageRect!.right, Math.max(pageRect!.left, x)),
        y: Math.min(pageRect!.bottom, Math.max(pageRect!.top, y)),
      });

      const updateBox = () => {
        if (!boxEl) return;
        const ovRect = overlay.getBoundingClientRect();
        const x1 = Math.min(startX, curX);
        const y1 = Math.min(startY, curY);
        const x2 = Math.max(startX, curX);
        const y2 = Math.max(startY, curY);
        Object.assign(boxEl.style, {
          left: x1 - ovRect.left + "px",
          top: y1 - ovRect.top + "px",
          width: x2 - x1 + "px",
          height: y2 - y1 + "px",
        });
      };

      const onDown = (event: PointerEvent) => {
        if (event.button !== 0 || pointerId !== null) return;
        const slot = this.slotAtPoint(event.clientX, event.clientY);
        if (!slot) return;
        event.preventDefault();
        event.stopPropagation();
        activeSlot = slot;
        pageRect = slot.element.getBoundingClientRect();
        const pt = clampToPage(event.clientX, event.clientY);
        startX = curX = pt.x;
        startY = curY = pt.y;
        pointerId = event.pointerId;
        try { overlay.setPointerCapture?.(event.pointerId); } catch {}
        boxEl = this.doc.createElement("div");
        boxEl.className = "ver-pdf-pick-box";
        overlay.append(boxEl);
        updateBox();
      };

      const onMove = (event: PointerEvent) => {
        if (event.pointerId !== pointerId || !pageRect) return;
        event.preventDefault();
        const pt = clampToPage(event.clientX, event.clientY);
        curX = pt.x;
        curY = pt.y;
        updateBox();
      };

      const onUp = (event: PointerEvent) => {
        if (event.pointerId !== pointerId || !activeSlot || !pageRect) return;
        event.preventDefault();
        const pt = clampToPage(event.clientX, event.clientY);
        curX = pt.x;
        curY = pt.y;
        const x1 = Math.min(startX, curX);
        const y1 = Math.min(startY, curY);
        const x2 = Math.max(startX, curX);
        const y2 = Math.max(startY, curY);
        if (x2 - x1 < MIN_PICK_PX || y2 - y1 < MIN_PICK_PX) {
          finish(null);
          return;
        }
        const a = this.clientToNormalized(activeSlot, x1, y1);
        const b = this.clientToNormalized(activeSlot, x2, y2);
        if (!a || !b || b.x <= a.x || b.y <= a.y) {
          finish(null);
          return;
        }
        const page = activeSlot.number;
        finish({
          quote: `Area on page ${page}`,
          before: "",
          after: "",
          chapter: this.chapterFor(page),
          area: true,
          at: { start: toAreaPoint({ page, x: a.x, y: a.y }), end: toAreaPoint({ page, x: b.x, y: b.y }) },
          pos: (page - 1 + a.y) / this.count,
        });
      };

      const onCancel = (event: PointerEvent) => {
        if (event.pointerId === pointerId) finish(null);
      };

      overlay.addEventListener("pointerdown", onDown);
      overlay.addEventListener("pointermove", onMove);
      overlay.addEventListener("pointerup", onUp);
      overlay.addEventListener("pointercancel", onCancel);
    });
  }

  // Hit-testing helpers

  private slotAtPoint(clientX: number, clientY: number): Slot | null {
    for (const slot of this.slots.values()) {
      if (isRectHit(slot.element.getBoundingClientRect(), clientX, clientY)) return slot;
    }
    return null;
  }

  private slotAtY(clientY: number): Slot | null {
    let best: Slot | null = null;
    let bestDist = Infinity;
    for (const slot of this.slots.values()) {
      const rect = slot.element.getBoundingClientRect();
      if (clientY >= rect.top && clientY <= rect.bottom) return slot;
      const dist = Math.min(Math.abs(clientY - rect.top), Math.abs(clientY - rect.bottom));
      if (dist < bestDist) {
        bestDist = dist;
        best = slot;
      }
    }
    return best;
  }

  private linkAt(clientX: number, clientY: number): LinkBox | null {
    const slot = this.slotAtPoint(clientX, clientY);
    if (!slot || !slot.links.length) return null;
    const pt = this.clientToUpright(slot, clientX, clientY);
    if (!pt) return null;
    return slot.links.find(({ rect }) => isRectHit(rect, pt.x, pt.y)) ?? null;
  }

  private highlightAt(clientX: number, clientY: number): string | null {
    const hitIds = new Set<string>();
    for (const slot of this.slots.values()) {
      for (const el of slot.highlights.element.querySelectorAll<HTMLElement>("[data-highlight]")) {
        if (isRectHit(el.getBoundingClientRect(), clientX, clientY, 1)) {
          hitIds.add(el.dataset.highlight!);
        }
      }
    }
    if (!hitIds.size) return null;
    if (hitIds.size === 1) return [...hitIds][0]!;

    const pixelArea = (id: string) => {
      let sum = 0;
      for (const slot of this.slots.values()) {
        for (const el of slot.highlights.element.querySelectorAll<HTMLElement>(`[data-highlight="${CSS.escape(id)}"]`)) {
          const r = el.getBoundingClientRect();
          sum += r.width * r.height;
        }
      }
      return sum || Infinity;
    };

    const textLength = (entry: PlacedEntry): number | null => {
      if (entry.kind !== "text") return null;
      let total = 0;
      for (let page = entry.start.page; page <= entry.end.page; page++) {
        const len = this.textOf(page)?.length ?? 0;
        const from = page === entry.start.page ? entry.start.char : 0;
        const to = page === entry.end.page ? entry.end.char : len;
        total += Math.max(0, to - from);
      }
      return total;
    };

    const entries = [...hitIds].map(id => {
      const entry = this.shown.find(item => item.highlight.id === id);
      return { id, entry, chars: entry ? textLength(entry) : null, area: pixelArea(id) };
    });

    const allText = entries.every(item => item.chars !== null);
    entries.sort((a, b) => (allText ? a.chars! - b.chars! : a.area - b.area));
    return entries[0]!.id;
  }

  private highlightBox(id: string): { top: number; bottom: number } | null {
    const containerRect = this.container.getBoundingClientRect();
    let top = Infinity;
    let bottom = -Infinity;
    for (const slot of this.slots.values()) {
      for (const el of slot.highlights.element.querySelectorAll<HTMLElement>(`[data-highlight="${CSS.escape(id)}"]`)) {
        const r = el.getBoundingClientRect();
        top = Math.min(top, r.top - containerRect.top);
        bottom = Math.max(bottom, r.bottom - containerRect.top);
      }
    }
    return Number.isFinite(top) ? { top, bottom } : null;
  }

  // Pointer tap & link hover

  private readonly onPointerDown = (event: PointerEvent) => {
    if (event.button !== 0 || this.cancelPick || this.adjusting || this.pinchState) {
      this.tapState = null;
      return;
    }
    const target = event.target as HTMLElement | null;
    if (target?.closest?.(".ver-pdf-handle, .ver-pdf-pick")) {
      this.tapState = null;
      return;
    }
    this.tapState = {
      x: event.clientX,
      y: event.clientY,
      time: performance.now(),
      hadSelection: !!this.range(),
      pointerId: event.pointerId,
    };
  };

  private readonly onPointerMove = (event: PointerEvent) => {
    if (this.tapState && event.pointerId === this.tapState.pointerId) {
      if (Math.hypot(event.clientX - this.tapState.x, event.clientY - this.tapState.y) > TAP_SLOP) {
        this.tapState = null;
      }
    }
    if (event.buttons === 0 && !this.cancelPick && !this.adjusting && !this.pinchState) {
      let hasAnyLinks = false;
      for (const slot of this.slots.values()) {
        if (slot.links.length) { hasAnyLinks = true; break; }
      }
      if (!hasAnyLinks) return;
      const slot = this.slotAtPoint(event.clientX, event.clientY);
      const overLink = !!(slot && this.linkAt(event.clientX, event.clientY));
      for (const s of this.slots.values()) {
        const want = s === slot && overLink;
        if (s.element.classList.contains("is-over-link") !== want) {
          s.element.classList.toggle("is-over-link", want);
        }
      }
    }
  };

  private readonly onPointerUp = (event: PointerEvent) => {
    const tap = this.tapState;
    this.tapState = null;
    if (!tap || event.pointerId !== tap.pointerId || this.destroyed || !this.pdf) return;
    if (this.cancelPick || this.adjusting || this.pinchState || performance.now() < this.pinchCooldown) return;
    if (performance.now() - tap.time > TAP_TIME) return;
    if (Math.hypot(event.clientX - tap.x, event.clientY - tap.y) > TAP_SLOP) return;
    if (tap.hadSelection || this.range()) return;

    const link = this.linkAt(event.clientX, event.clientY);
    if (link) {
      const from = this.place();
      void resolveDest(this.pdf, link.dest, this.count).then(resolved => {
        if (!resolved || this.destroyed) return;
        this.goToDest(resolved);
        if (from) {
          for (const listener of [...this.jumpListeners]) listener(from);
        }
      });
      return;
    }

    const highlight = this.highlightAt(event.clientX, event.clientY);
    const containerRect = this.container.getBoundingClientRect();
    const payload: Tap = {
      highlight,
      x: event.clientX - containerRect.left,
      y: event.clientY - containerRect.top,
      box: highlight ? this.highlightBox(highlight) : null,
    };
    for (const listener of [...this.tapListeners]) listener(payload);
  };

  private readonly onPointerCancel = () => {
    this.tapState = null;
  };

  // Pinch-to-zoom

  private readonly onTouchStart = (event: TouchEvent) => {
    if (event.touches.length !== 2 || this.cancelPick || this.adjusting || !this.pdf || this.destroyed) return;
    this.tapState = null;
    const t0 = event.touches[0]!;
    const t1 = event.touches[1]!;
    const dist = Math.hypot(t1.clientX - t0.clientX, t1.clientY - t0.clientY);
    if (dist < 1) return;
    const midX = (t0.clientX + t1.clientX) / 2;
    const midY = (t0.clientY + t1.clientY) / 2;
    const contentRect = this.content.getBoundingClientRect();
    const scrollerRect = this.scroller.getBoundingClientRect();
    this.pinchState = {
      startDist: dist,
      startZoom: this.zoom,
      nextZoom: this.zoom,
      originX: midX - contentRect.left,
      originY: midY - contentRect.top,
      anchorClientX: midX - scrollerRect.left,
      anchorClientY: midY - scrollerRect.top,
    };
    this.scroller.addEventListener("touchmove", this.onTouchMove, { passive: false });
    this.scroller.addEventListener("touchend", this.onTouchEnd);
    this.scroller.addEventListener("touchcancel", this.onTouchEnd);
  };

  private readonly onTouchMove = (event: TouchEvent) => {
    const state = this.pinchState;
    if (!state || event.touches.length !== 2) return;
    event.preventDefault();
    const t0 = event.touches[0]!;
    const t1 = event.touches[1]!;
    const dist = Math.hypot(t1.clientX - t0.clientX, t1.clientY - t0.clientY);
    if (dist < 1) return;
    state.nextZoom = limited(state.startZoom * (dist / state.startDist));
    const scale = state.nextZoom / state.startZoom;
    this.content.style.transformOrigin = `${state.originX}px ${state.originY}px`;
    this.content.style.transform = `scale(${scale})`;
  };

  private readonly onTouchEnd = (event: TouchEvent) => {
    if (event.type === "touchend" && event.touches.length >= 2) return;
    this.endPinch(event.type !== "touchcancel");
  };

  private endPinch(commit: boolean) {
    const state = this.pinchState;
    if (!state) return;
    this.pinchState = null;
    this.pinchCooldown = performance.now() + 250;
    this.scroller.removeEventListener("touchmove", this.onTouchMove);
    this.scroller.removeEventListener("touchend", this.onTouchEnd);
    this.scroller.removeEventListener("touchcancel", this.onTouchEnd);
    this.content.style.transform = "";
    this.content.style.transformOrigin = "";
    if (!commit || this.destroyed || Math.abs(state.nextZoom - state.startZoom) <= 0.01) return;
    this.rememberAt(state.anchorClientY, state.anchorClientX);
    this.zoom = state.nextZoom;
    this.appearance = { ...this.appearance, zoom: this.zoom };
    this.arrange();
    this.emitScroll();
    this.update();
    if (!this.destroyed) {
      for (const listener of [...this.zoomListeners]) listener(this.zoom);
    }
  }
}
