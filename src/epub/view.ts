// The whole book as one scroll, in a frame of its own. Chapters are in the page only while they are near.
import { describeQuote } from "../anchor";
import type { Anchor, Appearance, BookView, Capture, Highlight, OpenedBook, Place, Placement, Point, SearchHit } from "../contract";
import { notBuilt } from "../shared";
import { createHighlightLayer, logError, noteTouch, type HighlightLayer } from "../ui";
import { openArchive, resolvePath } from "./archive";
import { copyContent, offsetOf, pieceAt, shownText } from "./content";
import { Library, type Source, type Span, type Spot } from "./library";
import { lookOf, PAGE } from "./page";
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
  layer: HighlightLayer;
  urls: string[];
  /** The size at which the highlights were drawn. */
  drawn: string;
  /** It couldn't be read or shown, and a message is in its place. */
  failed: boolean;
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
}

const SETTLED = 150;
/** What ends above this line, near the top of the screen, has been read. */
const EDGE = 8;
const CLOSED = "the book was closed";
const EMPTY: Source["content"] = { text: "", nodes: [], starts: [], ids: new Map() };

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

  private readonly listeners = new Set<(capture: Capture | null) => void>();
  private settling: ReturnType<typeof setTimeout> | undefined;
  private selected = false;
  /** Some of the selected text was on screen, when that was last looked at. */
  private selectionSeen = false;

  private shown: { highlight: Highlight; span: Span }[] = [];
  private newest = 0;

  private scale = 1;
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
    this.scale = appearance.fontSize;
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
      this.build();
      this.kept = this.startOf(this.chapters[0]!);
      await this.load(this.chapters[0]!);
      if (this.destroyed) throw new Error(CLOSED);
      this.update();
      return { ...library.metadata, toc: [] }; // STAND-IN (EPUB): the table of contents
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
    on(doc, "load", event => { this.changed(); this.redraw(event.target); }, { capture: true });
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
    on(doc, "mousedown", () => { this.touching = true; });
    for (const type of ["mouseup", "mousemove", "dragend"]) {
      on(doc, type, (event: MouseEvent) => {
        if (!this.touching || event.buttons) return; // it can also have been let go outside the window
        this.touching = false;
        this.settleSoon();
      });
    }
    on(doc, "click", event => this.clicked(event), {});
    on(doc, "auxclick", event => event.preventDefault(), {});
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
    this.follow();

    doc.documentElement.style.setProperty("--ver-scale", String(this.scale));
    this.whenReady();
    if (this.chapters.length) { // it was moved
      this.build();
      this.measure = ""; // so that the place is found from the start
      if (this.selected) this.tell(null);
      this.changed();
      this.update();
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
    this.detach();
    for (const undo of this.undo.splice(0)) undo();
    this.whenReady(); // open() may be waiting for it
    this.listeners.clear();
    this.library?.close();
    this.frame?.remove();
    this.frame = null;
    this.chapters = [];
    this.shown = [];
  }

  /** Obsidian's colours. */
  private follow() {
    if (!this.frame) return;
    const { text, background, link, dark } = lookOf(this.container);
    const { style, classList } = this.doc.documentElement;
    style.setProperty("--ver-text", text);
    style.setProperty("--ver-background", background);
    if (link) style.setProperty("--ver-link", link);
    style.colorScheme = this.frame.style.colorScheme = dark ? "dark" : "light";
    classList.toggle("ver-dark", dark);
  }

  // Chapters

  /** An empty place for every chapter. */
  private build() {
    const heights = this.chapters.map(({ height, loaded, element }) => (loaded && element.offsetHeight) || height);
    for (const { loaded } of this.chapters) for (const url of loaded?.urls ?? []) this.library!.freeUrl(url);
    this.width = this.win.innerWidth;
    this.measure = `${this.width} ${this.scale}`;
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
    const width = Math.min(704, Math.max(200, (this.width || 700) - 32));
    return Math.max(100, this.library!.size(index) * 0.8 * (7.5 * this.scale) * (24 * this.scale) / width);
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
      const { nodes, pictures } = copy;
      const words: number[] = [];
      nodes.forEach(({ data }, i) => { if (data.trim()) words.push(i); });
      this.addStyles(source.styles, page);
      ({ images } = copy);
      // The book's styles apply inside this only, so they can't reach the highlights.
      const root = this.doc.createElement("ver-scope");
      root.className = source.styles.name;
      root.append(copy.root);
      loaded = { source, root, nodes, words, pictures, layer: createHighlightLayer(element), urls: [], drawn: "", failed: false };
    } catch (error) {
      if (page !== this.page || this.destroyed) return;
      logError(`chapter ${index + 1} can't be shown`, error);
    }
    this.scrolled(); // if the browser hasn't told of it yet
    if (!loaded) {
      const message = this.doc.createElement("div");
      message.className = "ver-failed";
      message.textContent = "This part of the book can't be shown.";
      loaded = {
        source: { doc: this.doc, content: EMPTY, hidden: new Set(), styles: NO_STYLES },
        root: message, nodes: [], words: [], pictures: new Map(), layer: createHighlightLayer(element),
        urls: [], drawn: "", failed: true,
      };
    }
    const now = chapter.loaded = loaded;
    element.replaceChildren(now.root, now.layer.element);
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
      if (url) element.setAttribute(element.localName === "img" ? "src" : "href", url);
    }
  }

  private free(chapter: Chapter) {
    const { loaded, element } = chapter;
    if (!loaded) return;
    chapter.height = element.getBoundingClientRect().height || chapter.height; // it has none in a hidden tab
    this.sizes!.unobserve(element);
    chapter.loaded = null;
    element.replaceChildren();
    element.style.height = chapter.height + "px";
    for (const url of loaded.urls) this.library!.freeUrl(url);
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
      if (chapter.loaded && this.distance(chapter) > far && !range?.intersectsNode(chapter.element)) this.free(chapter);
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
    const width = this.win.innerWidth;
    if (!this.isShown()) {
      this.measure = ""; // the browser forgets how far it was scrolled, so find the place again
      return;
    }
    const measure = `${width} ${this.scale}`;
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
    for (const chapter of this.chapters) {
      if (chapter.loaded && chapter.loaded.drawn !== this.sizeOf(chapter)) this.draw(chapter);
    }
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
    if (`${this.win.innerWidth} ${this.scale}` !== this.measure) return this.changed();
    const { scrollTop } = this.scroller;
    if (Math.abs(scrollTop - this.scrolledTo) < 1) return; // our own
    if (this.isCutShort(this.topOf(this.kept) + scrollTop - this.kept.pageY)) return this.changed();
    this.scrolledTo = scrollTop;
    this.lastScroll = Date.now();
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

  private settleSoon() {
    clearTimeout(this.idle);
    this.idle = setTimeout(() => this.settle(), SETTLED + 10);
  }

  private settle() {
    if (this.destroyed || !this.isShown()) return;
    this.scrolled(); // if the browser hasn't told of it yet
    if (this.slack) {
      if (this.isBusy() && !this.isStuck()) {
        // The end of a touch, a scroll or a selection comes back here.
        if (!this.touching && !this.selection()) this.settleSoon();
        return;
      }
      const { slack } = this;
      this.slack = 0;
      this.main.style.marginTop = "";
      this.scrollBy(-slack);
    }
    this.update();
  }

  /** The start of a chapter, whatever comes first in it. */
  private startOf({ index, element }: Chapter): Kept {
    const y = element.getBoundingClientRect().top;
    return { spot: { chapter: index, offset: 0 }, element, share: 0, within: 0, y, pageY: y + this.scroller.scrollTop };
  }

  /** The first text of a chapter that is on screen. */
  private textPlace({ index, loaded }: Chapter): Kept | null {
    const offset = loaded && this.textAt(loaded, EDGE);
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
    if (place.element === chapter.element && place.share) this.kept = this.textPlace(chapter) ?? place;
    else {
      const { top, height } = chapter.element.getBoundingClientRect();
      if (height) place.within = (this.topOf(place) - top) / height;
    }
  }

  /** Not so for an element of a chapter that was freed, or of the page before the tab was moved. */
  private isHere(element: Element | null): element is Element {
    return !!element?.isConnected && element.ownerDocument === this.doc;
  }

  /** Notes what is at the top of the screen now. */
  private remember() {
    // At the start of the book, where a picture can still be on its way above the first text.
    const start = this.startOf(this.chapters[0]!);
    if (start.y >= 0) {
      this.kept = start;
      return;
    }
    const first = Math.max(0, this.chapters.findIndex(({ element }) => element.getBoundingClientRect().bottom > EDGE));
    // The first text on screen, which can be that of the next chapter.
    for (const chapter of this.chapters.slice(first)) {
      if (chapter.element.getBoundingClientRect().top > this.win.innerHeight) break;
      const place = this.textPlace(chapter);
      if (place) {
        this.kept = place;
        return;
      }
    }
    const section = this.chapters[first]!.element;
    const at = this.doc.elementFromPoint(this.win.innerWidth / 2, EDGE);
    const element = at && section.contains(at) ? at : section;
    const shareOf = (part: Element) => {
      const { top, height } = part.getBoundingClientRect();
      return height ? (EDGE - top) / height : 0;
    };
    this.kept = {
      spot: { chapter: first, offset: 0 }, element, share: shareOf(element), within: shareOf(section),
      y: EDGE, pageY: EDGE + this.scroller.scrollTop,
    };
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
      const { top, height } = element.getBoundingClientRect();
      return top + share * height;
    }
    const { top, height } = section.getBoundingClientRect();
    const length = this.library!.knownText(spot.chapter)?.length;
    return top + height * (element ? within : length ? spot.offset / length : 0);
  }

  /** Scrolls to what an id is at, or to the start of the chapter if it has none such. */
  private async showId(index: number, id: string): Promise<void> {
    const chapter = await this.loadFor(index);
    const { source: { content }, pictures } = chapter.loaded!;
    const offset = content.ids.get(id);
    if (offset === undefined) this.scrollTo({ ...this.startOf(chapter), y: 0 });
    else this.scrollTo({ spot: { chapter: index, offset }, element: pictures.get(id) ?? null, share: 0, within: 0, y: 24, pageY: 0 });
  }

  /** The chapter once it is loaded, also if the tab is moved meanwhile. */
  private async loadFor(index: number): Promise<Chapter> {
    let chapter: Chapter;
    do {
      chapter = this.chapters[index]!;
      await this.load(chapter);
      if (this.destroyed) throw new Error(CLOSED);
    } while (chapter !== this.chapters[index]);
    return chapter;
  }

  private scrollTo(place: Kept) {
    this.kept = place;
    this.slack = 0;
    this.main.style.marginTop = "";
    this.scrollAside(place);
    this.scrollBy(this.topOf(place) - place.y);
    this.refine();
    this.update();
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
    if (typeof target === "number") throw notBuilt("Going to a part of an EPUB"); // STAND-IN (EPUB)
    const spot = await this.library?.spot(typeof target === "string" ? target : target.start);
    if (this.destroyed) return;
    if (!spot) throw new Error("this place isn't in the book");
    await this.loadFor(spot.chapter);
    this.scrollTo({ spot, element: null, share: 0, within: 0, y: this.win.innerHeight / 3, pageY: 0 });
  }

  async setAppearance({ fontSize: scale }: Appearance): Promise<void> { // STAND-IN (EPUB): all but the size
    if (this.destroyed || !this.doc) {
      this.scale = scale;
      return;
    }
    this.scrolled(); // if the browser hasn't told of it yet
    this.scale = scale;
    this.doc.documentElement.style.setProperty("--ver-scale", String(scale));
    this.changed();
  }

  // STAND-IN (EPUB): from here to `adjust`, nothing happens and nothing is ever told

  place(): Place | null { return null; }
  onScroll(): () => void { return () => {}; }
  onPlace(): () => void { return () => {}; }
  onTap(): () => void { return () => {}; }
  onJump(): () => void { return () => {}; }
  search(): AsyncIterable<SearchHit> { throw notBuilt("Searching an EPUB"); }
  mark() {}
  adjust(): { stop(): void } { throw notBuilt("Adjusting a highlight in an EPUB"); }

  private clicked(event: MouseEvent) {
    const link = (event.target as Element | null)?.closest?.("[data-href]");
    if (!link || this.selection()) return;
    const chapter = this.chapters.find(({ element }) => element.contains(link));
    const target = chapter && resolvePath(link.getAttribute("data-href")!, this.library!.sections[chapter.index]!.id);
    if (!target) return;
    const index = this.library!.chapterAt(target.path);
    if (index < 0) return;
    // A chapter that can't be read is still gone to: its message says so.
    this.showId(index, target.hash).catch((error: unknown) => { if (!this.destroyed) logError("a link in the book can't be followed", error); });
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
    this.scrollBy(box.top - this.win.innerHeight / 3);
    this.remember();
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
    const texts: string[] = [];
    for (let i = first.index; i <= last.index; i++) {
      const text = this.library.knownText(i);
      if (text === undefined) return null; // can't be: it has been loaded
      texts.push(text);
    }
    // Without the spaces at its ends, which can be all of what is selected in the first or last chapter.
    let chapter = first.index;
    let start = offsetOf(first.loaded!.nodes, first.loaded!.source.content, range.startContainer, range.startOffset);
    let endChapter = last.index;
    let end = offsetOf(last.loaded!.nodes, last.loaded!.source.content, range.endContainer, range.endOffset, true);
    const textOf = (index: number) => texts[index - first.index]!;
    for (;;) {
      const text = textOf(chapter).slice(start, chapter === endChapter ? Math.max(start, end) : undefined);
      const skipped = text.search(/\S/);
      if (skipped >= 0) {
        start += skipped;
        break;
      }
      if (chapter >= endChapter) return null;
      chapter++;
      start = 0;
    }
    for (;;) {
      const from = chapter === endChapter ? start : 0;
      const text = textOf(endChapter).slice(from, end).trimEnd();
      if (text) {
        end = from + text.length;
        break;
      }
      endChapter--;
      end = textOf(endChapter).length;
    }
    return { start: { chapter, offset: start }, end: { chapter: endChapter, offset: end } };
  }

  /** What is selected, as it is on screen, with what is around it. */
  // STAND-IN (EPUB): the quote is one line, without its line breaks
  private quoted({ start, end }: Span) {
    const far = 400;
    const lengthOf = (chapter: number) => this.library!.knownText(chapter)?.length ?? 0;
    const text = (chapter: number, from: number, to = lengthOf(chapter)) => {
      const loaded = this.chapters[chapter]?.loaded;
      if (loaded && !loaded.failed) return shownText(loaded.nodes, loaded.source.content, Math.max(0, from), to);
      return this.library!.knownText(chapter)?.slice(Math.max(0, from), to) ?? ""; // it can be around, but far away
    };
    const parts: string[] = [];
    for (let i = start.chapter; i <= end.chapter; i++) {
      parts.push(text(i, i === start.chapter ? start.offset : 0, i === end.chapter ? end.offset : undefined));
    }
    const before = text(start.chapter - 1, lengthOf(start.chapter - 1) - far) + "\n" + text(start.chapter, start.offset - far, start.offset);
    const quote = parts.join("\n");
    const after = text(end.chapter, end.offset, end.offset + far) + "\n" + text(end.chapter + 1, 0, far);
    return describeQuote(before + quote + after, before.length, before.length + quote.length);
  }

  capture(): Capture | null {
    if (this.destroyed) return null;
    const span = this.selectedSpan();
    const library = this.library;
    const quoted = span && this.quoted(span);
    if (!quoted?.quote) return null;
    const { start, end } = span!;
    const first = this.chapters[start.chapter]!.loaded!.source;
    const last = this.chapters[end.chapter]!.loaded!.source;
    return {
      ...quoted,
      chapter: library!.heading(start, first.content.ids),
      pos: library!.pos(start),
      at: library!.anchorIn(span!, first, last),
    };
  }

  clearSelection() {
    if (!this.destroyed) this.doc?.getSelection()?.removeAllRanges();
  }

  onSelection(listener: (capture: Capture | null) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  private selectionChanged() {
    clearTimeout(this.settling);
    this.settling = setTimeout(() => {
      this.selectionSeen = this.seesSelection();
      this.tell(this.capture());
      if (!this.selected) this.settleSoon();
    }, 100);
  }

  private tell(capture: Capture | null) {
    this.selected = !!capture;
    for (const listener of [...this.listeners]) listener(capture);
  }

  // Highlights

  async setHighlights(highlights: readonly Highlight[]): Promise<Placement[]> {
    const turn = ++this.newest;
    const placed = await this.library?.place(highlights) ?? [];
    if (turn === this.newest && !this.destroyed) {
      this.shown = placed.flatMap(({ span }, i) => (span ? [{ highlight: highlights[i]!, span }] : []));
      this.recover();
      this.drawAll();
    }
    return placed.map(({ placement }) => placement);
  }

  private drawAll() {
    for (const chapter of this.chapters) this.draw(chapter);
  }

  private redraw(inside: EventTarget | null) {
    const chapter = this.chapters.find(({ element }) => element.contains(inside as Node | null));
    if (chapter) this.draw(chapter);
  }

  private draw(chapter: Chapter) {
    const { loaded, index } = chapter;
    if (!loaded || !this.isShown()) return;
    const { layer, nodes, source: { content } } = loaded;
    // All is measured before anything is drawn: the other way around the page is laid out again for each.
    const clipOf = clipsIn(chapter.element);
    const drawings = this.shown.flatMap(({ highlight: { id, color }, span: { start, end } }) => {
      if (start.chapter > index || end.chapter < index) return [];
      const from = start.chapter === index ? start.offset : 0;
      const to = end.chapter === index ? end.offset : content.text.length;
      return [{ id, color, boxes: visibleRects(nodes, content, from, to, clipOf) }];
    });
    layer.clear();
    for (const { id, color, boxes } of drawings) layer.draw(id, color, boxes);
    loaded.drawn = this.sizeOf(chapter);
  }

  /** What the places of a chapter's text depend on. The book can have rules for the height of the screen, too. */
  private sizeOf({ element }: Chapter): string {
    const { width, height } = element.getBoundingClientRect();
    return `${width} ${height} ${this.win.innerHeight}`;
  }
}
