// The whole book as one scroll, in a frame of its own. Chapters are in the page only while they are near.
import { describeQuote } from "../anchor";
import type { Anchor, Appearance, BookView, Capture, Highlight, OpenedBook, Place, Placement, Point, SearchHit, Tap } from "../contract";
import { DEFAULT_APPEARANCE } from "../shared";
import { createHighlightLayer, logError, noteTouch, roomOf, THEMES, type HighlightLayer, type Room } from "../ui";
import { openArchive, resolvePath } from "./archive";
import { copyContent, offsetOf, pieceAt, shownLines, shownText, visualElements } from "./content";
import { Library, type Source, type Span, type Spot } from "./library";
import { lookOf, PAGE } from "./page";
import { chapterCfi, chapterPoint, elementCfi, toCfi } from "./position";
import { clipsIn, visibleRects } from "./rects";
import { NO_STYLES, tameInline, type StyleSet } from "./styles";

interface Loaded {
  source: Source;
  root: HTMLElement;
  nodes: Text[];
  /** The pieces that aren't only whitespace, by their number. */
  words: number[];
  /** Pictures that ids lead to. */
  pictures: ReadonlyMap<string, Element>;
  /** Kept elements in walk order, matching `source.content.elements` 1-to-1. */
  elements: Element[];
  elementIndex: Map<Element, number>;
  layer: HighlightLayer;
  markLayer: HTMLElement;
  urls: string[];
  pendingImages: Set<Promise<void>>;
  /** The size at which the highlights were drawn. */
  drawn: string;
  /** It couldn't be read or shown, and a message is in its place. */
  failed: boolean;
}

interface Adjusting {
  id: string;
  span: Span;
  listener: (capture: Capture) => void;
  overlay: HTMLElement;
  startHandle: HTMLElement;
  endHandle: HTMLElement;
  cleanup: () => void;
}

class Listeners<A extends unknown[]> {
  private readonly all = new Set<(...args: A) => void>();
  readonly add = (listener: (...args: A) => void) => {
    const entry = (...args: A) => listener(...args);
    this.all.add(entry);
    return () => { this.all.delete(entry); };
  };
  tell(...args: A) { for (const listener of [...this.all]) listener(...args); }
  clear() { this.all.clear(); }
}

interface Chapter {
  index: number;
  element: HTMLElement;
  loaded: Loaded | null;
  loading: Promise<void> | null;
  /** While it isn't loaded: a guess, or what it was when it was. */
  height: number;
}

/** What must stay where it is on screen when something around it changes. */
interface Kept {
  spot: Spot;
  /** A picture for example, or the whole chapter, instead of the text at the spot: how far into it. 0 is its start. */
  element: Element | null;
  share: number;
  /** The same for the whole chapter, for when the element is gone. */
  within: number;
  /** Distance from the top of the screen, and from the top of the page. */
  y: number;
  pageY: number;
  /** Retry only while this is still the same place after a press. */
  retryImage?: boolean;
}

const SETTLED = 150;
/** What ends above this line, near the top of the screen, has been read. */
const EDGE = 8;
const CLOSED = "the book was closed";
const EMPTY: Source["content"] = { text: "", nodes: [], starts: [], ids: new Map(), elements: [] };

export class EpubView implements BookView {
  private readonly container: HTMLElement;
  private frame: HTMLIFrameElement | null = null;
  private library: Library | null = null;
  private chapters: Chapter[] = [];
  private destroyed = false;

  // The frame's page. It is replaced when Obsidian moves the tab.
  private doc!: Document;
  private win!: Window;
  private main!: HTMLElement;
  private page = 0;
  private whenReady: (failure?: unknown) => void = () => {};
  private sizes: ResizeObserver | null = null;
  /** The names of the styles that the page has. */
  private readonly styled = new Set<string>();
  private readonly undoPage: (() => void)[] = [];
  private readonly undo: (() => void)[] = [];

  private readonly selectionListeners = new Listeners<[Capture | null]>();
  private readonly scrollListeners = new Listeners<[]>();
  private readonly placeListeners = new Listeners<[Place]>();
  private readonly tapListeners = new Listeners<[Tap]>();
  private readonly jumpListeners = new Listeners<[Place]>();
  private settling: ReturnType<typeof setTimeout> | undefined;
  private selected = false;
  /** Some of the selected text was on screen, when that was last looked at. */
  private selectionSeen = false;
  private opened = false;
  private lastPlace: Place | null = null;
  private scrolling = false;
  private downAt: { x: number; y: number; hadSelection: boolean } | null = null;

  private shown: { highlight: Highlight; span: Span }[] = [];
  private newest = 0;
  private markedSpan: Span | null = null;
  private markTurn = 0;
  private navTurn = 0;
  private adjusting: Adjusting | null = null;

  private appearance: Appearance = { ...DEFAULT_APPEARANCE };
  private room: Room = { top: 0, bottom: 0 };
  private width = 0;
  private measure = "";
  private kept: Kept = { spot: { chapter: 0, offset: 0 }, element: null, share: 0, within: 0, y: 0, pageY: 0 };
  /** Where our own scrolling ended, to tell it from the reader's. */
  private scrolledTo = 0;
  /** Changes above the screen, not yet turned into scrolling: that would stop a scroll that is under way. */
  private slack = 0;
  private lastScroll = 0;
  /** A finger or a mouse button is down. */
  private touching = false;
  private idle: ReturnType<typeof setTimeout> | undefined;
  private pumping = false;

  constructor(container: HTMLElement) {
    this.container = container;
  }

  // Opening and closing

  async open(data: ArrayBuffer, appearance: Appearance): Promise<OpenedBook> {
    if (this.destroyed) throw new Error(CLOSED);
    this.appearance = { ...appearance };
    const ready = new Promise<void>((resolve, reject) => {
      this.whenReady = failure => (failure ? reject(failure) : resolve());
    });
    ready.catch(() => {}); // it can fail while the archive is still being read
    this.addFrame();
    try {
      const archive = await openArchive(data);
      if (this.destroyed) throw new Error(CLOSED);
      const library = this.library = new Library(archive);
      await ready;
      if (this.destroyed) throw new Error(CLOSED);
      this.syncRoom();
      this.applyAppearance();
      this.build();
      this.kept = this.startOf(this.chapters[0]!);
      await this.load(this.chapters[0]!);
      if (this.destroyed) throw new Error(CLOSED);
      this.update();
      this.opened = true;
      this.lastPlace = this.computePlace();
      return { ...library.metadata, toc: library.tocTree() };
    } catch (error) {
      this.destroy();
      throw error;
    }
  }

  private addFrame() {
    const doc = this.container.ownerDocument;
    const frame = this.frame = doc.createElement("iframe");
    frame.className = "ver-epub";
    frame.title = "Book";
    // It loads again each time the element gets into another place of the document, or into another window.
    frame.addEventListener("load", () => {
      try {
        this.attach();
      } catch (error) {
        logError("the page of the EPUB can't be set up", error);
        this.whenReady(error); // or open() would wait for ever
      }
    });
    frame.srcdoc = PAGE;
    this.container.append(frame);
    // Tells of a tab that was hidden and comes back, too.
    const resized = new ResizeObserver(() => this.changed());
    resized.observe(this.container);
    this.undo.push(() => resized.disconnect());
  }

  /** Takes over the frame's page, which is new and empty. */
  private attach() {
    const doc = this.frame?.contentDocument;
    const main = doc?.querySelector("main");
    if (this.destroyed || !doc || !main || main.hasChildNodes()) return;
    this.detach();
    this.page++;
    this.doc = doc;
    this.win = doc.defaultView!;
    this.main = main;

    const on = (target: EventTarget, type: string, listener: (event: any) => void, options: AddEventListenerOptions = { passive: true }) => {
      target.addEventListener(type, listener, options);
      this.undoPage.push(() => target.removeEventListener(type, listener, options));
    };
    on(doc, "scroll", () => this.scrolled());
    // A wide table that scrolls by itself, or a picture that is there now.
    on(doc, "scroll", event => { if (event.target !== doc) this.redraw(event.target); }, { capture: true, passive: true });
    on(doc, "load", event => {
      this.changed();
      if (event.target === this.kept.element && this.kept.element?.localName === "img") this.restoreImage();
      this.redraw(event.target);
    }, { capture: true });
    on(this.win, "resize", () => this.changed());
    on(doc, "selectionchange", () => this.selectionChanged());
    on(doc, "touchstart", noteTouch);
    for (const type of ["touchstart", "touchend", "touchcancel"]) {
      on(doc, type, (event: TouchEvent) => {
        this.touching = event.touches.length > 0;
        this.settleSoon();
      });
    }
    // Pressing drops the old selection. Moving the page before the new one is made would shift where it starts.
    on(doc, "mousedown", () => {
      this.touching = true;
    });
    on(doc, "pointerdown", (event: PointerEvent) => {
      this.downAt = { x: event.clientX, y: event.clientY, hadSelection: !!this.selection() };
    });
    for (const type of ["mouseup", "mousemove", "dragend"]) {
      on(doc, type, (event: MouseEvent) => {
        if (!this.touching || event.buttons) return; // it can also have been let go outside the window
        this.touching = false;
        this.settleSoon();
      });
    }
    on(doc, "click", event => this.clicked(event), {});
    on(doc, "auxclick", event => event.preventDefault(), {});
    on(doc, "keydown", (event: KeyboardEvent) => this.forwardKey(event), { capture: false });
    if (doc.fonts) on(doc.fonts, "loadingdone", () => { this.changed(); this.drawAll(); });

    const Observer = (this.win as Window & typeof globalThis).ResizeObserver;
    const sizes = this.sizes = new Observer(() => this.changed());
    this.undoPage.push(() => sizes.disconnect());

    // Obsidian sets its theme with classes on the body, and styles in the head.
    const { body, head } = this.container.ownerDocument;
    const themes = new MutationObserver(() => this.follow());
    themes.observe(body, { attributes: true, attributeFilter: ["class", "style"] });
    themes.observe(head, { childList: true, characterData: true, subtree: true });
    this.undoPage.push(() => themes.disconnect());

    this.syncRoom();
    this.applyAppearance();
    this.whenReady();
    if (this.chapters.length) { // it was moved
      this.build();
      this.measure = ""; // so that the place is found from the start
      if (this.selected) this.tell(null);
      this.changed();
      this.update();
      if (this.adjusting) this.mountHandles(this.adjusting);
    }
  }

  private detach() {
    for (const undo of this.undoPage.splice(0)) undo();
    this.styled.clear();
    this.touching = false;
    clearTimeout(this.settling);
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.page++;
    clearTimeout(this.idle);
    this.stopAdjust();
    this.detach();
    for (const undo of this.undo.splice(0)) undo();
    this.whenReady(); // open() may be waiting for it
    this.selectionListeners.clear();
    this.scrollListeners.clear();
    this.placeListeners.clear();
    this.tapListeners.clear();
    this.jumpListeners.clear();
    this.library?.close();
    this.frame?.remove();
    this.frame = null;
    this.chapters = [];
    this.shown = [];
    this.markedSpan = null;
    this.lastPlace = null;
  }

  private syncRoom() {
    const prevTop = this.room.top;
    this.room = roomOf(this.container);
    const deltaTop = this.room.top - prevTop;
    if (deltaTop) {
      this.kept.y += deltaTop;
      this.kept.pageY += deltaTop;
    }
    if (!this.doc) return;
    const { style } = this.doc.documentElement;
    style.setProperty("--ver-room-top", `${this.room.top}px`);
    const height = this.win?.innerHeight ?? 0;
    const tail = height > 0 ? Math.max(this.room.bottom, Math.ceil(height - this.targetY())) : this.room.bottom;
    style.setProperty("--ver-room-bottom", `${tail}px`);
  }

  private get edge(): number {
    return this.room.top + EDGE;
  }

  private targetY(): number {
    const usable = Math.max(0, this.win.innerHeight - this.room.top - this.room.bottom);
    return this.room.top + usable / 4;
  }

  private measureKey(): string {
    const { fontSize, font, weight, lineSpacing, margin, hyphenate } = this.appearance;
    return JSON.stringify([this.win.innerWidth, fontSize, font, weight, lineSpacing, margin, hyphenate, this.room.top, this.room.bottom]);
  }

  private inlinePadding(): string {
    const m = Math.min(Math.max(this.appearance.margin, 0), 1);
    const minPad = m <= 0.5 ? 4 + 24 * m : 16 + 64 * (m - 0.5);
    const half = 30 - 16 * m;
    return `max(${minPad.toFixed(1)}px, calc(50% - ${half.toFixed(2)}rem))`;
  }

  private applyAppearance() {
    if (!this.doc) return;
    const { fontSize, font, weight, lineSpacing, hyphenate } = this.appearance;
    const { style, classList } = this.doc.documentElement;
    style.setProperty("--ver-scale", String(fontSize));
    style.setProperty("--ver-pad-inline", this.inlinePadding());
    if (font.trim()) {
      style.setProperty("--ver-font", font.trim());
      classList.add("ver-custom-font");
    } else {
      style.removeProperty("--ver-font");
      classList.remove("ver-custom-font");
    }
    if (weight != null) {
      style.setProperty("--ver-weight", String(weight));
      classList.add("ver-custom-weight");
    } else {
      style.removeProperty("--ver-weight");
      classList.remove("ver-custom-weight");
    }
    if (lineSpacing != null) {
      style.setProperty("--ver-line", String(lineSpacing));
      classList.add("ver-custom-line");
    } else {
      style.removeProperty("--ver-line");
      classList.remove("ver-custom-line");
    }
    classList.toggle("ver-hyphenate", hyphenate);
    classList.toggle("ver-no-hyphenate", !hyphenate);
    const language = this.library?.metadata.language;
    if (language) this.doc.documentElement.lang = language;
    this.follow();
  }

  /** Page colours from the selected theme or Obsidian around the book. */
  private follow() {
    if (!this.frame || !this.doc) return;
    const { theme } = this.appearance;
    const look = theme === "obsidian" ? lookOf(this.container) : THEMES[theme];
    const { style, classList } = this.doc.documentElement;
    style.setProperty("--ver-text", look.text);
    style.setProperty("--ver-background", look.background);
    if (look.link) style.setProperty("--ver-link", look.link);
    else style.removeProperty("--ver-link");
    style.colorScheme = this.frame.style.colorScheme = look.dark ? "dark" : "light";
    classList.toggle("ver-dark", look.dark);
    classList.toggle("ver-themed", theme !== "obsidian" && !look.dark);
  }

  private forwardKey(event: KeyboardEvent) {
    if (event.defaultPrevented) return;
    const KeyEvent = (this.container.ownerDocument.defaultView as Window & typeof globalThis).KeyboardEvent;
    const copy = new KeyEvent("keydown", {
      key: event.key,
      code: event.code,
      location: event.location,
      ctrlKey: event.ctrlKey,
      shiftKey: event.shiftKey,
      altKey: event.altKey,
      metaKey: event.metaKey,
      repeat: event.repeat,
      isComposing: event.isComposing,
      bubbles: true,
      cancelable: true,
      composed: true,
    });
    if (!this.container.dispatchEvent(copy)) event.preventDefault();
  }

  // Chapters

  /** An empty place for every chapter. */
  private build() {
    const heights = this.chapters.map(({ height, loaded, element }) => (loaded && element.offsetHeight) || height);
    for (const { loaded } of this.chapters) for (const url of loaded?.urls ?? []) this.library!.freeUrl(url);
    this.width = this.win.innerWidth;
    this.measure = this.measureKey();
    this.slack = 0;
    this.scrolledTo = 0;
    this.chapters = this.library!.sections.map((_, index) => {
      const element = this.doc.createElement("section");
      element.className = "ver-chapter";
      const chapter: Chapter = { index, element, loaded: null, loading: null, height: heights[index] ?? this.guess(index) };
      element.style.height = chapter.height + "px";
      return chapter;
    });
    this.main.replaceChildren(...this.chapters.map(({ element }) => element));
  }

  /** How tall a chapter will be, roughly, from the size of its file. */
  private guess(index: number): number {
    const scale = this.appearance.fontSize;
    const m = Math.min(Math.max(this.appearance.margin, 0), 1);
    const minPad = m <= 0.5 ? 4 + 24 * m : 16 + 64 * (m - 0.5);
    const maxLine = (30 - 16 * m) * 2 * 16;
    const width = Math.min(maxLine, Math.max(200, (this.width || 700) - 2 * minPad));
    const lineHeight = 16 * scale * (this.appearance.lineSpacing ?? 1.5);
    return Math.max(100, this.library!.size(index) * 0.8 * (7.5 * scale) * lineHeight / width);
  }

  private load(chapter: Chapter): Promise<void> {
    if (chapter.loaded) return Promise.resolve();
    return chapter.loading ??= this.loadNow(chapter).finally(() => { chapter.loading = null; });
  }

  private async loadNow(chapter: Chapter) {
    const { page } = this;
    const library = this.library!;
    const { index, element } = chapter;
    let loaded: Loaded | undefined;
    let images: { element: Element; path: string }[] = [];
    try {
      const source = await library.source(index);
      if (page !== this.page || this.destroyed) return;
      const { id } = library.sections[index]!;
      const copy = copyContent(source.doc, source.hidden, {
        doc: this.doc, path: id,
        isInBook: path => library.chapterAt(path) >= 0,
        inlineStyle: css => tameInline(css, this.doc),
      });
      const { nodes, pictures, elements } = copy;
      const elementIndex = new Map<Element, number>();
      elements.forEach((el, i) => elementIndex.set(el, i));
      const words: number[] = [];
      nodes.forEach(({ data }, i) => { if (data.trim()) words.push(i); });
      this.addStyles(source.styles, page);
      ({ images } = copy);
      // The book's styles apply inside this only, so they can't reach the highlights.
      const root = this.doc.createElement("ver-scope");
      root.className = source.styles.name;
      root.append(copy.root);
      const markLayer = this.doc.createElement("div");
      markLayer.className = "ver-marks";
      markLayer.setAttribute("aria-hidden", "true");
      loaded = { source, root, nodes, words, pictures, elements, elementIndex, layer: createHighlightLayer(element), markLayer, urls: [], pendingImages: new Set(), drawn: "", failed: false };
    } catch (error) {
      if (page !== this.page || this.destroyed) return;
      logError(`chapter ${index + 1} can't be shown`, error);
    }
    this.scrolled(); // if the browser hasn't told of it yet
    if (!loaded) {
      const message = this.doc.createElement("div");
      message.className = "ver-failed";
      message.textContent = "This part of the book can't be shown.";
      const markLayer = this.doc.createElement("div");
      markLayer.className = "ver-marks";
      markLayer.setAttribute("aria-hidden", "true");
      loaded = {
        source: { doc: this.doc, content: EMPTY, hidden: new Set(), styles: NO_STYLES },
        root: message, nodes: [], words: [], pictures: new Map(), elements: [], elementIndex: new Map(),
        layer: createHighlightLayer(element), markLayer,
        urls: [], pendingImages: new Set(), drawn: "", failed: true,
      };
    }
    const now = chapter.loaded = loaded;
    element.replaceChildren(now.root, now.layer.element, now.markLayer);
    element.style.height = "";
    // In a task of its own: a ResizeObserver that is just reporting reports an error if it gets another element.
    setTimeout(() => { if (chapter.loaded === now && page === this.page) this.sizes!.observe(element); });
    void this.addImages(chapter, now, images, page);
    this.changed();
    this.draw(chapter);
    // It can be the part that was still missing from a selection.
    if (this.selection()?.intersectsNode(element)) this.selectionChanged();
  }

  private addStyles({ name, css, fonts }: StyleSet, page: number) {
    if (this.styled.has(name)) return;
    this.styled.add(name);
    const [rules, faces] = [this.doc.createElement("style"), this.doc.createElement("style")];
    rules.textContent = css;
    this.doc.head.append(rules, faces);
    fonts().then(css => { if (page === this.page) faces.textContent = css; }, () => {});
  }

  private async addImages(chapter: Chapter, loaded: Loaded, images: { element: Element; path: string }[], page: number) {
    const library = this.library!;
    const urls = new Map<string, string | null>();
    for (const { element, path } of images) {
      if (!urls.has(path)) {
        const url = await library.newUrl(path).catch(() => null);
        if (chapter.loaded !== loaded || page !== this.page) { // freed meanwhile, or the tab was moved
          if (url) library.freeUrl(url);
          return;
        }
        if (url) loaded.urls.push(url);
        urls.set(path, url);
      }
      const url = urls.get(path);
      if (!url) continue;
      // SVG images have no .complete flag. Track both kinds before assigning the URL.
      const { pendingImages } = loaded;
      const pending = new Promise<void>(resolve => {
        element.addEventListener("load", () => resolve(), { once: true });
        element.addEventListener("error", () => resolve(), { once: true });
      });
      pendingImages.add(pending);
      void pending.then(() => pendingImages.delete(pending));
      element.setAttribute(element.localName === "img" ? "src" : "href", url);
    }
  }

  private free(chapter: Chapter) {
    const { loaded, element } = chapter;
    if (!loaded) return;
    chapter.height = element.getBoundingClientRect().height || chapter.height; // it has none in a hidden tab
    this.sizes!.unobserve(element);
    chapter.loaded = null;
    void this.freeImages(loaded);
    element.replaceChildren();
    element.style.height = chapter.height + "px";
  }

  private async freeImages({ pendingImages, urls }: Loaded) {
    // WebKit can still be fetching an image after its chapter leaves the page.
    // Several images may share one URL. Closing the book also frees all URLs.
    if (pendingImages.size) await new Promise<void>(resolve => {
      // A detached image can be cancelled without either event.
      const timeout = setTimeout(resolve, 10_000);
      void Promise.all(pendingImages).then(() => {
        clearTimeout(timeout);
        resolve();
      });
    });
    for (const url of urls) this.library!.freeUrl(url);
  }

  /** Shows chapters that could be read while highlights were placed, where a message was. */
  private recover() {
    for (const chapter of this.chapters) {
      const { index, loaded } = chapter;
      if (!loaded?.failed || this.library!.isUnread(index)) continue;
      // A share of the message says nothing about the text.
      if (this.kept.spot.chapter === index) this.kept = this.startOf(chapter);
      this.free(chapter);
    }
    this.update();
  }

  /** Loads the chapters near the screen, one after another, and frees those far from it. */
  private update() {
    if (this.destroyed || !this.chapters.length || !this.isShown()) return;
    const height = this.win.innerHeight;
    const far = Math.max(4 * height, 3000);
    const range = this.selection();
    for (const chapter of this.chapters) {
      if (chapter.loaded && this.distance(chapter) > far && !range?.intersectsNode(chapter.element) && !this.adjustingTouches(chapter.index)) {
        this.free(chapter);
      }
    }
    this.pump().catch((error: unknown) => { logError("chapters can't be loaded", error); });
  }

  private distance({ element }: Chapter): number {
    const { top, bottom } = element.getBoundingClientRect();
    return Math.max(0, top - this.win.innerHeight, -bottom);
  }

  private async pump() {
    if (this.pumping) return;
    this.pumping = true;
    try {
      while (!this.destroyed && this.isShown()) {
        const near = Math.max(1.5 * this.win.innerHeight, 1200);
        let next: Chapter | undefined;
        let nearest = near;
        for (const chapter of this.chapters) {
          if (chapter.loaded) continue;
          const distance = this.distance(chapter);
          if (distance < nearest) {
            next = chapter;
            nearest = distance;
          }
        }
        if (!next) break;
        await this.load(next);
      }
    } finally {
      this.pumping = false;
    }
  }

  // The reading place

  /** Something may have moved the text: a chapter, picture or font that came, another width, another scale. */
  private changed(): void {
    if (this.destroyed || !this.chapters.length || !this.main.isConnected) return;
    this.syncRoom();
    const width = this.win.innerWidth;
    if (!this.isShown()) {
      this.measure = ""; // the browser forgets how far it was scrolled, so find the place again
      this.touching = false;
      if (this.scrolling) this.settleSoon();
      return;
    }
    const measure = this.measureKey();
    if (measure !== this.measure) {
      const before = this.chapters.map(({ index }) => this.guess(index));
      this.width = width;
      this.measure = measure;
      this.chapters.forEach((chapter, i) => {
        chapter.height *= this.guess(i) / before[i]!;
        if (!chapter.loaded) chapter.element.style.height = chapter.height + "px";
      });
      // Not relative to the page: the browser may have scrolled by itself when the page became shorter.
      this.scrollBy(this.topOf(this.kept) - this.kept.y);
      this.keepSelection();
      this.refine();
      this.drawAll();
      this.update();
      if (this.slack || this.scrolling) this.settleSoon();
      return;
    }
    const top = this.topOf(this.kept);
    const { scrollTop } = this.scroller;
    const moved = top + scrollTop - this.kept.pageY;
    const cutShort = this.isCutShort(moved);
    // The reader has scrolled, and the browser hasn't told of it yet. It would be taken for our own scrolling.
    if (!cutShort && Math.abs(scrollTop - this.scrolledTo) >= 1) return this.scrolled();
    if (Math.abs(moved) > 0.5) {
      if (cutShort) this.scrollBy(top - (this.kept.pageY - this.scrolledTo));
      else if (this.isBusy()) {
        this.slack -= moved;
        this.main.style.marginTop = this.slack + "px";
        if (this.isStuck()) this.settle();
        else this.settleSoon();
      } else this.scrollBy(moved);
    }
    this.refine();
    let redrawn = false;
    for (const chapter of this.chapters) {
      if (chapter.loaded && chapter.loaded.drawn !== this.sizeOf(chapter)) {
        this.draw(chapter);
        redrawn = true;
      }
    }
    if (redrawn) this.positionHandles();
  }

  /** Not so in a tab behind another one. The frame's own window doesn't tell: it keeps its old size. */
  private isShown(): boolean {
    return !!this.frame?.offsetWidth && !!this.frame.offsetHeight && this.win.innerWidth > 0;
  }

  private get scroller(): Element {
    return this.doc.scrollingElement ?? this.doc.documentElement;
  }

  private scrollBy(distance: number) {
    const { scroller } = this;
    if (Math.abs(distance) > 0.1) scroller.scrollTop += distance;
    this.scrolledTo = scroller.scrollTop;
    this.kept.pageY = this.topOf(this.kept) + this.scrolledTo;
  }

  /** While a finger, a scroll or a selection is at work, scrolling by script would disturb it. */
  private isBusy(): boolean {
    return this.touching || Date.now() - this.lastScroll < SETTLED || !!this.selection();
  }

  /** The page became so much shorter that the browser had to scroll back. */
  private isCutShort(moved: number): boolean {
    const { scrollTop, scrollHeight, clientHeight } = this.scroller;
    return moved < -0.5 && scrollTop < this.scrolledTo - 1 && scrollTop > scrollHeight - clientHeight - 2;
  }

  private scrolled(): void {
    if (this.destroyed || !this.chapters.length || !this.isShown()) return;
    if (this.measureKey() !== this.measure) return this.changed();
    const { scrollTop } = this.scroller;
    if (Math.abs(scrollTop - this.scrolledTo) < 1) return; // our own
    if (this.isCutShort(this.topOf(this.kept) + scrollTop - this.kept.pageY)) return this.changed();
    this.scrolledTo = scrollTop;
    this.lastScroll = Date.now();
    this.scrolling = true;
    this.scrollListeners.tell();
    this.changed();
    this.remember();
    this.selectionSeen = this.seesSelection();
    this.update();
    if (this.isStuck()) this.settle();
    else this.settleSoon();
  }

  /** At the top of the page, with text above it that can't be reached until the slack is gone. */
  private isStuck(): boolean {
    return this.slack < 0 && this.scroller.scrollTop < 1 && !this.touching;
  }

  // Near the end of the book, scrolling to an unloaded picture can hit the
  // scroll limit. Its top needn't move when it grows, but it's reachable now.
  private restoreImage() {
    const place = this.kept;
    place.retryImage = false;
    if (this.scrolling || this.selection() || !this.isShown() || !this.isHere(place.element)) return;
    if (Math.abs(this.topOf(place) - place.y) <= 1) return;
    if (this.touching) place.retryImage = true;
    else this.scrollTo(place);
  }

  private settleSoon() {
    clearTimeout(this.idle);
    this.idle = setTimeout(() => this.settle(), SETTLED + 10);
  }

  private settle() {
    if (this.destroyed) return;
    if (this.isShown()) {
      this.scrolled(); // if the browser hasn't told of it yet
      if (this.slack) {
        if (this.isBusy() && !this.isStuck()) {
          // The end of a touch, a scroll or a selection comes back here.
          if (!this.touching && !this.selection()) this.settleSoon();
        } else {
          const { slack } = this;
          this.slack = 0;
          this.main.style.marginTop = "";
          this.scrollBy(-slack);
        }
      }
      if (this.kept.retryImage && !this.touching) this.restoreImage();
      this.update();
    }
    if (this.scrolling) {
      if (this.touching || Date.now() - this.lastScroll < SETTLED) {
        if (!this.touching) this.settleSoon();
      } else {
        const loading = this.chapters[this.kept.spot.chapter]?.loading;
        if (loading) {
          void loading.then(() => this.settle());
          return;
        }
        this.scrolling = false;
        const place = this.computePlace();
        if (place) {
          this.lastPlace = place;
          this.placeListeners.tell(place);
        }
      }
    }
  }

  /** The start of a chapter, whatever comes first in it. */
  private startOf({ index, element }: Chapter): Kept {
    const y = this.isShown() ? element.getBoundingClientRect().top : this.room.top;
    return { spot: { chapter: index, offset: 0 }, element, share: 0, within: 0, y, pageY: y + this.scroller.scrollTop };
  }

  /** The first text of a chapter that is on screen below the top room. */
  private textPlace({ index, loaded }: Chapter): Kept | null {
    const offset = loaded && this.textAt(loaded, this.edge);
    if (offset === null) return null;
    const place: Kept = { spot: { chapter: index, offset }, element: null, share: 0, within: 0, y: 0, pageY: 0 };
    place.y = this.topOf(place);
    place.pageY = place.y + this.scroller.scrollTop;
    return place.y > this.win.innerHeight ? null : place;
  }

  /**
   * The reader can scroll to a chapter before it is there. Then only a share of its height was noted, which moves
   * against the text with every picture that comes. Once there is text on screen, that is the place. The start of
   * a chapter doesn't move against it.
   */
  private refine() {
    const { kept: place } = this;
    const chapter = this.chapters[place.spot.chapter]!;
    if (!chapter.loaded || !this.isHere(place.element)) return;
    if (place.element === chapter.element && place.share > 0 && place.share < 1) {
      const text = this.textPlace(chapter);
      if (text) {
        this.kept = text;
        return;
      }
      const edge = this.edge;
      const elem = this.elementPlace(chapter, edge);
      if (elem) {
        const shareOf = (part: Element) => {
          const { top, height } = part.getBoundingClientRect();
          return height ? (edge - top) / height : 0;
        };
        this.kept = {
          spot: { chapter: place.spot.chapter, offset: elem.offset },
          element: elem.element,
          share: shareOf(elem.element),
          within: shareOf(chapter.element),
          y: edge,
          pageY: edge + this.scroller.scrollTop,
        };
      }
    } else {
      const { top, height } = chapter.element.getBoundingClientRect();
      if (height) place.within = (this.topOf(place) - top) / height;
    }
  }

  /** Not so for an element of a chapter that was freed, or of the page before the tab was moved. */
  private isHere(element: Element | null): element is Element {
    return !!element?.isConnected && element.ownerDocument === this.doc;
  }

  /** Whether the view has reached the end of the final chapter with no unread content below the viewport. */
  private isScrolledToEnd(chapter: Chapter): boolean {
    const { scrollTop, scrollHeight, clientHeight } = this.scroller;
    const maxScroll = Math.max(0, scrollHeight - clientHeight);
    if (maxScroll > 0 && scrollTop >= maxScroll - 2) return true;
    const rect = chapter.element.getBoundingClientRect();
    return rect.top < this.room.top && rect.bottom <= this.targetY() + 1;
  }

  /** Whether the view is scrolled to the end of a book whose final chapter has no text. */
  private isAtEmptyEnd(): boolean {
    const last = this.chapters.length - 1;
    const chapter = this.chapters[last];
    if (!chapter?.loaded) return false;
    const loaded = chapter.loaded.failed ? null : chapter.loaded;
    if (loaded ? loaded.words.length > 0 : (this.library!.knownText(last)?.trim().length ?? 0) > 0) return false;
    if (this.isScrolledToEnd(chapter)) return true;
    const { scrollTop } = this.scroller;
    return !this.scrolling && this.kept.spot.chapter === last && this.kept.element === chapter.element && this.kept.share >= 1
      && (this.measure !== this.measureKey() || Math.abs(scrollTop - this.scrolledTo) < 1);
  }

  /** Notes what is at the top of the screen now. */
  private remember() {
    if (!this.isShown()) return;
    // At the start of the book, where a picture can still be on its way above the first text.
    const start = this.startOf(this.chapters[0]!);
    if (start.y >= this.room.top) {
      this.kept = start;
      return;
    }
    if (this.isAtEmptyEnd()) {
      const index = this.chapters.length - 1;
      const chapter = this.chapters[index]!;
      const loaded = chapter.loaded && !chapter.loaded.failed ? chapter.loaded : null;
      const length = loaded?.source.content.text.length ?? this.library!.knownText(index)?.length ?? 0;
      const bottom = chapter.element.getBoundingClientRect().bottom;
      this.kept = {
        spot: { chapter: index, offset: length },
        element: chapter.element,
        share: 1,
        within: 1,
        y: bottom,
        pageY: bottom + this.scroller.scrollTop,
      };
      return;
    }
    const edge = this.edge;
    const found = this.chapters.findIndex(({ element }) => element.getBoundingClientRect().bottom > edge);
    const first = found < 0 ? this.chapters.length - 1 : found;
    // The first text on screen, which can be that of the next chapter.
    for (const chapter of this.chapters.slice(first)) {
      if (chapter.element.getBoundingClientRect().top > this.win.innerHeight) break;
      const place = this.textPlace(chapter);
      if (place) {
        this.kept = place;
        return;
      }
    }
    const chapter = this.chapters[first]!;
    const section = chapter.element;
    const at = this.doc.elementFromPoint(this.win.innerWidth / 2, edge);
    const element = at && section.contains(at) ? at : section;
    const shareOf = (part: Element) => {
      const { top, height } = part.getBoundingClientRect();
      return height ? (edge - top) / height : 0;
    };
    const loaded = chapter.loaded && !chapter.loaded.failed ? chapter.loaded : null;
    const isTrailingEnd = found < 0 || (first === this.chapters.length - 1 && !!loaded && this.isScrolledToEnd(chapter));
    const foundElement = !isTrailingEnd ? this.elementPlace(chapter, edge) : null;
    const offset = isTrailingEnd
      ? (loaded?.source.content.text.length ?? this.library!.knownText(first)?.length ?? 0)
      : (foundElement?.offset ?? 0);
    const chosenElement = foundElement?.element ?? element;
    this.kept = {
      spot: { chapter: first, offset }, element: chosenElement, share: shareOf(chosenElement), within: shareOf(section),
      y: edge, pageY: edge + this.scroller.scrollTop,
    };
  }

  /** The visible illustration or element at the top edge when no text is on screen. */
  private elementPlace(chapter: Chapter, edge: number): { element: Element; sourceElement: Element; offset: number } | null {
    const loaded = chapter.loaded && !chapter.loaded.failed ? chapter.loaded : null;
    if (!loaded || !loaded.elements.length) return null;
    const { content } = loaded.source;
    const isMedia = (el: Element) => el.localName === "img" || el.localName === "svg";
    const resultFor = (index: number) => {
      const sourceElement = content.elements[index]!;
      return {
        element: loaded.elements[index]!,
        sourceElement,
        offset: offsetOf(content.nodes, content, sourceElement, 0),
      };
    };

    // 1. Scan element rects intersecting the viewport.
    let coveringMedia: number | null = null;
    let visibleMedia: number | null = null;
    let coveringBlock: number | null = null;
    let visibleBlock: number | null = null;
    for (let i = 0; i < loaded.elements.length; i++) {
      const el = loaded.elements[i]!;
      const rect = el.getBoundingClientRect();
      if (!rect.height || rect.bottom <= edge || rect.top >= this.win.innerHeight) continue;
      if (isMedia(el)) {
        if (rect.top <= edge && coveringMedia === null) coveringMedia = i;
        else if (visibleMedia === null) visibleMedia = i;
      } else {
        if (rect.top <= edge) coveringBlock = i;
        else if (visibleBlock === null) visibleBlock = i;
      }
    }
    const picked = coveringMedia ?? visibleMedia ?? coveringBlock ?? visibleBlock;
    if (picked !== null) return resultFor(picked);

    // 2. Fallback to elementFromPoint near the top edge.
    const at = this.doc.elementFromPoint?.(this.win.innerWidth / 2, edge) ?? null;
    for (let el: Element | null = at; el && el !== chapter.element; el = el.parentElement) {
      const idx = loaded.elementIndex.get(el);
      if (idx !== undefined) return resultFor(idx);
    }

    // 3. Fallback when element rects aren't laid out (e.g. minimal jsdom probes):
    // pick the first media element between the last text above the edge and the next text below it.
    const nextOffset = this.textAt(loaded, edge);
    let minOffset = 0;
    if (nextOffset === null && loaded.words.length > 0) {
      minOffset = content.text.length;
    } else if (nextOffset !== null) {
      for (const wordIndex of loaded.words) {
        const start = content.starts[wordIndex]!;
        if (start >= nextOffset) break;
        const end = start + loaded.nodes[wordIndex]!.length;
        if (end <= nextOffset) minOffset = Math.max(minOffset, end);
      }
    }
    const maxOffset = nextOffset ?? content.text.length;
    for (let i = 0; i < content.elements.length; i++) {
      const sourceElement = content.elements[i]!;
      if (!isMedia(loaded.elements[i]!)) continue;
      const offset = offsetOf(content.nodes, content, sourceElement, 0);
      if (offset >= minOffset && offset <= maxOffset) return resultFor(i);
    }
    return null;
  }

  /** The first text whose line ends below this height. Null if there is none in the chapter. */
  private textAt({ nodes, words, source }: Loaded, y: number): number | null {
    const range = this.doc.createRange();
    /** Finds the first of `count` things that ends below. Some have no place, such as spaces at the end of a line. */
    const search = (count: number, select: (i: number) => void): number | null => {
      let low = 0;
      let high = count;
      while (low < high) {
        const middle = (low + high) >> 1;
        let at = middle;
        let box: DOMRect;
        for (;; at++) {
          if (at === high) break;
          select(at);
          box = range.getBoundingClientRect();
          if (box.height) break;
        }
        if (at === high || box!.bottom > y) high = middle;
        else low = at + 1;
      }
      for (; low < count; low++) {
        select(low);
        if (range.getBoundingClientRect().height) return low;
      }
      return null;
    };
    const word = search(words.length, i => range.selectNodeContents(nodes[words[i]!]!));
    if (word === null) return null;
    const piece = words[word]!;
    const node = nodes[piece]!;
    const character = search(node.length, i => {
      range.setStart(node, i);
      range.setEnd(node, i + 1);
    });
    return source.content.starts[piece]! + (character ?? 0);
  }

  /** The first character from here on that has a place on the page. The spaces between two blocks have none, for example. */
  private characterAt({ nodes, source: { content: { starts } } }: Loaded, offset: number): Range | null {
    const range = this.doc.createRange();
    for (let i = pieceAt(starts, offset); i < nodes.length; i++) {
      const node = nodes[i]!;
      for (let at = Math.max(0, offset - starts[i]!); at < node.length; at++) {
        range.setStart(node, at);
        range.setEnd(node, at + 1);
        if (range.getBoundingClientRect().height) return range;
      }
    }
    return null;
  }

  /** Where a place is now, from the top of the screen. */
  private topOf({ spot, element, share, within }: Kept): number {
    const { loaded, element: section } = this.chapters[spot.chapter]!;
    if (!element && loaded) {
      const character = this.characterAt(loaded, spot.offset);
      if (character) return character.getBoundingClientRect().top;
    }
    if (this.isHere(element)) {
      const { top, bottom, height, width } = element.getBoundingClientRect();
      if (height || width || top || bottom || element === section) return top + share * height;
    }
    const { top, height } = section.getBoundingClientRect();
    const length = this.library!.knownText(spot.chapter)?.length;
    const ratio = element && within ? within : length ? spot.offset / length : 0;
    return top + height * ratio;
  }

  /** Scrolls to what an id is at, or to the start of the chapter if it has none such. */
  private async showId(index: number, id: string, offsetY = this.room.top + 24): Promise<void> {
    const turn = ++this.navTurn;
    const chapter = await this.loadFor(index);
    if (turn !== this.navTurn || this.destroyed) return;
    const { source: { content }, pictures } = chapter.loaded!;
    const offset = content.ids.get(id);
    if (offset === undefined) this.scrollTo({ ...this.startOf(chapter), y: this.room.top });
    else this.scrollTo({ spot: { chapter: index, offset }, element: pictures.get(id) ?? null, share: 0, within: 0, y: offsetY, pageY: 0 });
  }

  /** The chapter once it is loaded, also if the tab is moved meanwhile. */
  private async loadFor(index: number): Promise<Chapter> {
    let chapter: Chapter;
    let retried = false;
    do {
      chapter = this.chapters[index]!;
      if (chapter.loaded?.failed) {
        if (this.kept.spot.chapter === index) this.kept = this.startOf(chapter);
        this.free(chapter);
      }
      await this.load(chapter);
      if (this.destroyed) throw new Error(CLOSED);
      if (chapter.loaded?.failed && !retried && !this.library!.isUnread(index)) {
        retried = true;
        if (this.kept.spot.chapter === index) this.kept = this.startOf(chapter);
        this.free(chapter);
        await this.load(chapter);
        if (this.destroyed) throw new Error(CLOSED);
      }
    } while (chapter !== this.chapters[index]);
    return chapter;
  }

  private restoreWhenShown() {
    this.measure = "";
    this.container.ownerDocument.defaultView?.requestAnimationFrame?.(() => {
      if (!this.destroyed && !this.measure && this.isShown()) this.changed();
    });
  }

  private scrollTo(place: Kept) {
    this.scrollListeners.tell();
    this.kept = place;
    this.slack = 0;
    this.main.style.marginTop = "";
    if (this.isShown()) {
      this.scrollAside(place);
      this.scrollBy(this.topOf(place) - place.y);
      this.refine();
      this.recover();
    } else {
      this.restoreWhenShown();
    }
    this.scrolling = false;
    const current = this.computePlace();
    if (current) {
      this.lastPlace = current;
      this.placeListeners.tell(current);
    }
  }

  /** Brings a place into view in what scrolls sideways around it, such as a wide table. */
  private scrollAside({ spot, element }: Kept) {
    const { loaded, element: section } = this.chapters[spot.chapter]!;
    const target = element ?? (loaded && this.characterAt(loaded, spot.offset));
    if (!target || target === section) return;
    const inside = "startContainer" in target ? target.startContainer : target;
    for (let box = inside.parentElement; box && box !== section; box = box.parentElement) {
      const { left, right, height } = target.getBoundingClientRect();
      if (!height) return;
      const start = box.getBoundingClientRect().left + box.clientLeft;
      const end = start + box.clientWidth;
      // To the middle, so that there is room for what follows on either side, whichever way the text runs.
      if (left < start || right > end) box.scrollBy({ left: (left + right - start - end) / 2, behavior: "instant" });
    }
  }

  async goTo(target: Anchor | Point | number): Promise<void> {
    if (!this.library || this.destroyed) return;
    const turn = ++this.navTurn;
    this.syncRoom();
    if (typeof target === "number") {
      const pos = Number.isFinite(target) ? Math.min(Math.max(target, 0), 1) : 0;
      if (pos === 0) {
        const chapter = await this.loadFor(0);
        if (turn !== this.navTurn || this.destroyed) return;
        this.scrollTo({ ...this.startOf(chapter), y: this.room.top });
        return;
      }
      if (pos === 1) {
        const chapter = await this.loadFor(this.chapters.length - 1);
        if (turn !== this.navTurn || this.destroyed) return;
        this.scrollListeners.tell();
        const { scroller } = this;
        this.slack = 0;
        this.main.style.marginTop = "";
        if (this.isShown()) {
          scroller.scrollTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
          this.scrolledTo = scroller.scrollTop;
          this.remember();
          this.recover();
          if (!chapter.loaded) {
            await this.loadFor(chapter.index);
            if (turn !== this.navTurn || this.destroyed) return;
          }
        } else {
          const loaded = chapter.loaded && !chapter.loaded.failed ? chapter.loaded : null;
          const length = loaded?.source.content.text.length ?? this.library.knownText(chapter.index)?.length ?? 0;
          const y = this.room.top;
          this.kept = {
            spot: { chapter: chapter.index, offset: length },
            element: chapter.element,
            share: 1,
            within: 1,
            y,
            pageY: y,
          };
          this.restoreWhenShown();
        }
        this.scrolling = false;
        const current = this.computePlace();
        if (current) {
          this.lastPlace = current;
          this.placeListeners.tell(current);
        }
        return;
      }
      const targetPos = this.library.chapterFor(pos);
      if (!targetPos) return;
      const preTarget = await this.library.targetAt(pos);
      if (turn !== this.navTurn || this.destroyed) return;
      const chapter = await this.loadFor(targetPos.chapter);
      if (turn !== this.navTurn || this.destroyed) return;
      const loaded = chapter.loaded && !chapter.loaded.failed ? chapter.loaded : null;
      const found = preTarget ?? (loaded ? this.library.targetIn(targetPos.chapter, targetPos.share, loaded.source.content) : null);
      if (!found) {
        this.scrollTo({ ...this.startOf(chapter), y: this.targetY() });
        return;
      }
      if (found.element !== null && loaded) {
        const element = loaded.elements[found.element] ?? null;
        if (element) {
          this.scrollTo({ spot: found.spot, element, share: found.elementShare, within: found.share, y: this.room.top, pageY: 0 });
          return;
        }
      }
      if (loaded && loaded.words.length === 0) {
        this.scrollTo({ spot: found.spot, element: chapter.element, share: found.share, within: found.share, y: this.room.top, pageY: 0 });
        return;
      }
      this.scrollTo({ spot: found.spot, element: null, share: 0, within: 0, y: this.targetY(), pageY: 0 });
      return;
    }

    const point = typeof target === "string" ? target : target.start;
    const chapterTarget = chapterPoint(point);
    if (chapterTarget) {
      const index = this.library.chapterByStep(chapterTarget.step);
      if (index === undefined) throw new Error("this place isn't in the book");
      const chapter = await this.loadFor(index);
      if (turn !== this.navTurn || this.destroyed) return;
      if (this.library.isUnread(index)) throw new Error("this part of the book can't be read");
      if (chapterTarget.id) {
        const offset = chapter.loaded!.source.content.ids.get(chapterTarget.id);
        const element = chapter.loaded!.pictures.get(chapterTarget.id) ?? null;
        if (offset !== undefined) {
          this.scrollTo({ spot: { chapter: index, offset }, element, share: 0, within: 0, y: this.targetY(), pageY: 0 });
          return;
        }
      }
      this.scrollTo({ ...this.startOf(chapter), y: this.room.top });
      return;
    }

    const found = await this.library.target(point);
    if (turn !== this.navTurn || this.destroyed) return;
    if (!found) throw new Error("this place isn't in the book");
    const chapter = await this.loadFor(found.spot.chapter);
    if (turn !== this.navTurn || this.destroyed) return;
    if (found.element !== null) {
      const loaded = chapter.loaded && !chapter.loaded.failed ? chapter.loaded : null;
      const element = loaded?.elements[found.element] ?? null;
      if (loaded && element) {
        const visuals = visualElements(loaded.source.content);
        const vIdx = visuals.indexOf(found.element);
        const within = vIdx > 0
          ? vIdx / visuals.length
          : loaded.words.length > 0 && found.spot.offset >= loaded.source.content.text.length
            ? 0.5
            : 0;
        this.scrollTo({ spot: found.spot, element, share: 0, within, y: this.room.top, pageY: 0 });
        return;
      }
    }
    this.scrollTo({ spot: found.spot, element: null, share: 0, within: 0, y: this.targetY(), pageY: 0 });
  }

  async setAppearance(appearance: Appearance): Promise<void> {
    if (this.destroyed || !this.doc) {
      this.appearance = { ...appearance };
      return;
    }
    this.scrolled(); // if the browser hasn't told of it yet, record it against the previous measure
    this.appearance = { ...appearance };
    this.syncRoom();
    this.applyAppearance();
    this.changed();
  }

  place(): Place | null {
    if (!this.opened || this.destroyed || !this.library || !this.chapters.length) return null;
    const computed = this.computePlace();
    if (computed) this.lastPlace = computed;
    return this.lastPlace;
  }

  /** A CFI for the end of a chapter, pointing to its last visual element when there is no trailing text. */
  private endCfi(index: number, loaded: Loaded | null): Point {
    const section = this.library!.sections[index]!;
    if (!loaded) return chapterCfi(section.cfi);
    const { content } = loaded.source;
    const visuals = visualElements(content);
    if (!loaded.words.length) {
      return visuals.length > 0
        ? elementCfi(section.cfi, content.elements[visuals.at(-1)!]!)
        : chapterCfi(section.cfi);
    }
    if (visuals.length > 0) {
      const lastEl = content.elements[visuals.at(-1)!]!;
      if (offsetOf(content.nodes, content, lastEl, 0) >= content.text.length) {
        return elementCfi(section.cfi, lastEl);
      }
    }
    return toCfi(section.cfi, content, content.text.length, content.text.length > 0);
  }

  private computePlace(): Place | null {
    if (!this.library || !this.chapters.length || this.destroyed) return null;
    if (this.isShown()) {
      const edge = this.edge;
      const foundIndex = this.chapters.findIndex(({ element }) => element.getBoundingClientRect().bottom > edge);
      if (this.isAtEmptyEnd() || foundIndex < 0) {
        const index = this.chapters.length - 1;
        const chapter = this.chapters[index]!;
        const loaded = chapter.loaded && !chapter.loaded.failed ? chapter.loaded : null;
        const length = loaded?.source.content.text.length ?? this.library.knownText(index)?.length ?? 0;
        const spot: Spot = { chapter: index, offset: length };
        const at = this.endCfi(index, loaded);
        const heading = this.library.heading(spot, loaded?.source.content.ids);
        return { at, pos: 1, chapter: heading, page: null };
      }
      const first = foundIndex;
      let chosen: { spot: Spot; chapter: Chapter; element?: Element; sourceElement?: Element } | null = null;
      for (const chapter of this.chapters.slice(first)) {
        if (chapter.element.getBoundingClientRect().top > this.win.innerHeight) break;
        const found = this.textPlace(chapter);
        if (found) {
          chosen = { spot: found.spot, chapter };
          break;
        }
      }
      let isTrailingEnd = false;
      if (!chosen) {
        const chapter = this.chapters[first]!;
        const loaded = chapter.loaded && !chapter.loaded.failed ? chapter.loaded : null;
        isTrailingEnd = first === this.chapters.length - 1 && !!loaded && this.isScrolledToEnd(chapter);
        if (isTrailingEnd) {
          chosen = { spot: { chapter: first, offset: loaded!.source.content.text.length }, chapter };
        } else {
          const elem = this.elementPlace(chapter, edge);
          chosen = elem
            ? { spot: { chapter: first, offset: elem.offset }, chapter, element: elem.element, sourceElement: elem.sourceElement }
            : { spot: { chapter: first, offset: 0 }, chapter };
        }
      }
      const { spot, chapter, element, sourceElement } = chosen;
      const loaded = chapter.loaded && !chapter.loaded.failed ? chapter.loaded : null;
      const length = loaded?.source.content.text.length ?? 0;
      const atEnd = !sourceElement && spot.offset > 0 && spot.offset >= length;
      const at = sourceElement
        ? elementCfi(this.library.sections[spot.chapter]!.cfi, sourceElement)
        : isTrailingEnd
          ? this.endCfi(spot.chapter, loaded)
          : loaded?.source.content.nodes.length
            ? toCfi(this.library.sections[spot.chapter]!.cfi, loaded.source.content, spot.offset, atEnd)
            : chapterCfi(this.library.sections[spot.chapter]!.cfi);
      let pos: number;
      if (isTrailingEnd && spot.chapter === this.chapters.length - 1) {
        pos = 1;
      } else if (sourceElement && (!loaded?.words.length || spot.offset >= length)) {
        const sectionRect = chapter.element.getBoundingClientRect();
        const rect = sectionRect.height > 0 ? sectionRect : element!.getBoundingClientRect();
        const share = rect.height > 0 && rect.top < this.room.top
          ? Math.min(0.99, Math.max(0, (edge - rect.top) / rect.height))
          : 0;
        pos = this.library.posAtShare(spot.chapter, share);
      } else {
        pos = this.library.pos(spot);
      }
      const heading = this.library.heading(spot, loaded?.source.content.ids);
      return { at, pos, chapter: heading, page: null };
    }
    const { spot } = this.kept;
    const section = this.library.sections[spot.chapter];
    if (!section) return this.lastPlace;
    const loaded = this.chapters[spot.chapter]?.loaded;
    const validLoaded = loaded && !loaded.failed ? loaded : null;
    const length = validLoaded?.source.content.text.length ?? this.library.knownText(spot.chapter)?.length ?? 0;
    const elemIndex = validLoaded && this.kept.element && this.kept.element !== this.chapters[spot.chapter]?.element
      ? validLoaded.elementIndex.get(this.kept.element)
      : undefined;
    const sourceElement = elemIndex !== undefined ? validLoaded!.source.content.elements[elemIndex] : undefined;
    const atChapterStart = this.kept.element === this.chapters[spot.chapter]?.element && spot.offset === 0 && this.kept.share === 0;
    const atBookEnd = this.kept.element === this.chapters[spot.chapter]?.element && this.kept.share >= 1 && spot.chapter === this.chapters.length - 1 && (!validLoaded?.words.length || spot.offset >= length);
    const atEnd = !sourceElement && spot.offset > 0 && spot.offset >= length;
    const at = sourceElement
      ? elementCfi(section.cfi, sourceElement)
      : atBookEnd
        ? this.endCfi(spot.chapter, validLoaded)
        : atChapterStart
          ? chapterCfi(section.cfi)
          : validLoaded?.source.content.nodes.length
            ? toCfi(section.cfi, validLoaded.source.content, spot.offset, atEnd)
            : chapterCfi(section.cfi);
    let pos: number;
    if (atBookEnd && (!length || !validLoaded?.words.length)) {
      pos = 1;
    } else if (sourceElement && (!validLoaded?.words.length || spot.offset >= length)) {
      pos = this.library.posAtShare(spot.chapter, Math.min(0.99, Math.max(0, this.kept.within)));
    } else {
      pos = this.library.pos(spot);
    }
    return {
      at,
      pos,
      chapter: this.library.heading(spot, validLoaded?.source.content.ids),
      page: null,
    };
  }

  onScroll(listener: () => void): () => void {
    return this.scrollListeners.add(listener);
  }

  async chapterMarks() {
    return this.library?.chapterMarks() ?? [];
  }

  onPlace(listener: (place: Place) => void): () => void {
    return this.placeListeners.add(listener);
  }

  onTap(listener: (tap: Tap) => void): () => void {
    return this.tapListeners.add(listener);
  }

  onJump(listener: (from: Place) => void): () => void {
    return this.jumpListeners.add(listener);
  }

  async *search(query: string, signal: AbortSignal): AsyncGenerator<SearchHit> {
    if (!this.library || this.destroyed) return;
    yield* this.library.search(query, signal);
  }

  mark(at: Anchor | null): void {
    const turn = ++this.markTurn;
    if (!at) {
      this.markedSpan = null;
      this.drawAllMarks();
      return;
    }
    const library = this.library;
    if (!library || this.destroyed) return;
    void (async () => {
      try {
        const start = await library.spot(at.start);
        const end = start && await library.spot(at.end, true);
        if (turn !== this.markTurn || this.destroyed) return;
        this.markedSpan = start && end && this.spotOrder(start, end) < 0 ? { start, end } : null;
        this.drawAllMarks();
      } catch {
        if (turn !== this.markTurn || this.destroyed) return;
        this.markedSpan = null;
        this.drawAllMarks();
      }
    })();
  }

  adjust(id: string, listener: (capture: Capture) => void): { stop(): void } {
    const entry = this.shown.find(({ highlight }) => highlight.id === id);
    if (!entry) throw new Error("this highlight isn't placed");
    this.stopAdjust();
    const adjusting: Adjusting = {
      id,
      span: { start: { ...entry.span.start }, end: { ...entry.span.end } },
      listener,
      overlay: this.doc.createElement("div"),
      startHandle: this.doc.createElement("div"),
      endHandle: this.doc.createElement("div"),
      cleanup: () => {},
    };
    this.adjusting = adjusting;
    this.mountHandles(adjusting);
    return {
      stop: () => {
        if (this.adjusting === adjusting) this.stopAdjust();
      },
    };
  }

  private adjustingTouches(index: number): boolean {
    if (!this.adjusting) return false;
    const { start, end } = this.adjusting.span;
    return index >= start.chapter && index <= end.chapter;
  }

  private stopAdjust() {
    const current = this.adjusting;
    if (!current) return;
    this.adjusting = null;
    current.cleanup();
    current.overlay.remove();
    if (!this.destroyed && this.doc) this.drawAll();
  }

  private mountHandles(adjusting: Adjusting) {
    if (!this.doc || !this.main) return;
    adjusting.cleanup();
    const overlay = this.doc.createElement("div");
    overlay.className = "ver-handles";
    const makeHandle = (which: "start" | "end") => {
      const handle = this.doc.createElement("div");
      handle.className = "ver-handle";
      handle.dataset.handle = which;
      handle.dataset.side = which === "start" ? "left" : "right";
      handle.setAttribute("role", "slider");
      handle.setAttribute("aria-label", which === "start" ? "Start of highlight" : "End of highlight");
      const pin = this.doc.createElement("div");
      pin.className = "ver-handle-pin";
      handle.append(pin);
      overlay.append(handle);
      return handle;
    };
    const startHandle = makeHandle("start");
    const endHandle = makeHandle("end");
    adjusting.overlay = overlay;
    adjusting.startHandle = startHandle;
    adjusting.endHandle = endHandle;
    this.main.append(overlay);

    const disposers: (() => void)[] = [];
    const bindDrag = (handle: HTMLElement, which: "start" | "end") => {
      let activePointer: number | null = null;
      let activeTouch = false;
      let fixed: Spot = which === "start" ? { ...adjusting.span.end } : { ...adjusting.span.start };
      let beforeDrag: Span = { start: { ...adjusting.span.start }, end: { ...adjusting.span.end } };
      let moveCleanup: (() => void) | null = null;
      /** How far the finger is from the end that it moves, which then doesn't jump to the finger. */
      let grip = { x: 0, y: 0 };
      const grab = ({ clientX, clientY }: { clientX: number; clientY: number }) => {
        const pin = handle.firstElementChild!.getBoundingClientRect();
        grip = { x: clientX - (pin.left + pin.right) / 2, y: clientY - (pin.top + pin.bottom) / 2 };
      };

      const restore = () => {
        adjusting.span = { start: { ...beforeDrag.start }, end: { ...beforeDrag.end } };
        this.drawAll();
      };

      const finish = (emit: boolean) => {
        moveCleanup?.();
        moveCleanup = null;
        activePointer = null;
        activeTouch = false;
        this.touching = false;
        this.settleSoon();
        if (this.adjusting !== adjusting || this.destroyed) return;
        if (!emit) {
          restore();
          return;
        }
        const capture = this.captureSpan(adjusting.span);
        if (capture) adjusting.listener(capture);
        else restore();
      };

      const updateAt = (clientX: number, clientY: number) => {
        if (this.adjusting !== adjusting || this.destroyed) return;
        const candidate = this.spotAtPoint(clientX - grip.x, clientY - grip.y, which === "end");
        if (!candidate) return;
        const next = this.trimSpan(
          this.spotOrder(fixed, candidate) <= 0 ? { start: fixed, end: candidate } : { start: candidate, end: fixed },
        );
        if (!next) return;
        adjusting.span = next;
        this.drawAll();
      };

      const onPointerDown = (event: PointerEvent) => {
        if (event.button !== 0 || activeTouch) return;
        event.preventDefault();
        event.stopPropagation();
        activePointer = event.pointerId;
        grab(event);
        this.touching = true;
        beforeDrag = { start: { ...adjusting.span.start }, end: { ...adjusting.span.end } };
        fixed = which === "start" ? { ...adjusting.span.end } : { ...adjusting.span.start };
        const onMove = (e: PointerEvent) => {
          if (e.pointerId !== activePointer) return;
          e.preventDefault();
          updateAt(e.clientX, e.clientY);
        };
        const onUp = (e: PointerEvent) => {
          if (e.pointerId !== activePointer) return;
          e.preventDefault();
          finish(true);
        };
        const onCancel = (e: PointerEvent) => {
          if (e.pointerId !== activePointer) return;
          finish(false);
        };
        this.win.addEventListener("pointermove", onMove, { passive: false });
        this.win.addEventListener("pointerup", onUp);
        this.win.addEventListener("pointercancel", onCancel);
        moveCleanup = () => {
          this.win.removeEventListener("pointermove", onMove);
          this.win.removeEventListener("pointerup", onUp);
          this.win.removeEventListener("pointercancel", onCancel);
        };
      };

      const onTouchStart = (event: TouchEvent) => {
        if (activePointer !== null || !event.touches.length) return;
        event.preventDefault();
        event.stopPropagation();
        activeTouch = true;
        grab(event.touches[0]!);
        this.touching = true;
        beforeDrag = { start: { ...adjusting.span.start }, end: { ...adjusting.span.end } };
        fixed = which === "start" ? { ...adjusting.span.end } : { ...adjusting.span.start };
        const onMove = (e: TouchEvent) => {
          const touch = e.touches[0];
          if (!touch) return;
          e.preventDefault();
          updateAt(touch.clientX, touch.clientY);
        };
        const onEnd = (e: TouchEvent) => {
          e.preventDefault();
          finish(true);
        };
        const onCancel = () => finish(false);
        this.win.addEventListener("touchmove", onMove, { passive: false });
        this.win.addEventListener("touchend", onEnd);
        this.win.addEventListener("touchcancel", onCancel);
        moveCleanup = () => {
          this.win.removeEventListener("touchmove", onMove);
          this.win.removeEventListener("touchend", onEnd);
          this.win.removeEventListener("touchcancel", onCancel);
        };
      };

      handle.addEventListener("pointerdown", onPointerDown);
      handle.addEventListener("touchstart", onTouchStart, { passive: false });
      disposers.push(() => {
        if (activePointer !== null || activeTouch) finish(false);
        else moveCleanup?.();
        handle.removeEventListener("pointerdown", onPointerDown);
        handle.removeEventListener("touchstart", onTouchStart);
      });
    };

    bindDrag(startHandle, "start");
    bindDrag(endHandle, "end");
    adjusting.cleanup = () => { for (const dispose of disposers.splice(0)) dispose(); };
    this.positionHandles();
  }

  private endpointEdge(
    loaded: Loaded,
    from: number,
    to: number,
    which: "start" | "end",
    box: { left: number; right: number; top: number; bottom: number },
  ): { x: number; side: "left" | "right" } {
    const { nodes, source: { content: { starts } } } = loaded;
    const range = this.doc.createRange();
    let foundNode: Text | null = null;
    let foundAt = 0;
    let foundLen = 1;
    let foundRect: DOMRect | null = null;

    if (nodes.length && from < to) {
      if (which === "start") {
        for (let i = pieceAt(starts, from); i < nodes.length && starts[i]! < to; i++) {
          const node = nodes[i]!;
          const limit = Math.min(node.length, to - starts[i]!);
          for (let at = Math.max(0, from - starts[i]!); at < limit;) {
            const code = node.data.charCodeAt(at);
            const len = code >= 0xd800 && code <= 0xdbff && at + 1 < limit ? 2 : 1;
            range.setStart(node, at);
            range.setEnd(node, at + len);
            const rect = range.getBoundingClientRect();
            if (rect.height > 0) {
              foundNode = node;
              foundAt = at;
              foundLen = len;
              foundRect = rect;
              break;
            }
            at += len;
          }
          if (foundRect) break;
        }
      } else {
        for (let i = pieceAt(starts, Math.max(0, to - 1)); i >= 0 && starts[i]! + nodes[i]!.length > from; i--) {
          const node = nodes[i]!;
          const minAt = Math.max(0, from - starts[i]!);
          for (let at = Math.min(node.length, to - starts[i]!); at > minAt;) {
            const prevCode = node.data.charCodeAt(at - 1);
            const len = prevCode >= 0xdc00 && prevCode <= 0xdfff && at - 2 >= minAt ? 2 : 1;
            const startAt = at - len;
            range.setStart(node, startAt);
            range.setEnd(node, at);
            const rect = range.getBoundingClientRect();
            if (rect.height > 0) {
              foundNode = node;
              foundAt = startAt;
              foundLen = len;
              foundRect = rect;
              break;
            }
            at = startAt;
          }
          if (foundRect) break;
        }
      }
    }

    let rtl: boolean | null = null;
    if (foundNode && foundRect) {
      const stepDirection = (dir: 1 | -1): boolean | null => {
        let cursor = dir > 0 ? foundAt + foundLen : foundAt;
        for (let steps = 0; steps < 8; steps++) {
          let nextStart: number;
          let nextEnd: number;
          if (dir > 0) {
            if (cursor >= foundNode!.length) return null;
            const code = foundNode!.data.charCodeAt(cursor);
            const len = code >= 0xd800 && code <= 0xdbff && cursor + 1 < foundNode!.length ? 2 : 1;
            nextStart = cursor;
            nextEnd = cursor + len;
            cursor = nextEnd;
          } else {
            if (cursor <= 0) return null;
            const prevCode = foundNode!.data.charCodeAt(cursor - 1);
            const len = prevCode >= 0xdc00 && prevCode <= 0xdfff && cursor >= 2 ? 2 : 1;
            nextStart = cursor - len;
            nextEnd = cursor;
            cursor = nextStart;
          }
          range.setStart(foundNode!, nextStart);
          range.setEnd(foundNode!, nextEnd);
          const rect = range.getBoundingClientRect();
          if (rect.height <= 0) continue;
          if (Math.abs(rect.top - foundRect!.top) >= foundRect!.height / 2) return null;
          if (Math.abs(rect.left - foundRect!.left) > 0.5) {
            return dir > 0 ? rect.left < foundRect!.left : foundRect!.left < rect.left;
          }
        }
        return null;
      };
      rtl = which === "start" ? stepDirection(1) ?? stepDirection(-1) : stepDirection(-1) ?? stepDirection(1);
      if (rtl === null) {
        const ch = foundNode.data.slice(foundAt, foundAt + foundLen);
        if (/[\u0590-\u08ff\ufb1d-\ufdff\ufe70-\ufefc]/.test(ch)) rtl = true;
        else if (/[A-Za-z\u00c0-\u024f\u0370-\u052f]/.test(ch)) rtl = false;
        else rtl = foundNode.parentElement ? this.win.getComputedStyle(foundNode.parentElement).direction === "rtl" : false;
      }
    } else {
      const parent = nodes.length ? nodes[pieceAt(starts, which === "start" ? from : Math.max(0, to - 1))]?.parentElement : null;
      rtl = parent ? this.win.getComputedStyle(parent).direction === "rtl" : false;
    }

    const side: "left" | "right" = which === "start" ? (rtl ? "right" : "left") : (rtl ? "left" : "right");
    const fitsBox = foundRect
      && foundRect.bottom > box.top
      && foundRect.top < box.bottom
      && foundRect.left >= box.left - 1
      && foundRect.right <= box.right + 1;
    const x = fitsBox ? (side === "left" ? foundRect!.left : foundRect!.right) : (side === "left" ? box.left : box.right);
    return { x, side };
  }

  private positionHandles() {
    const adjusting = this.adjusting;
    if (!adjusting || !this.doc || !this.isShown()) return;
    const { start, end } = adjusting.span;
    const mainRect = this.main.getBoundingClientRect();
    const firstChapter = this.chapters[start.chapter];
    const lastChapter = this.chapters[end.chapter];

    const place = (
      handle: HTMLElement,
      box: { left: number; right: number; top: number; bottom: number } | undefined,
      edge: { x: number; side: "left" | "right" } | null,
    ) => {
      if (!box || !edge) {
        handle.style.display = "none";
        return;
      }
      handle.style.display = "flex";
      handle.dataset.side = edge.side;
      const rawLeft = edge.side === "left" ? edge.x - 34 : edge.x - 10;
      const clampedLeft = Math.max(0, Math.min(this.win.innerWidth - 44, rawLeft));
      handle.style.left = `${clampedLeft - mainRect.left}px`;
      handle.style.top = `${(box.top + box.bottom) / 2 - 22 - mainRect.top}px`;
    };

    const startFrom = start.offset;
    const startTo = start.chapter === end.chapter ? end.offset : (firstChapter?.loaded?.source.content.text.length ?? 0);
    const startBoxes = firstChapter?.loaded && !firstChapter.loaded.failed
      ? visibleRects(
        firstChapter.loaded.nodes,
        firstChapter.loaded.source.content,
        startFrom,
        startTo,
        clipsIn(firstChapter.element),
      )
      : [];
    const endFrom = start.chapter === end.chapter ? start.offset : 0;
    const endTo = end.offset;
    const endBoxes = lastChapter?.loaded && !lastChapter.loaded.failed
      ? visibleRects(
        lastChapter.loaded.nodes,
        lastChapter.loaded.source.content,
        endFrom,
        endTo,
        clipsIn(lastChapter.element),
      )
      : [];

    const startBox = startBoxes[0];
    const endBox = endBoxes.at(-1);
    const startEdge = startBox && firstChapter?.loaded && !firstChapter.loaded.failed
      ? this.endpointEdge(firstChapter.loaded, startFrom, startTo, "start", startBox)
      : null;
    const endEdge = endBox && lastChapter?.loaded && !lastChapter.loaded.failed
      ? this.endpointEdge(lastChapter.loaded, endFrom, endTo, "end", endBox)
      : null;

    place(adjusting.startHandle, startBox, startEdge);
    place(adjusting.endHandle, endBox, endEdge);
  }

  private spotOrder(a: Spot, b: Spot): number {
    return a.chapter !== b.chapter ? a.chapter - b.chapter : a.offset - b.offset;
  }

  private spotAtPoint(clientX: number, clientY: number, atEnd: boolean): Spot | null {
    const overlay = this.adjusting?.overlay;
    if (overlay) overlay.style.visibility = "hidden";
    let rangeNode: Node | null = null;
    let rangeOffset = 0;
    try {
      const doc = this.doc as Document & {
        caretRangeFromPoint?(x: number, y: number): Range | null;
        caretPositionFromPoint?(x: number, y: number): { offsetNode: Node; offset: number } | null;
      };
      if (typeof doc.caretRangeFromPoint === "function") {
        const range = doc.caretRangeFromPoint(clientX, clientY);
        if (range) {
          rangeNode = range.startContainer;
          rangeOffset = range.startOffset;
        }
      } else if (typeof doc.caretPositionFromPoint === "function") {
        const pos = doc.caretPositionFromPoint(clientX, clientY);
        if (pos) {
          rangeNode = pos.offsetNode;
          rangeOffset = pos.offset;
        }
      }
    } finally {
      if (overlay) overlay.style.visibility = "";
    }
    if (rangeNode) {
      const chapter = this.chapters.find(({ element, loaded }) => loaded && !loaded.failed && element.contains(rangeNode));
      if (chapter?.loaded) {
        const offset = offsetOf(chapter.loaded.nodes, chapter.loaded.source.content, rangeNode, rangeOffset, atEnd);
        return { chapter: chapter.index, offset };
      }
    }
    // Fallback: pick nearest loaded character rect by distance.
    let best: Spot | null = null;
    let bestDist = Infinity;
    const probe = this.doc.createRange();
    for (const chapter of this.chapters) {
      const loaded = chapter.loaded;
      if (!loaded || loaded.failed) continue;
      const rect = chapter.element.getBoundingClientRect();
      if (rect.bottom < clientY - 80 || rect.top > clientY + 80) continue;
      for (let i = 0; i < loaded.nodes.length; i++) {
        const node = loaded.nodes[i]!;
        if (!node.length) continue;
        probe.selectNodeContents(node);
        const nb = probe.getBoundingClientRect();
        if (!nb.height || nb.bottom < clientY - 40 || nb.top > clientY + 40) continue;
        for (let k = 0; k < node.length; k++) {
          probe.setStart(node, k);
          probe.setEnd(node, k + 1);
          const cb = probe.getBoundingClientRect();
          if (!cb.height) continue;
          const dy = clientY < cb.top ? cb.top - clientY : clientY > cb.bottom ? clientY - cb.bottom : 0;
          const dx = clientX < cb.left ? cb.left - clientX : clientX > cb.right ? clientX - cb.right : 0;
          const dist = dy * 4 + dx;
          if (dist < bestDist) {
            bestDist = dist;
            best = { chapter: chapter.index, offset: loaded.source.content.starts[i]! + k + (atEnd ? 1 : 0) };
          }
        }
      }
    }
    return best;
  }

  private clicked(event: MouseEvent) {
    if (event.button !== 0 || event.defaultPrevented) return;
    const target = event.target as Element | null;
    if (target?.closest?.(".ver-handles")) return;
    if (this.downAt && Math.hypot(event.clientX - this.downAt.x, event.clientY - this.downAt.y) > 8) return;
    if (this.downAt?.hadSelection || this.selection()) return;
    const link = target?.closest?.("[data-href]");
    if (link) {
      const chapter = this.chapters.find(({ element }) => element.contains(link));
      const resolved = chapter && resolvePath(link.getAttribute("data-href")!, this.library!.sections[chapter.index]!.id);
      if (!resolved) return;
      const index = this.library!.chapterAt(resolved.path);
      if (index < 0) return;
      const from = this.place();
      // A chapter that can't be read is still gone to: its message says so.
      this.showId(index, resolved.hash).catch((error: unknown) => {
        if (!this.destroyed) logError("a link in the book can't be followed", error);
      });
      if (from) this.jumpListeners.tell(from);
      return;
    }

    if (!this.frame || !this.library) return;
    const { clientX, clientY } = event;
    const hitIds = new Set<string>();
    for (const box of this.doc.querySelectorAll<HTMLElement>("[data-highlight]")) {
      const rect = box.getBoundingClientRect();
      if (clientX >= rect.left && clientX <= rect.right && clientY >= rect.top && clientY <= rect.bottom) {
        const id = box.dataset.highlight!;
        hitIds.add(id);
      }
    }
    let chosenId: string | null = null;
    let shortest = Infinity;
    let shortestQuote = Infinity;
    for (const { highlight, span } of this.shown) {
      if (!hitIds.has(highlight.id)) continue;
      const length = this.library.spanLength(span);
      if (length < shortest || (length === shortest && highlight.quote.length < shortestQuote)) {
        shortest = length;
        shortestQuote = highlight.quote.length;
        chosenId = highlight.id;
      }
    }
    const frameRect = this.frame.getBoundingClientRect();
    const containerRect = this.container.getBoundingClientRect();
    const offsetX = frameRect.left - containerRect.left;
    const offsetY = frameRect.top - containerRect.top;
    let box: { top: number; bottom: number } | null = null;
    if (chosenId) {
      let top = Infinity;
      let bottom = -Infinity;
      for (const el of this.doc.querySelectorAll<HTMLElement>("[data-highlight]")) {
        if (el.dataset.highlight !== chosenId) continue;
        const rect = el.getBoundingClientRect();
        top = Math.min(top, rect.top + offsetY);
        bottom = Math.max(bottom, rect.bottom + offsetY);
      }
      if (Number.isFinite(top) && Number.isFinite(bottom)) {
        box = { top, bottom };
      }
    }
    this.tapListeners.tell({
      highlight: chosenId,
      x: clientX + offsetX,
      y: clientY + offsetY,
      box,
    });
  }

  // Selection

  /** The range that is selected. Null if there is only a cursor. */
  private selection(): Range | null {
    const selection = this.doc?.getSelection();
    if (!selection?.rangeCount || selection.isCollapsed) return null;
    return selection.getRangeAt(0);
  }

  private seesSelection(): boolean {
    const box = this.selection()?.getBoundingClientRect();
    return !!box?.height && box.bottom > 0 && box.top < this.win.innerHeight;
  }

  /** Turning a phone can push the text that is being selected off the screen, below what comes first on it. */
  private keepSelection() {
    if (!this.selectionSeen || this.seesSelection()) return;
    const box = this.selection()?.getClientRects()[0];
    if (!box) return;
    this.scrollBy(box.top - this.targetY());
    this.remember();
  }

  private trimSpan({ start, end }: Span): Span | null {
    if (!this.library) return null;
    if (this.spotOrder(start, end) >= 0) return null;
    let chapter = start.chapter;
    let from = start.offset;
    let endChapter = end.chapter;
    let to = end.offset;
    const textOf = (index: number) => this.library!.knownText(index);
    for (let i = chapter; i <= endChapter; i++) {
      if (textOf(i) === undefined) return null;
    }
    for (;;) {
      const text = textOf(chapter)!.slice(from, chapter === endChapter ? Math.max(from, to) : undefined);
      const skipped = text.search(/\S/);
      if (skipped >= 0) {
        from += skipped;
        break;
      }
      if (chapter >= endChapter) return null;
      chapter++;
      from = 0;
    }
    for (;;) {
      const startAt = chapter === endChapter ? from : 0;
      const text = textOf(endChapter)!.slice(startAt, to).trimEnd();
      if (text) {
        to = startAt + text.length;
        break;
      }
      endChapter--;
      to = textOf(endChapter)!.length;
    }
    return { start: { chapter, offset: from }, end: { chapter: endChapter, offset: to } };
  }

  private selectedSpan(): Span | null {
    const range = this.selection();
    if (!range || !this.library) return null;
    const touched = this.chapters.filter(({ element }) => range.intersectsNode(element));
    // The message in the place of a chapter isn't text. At an end it is only where the selection stopped.
    while (touched[0]?.loaded?.failed) touched.shift();
    while (touched.at(-1)?.loaded?.failed) touched.pop();
    const first = touched[0];
    const last = touched.at(-1);
    // "Select all" can reach chapters that aren't in the page. A part of what was meant would be wrong.
    if (!first || !last || touched.some(({ loaded }) => !loaded || loaded.failed)) return null;
    const start = offsetOf(first.loaded!.nodes, first.loaded!.source.content, range.startContainer, range.startOffset);
    const end = offsetOf(last.loaded!.nodes, last.loaded!.source.content, range.endContainer, range.endOffset, true);
    return this.trimSpan({ start: { chapter: first.index, offset: start }, end: { chapter: last.index, offset: end } });
  }

  /** What is selected, with line breaks preserved across blocks, headings, list items, and <br>, plus surrounding context. */
  private quoted({ start, end }: Span) {
    const far = 400;
    const lengthOf = (chapter: number) => this.library!.knownText(chapter)?.length ?? 0;
    const text = (chapter: number, from: number, to = lengthOf(chapter)) => {
      const loaded = this.chapters[chapter]?.loaded;
      if (loaded && !loaded.failed) return shownText(loaded.nodes, loaded.source.content, Math.max(0, from), to);
      return this.library!.knownText(chapter)?.slice(Math.max(0, from), to) ?? ""; // it can be around, but far away
    };
    const linesOf = (chapter: number, from: number, to = lengthOf(chapter)) => {
      const loaded = this.chapters[chapter]?.loaded;
      if (loaded && !loaded.failed) return shownLines(loaded.nodes, loaded.source.content, Math.max(0, from), to);
      return text(chapter, from, to).split(/\r?\n|\r/).map(line => line.replace(/\s+/g, " ").trim()).filter(Boolean);
    };
    const quoteLines: string[] = [];
    for (let i = start.chapter; i <= end.chapter; i++) {
      quoteLines.push(...linesOf(i, i === start.chapter ? start.offset : 0, i === end.chapter ? end.offset : undefined));
    }
    const quote = quoteLines.join("\n");
    const beforeRaw = text(start.chapter - 1, lengthOf(start.chapter - 1) - far) + "\n" + text(start.chapter, start.offset - far, start.offset);
    const afterRaw = text(end.chapter, end.offset, end.offset + far) + "\n" + text(end.chapter + 1, 0, far);
    const context = describeQuote(beforeRaw + "X" + afterRaw, beforeRaw.length, beforeRaw.length + 1);
    return { quote, before: context.before, after: context.after };
  }

  private captureSpan(span: Span): Capture | null {
    const library = this.library;
    if (!library) return null;
    const first = this.chapters[span.start.chapter]?.loaded?.source;
    const last = this.chapters[span.end.chapter]?.loaded?.source;
    if (!first || !last) return null;
    const quoted = this.quoted(span);
    if (!quoted.quote) return null;
    return {
      ...quoted,
      chapter: library.heading(span.start, first.content.ids),
      pos: library.pos(span.start),
      at: library.anchorIn(span, first, last),
    };
  }

  capture(): Capture | null {
    if (this.destroyed) return null;
    const span = this.selectedSpan();
    return span ? this.captureSpan(span) : null;
  }

  clearSelection() {
    if (this.destroyed) return;
    this.doc?.getSelection()?.removeAllRanges();
    if (this.slack) this.settleSoon();
  }

  onSelection(listener: (capture: Capture | null) => void): () => void {
    return this.selectionListeners.add(listener);
  }

  private selectionChanged() {
    if (this.kept.retryImage && this.selection()) this.kept.retryImage = false;
    clearTimeout(this.settling);
    this.settling = setTimeout(() => {
      this.selectionSeen = this.seesSelection();
      this.tell(this.capture());
      if (!this.selected) this.settleSoon();
    }, 100);
  }

  private tell(capture: Capture | null) {
    this.selected = !!capture;
    this.selectionListeners.tell(capture);
  }

  // Highlights

  private activeHighlight: string | null = null;

  setActiveHighlight(id: string | null) {
    this.activeHighlight = id;
    for (const chapter of this.chapters) chapter.loaded?.layer.outline(id);
  }

  async setHighlights(highlights: readonly Highlight[]): Promise<Placement[]> {
    const turn = ++this.newest;
    const placed = await this.library?.place(highlights) ?? [];
    if (turn === this.newest && !this.destroyed) {
      this.shown = placed.flatMap(({ span }, i) => (span ? [{ highlight: highlights[i]!, span }] : []));
      if (this.adjusting) {
        const updated = this.shown.find(({ highlight }) => highlight.id === this.adjusting!.id);
        if (!updated) this.stopAdjust();
      }
      this.recover();
      this.drawAll();
    }
    return placed.map(({ placement }) => placement);
  }

  private drawAll() {
    for (const chapter of this.chapters) this.draw(chapter);
    this.positionHandles();
  }

  private drawAllMarks() {
    for (const chapter of this.chapters) this.drawMark(chapter);
  }

  private redraw(inside: EventTarget | null) {
    const chapter = this.chapters.find(({ element }) => element.contains(inside as Node | null));
    if (chapter) {
      this.draw(chapter);
      this.positionHandles();
    }
  }

  private draw(chapter: Chapter) {
    const { loaded, index } = chapter;
    if (!loaded || !this.isShown()) return;
    const { layer, nodes, source: { content } } = loaded;
    // All is measured before anything is drawn: the other way around the page is laid out again for each.
    const clipOf = clipsIn(chapter.element);
    const drawings = this.shown.flatMap(({ highlight: { id, color }, span }) => {
      const { start, end } = this.adjusting?.id === id ? this.adjusting.span : span;
      if (start.chapter > index || end.chapter < index) return [];
      const from = start.chapter === index ? start.offset : 0;
      const to = end.chapter === index ? end.offset : content.text.length;
      return [{ id, color, boxes: visibleRects(nodes, content, from, to, clipOf) }];
    });
    layer.clear();
    for (const { id, color, boxes } of drawings) layer.draw(id, color, boxes);
    layer.outline(this.activeHighlight);
    this.drawMark(chapter, clipOf);
    loaded.drawn = this.sizeOf(chapter);
  }

  private drawMark(chapter: Chapter, clipOf?: ReturnType<typeof clipsIn>) {
    const { loaded, index } = chapter;
    if (!loaded || !this.isShown()) return;
    const { markLayer, nodes, source: { content } } = loaded;
    markLayer.replaceChildren();
    const span = this.markedSpan;
    if (!span || span.start.chapter > index || span.end.chapter < index) return;
    const from = span.start.chapter === index ? span.start.offset : 0;
    const to = span.end.chapter === index ? span.end.offset : content.text.length;
    const boxes = visibleRects(nodes, content, from, to, clipOf ?? clipsIn(chapter.element));
    if (!boxes.length) return;
    const origin = markLayer.getBoundingClientRect();
    for (const { left, top, right, bottom } of boxes) {
      const box = this.doc.createElement("div");
      box.className = "ver-mark";
      Object.assign(box.style, {
        left: `${left - origin.left}px`,
        top: `${top - origin.top}px`,
        width: `${right - left}px`,
        height: `${bottom - top}px`,
      });
      markLayer.append(box);
    }
  }

  /** What the places of a chapter's text depend on. The book can have rules for the height of the screen, too. */
  private sizeOf({ element }: Chapter): string {
    const { width, height } = element.getBoundingClientRect();
    return `${width} ${height} ${this.win.innerHeight}`;
  }
}
