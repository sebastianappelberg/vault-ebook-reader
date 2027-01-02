// One open book: full-bleed view, overlay bars, contextual highlight bars, panel, appearance and lifecycle.
// Knows nothing of Obsidian, for tests.

import type {
  Anchor, Appearance, BookRef, BookView, Capture, Color, CreateView, Format, Highlight, HighlightChange, HighlightStore,
  Library, Place, Placement, PlaceStore, SearchHit, Shelf, TocItem,
} from "../contract";
import { resolveShelf } from "../shared/shelf";
import { formatOf, newHighlight, newId, sha256Hex } from "../shared";
import { pdfPageAt } from "../shared/pdf-points";
import { COLORS, iconButton, isolateTouch, logError, roomOf, setRoom, showGuardedMenu, slider, type IconButton, type MenuGuard } from "../ui";
import { type AppearanceHandle, openAppearanceSheet } from "./appearance";
import { ChangedElsewhere, type CommentHandle, MaybeSaved, openCommentSheet } from "./comment";
import { openPanelSheet, type PanelHandle, type PanelTab } from "./panel";
import { Failures, reason } from "./failures";
import { isEndInView, layoutOf, rightOfText } from "./page";
import { pdfPosition } from "./pdf-position";
import { keeperOf, type PlaceKeeper, type Spot } from "./progress";
import {
  DEFAULT_PDF_SETTINGS, type GlobalSettings, type PdfBookSettings, safeLocalStorage, Settings, toAppearance,
} from "./settings";
import { type Deletion, Deletions } from "./undo";

export interface MenuAction {
  label: string;
  icon?: string;
  checked?: boolean;
  onClick(): void;
}

export interface ReaderOptions {
  root: HTMLElement;
  path: string;
  /** Used as the title if the book has none. */
  name: string;
  store: HighlightStore;
  read(): Promise<ArrayBuffer>;
  createView(): CreateView | Promise<CreateView>;
  /**
   * Tells the owner something that needs attention, over whatever is on screen. With a text that couldn't be saved, it
   * stays until it is dismissed, and lets the owner copy that text.
   */
  notify(message: string, unsaved?: string): void;
  /** Optional full-reader integrations (omitted by minimal harness helpers). */
  format?: Format;
  places?: PlaceStore;
  library?: Library;
  openLibrary?(): Promise<void>;
  openNote?(book: BookRef): Promise<void>;
  copyReport?(): Promise<void>;
  openMenu?(event: MouseEvent, items: readonly MenuAction[], anchor?: HTMLElement): void;
  onFullScreen?(active: boolean): void;
  language?(): string;
  openExternal?(url: string): void;
  copyText?(text: string): Promise<void>;
  /** Shared by all readers. Without it, this reader has its own. */
  settings?: Settings;
}

const COLOR_LIST = Object.keys(COLORS) as Color[];
const COLOR_LABELS: Readonly<Record<Color, string>> = {
  yellow: "Yellow",
  green: "Green",
  blue: "Blue",
  red: "Red",
  purple: "Purple",
};

/** How long the selection bar stays after the selection is gone. A tap on it can be what cleared the selection. */
const GRACE = 600;
/** After this long without an answer, the status bar says what is going on. */
const SLOW = 500;
/** Without scrolling, this long in an open book counts as reading. */
const READING = 20_000;
/** Once the text has changed or is laid out anew, this long until the end is looked for. */
const LOOK_AGAIN = 300;
/** The height of an offer above the bottom bar. What it asks about isn't to be covered by it. */
const OFFER = 53;
/** Google Translate URL text limit before shortening. */
const TRANSLATE_LIMIT = 4000;
/** Fallback overlay heights for setRoom before layout measures are available (e.g. jsdom). */
const DEFAULT_ROOM_TOP = 52;
const DEFAULT_ROOM_BOTTOM = 76;

const count = (n: number, one: string, many: string) => (n === 1 ? `1 ${one}` : `${n} ${many}`);
const percentText = (pos: number) => `${Math.round(Math.min(Math.max(pos, 0), 1) * 100)} %`;
const isModalOpen = (doc: Document) => !!doc.querySelector(".ver-sheet, .menu, .modal-container, .suggestion-container");
const sameAnchor = (a: Anchor | null, b: Anchor | null) =>
  a === b || (!!a && !!b && a.start === b.start && a.end === b.end);
const sameSource = (a: Highlight["source"], b: Highlight["source"]) =>
  a === b || (!!a && !!b && a.from === b.from && a.id === b.id);
const sameHighlight = (a: Highlight, b: Highlight) =>
  a.id === b.id
  && a.quote === b.quote
  && a.comment === b.comment
  && a.color === b.color
  && sameAnchor(a.at, b.at)
  && a.pos === b.pos
  && a.before === b.before
  && a.after === b.after
  && a.chapter === b.chapter
  && a.created === b.created
  && sameSource(a.source, b.source)
  && Boolean(a.area) === Boolean(b.area);
/** What the store changes in a comment when it writes it: every line end becomes "\n", and half an emoji "\ufffd". */
const asWritten = (comment: string) => comment.replace(/\r\n?/g, "\n").replace(/\p{Surrogate}/gu, "\ufffd");
const sameComment = (a: string, b: string) => asWritten(a) === asWritten(b);

/**
 * What an open comment sheet is for, and what is known of the comment in the note. Made when the sheet opens and gone
 * with it: a later sheet must not take what this one wrote for its own.
 */
interface CommentTarget {
  highlight: Highlight;
  /** The comment last saved, or as the sheet was opened. Null while the highlight isn't in the note. */
  saved: string | null;
  /** What this sheet wrote since then and was reported as failed: it can be in the note nevertheless. */
  attempts: string[];
  waiting: number;
  /** What couldn't be read when the sheet was opened. */
  problems: readonly string[];
  /** The owner chose Close without saving: nothing may be written any more. */
  abandoned: boolean;
}

const SHELF_UNKNOWN = "This book's shelf couldn't be loaded";
const MAYBE_SAVED = "It isn't known whether the highlight was saved";

export class Reader {
  /** Known once the file has been read. */
  book: BookRef | null = null;
  /** Current highlights loaded from the store. Accessed by tests (e.g. notes.e2e.ts). */
  highlights: Highlight[] = [];

  private readonly options: ReaderOptions;
  private readonly format: Format;
  private readonly settings: Settings;
  private readonly container: HTMLElement;
  private readonly dimmer: HTMLElement;
  private readonly topBar: HTMLElement;
  /** Of no use before the book is open. */
  private readonly bookButtons: HTMLButtonElement[];
  private readonly titleEl: HTMLElement;
  private readonly bottomChrome: HTMLElement;
  private readonly message: HTMLElement;
  private readonly bannersEl: HTMLElement;
  private readonly selectionBar: HTMLElement;
  private readonly selectionColorButtons: Map<Color, HTMLButtonElement>;
  private readonly selectionActionButtons: HTMLButtonElement[];
  private readonly highlightBar: HTMLElement;
  private readonly highlightColorButtons: Map<Color, HTMLButtonElement>;
  private readonly highlightAdjustBtn: HTMLButtonElement;
  private readonly adjustBar: HTMLElement;
  private readonly areaBar: HTMLElement;
  private readonly searchNavBar: HTMLElement;
  private readonly searchNavCount: HTMLElement;
  private readonly searchPrevBtn: IconButton;
  private readonly searchNextBtn: IconButton;
  private readonly bottomBar: HTMLElement;
  private readonly screenButton: IconButton;
  private readonly ticks: HTMLElement;
  private marks: { label: string; pos: number }[] = [];
  private preview: { from: Place | null; pos: number; page?: number } | null = null;
  private readonly progressSlider: ReturnType<typeof slider>;
  private readonly jumpBackBtn: HTMLButtonElement;
  private readonly chapterEl: HTMLElement;
  private readonly pageEl: HTMLElement;
  private readonly percentEl: HTMLElement;
  private readonly undo: (() => void)[] = [];

  private view: BookView | null = null;
  private opened: Promise<void> | null = null;
  private destroyed = false;
  /** How long opening took, in milliseconds. */
  private opening: number | null = null;

  private toc: TocItem[] = [];
  private placements = new Map<string, Placement>();
  private problems: string[] = [];
  private error = "";

  /** Known before the book is open. Until then, what the owner chose for it is kept in `early`. */
  private sha256: string | null = null;
  private early: Partial<PdfBookSettings> = {};
  /** Both are undefined while they aren't known. */
  private shelf: Shelf | null | undefined;
  private favorite: boolean | undefined;
  private shelfReading: Promise<void> | null = null;
  private readonly failures = new Failures(message => this.options.notify(message));
  /** The menu opens once the shelf has been read. */
  private menuWaits = false;

  private capture: Capture | null = null;
  /** Whether the view currently reports an active (non-null) selection. */
  private selectionActive = false;
  /** Whether `view.capture()` was non-null when the current selection arrived (detects WebKit silent loss). */
  private captureHadView = false;
  /** What the capture becomes. Trying again uses the same id, so that it can't be added twice. */
  private pendingCapture: { capture: Capture; highlight: Highlight } | null = null;
  private pressing = false;
  private saving = false;
  /** Saving `capture` failed. It is kept until something else is selected, to try again. */
  private unsaved = false;
  private hiding: ReturnType<typeof setTimeout> | undefined;

  private selectedHighlight: Highlight | null = null;
  private readonly deleting = new Set<string>();
  private adjustHandle: { stop(): void } | null = null;
  private adjustingState: { id: string; current: Highlight } | null = null;
  private adjustedCapture: Capture | null = null;
  private areaController: AbortController | null = null;

  private panel: PanelHandle | null = null;
  private appearanceHandle: AppearanceHandle | null = null;
  private comment: { handle: CommentHandle; target: CommentTarget } | null = null;
  /** What waiting changes are about, as the owner saw it, kept up with our own changes before them. */
  private readonly trackedHighlights = new Set<{ id: string; current: Highlight }>();
  private fallbackMenu: HTMLElement | null = null;
  private cleanupFallbackMenu: (() => void) | null = null;

  private barsHidden = false;
  private fullScreen = false;
  /** Knows where the owner is in this book, in whichever tab, and writes it. */
  private keeper: PlaceKeeper | null = null;
  /** The owner moved here, or is about to: the book isn't to open at the saved place any more. */
  private hasMoved = false;
  private restoringPlace = false;
  /** The owner is moving. Changes of the layout aren't told to the keeper. */
  private moving = false;
  /** Which movement it is, among those of all tabs with this book. */
  private movement = 0;
  /** What the keeper was told of this movement. */
  private told: Place | null = null;
  private currentPlace: Place | null = null;
  private jumpStack: Place[] = [];
  /** How many calls of `goTo`, to a match or to where a link leads, aren't done. What scrolls meanwhile isn't the owner... */
  private going = 0;
  /** ...unless they reached for the page since, as its text can take a while to load. */
  private isInterrupted = false;

  /** The panel's own list, which grows while it searches. */
  private searchHits: readonly SearchHit[] = [];
  private searchIndex = -1;
  private searchAbort: (() => void) | null = null;
  private searchStreaming = false;
  /** Whether the bottom search navigation handoff is active, even when temporarily hidden behind another mode bar. */
  private searchNavActive = false;
  /** The jump of a search: where it began, for which matches, and whether the owner has scrolled away from the last one. */
  private searchJump: { from: Place; hits: readonly SearchHit[]; isLeft: boolean } | null = null;

  private lastRoomTop = DEFAULT_ROOM_TOP;
  private lastRoomBottom = DEFAULT_ROOM_BOTTOM;

  private releaseLoadPause: (() => void) | null = null;
  private releaseScrollPause: (() => void) | null = null;
  private shelfVersion = 0;
  private endBannerDismissed = false;
  private endBannerVisible = false;
  /** The owner has scrolled or jumped, or had the book open for a while: it didn't just open at its end. */
  private hasRead = false;
  private reading: ReturnType<typeof setTimeout> | undefined;
  private isAtEnd = false;
  private lookingForEnd: ReturnType<typeof setTimeout> | undefined;
  /** The text that is watched, and what stops that. */
  private laidOut: Element | null = null;
  private leaveLayout = () => {};
  private readonly deletions = new Deletions(() => this.renderBanners());
  /** Stops listening to the window that the tab is in. */
  private leaveWindow = () => {};

  private jobs: Promise<unknown> = Promise.resolve();
  private reloadWaiting = false;

  constructor(options: ReaderOptions) {
    this.options = options;
    this.format = options.format ?? formatOf(options.path.split(".").pop() ?? "") ?? "epub";
    const { root } = options;
    const doc = root.ownerDocument;
    if (options.settings) this.settings = options.settings;
    else {
      this.settings = new Settings(safeLocalStorage(doc.defaultView), doc.defaultView, message => options.notify(message));
      this.undo.push(this.settings.destroy);
    }
    const element = <K extends keyof HTMLElementTagNameMap>(parent: HTMLElement, tag: K, className: string) => {
      const child = doc.createElement(tag);
      child.className = className;
      parent.append(child);
      return child;
    };

    root.classList.add("ver-reader");
    this.applyThemeAndBrightness();

    // Full-bleed book container and dimmer overlay (never takes touches).
    this.container = element(root, "div", "ver-book");
    this.undo.push(isolateTouch(this.container));
    // Only the bare background. The view handles its own taps, selections and links.
    this.container.addEventListener("click", event => {
      if (event.target === this.container && this.fullScreen && this.barsHidden) this.onTap({ highlight: null });
    });
    for (const type of ["wheel", "touchmove", "pointerdown", "keydown"]) {
      this.container.addEventListener(type, () => { this.isInterrupted = true; }, { capture: true, passive: true });
    }
    // The frame of an EPUB has a new page after the tab was moved to another window.
    this.container.addEventListener("load", () => this.lookForEndSoon(), { capture: true });
    this.dimmer = element(root, "div", "ver-dimmer");
    this.dimmer.setAttribute("aria-hidden", "true");

    // Overlay top bar.
    this.topBar = element(root, "div", "ver-top-bar");
    this.undo.push(isolateTouch(this.topBar));
    iconButton(this.topBar, {
      icon: "library",
      label: "Library",
      onClick: () => void this.openLibrary(),
    });
    this.titleEl = element(this.topBar, "div", "ver-title");
    this.titleEl.textContent = options.name;
    const contents = iconButton(this.topBar, {
      icon: "list",
      label: "Contents",
      onClick: () => this.openPanel("contents"),
    });
    const search = iconButton(this.topBar, {
      icon: "search",
      label: "Search",
      onClick: () => this.openPanel("search"),
    });
    this.bookButtons = [contents.element, search.element];
    for (const button of this.bookButtons) button.disabled = true;
    iconButton(this.topBar, {
      icon: "type",
      label: "Appearance",
      onClick: () => this.openAppearance(),
    });
    iconButton(this.topBar, {
      icon: "more-vertical",
      label: "More",
      onClick: event => void this.openMenu(event),
    });

    this.screenButton = iconButton(this.topBar, {
      icon: "maximize",
      label: "Full screen",
      onClick: () => this.toggleFullScreen(),
    });

    // Overlay bottom chrome (outside isolateTouch so taps/swipes on controls work normally).
    this.bottomChrome = element(root, "div", "ver-bottom-chrome");
    this.message = element(this.bottomChrome, "div", "ver-message");
    this.message.setAttribute("role", "status");
    this.bannersEl = element(this.bottomChrome, "div", "ver-banners");

    // Helper for keeping selection alive while pressing selection-bar buttons.
    const keepSelection = (btn: HTMLButtonElement) => {
      btn.addEventListener("mousedown", event => event.preventDefault());
      btn.addEventListener("pointerdown", () => { this.pressing = true; });
      for (const type of ["pointerup", "pointercancel"]) {
        btn.addEventListener(type, () => {
          this.pressing = false;
          if (this.hiding !== undefined || (this.capture && this.isSelectionGone())) this.hideSoon();
        });
      }
    };

    // Selection bar: 5 colour swatches + Comment + Copy + Translate.
    this.selectionBar = element(this.bottomChrome, "div", "ver-action-bar is-selection is-hidden");
    const selColors = element(this.selectionBar, "div", "ver-action-colors");
    this.selectionColorButtons = new Map();
    for (const color of COLOR_LIST) {
      const btn = element(selColors, "button", "ver-color-button");
      btn.type = "button";
      btn.dataset["color"] = color;
      btn.style.setProperty("--ver-swatch", `var(--ver-${color})`);
      btn.setAttribute("aria-label", COLOR_LABELS[color]);
      keepSelection(btn);
      btn.addEventListener("click", () => void this.highlight(color));
      this.selectionColorButtons.set(color, btn);
    }
    const selActions = element(this.selectionBar, "div", "ver-action-buttons");
    this.selectionActionButtons = [];
    for (const [icon, label, handler] of [
      ["message-square", "Comment", () => this.openSelectionComment()],
      ["copy", "Copy", () => { if (this.capture) void this.copyText(this.capture.quote); }],
      ["languages", "Translate", () => { if (this.capture) this.translate(this.capture.quote); }],
    ] as const) {
      const btn = iconButton(selActions, { icon, label, onClick: handler }).element;
      keepSelection(btn);
      this.selectionActionButtons.push(btn);
    }
    this.syncLastColor(false);

    // Tap-highlight bar: 5 colour swatches + Comment + Adjust + Copy + Translate + Delete.
    this.highlightBar = element(this.bottomChrome, "div", "ver-action-bar is-highlight is-hidden");
    const hlColors = element(this.highlightBar, "div", "ver-action-colors");
    this.highlightColorButtons = new Map();
    for (const color of COLOR_LIST) {
      const btn = element(hlColors, "button", "ver-color-button");
      btn.type = "button";
      btn.dataset["color"] = color;
      btn.style.setProperty("--ver-swatch", `var(--ver-${color})`);
      btn.setAttribute("aria-label", COLOR_LABELS[color]);
      btn.addEventListener("click", () => void this.recolorSelected(color));
      this.highlightColorButtons.set(color, btn);
    }
    const hlActions = element(this.highlightBar, "div", "ver-action-buttons");
    iconButton(hlActions, {
      icon: "message-square",
      label: "Comment",
      onClick: () => this.openSelectedComment(),
    });
    this.highlightAdjustBtn = iconButton(hlActions, {
      icon: "sliders-horizontal",
      label: "Adjust",
      onClick: () => this.startAdjust(),
    }).element;
    iconButton(hlActions, {
      icon: "copy",
      label: "Copy",
      onClick: () => { if (this.selectedHighlight) void this.copyText(this.selectedHighlight.quote); },
    });
    iconButton(hlActions, {
      icon: "languages",
      label: "Translate",
      onClick: () => { if (this.selectedHighlight) this.translate(this.selectedHighlight.quote); },
    });
    iconButton(hlActions, {
      icon: "trash-2",
      label: "Delete",
      onClick: () => void this.deleteSelected(),
    });

    // Adjust mode bar.
    this.adjustBar = element(this.bottomChrome, "div", "ver-mode-bar is-adjust is-hidden");
    element(this.adjustBar, "span", "ver-mode-label").textContent = "Drag handles to adjust";
    const adjustCancel = element(this.adjustBar, "button", "ver-mode-button");
    adjustCancel.type = "button";
    adjustCancel.textContent = "Cancel";
    adjustCancel.addEventListener("click", () => this.cancelAdjust());
    const adjustDone = element(this.adjustBar, "button", "ver-mode-button mod-cta");
    adjustDone.type = "button";
    adjustDone.textContent = "Done";
    adjustDone.addEventListener("click", () => void this.finishAdjust());

    // PDF area highlight mode bar.
    this.areaBar = element(this.bottomChrome, "div", "ver-mode-bar is-area is-hidden");
    element(this.areaBar, "span", "ver-mode-label").textContent = "Drag over the page to highlight an area";
    const areaCancel = element(this.areaBar, "button", "ver-mode-button");
    areaCancel.type = "button";
    areaCancel.textContent = "Cancel";
    areaCancel.addEventListener("click", () => this.cancelAreaPick());

    // Goes through the matches once the panel is closed, as it would cover them.
    this.searchNavBar = element(this.bottomChrome, "div", "ver-mode-bar is-search is-hidden");
    this.searchNavCount = element(this.searchNavBar, "span", "ver-mode-label");
    this.searchPrevBtn = iconButton(this.searchNavBar, {
      icon: "chevron-up",
      label: "Previous match",
      onClick: () => void this.stepSearchHit(-1),
    });
    this.searchNextBtn = iconButton(this.searchNavBar, {
      icon: "chevron-down",
      label: "Next match",
      onClick: () => void this.stepSearchHit(1),
    });
    iconButton(this.searchNavBar, {
      icon: "x",
      label: "Close search",
      onClick: () => this.closeSearchNav(),
    });

    // Normal bottom progress bar.
    this.bottomBar = element(this.bottomChrome, "div", "ver-bottom-bar");
    this.progressSlider = slider(this.bottomBar, {
      label: "Position",
      min: 0,
      max: 1000,
      step: 1,
      value: 0,
      bare: true,
      format: value => percentText(value / 1000),
      onInput: value => {
        this.preview ??= { from: this.view?.place() ?? this.currentPlace, pos: 0 };
        this.preview.pos = value / 1000;
        this.showPreview();
      },
      onChange: value => {
        const from = this.preview?.from ?? this.view?.place() ?? this.currentPlace;
        this.preview = null;
        void this.jumpToPos(value / 1000, from);
      },
    });
    const { track, fill, input } = this.progressSlider;
    track.classList.add("ver-position-track");
    fill.classList.add("ver-position-fill");
    this.ticks = element(track, "div", "ver-position-ticks");
    const cancel = () => {
      this.preview = null;
      if (this.currentPlace) this.renderBottomBar(this.currentPlace);
    };
    this.undo.push(isolateTouch(this.progressSlider.control));
    if (this.format === "pdf") {
      pdfPosition(this.progressSlider, () => this.view?.place() ?? this.currentPlace, (pos, from, page) => {
        this.preview = { pos, from, page };
        this.progressSlider.set(pos * 1000);
        this.showPreview();
      }, (target, from) => {
        this.preview = null;
        void this.jumpToPos(target, from);
      }, cancel);
    } else {
      input.addEventListener("pointercancel", cancel);
      // Returning to the original value can end a drag without a change event.
      input.addEventListener("pointerup", () => {
        const pending = this.preview;
        input.ownerDocument.defaultView?.requestAnimationFrame(() => {
          if (pending && this.preview === pending) cancel();
        });
      });
    }
    const infoRow = element(this.bottomBar, "div", "ver-bottom-info");
    this.jumpBackBtn = element(infoRow, "button", "ver-jump-back is-hidden");
    this.jumpBackBtn.type = "button";
    this.jumpBackBtn.textContent = "Jump back";
    this.jumpBackBtn.addEventListener("click", () => void this.jumpBack());
    this.chapterEl = element(infoRow, "span", "ver-chapter");
    this.pageEl = element(infoRow, "span", "ver-page");
    this.percentEl = element(infoRow, "span", "ver-percent");
    this.percentEl.textContent = "0 %";

    // Room measurement for overlay bars, updated even while bars are hidden.
    this.updateRoom();
    this.enterWindow();

    this.undo.push(this.settings.onChange((patch, sha256, from) => {
      if (sha256 !== null && sha256 !== this.sha256) return;
      this.appearanceHandle?.show({ global: this.globalSettings, pdf: this.pdfSettings });
      if (from === undefined || from !== this.view) this.applySettings(patch);
    }));

    this.showSelectionBar();
  }

  /** Opens the book and shows its highlights. Failures are shown, not thrown. */
  open(): Promise<void> {
    // One that failed can be tried again: the file may have been on its way to this device.
    return this.opened ??= this.load().finally(() => { if (!this.book) this.opened = null; });
  }

  private endLoadPause() {
    const release = this.releaseLoadPause;
    this.releaseLoadPause = null;
    release?.();
  }

  private endScrollPause() {
    const release = this.releaseScrollPause;
    this.releaseScrollPause = null;
    release?.();
  }

  private async load(): Promise<void> {
    if (this.destroyed) return;
    const { store, name, library, places } = this.options;
    this.releaseLoadPause = library?.pause() ?? null;
    this.error = "";
    this.render();
    this.say("Opening…");
    const started = performance.now();
    try {
      const data = await this.options.read();
      // Before opening: a view may hand the data over to a worker, which leaves nothing here.
      const sha256 = await sha256Hex(data);
      if (this.destroyed) return;
      this.sha256 = sha256;
      if (Object.keys(this.early).length) this.settings.changeBook(sha256, this.early);
      this.early = {};
      const create = await this.options.createView();
      if (this.destroyed) return;
      this.view = create(this.container);
      this.subscribeView(this.view);
      const opened = await this.view.open(data, this.appearance());
      if (this.destroyed) return;
      this.opening = performance.now() - started;
      this.toc = opened.toc;
      void this.view.chapterMarks().then(marks => {
        if (this.destroyed) return;
        this.marks = marks.filter(m => m.pos >= 0 && m.pos <= 1).sort((a, b) => a.pos - b.pos);
        this.drawTicks();
        if (this.preview) this.showPreview();
      }).catch(error => logError("chapter marks unavailable", error));
      // The path as it is now: the file may have been renamed since.
      this.book = {
        path: this.options.path,
        sha256,
        title: opened.title.trim() || name,
        author: opened.author.trim(),
      };
      this.titleEl.textContent = this.book.title;
      for (const button of this.bookButtons) button.disabled = false;
      library?.learn(this.book.path, this.book.sha256, {
        title: this.book.title,
        author: this.book.author,
        language: opened.language,
      });
    } catch (error) {
      this.endScrollPause();
      if (this.destroyed) return;
      this.view?.destroy();
      this.view = null;
      this.container.replaceChildren();
      this.fail("This book couldn't be opened", error);
      return;
    } finally {
      this.endLoadPause();
    }

    this.say("");
    this.updateRoom();
    this.undo.push(store.onChange(this.book, () => {
      void this.reload();
      void this.refreshShelf();
    }));

    // A full-vault scan mustn't hold up opening. Discovery can itself trigger a fresher read.
    void this.refreshShelf(true);

    if (places) {
      this.keeper = keeperOf(places, this.book.sha256);
      this.undo.push(this.keeper.join(() => this.renderBanners(), message => this.options.notify(message)));
      await this.restorePlace(this.keeper);
      if (this.destroyed) return;
    }

    const initialPlace = this.currentPlace ?? this.view?.place();
    if (initialPlace) {
      this.currentPlace = initialPlace;
      this.renderBottomBar(initialPlace);
    }

    this.waitForReading();
    await this.reload();
  }

  private subscribeView(view: BookView) {
    this.undo.push(view.onSelection(capture => this.onSelection(capture)));
    this.undo.push(view.onScroll(() => {
      if (!this.destroyed) {
        if (this.book && !this.restoringPlace) {
          this.hasMoved = this.moving = true;
          this.movement = this.keeper?.moving() ?? 0;
          this.told = null;
          if (!this.going || this.isInterrupted) {
            this.hasRead = true;
            if (this.searchJump) this.searchJump.isLeft = true;
          }
        }
        if (!this.releaseScrollPause && this.options.library) {
          this.releaseScrollPause = this.options.library.pause();
        }
      }
    }));
    this.undo.push(view.onPlace(place => this.onPlace(place)));
    this.undo.push(view.onTap(tap => this.onTap(tap)));
    this.undo.push(view.onJump(from => this.pushJumpBack(from)));
    if (view.onZoom) {
      this.undo.push(view.onZoom(zoom => {
        const clamped = Math.round(Math.min(Math.max(zoom, 0.5), 3) * 100) / 100;
        this.settings.changeBook(this.sha256!, { zoom: clamped }, view); // which shows it already
      }));
    }
  }

  /** Opens the book where the owner was, unless they are elsewhere by now. */
  private async restorePlace(keeper: PlaceKeeper) {
    const last = await keeper.open();
    if (this.destroyed || this.hasMoved) return;
    let opened: number | undefined;
    if (last) {
      this.restoringPlace = true;
      try {
        await this.goToSpot(last);
        opened = last.pos;
      } catch (error) {
        logError("a saved place can't be opened", error);
        this.options.notify(`The place where you were couldn't be opened: ${reason(error)}`);
      } finally {
        this.restoringPlace = false;
      }
      if (this.destroyed || this.hasMoved) return;
    }
    keeper.arrived(this.view?.place()?.pos ?? last?.pos ?? 0, opened);
  }

  private async goToSpot({ at, pos }: Spot) {
    try {
      await this.view?.goTo(at ?? pos);
    } catch (error) {
      if (this.destroyed || at === null) throw error;
      logError("a saved place can't be opened by its position", error);
      await this.view?.goTo(pos);
    }
  }

  /** Reads the shelf again. The last reading counts, and none that our own change has overtaken. */
  private refreshShelf(onOpen = false): Promise<void> {
    const reading = this.loadShelf(++this.shelfVersion, onOpen).finally(() => { if (this.shelfReading === reading) this.shelfReading = null; });
    return this.shelfReading = reading;
  }

  private async loadShelf(version: number, onOpen: boolean) {
    const { book } = this;
    if (!book || this.destroyed) return;
    const isOver = () => this.destroyed || version !== this.shelfVersion;
    try {
      const scan = this.options.store.notes();
      if (onOpen) {
        // Queue before any later shelf choice. The write outlives this tab and its display reads.
        const eligible = scan.then(notes => notes.every(n => n.sha256 !== book.sha256
          || ((!n.shelf || n.shelf === "to-read") && !n.own?.includes("status"))), () => false);
        void this.options.store.markReadingNow(book, eligible).catch(error => this.fail("The shelf couldn't be updated", error));
      }
      const notes = await scan;
      if (isOver()) return;
      this.failures.works(SHELF_UNKNOWN);
      const matching = notes.filter(n => n.sha256 === book.sha256);
      this.shelf = resolveShelf(matching);
      this.favorite = matching.some(n => n.favorite);
    } catch (error) {
      if (isOver()) return;
      this.shelf = this.favorite = undefined;
      this.failures.failed(SHELF_UNKNOWN, error);
    }
    this.updateEndBanner();
  }

  /** Reads the shelf if it isn't known, unless that is going on already. */
  private async needShelf(): Promise<void> {
    if (this.shelf === undefined || this.favorite === undefined) await (this.shelfReading ?? this.refreshShelf());
  }

  /** A tab that is behind another one isn't being read. */
  private waitForReading() {
    this.reading = setTimeout(() => {
      if (!this.container.offsetHeight || this.container.ownerDocument.hidden) return this.waitForReading();
      this.hasRead = true;
      this.lookForEnd();
    }, READING);
  }

  /** Offers Have Read if the end is on screen, and no longer if it isn't. */
  private lookForEnd() {
    clearTimeout(this.lookingForEnd);
    this.watchLayout();
    const place = this.view?.place() ?? this.currentPlace; // the text can have moved without scrolling
    this.isAtEnd = !!place && this.hasRead && isEndInView(this.container, roomOf(this.container).bottom + OFFER, place);
    this.updateEndBanner();
    if (this.isAtEnd && !this.endBannerDismissed) void this.needShelf(); // which then updates it
  }

  /** Once the view has laid out its text, for another size of the window or the letters. */
  private lookForEndSoon() {
    clearTimeout(this.lookingForEnd);
    if (!this.destroyed) this.lookingForEnd = setTimeout(() => this.lookForEnd(), LOOK_AGAIN);
  }

  /** Pages, chapters, fonts and pictures can come long after the last scroll, and the view tells nothing of it. */
  private watchLayout() {
    const text = layoutOf(this.container);
    if (text === this.laidOut) return;
    this.leaveLayout();
    this.laidOut = text;
    const win = text?.ownerDocument.defaultView;
    if (!text || !win || !("ResizeObserver" in win)) return void (this.leaveLayout = () => {});
    const initial = text.getBoundingClientRect();
    let lastWidth = initial.width;
    let lastHeight = initial.height;
    const sizes = new win.ResizeObserver(() => {
      const rect = text.getBoundingClientRect();
      if (Math.abs(rect.width - lastWidth) < 0.5 && Math.abs(rect.height - lastHeight) < 0.5) return;
      lastWidth = rect.width;
      lastHeight = rect.height;
      this.lookForEndSoon();
    });
    const isCanvasSwap = (record: MutationRecord) =>
      record.target instanceof win.Element
      && record.target.classList.contains("ver-pdf-page")
      && [...record.addedNodes, ...record.removedNodes].every(node => node.nodeName === "CANVAS");
    const parts = new win.MutationObserver(records => {
      if (records.some(record => !isCanvasSwap(record))) this.lookForEndSoon();
    });
    sizes.observe(text);
    parts.observe(text, { childList: true, subtree: true });
    this.leaveLayout = () => { sizes.disconnect(); parts.disconnect(); };
  }

  private updateEndBanner() {
    const isOffered = this.isAtEnd && !this.endBannerDismissed && this.shelf !== undefined && this.shelf !== "have-read";
    if (isOffered !== this.endBannerVisible) {
      this.endBannerVisible = isOffered;
      this.renderBanners();
    }
  }

  /** The book's file was renamed or moved. */
  moved(path: string) {
    this.options.path = path;
    if (this.book) this.book = { ...this.book, path };
  }

  toggleFullScreen() {
    this.setFullScreen(!this.fullScreen);
  }

  exitFullScreen() {
    this.setFullScreen(false);
  }

  private setFullScreen(active: boolean) {
    if (this.fullScreen === active) return;
    this.fullScreen = active;
    if (active) this.screenButton.set("minimize", "Exit full screen");
    else this.screenButton.set("maximize", "Full screen");
    this.setBarsHidden(active);
    this.options.onFullScreen?.(active);
  }

  private setBarsHidden(hidden: boolean) {
    // A loading or failed view may have no way to report a tap.
    if (hidden && !this.book) return;
    this.barsHidden = hidden;
    this.topBar.classList.toggle("is-hidden", hidden);
    this.bottomBar.classList.toggle("is-hidden", hidden);
    // Room stays reserved even while bars are hidden so text doesn't jump.
    this.updateRoom();
  }

  private updateRoom() {
    if (this.topBar.offsetHeight > 0) this.lastRoomTop = this.topBar.offsetHeight;
    if (this.bottomBar.offsetHeight > 0) this.lastRoomBottom = this.bottomBar.offsetHeight;
    setRoom(this.container, { top: this.lastRoomTop, bottom: this.lastRoomBottom });
  }

  /** Tells the keeper where the owner moved to, as `onPlace` does later. */
  private tellPlace(place = this.view?.place()) {
    if (!this.moving || !place || !this.book || this.told && this.told.at === place.at && this.told.pos === place.pos) return;
    this.told = this.currentPlace = place;
    this.keeper?.moved(this.book, place, this.movement);
  }

  /** Saves the reading place now, if the owner has moved. */
  async flushPlace(): Promise<void> {
    this.tellPlace();
    await this.keeper?.flush();
  }

  /** Listens to the window that the tab is in. To be called again when it is in another one. */
  private enterWindow() {
    this.leaveWindow();
    this.leaveLayout(); // the observers are the old window's
    this.laidOut = null;
    const { root } = this.options;
    const doc = root.ownerDocument;
    const win = doc.defaultView;
    const isNode = (value: unknown): value is Node => !!value && typeof (value as Node).nodeType === "number";
    const ownsEscape = (event: KeyboardEvent) => {
      const leaf = root.closest(".workspace-leaf");
      const scope = leaf ?? root;
      const target = event.target;
      if (isNode(target) && scope.contains(target)) return true;
      if (this.fullScreen) return true;
      if (doc.querySelector(".ver-fullscreen-leaf")) return false;
      if (isNode(target) && !target.contains(scope)) return false;
      const active = doc.activeElement;
      if (active && active !== doc.body && active !== doc.documentElement && !scope.contains(active) && !active.contains(scope)) return false;
      if (leaf && !leaf.classList.contains("mod-active") && doc.querySelector(".workspace-leaf.mod-active")) return false;
      return true;
    };
    // Escape closes active modes / tap bar / full screen (sheets and menus handle Escape themselves).
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
      if (isModalOpen(doc)) return;
      if (!root.isConnected || (root.offsetWidth === 0 && root.offsetHeight === 0 && !this.fullScreen)) return;
      if (!ownsEscape(event)) return;
      if (this.areaController) {
        event.preventDefault();
        this.cancelAreaPick();
      } else if (this.adjustHandle) {
        event.preventDefault();
        this.cancelAdjust();
      } else if (this.selectedHighlight) {
        event.preventDefault();
        this.closeHighlightBar();
      } else if (this.capture) {
        event.preventDefault();
        this.clearCapture(true);
      } else if (this.searchNavActive) {
        event.preventDefault();
        this.closeSearchNav();
      } else if (this.fullScreen || this.barsHidden) {
        event.preventDefault();
        this.exitFullScreen();
        this.setBarsHidden(false);
      }
    };
    // Save the reading place and an open comment when the app goes to the background: it may not come back.
    const onPageHide = () => {
      void this.flushPlace();
      void this.comment?.handle.save();
    };
    const onVisibility = () => {
      if (doc.visibilityState === "hidden") onPageHide();
      // Returning to the app also works if a stalled frame takes every touch.
      else if (this.fullScreen && this.barsHidden) this.setBarsHidden(false);
    };
    doc.addEventListener("keydown", onKeyDown);
    doc.addEventListener("visibilitychange", onVisibility);
    win?.addEventListener("pagehide", onPageHide);
    const observer = win && "ResizeObserver" in win ? new win.ResizeObserver(() => {
      this.updateRoom();
      this.drawTicks();
      this.lookForEndSoon();
    }) : null;
    for (const element of [root, this.topBar, this.bottomBar]) observer?.observe(element);
    this.leaveWindow = () => {
      doc.removeEventListener("keydown", onKeyDown);
      doc.removeEventListener("visibilitychange", onVisibility);
      win?.removeEventListener("pagehide", onPageHide);
      observer?.disconnect();
    };
  }

  /** The tab is in another window now. What lay over the old one, which may be about to close, is closed, and a comment saved. */
  windowChanged() {
    this.enterWindow();
    this.closeFallbackMenu();
    this.panel?.sheet.destroy();
    this.appearanceHandle?.sheet.destroy();
    const { comment } = this;
    void comment?.handle.sheet.close().then(isClosed => {
      if (isClosed || this.comment !== comment) return;
      // The sheet is in the old window, which may be gone.
      const text = comment.handle.text();
      comment.handle.sheet.destroy();
      this.options.notify("The comment may not be saved, as the tab was moved to another window", text);
    });
  }

  destroy() {
    if (this.destroyed) return;
    this.tellPlace();
    this.destroyed = true;
    this.exitFullScreen();
    this.cancelAreaPick();
    this.stopAdjust();
    this.closeFallbackMenu();
    this.searchAbort?.();
    this.searchAbort = null;
    this.searchStreaming = false;
    this.panel?.sheet.destroy();
    this.panel = null;
    this.appearanceHandle?.sheet.destroy();
    this.appearanceHandle = null;
    if (this.comment) {
      const { handle, target } = this.comment;
      const text = handle.text();
      handle.sheet.destroy();
      void this.saveComment(target, text).catch(error => {
        this.options.notify(`${error instanceof MaybeSaved ? "It isn't known whether the comment was saved" : "The comment couldn't be saved"}: ${reason(error)}`, text);
      });
    }
    clearTimeout(this.hiding);
    clearTimeout(this.reading);
    clearTimeout(this.lookingForEnd);
    this.leaveLayout();
    this.deletions.destroy();
    this.leaveWindow();
    this.endLoadPause();
    this.endScrollPause();
    for (const undo of this.undo.splice(0)) undo();
    this.view?.destroy();
    this.view = null;
    this.options.root.replaceChildren();
    this.options.root.classList.remove("ver-reader");
    delete this.options.root.dataset["theme"];
    this.options.root.style.removeProperty("--ver-brightness");
  }

  /** One at a time, so that a slow reload can't bring back an older state. */
  private inTurn<T>(job: () => Promise<T>): Promise<T> {
    const result = this.jobs.then(job);
    this.jobs = result.catch(() => {});
    return result;
  }

  /**
   * What is shown always comes from the store, also after our own changes: the note may have been
   * changed by a sync or by hand at the same time.
   */
  private reload(): Promise<void> {
    if (this.reloadWaiting) return this.jobs.then(() => {});
    this.reloadWaiting = true;
    return this.inTurn(async () => {
      this.reloadWaiting = false;
      if (!this.book || this.destroyed) return;
      try {
        const { highlights, problems } = await this.options.store.load(this.book);
        this.highlights = highlights;
        this.problems = problems;
        if (this.selectedHighlight && !highlights.some(h => h.id === this.selectedHighlight!.id)) {
          this.selectedHighlight = null;
          this.showHighlightBar();
        }
      } catch (error) {
        this.fail("The highlights couldn't be loaded", error);
        return;
      }
      await this.show();
      if (this.selectedHighlight) this.showHighlightBar();
      this.panel?.refreshHighlights();
    });
  }

  private async show() {
    if (!this.view) return;
    try {
      const placements = await this.view.setHighlights(this.highlights);
      this.placements = new Map(placements.map(placement => [placement.id, placement]));
    } catch (error) {
      if (!this.destroyed) this.fail("The highlights couldn't be shown", error);
      return;
    }
    this.render();
  }

  private pendingFor(capture: Capture): Highlight {
    if (this.pendingCapture?.capture !== capture) {
      this.pendingCapture = { capture, highlight: newHighlight(capture) };
    }
    return this.pendingCapture.highlight;
  }

  private onSelection(capture: Capture | null) {
    if (capture) {
      if (this.adjustHandle || this.areaController) return;
      clearTimeout(this.hiding);
      this.hiding = undefined;
      this.selectionActive = true;
      this.captureHadView = this.view?.capture() !== null;
      // A view can tell of the same selection again. It stays the same highlight, which may be stored although that failed.
      if (this.capture && this.capture.quote === capture.quote && sameAnchor(this.capture.at, capture.at)) capture = this.capture;
      else this.pendingCapture = null;
      this.capture = capture;
      this.unsaved = false;
      if (this.selectedHighlight) this.closeHighlightBar();
      this.showSelectionBar();
    } else {
      this.selectionActive = false;
      if (this.capture) this.hideSoon();
    }
  }

  private clearCapture(clearViewSelection = false) {
    clearTimeout(this.hiding);
    this.hiding = undefined;
    this.capture = null;
    this.pendingCapture = null;
    this.unsaved = false;
    this.selectionActive = false;
    this.captureHadView = false;
    if (clearViewSelection) this.view?.clearSelection();
    this.showSelectionBar();
  }

  private isSelectionGone(): boolean {
    return !this.selectionActive || (this.captureHadView && this.view?.capture() === null);
  }

  private hideSoon() {
    clearTimeout(this.hiding);
    this.hiding = setTimeout(() => {
      // While the finger is down, saving, failed to save, or writing a comment, the capture is still needed.
      if (this.pressing || this.saving || this.unsaved || this.comment) return;
      this.clearCapture();
    }, GRACE);
  }

  private syncLastColor(refresh = true) {
    for (const [color, btn] of this.selectionColorButtons) {
      const isLast = color === this.globalSettings.lastColor;
      btn.classList.toggle("is-selected", isLast);
      // Keep .ver-highlight on the last-used colour button so stage-0 / cross-part helpers find it.
      btn.classList.toggle("ver-highlight", isLast);
    }
    if (refresh) this.showSelectionBar();
  }

  private showSelectionBar() {
    const active = !!this.capture;
    this.selectionBar.classList.toggle("is-hidden", !active);
    for (const [color, btn] of this.selectionColorButtons) {
      const isLast = color === this.globalSettings.lastColor;
      btn.classList.toggle("is-hidden", isLast && !active);
      btn.disabled = !active || this.saving;
    }
    for (const btn of this.selectionActionButtons) {
      btn.disabled = !active || this.saving;
    }
    this.syncBottomChromeMode();
  }

  private showHighlightBar() {
    this.view?.setActiveHighlight(this.selectedHighlight?.id ?? null);
    const highlight = this.adjustHandle ? null : this.selectedHighlight;
    this.highlightBar.classList.toggle("is-hidden", !highlight);
    if (highlight) {
      for (const [color, btn] of this.highlightColorButtons) {
        btn.classList.toggle("is-selected", color === highlight.color);
      }
      const canAdjust = !highlight.area && !!this.placeOf(highlight.id);
      this.highlightAdjustBtn.hidden = !canAdjust;
    }
    this.syncBottomChromeMode();
  }

  private closeHighlightBar() {
    this.selectedHighlight = null;
    this.showHighlightBar();
  }

  private syncBottomChromeMode() {
    const hasPrimaryMode = !this.selectionBar.classList.contains("is-hidden")
      || !this.highlightBar.classList.contains("is-hidden")
      || !this.adjustBar.classList.contains("is-hidden")
      || !this.areaBar.classList.contains("is-hidden");
    this.searchNavBar.classList.toggle("is-hidden", !this.searchNavActive || hasPrimaryMode);
    this.bottomChrome.classList.toggle("has-mode", hasPrimaryMode || this.searchNavActive);
  }

  private onPlace(place: Place) {
    this.endScrollPause();
    this.currentPlace = place;
    this.renderBottomBar(place);
    this.tellPlace(place);
    this.moving = false;
    this.lookForEnd();
  }

  private drawTicks() {
    const width = this.progressSlider.track.clientWidth;
    this.ticks.replaceChildren();
    if (!width) return;
    let last = -Infinity;
    for (const { pos } of this.marks) {
      // Keep every label for previews, but only draw the first tick in a cluster.
      if (pos * width - last < 4) continue;
      const tick = this.ticks.ownerDocument.createElement("span");
      tick.style.left = `${pos * 100}%`;
      this.ticks.append(tick);
      last = pos * width;
    }
  }

  private showPreview() {
    const { pos, from, page: number } = this.preview!;
    const total = from?.page?.total ?? this.currentPlace?.page?.total;
    const page = total ? { number: number ?? pdfPageAt(pos, total).page, total } : null;
    const chapter = this.marks.findLast(mark => mark.pos <= pos)?.label ?? null;
    this.showPosition(pos, chapter, page);
  }

  private renderBottomBar(place: Place) {
    if (this.preview) return;
    this.progressSlider.set(place.pos * 1000);
    this.showPosition(place.pos, place.chapter, place.page);
    this.jumpBackBtn.classList.toggle("is-hidden", this.jumpStack.length === 0);
  }

  private showPosition(pos: number, chapter: string | null, page: Place["page"]) {
    this.progressSlider.fill.style.width = `${pos * 100}%`;
    this.percentEl.textContent = percentText(pos);
    this.chapterEl.textContent = chapter ?? "";
    this.pageEl.textContent = page ? `${page.number} / ${page.total}` : "";
    this.pageEl.hidden = !page;
    this.progressSlider.input.setAttribute("aria-valuetext",
      [chapter, this.pageEl.textContent, this.percentEl.textContent].filter(Boolean).join(", "));
  }

  private onTap(tap: { highlight: string | null }) {
    if (this.adjustHandle || this.areaController) return;
    if (tap.highlight) {
      const highlight = this.highlights.find(h => h.id === tap.highlight) ?? null;
      if (highlight) {
        if (this.capture) this.clearCapture();
        if (this.selectedHighlight?.id !== highlight.id) this.selectedHighlight = highlight;
        this.showHighlightBar();
        return;
      }
    }
    if (this.unsaved || (this.capture && this.isSelectionGone())) { // given up, or the bar would be in the way for good
      this.clearCapture();
      return;
    }
    if (this.selectedHighlight) {
      this.closeHighlightBar();
      return;
    }
    this.setBarsHidden(!this.barsHidden);
  }

  private pushJumpBack(from: Place | null) {
    this.restoringPlace = false; // the owner goes elsewhere
    if (!from) return;
    this.jumpStack.push(from);
    this.jumpBackBtn.classList.remove("is-hidden");
  }

  private async jumpBack() {
    const prev = this.jumpStack.pop();
    this.jumpBackBtn.classList.toggle("is-hidden", this.jumpStack.length === 0);
    if (!prev || !this.view) return;
    try {
      await this.view.goTo(prev.at ?? prev.pos);
    } catch (error) {
      this.fail("Couldn't jump back", error);
    }
  }

  /** Goes there without counting as the owner's own scrolling. */
  private async arriveAt(target: Anchor | number) {
    this.isInterrupted = false;
    this.going++;
    try {
      await this.view?.goTo(target);
    } finally {
      this.going--;
    }
  }

  private async jumpToPos(target: number, from: Place | null) {
    if (!this.view || !this.book) return;
    this.pushJumpBack(from);
    try {
      await this.view.goTo(target);
    } catch (error) {
      if (!this.destroyed) this.fail("The place couldn't be opened", error);
    }
  }

  /**
   * The only way a highlight is added. Returns what the note has under its id then: the store takes an id that it has
   * for added, so that can be another version. Null if the add worked, but the note can't tell. Rejects if the highlight
   * isn't there, with `MaybeSaved` if the add was reported as failed and the note can't tell.
   */
  private async addHighlight(book: BookRef, highlight: Highlight): Promise<Highlight | null> {
    const known = this.problems;
    let failed: { error: unknown } | null = null;
    try {
      await this.options.store.add(book, highlight);
    } catch (error) {
      failed = { error };
    }
    const stored = await this.findStored(book, highlight.id, known);
    if (stored === false) throw failed ? failed.error : new Error("it isn't in the note");
    if (failed) {
      if (!stored) throw new MaybeSaved(reason(failed.error), { cause: failed.error });
      logError("a highlight was added, but reported as failed", failed.error);
    }
    return stored;
  }

  /** Adds a highlight with its comment. Returns the comment that the note has instead, or null if it has this one. */
  private async addCommented(book: BookRef, highlight: Highlight): Promise<string | null> {
    const stored = await this.addHighlight(book, highlight);
    if (!stored) throw new MaybeSaved("the note can't be read");
    return sameComment(stored.comment, highlight.comment) ? null : stored.comment;
  }

  /** The highlight as the note has it, or false. Null if that can't be told, also if it may be in what has become unreadable since `known`. */
  private async findStored(book: BookRef, id: string, known: readonly string[]): Promise<Highlight | false | null> {
    try {
      const { highlights, problems } = await this.options.store.load(book);
      return highlights.find(highlight => highlight.id === id) ?? (problems.some(problem => !known.includes(problem)) ? null : false);
    } catch (error) {
      logError("The highlights couldn't be loaded", error);
      return null;
    }
  }

  /** Saves the selected text as a highlight. It is shown only once it is saved. */
  async highlight(color: Color = this.globalSettings.lastColor): Promise<void> {
    const { capture, book } = this;
    if (!capture || !book || this.saving) return;
    this.saving = true;
    this.showSelectionBar();
    this.setGlobalSettings({ lastColor: color });
    const highlight: Highlight = { ...this.pendingFor(capture), color };
    // The first highlight of a book waits until all notes have been searched, which can take long in a large vault.
    const slow = setTimeout(() => this.say("Saving…"), SLOW);
    try {
      await this.inTurn(async () => {
        const target = this.book ?? book;
        const stored = await this.addHighlight(target, highlight);
        // An earlier try can have been saved after all, in the colour chosen then.
        if (stored && stored.color !== color) await this.options.store.update(target, stored, { color });
      }).finally(() => clearTimeout(slow));
    } catch (error) {
      this.saving = false;
      this.unsaved = this.capture === capture;
      this.showSelectionBar();
      this.fail(error instanceof MaybeSaved ? MAYBE_SAVED : "The highlight was NOT saved", error);
      return;
    }
    this.saving = false;
    if (this.destroyed) return;
    this.finishCapture(capture);
    this.error = "";
    await this.reload();
  }

  /** The capture is a highlight now. Something else may have been selected meanwhile. */
  private finishCapture(capture: Capture) {
    if (this.pendingCapture?.capture === capture) this.pendingCapture = null;
    if (this.capture === capture) {
      clearTimeout(this.hiding);
      this.hiding = undefined;
      this.capture = null;
      this.unsaved = false;
      this.selectionActive = false;
      this.captureHadView = false;
      this.view?.clearSelection();
    }
    this.showSelectionBar();
  }

  private openSelectionComment() {
    const { capture } = this;
    if (!capture) return;
    this.openComment({ ...this.pendingFor(capture), color: this.globalSettings.lastColor }, capture);
  }

  private openSelectedComment() {
    if (this.selectedHighlight) this.openComment(this.selectedHighlight);
  }

  /** With a capture, the highlight isn't in the note yet, as far as we know. */
  private openComment(highlight: Highlight, capture?: Capture) {
    if (!this.book || this.comment) return;
    const { quote, color, comment } = highlight;
    const target: CommentTarget = {
      highlight, saved: capture ? null : comment, attempts: [], waiting: 0, problems: this.problems, abandoned: false,
    };
    if (capture) {
      clearTimeout(this.hiding);
      this.hiding = undefined;
    } else if (this.capture) {
      this.clearCapture();
    }
    const handle = openCommentSheet(this.options.root, {
      quote,
      color,
      initial: comment,
      save: (text, { explicit, replace }, writing) => (replace === undefined
        ? this.saveComment(target, text, explicit, writing)
        : this.replaceComment(target, text, replace, writing)),
      copy: text => void this.copyText(text),
      onAbandon: () => { target.abandoned = true; },
      onClose: () => {
        this.comment = null;
        if (this.destroyed) return;
        // Not before: clearing the selection could take the caret out of the sheet.
        if (capture && target.saved !== null) this.finishCapture(capture);
        else if (capture && !target.abandoned && this.capture === capture && !this.unsaved && this.isSelectionGone()) {
          this.clearCapture();
        }
        if (target.abandoned) void this.showStored(highlight.id, capture);
      },
    });
    this.comment = { handle, target };
  }

  /** After a comment was given up: a write that was reported as failed can have happened. */
  private async showStored(id: string, capture?: Capture) {
    const before = this.highlights;
    await this.reload();
    if (this.destroyed) return;
    // If loading has failed, what is stored is found out before anything is written.
    const loaded = this.highlights !== before;
    const stored = loaded ? this.highlights.find(highlight => highlight.id === id) : undefined;
    if (!stored) {
      if (loaded && capture && this.capture === capture && !this.unsaved && !this.comment && this.isSelectionGone()) {
        this.clearCapture();
      }
      return;
    }
    // The owner may be busy with something else by now.
    if (this.comment || this.panel || this.appearanceHandle || this.adjustHandle || this.areaController) return;
    if (this.capture && this.capture !== capture || this.selectedHighlight && this.selectedHighlight.id !== id) return;
    if (capture) this.finishCapture(capture);
    this.selectedHighlight = stored;
    this.showHighlightBar();
  }

  /**
   * Has the note hold this text as the comment, adding the highlight if it isn't there yet. It always looks in the note
   * first, so it can be called again with any text after a failure. Never overwrites a comment that this sheet neither
   * opened with nor wrote: that is for `replaceComment`, the only other way a comment is written.
   */
  private async saveComment(target: CommentTarget, text: string, explicit = false, writing = (_active: boolean) => {}): Promise<void> {
    const { store } = this.options;
    const { attempts } = target;
    // An empty comment on a selection adds nothing, unless the owner pressed Save.
    const addsNothing = !text && !explicit;
    // After a failure, what the note holds is known only once it is loaded.
    const isDone = () => !attempts.length && (target.saved === null ? addsNothing : text === target.saved);
    if (!target.waiting && isDone()) return;
    await this.commentJob(target, async () => {
      if (isDone()) return;
      const book = this.book!;
      const isNew = target.saved === null;
      const { found, problem } = await this.findCommented(target, book);
      if (target.abandoned) return;
      if (!found && problem) throw new Error(problem); // it may be in what can't be read
      if (!found && !isNew) throw new Error("the highlight isn't in the note any more");
      if (!found && addsNothing) { // the write that failed didn't happen
        attempts.length = 0;
        return;
      }
      if (found?.comment !== text) {
        if (found && ![target.saved ?? "", ...attempts].includes(found.comment)) throw new ChangedElsewhere(found.comment);
        attempts.push(text);
        writing(true);
        try {
          if (found) await store.update(book, found, { comment: text });
          else {
            const other = await this.addCommented(book, { ...target.highlight, comment: text });
            if (other !== null) throw new ChangedElsewhere(other);
          }
        } finally {
          writing(false);
        }
      }
      this.commentSaved(target, text);
    });
  }

  /**
   * "Replace with mine": overwrites the comment that was on screen when the owner pressed it, and no other. Whatever else
   * the note has by now is shown first, also if it is what the sheet was opened with or once wrote.
   */
  private replaceComment(target: CommentTarget, text: string, shown: string, writing: (active: boolean) => void): Promise<void> {
    return this.commentJob(target, async () => {
      const book = this.book!;
      const { found, problem } = await this.findCommented(target, book);
      if (target.abandoned) return;
      if (!found) throw new Error(problem ?? "the highlight isn't in the note any more");
      if (found.comment !== text) {
        if (found.comment !== shown) throw new ChangedElsewhere(found.comment);
        target.attempts.push(text); // for an ordinary save after this one, should it fail
        writing(true);
        try {
          await this.options.store.update(book, found, { comment: text });
        } finally {
          writing(false);
        }
      }
      this.commentSaved(target, text);
    });
  }

  /** The highlight of a comment sheet as the note has it now, and what has become unreadable since the sheet was opened. */
  private async findCommented({ highlight: { id }, problems: before }: CommentTarget, book: BookRef) {
    const { highlights, problems } = await this.options.store.load(book);
    return { found: highlights.find(highlight => highlight.id === id), problem: problems.find(problem => !before.includes(problem)) };
  }

  /** The note has this text now. */
  private commentSaved(target: CommentTarget, text: string) {
    target.saved = text;
    target.attempts.length = 0;
    if (this.selectedHighlight?.id === target.highlight.id) this.selectedHighlight = { ...this.selectedHighlight, comment: text };
    this.error = "";
  }

  private async commentJob(target: CommentTarget, job: () => Promise<void>): Promise<void> {
    target.waiting++;
    try {
      await this.inTurn(async () => { if (!target.abandoned) await job(); });
    } catch (error) {
      logError("a comment can't be saved", error);
      throw error;
    } finally {
      target.waiting--;
    }
    void this.reload();
  }

  private async recolorSelected(color: Color) {
    const initial = this.selectedHighlight;
    const { book } = this;
    if (!initial || !book) return;
    const targetId = initial.id;
    const tracked = { id: targetId, current: initial };
    this.trackedHighlights.add(tracked);
    this.setGlobalSettings({ lastColor: color });
    try {
      await this.inTurn(async () => {
        const shown = tracked.current;
        if (shown.color === color) return;
        const targetBook = this.book ?? book;
        const updated: Highlight = { ...shown, color };
        let committed: Highlight;
        try {
          await this.options.store.update(targetBook, shown, { color });
          committed = updated;
        } catch (error) {
          let latest: Highlight | undefined;
          try {
            const { highlights } = await this.options.store.load(targetBook);
            latest = highlights.find(h => h.id === targetId);
          } catch (loadError) {
            logError("The highlights couldn't be loaded", loadError);
          }
          if (latest && sameHighlight(latest, updated)) {
            logError("The highlight couldn't be changed", error);
            committed = latest;
          } else throw error;
        }
        if (this.selectedHighlight === shown) {
          this.selectedHighlight = committed;
          this.showHighlightBar();
        }
        for (const entry of this.trackedHighlights) {
          if (entry !== tracked && entry.id === targetId && sameHighlight(entry.current, shown)) {
            entry.current = committed;
          }
        }
      });
    } catch (error) {
      this.fail("The highlight couldn't be changed", error);
      await this.reload();
      this.dropStale();
      return;
    } finally {
      this.trackedHighlights.delete(tracked);
    }
    this.error = "";
    await this.reload();
  }

  /** Its bar is for the highlight as the owner saw it. If the note has another one by now, they can tap that. */
  private dropStale() {
    const shown = this.selectedHighlight;
    const stored = this.highlights.find(highlight => highlight.id === shown?.id);
    if (shown && stored && !sameHighlight(shown, stored)) this.closeHighlightBar();
  }

  private async deleteSelected() {
    const initial = this.selectedHighlight;
    const { book } = this;
    if (!initial || !book || this.deleting.has(initial.id)) return;
    const tracked = { id: initial.id, current: initial };
    const known = this.problems;
    this.trackedHighlights.add(tracked);
    this.deleting.add(initial.id);
    const targetBook = this.book ?? book;
    try {
      await this.inTurn(async () => {
        try {
          await this.options.store.remove(targetBook, tracked.current);
        } catch (error) {
          if (await this.findStored(targetBook, initial.id, known) !== false) throw error;
          logError("The highlight couldn't be removed", error);
        }
      });
    } catch (error) {
      this.fail("The highlight couldn't be removed", error);
      if (!this.destroyed) await this.reload();
      this.dropStale();
      return;
    } finally {
      this.trackedHighlights.delete(tracked);
      this.deleting.delete(initial.id);
    }
    if (this.destroyed) return;
    if (this.selectedHighlight?.id === initial.id) this.closeHighlightBar();
    this.error = "";
    this.deletions.add(tracked.current);
    await this.reload();
  }

  private async restoreDeleted(deletion: Deletion) {
    const { book } = this;
    if (!book) return;
    try {
      await this.deletions.restore(deletion, () => this.inTurn(() => this.addDeleted(this.book ?? book, deletion)));
    } catch (error) {
      this.fail(error instanceof MaybeSaved ? MAYBE_SAVED : "The highlight couldn't be restored", error);
      return;
    }
    this.error = "";
    if (!this.destroyed) await this.reload();
  }

  /** The note may have it again, from another device. No comment is lost, neither that one nor the deleted one. */
  private async addDeleted(book: BookRef, deletion: Deletion) {
    const { highlight } = deletion;
    if (await this.addCommented(book, highlight) === null || !highlight.comment) return;
    deletion.copy ??= { ...highlight, id: newId() };
    if (await this.addCommented(book, deletion.copy) !== null) throw new Error("its comment was changed in the note meanwhile");
    this.options.notify("The highlight was back already, with another comment. Both are there now.");
  }

  private startAdjust() {
    const shown = this.selectedHighlight;
    if (!shown || !this.view || shown.area) return;
    if (this.areaController) this.cancelAreaPick();
    if (this.capture) this.clearCapture(true);
    this.stopAdjust();
    try {
      this.adjustHandle = this.view.adjust(shown.id, capture => {
        this.adjustedCapture = capture;
      });
    } catch (error) {
      this.fail("The highlight couldn't be adjusted", error);
      return;
    }
    const state = { id: shown.id, current: shown };
    this.adjustingState = state;
    this.trackedHighlights.add(state);
    this.adjustedCapture = null;
    this.highlightBar.classList.add("is-hidden");
    this.adjustBar.classList.remove("is-hidden");
    this.syncBottomChromeMode();
  }

  private cancelAdjust() {
    this.stopAdjust();
    this.showHighlightBar();
  }

  private stopAdjust() {
    this.adjustHandle?.stop();
    this.adjustHandle = null;
    if (this.adjustingState) {
      this.trackedHighlights.delete(this.adjustingState);
      this.adjustingState = null;
    }
    this.adjustedCapture = null;
    this.adjustBar.classList.add("is-hidden");
    this.syncBottomChromeMode();
  }

  private async finishAdjust() {
    const state = this.adjustingState;
    const capture = this.adjustedCapture;
    const { book } = this;
    // Detach before stopAdjust so any queued recolour still updates state before our inTurn runs.
    this.adjustingState = null;
    this.stopAdjust();
    this.closeHighlightBar();
    if (!state || !capture || !book) {
      if (state) this.trackedHighlights.delete(state);
      return;
    }
    const targetBook = this.book ?? book;
    const change: HighlightChange = {
      quote: capture.quote,
      before: capture.before,
      after: capture.after,
      chapter: capture.chapter,
      at: capture.at,
      pos: capture.pos,
    };
    try {
      await this.inTurn(async () => {
        const shown = state.current;
        const expected: Highlight = { ...shown, ...change };
        try {
          await this.options.store.update(targetBook, shown, change);
        } catch (error) {
          let latest: Highlight | undefined;
          try {
            const { highlights } = await this.options.store.load(targetBook);
            latest = highlights.find(h => h.id === state.id);
          } catch (loadError) {
            logError("The highlights couldn't be loaded", loadError);
          }
          if (!latest || !sameHighlight(latest, expected)) throw error;
          logError("The highlight couldn't be adjusted", error);
        }
      });
    } catch (error) {
      this.fail("The highlight couldn't be adjusted", error);
      await this.reload();
      return;
    } finally {
      this.trackedHighlights.delete(state);
    }
    this.error = "";
    await this.reload();
  }

  async startAreaPick(): Promise<void> {
    if (!this.view?.pickArea || !this.book || this.areaController) return;
    if (this.adjustHandle) this.stopAdjust();
    if (this.selectedHighlight) this.closeHighlightBar();
    if (this.capture) this.clearCapture(true);
    const controller = new AbortController();
    this.areaController = controller;
    this.areaBar.classList.remove("is-hidden");
    this.syncBottomChromeMode();
    let capture: Capture | null = null;
    try {
      capture = await this.view.pickArea(controller.signal);
    } catch (error) {
      if (!controller.signal.aborted) this.fail("The area couldn't be highlighted", error);
    } finally {
      if (this.areaController === controller) {
        this.areaController = null;
        this.areaBar.classList.add("is-hidden");
        this.syncBottomChromeMode();
      }
    }
    if (!capture || controller.signal.aborted || !this.book || this.destroyed) return;
    const highlight: Highlight = { ...newHighlight(capture), color: this.globalSettings.lastColor, area: true };
    try {
      await this.inTurn(() => this.addHighlight(this.book!, highlight));
    } catch (error) {
      this.fail(error instanceof MaybeSaved ? MAYBE_SAVED : "The area highlight was NOT saved", error);
      return;
    }
    this.error = "";
    await this.reload();
  }

  private cancelAreaPick() {
    if (!this.areaController) return;
    this.areaController.abort();
    this.areaController = null;
    this.areaBar.classList.add("is-hidden");
    this.syncBottomChromeMode();
  }

  private async copyText(text: string) {
    try {
      if (this.options.copyText) await this.options.copyText(text);
      else await navigator.clipboard.writeText(text);
      this.options.notify("Copied.");
    } catch (error) {
      this.fail("The text couldn't be copied", error);
    }
  }

  private translate(quote: string) {
    const lang = (this.options.language?.() || "en").trim() || "en";
    const shortened = quote.length > TRANSLATE_LIMIT;
    // Not in the middle of a surrogate pair, which no URL can hold.
    const text = shortened ? quote.slice(0, TRANSLATE_LIMIT).replace(/[\uD800-\uDBFF]$/, "") : quote;
    if (shortened) this.options.notify("The text was shortened for Google Translate.");
    const url = `https://translate.google.com/?sl=auto&tl=${encodeURIComponent(lang)}&op=translate&text=${encodeURIComponent(text)}`;
    if (this.options.openExternal) this.options.openExternal(url);
    else this.options.root.ownerDocument.defaultView?.open(url, "_blank", "noopener");
  }

  private async openLibrary() {
    if (!this.options.openLibrary) return;
    try {
      await this.options.openLibrary();
    } catch (error) {
      logError("the library can't be opened", error);
      this.options.notify(`The library couldn't be opened: ${reason(error)}`);
    }
  }

  private async setShelf(change: { shelf?: Shelf | null; favorite?: boolean }) {
    if (!this.book) return;
    ++this.shelfVersion;
    try {
      await this.options.store.setShelf(this.book, change);
      if (change.shelf !== undefined) this.shelf = change.shelf;
      if (change.favorite !== undefined) this.favorite = change.favorite;
      this.updateEndBanner();
    } catch (error) {
      this.fail("The shelf couldn't be updated", error);
    }
  }

  private openPanel(tab: PanelTab) {
    if (this.panel) {
      this.panel.setTab(tab);
      return;
    }
    if (tab === "search" && this.searchNavActive) {
      this.closeSearchNav();
    }
    this.panel = openPanelSheet(this.options.root, {
      title: this.book?.title ?? this.options.name,
      initialTab: tab,
      toc: this.toc,
      currentChapter: () => this.currentPlace?.chapter ?? null,
      getHighlights: () => ({
        highlights: this.highlights,
        placements: this.placements,
        problems: this.problems,
      }),
      onGoToToc: at => {
        if (!this.view) return;
        this.pushJumpBack(this.currentPlace ?? this.view.place());
        void this.view.goTo(at).catch(error => {
          if (!this.destroyed) this.fail("The chapter couldn't be opened", error);
        });
      },
      onGoToHighlight: (_highlight, at) => {
        if (!this.view) return;
        this.pushJumpBack(this.currentPlace ?? this.view.place());
        void this.view.goTo(at).catch(error => {
          if (!this.destroyed) this.fail("The highlight couldn't be opened", error);
        });
      },
      search: (query, signal) => (this.view ? this.view.search(query, signal) : (async function* () {})()),
      coversText: left => (rightOfText(this.container) ?? 0) > left,
      onSelectHit: (hits, index, handoff) => {
        if (handoff) {
          this.searchAbort?.();
          this.searchAbort = handoff.abort;
          this.searchStreaming = handoff.searching;
        }
        this.searchHits = hits;
        this.searchIndex = index;
        void this.goToMatch();
        if (handoff) this.showSearchNav();
      },
      onSearchUpdate: (hits, done, error) => {
        if (this.destroyed || !this.searchNavActive) return;
        this.searchHits = hits;
        if (done) {
          this.searchStreaming = false;
          this.searchAbort = null;
        }
        this.updateSearchNav();
        if (error) this.options.notify(`The search stopped before the end of the book: ${reason(error)}`);
      },
      onClearMark: () => this.closeSearchNav(),
      onClose: () => {
        this.panel = null;
        // Enter goes on to the next match, as it did in the panel.
        if (this.searchNavActive && !this.searchNavBar.classList.contains("is-hidden")) this.searchNextBtn.element.focus({ preventScroll: true });
      },
    });
  }

  private showSearchNav() {
    if (this.areaController) this.cancelAreaPick();
    if (this.adjustHandle) this.stopAdjust();
    if (this.selectedHighlight) this.closeHighlightBar();
    if (this.capture) this.clearCapture(true);
    this.searchNavActive = true;
    this.updateSearchNav();
    this.syncBottomChromeMode();
  }

  private updateSearchNav() {
    const total = this.searchHits.length;
    this.searchNavCount.textContent = total ? `${this.searchIndex + 1} / ${total}${this.searchStreaming ? "…" : ""}` : "No results";
    this.searchPrevBtn.element.disabled = total === 0;
    this.searchNextBtn.element.disabled = total === 0;
  }

  private async stepSearchHit(delta: number) {
    const total = this.searchHits.length;
    if (!total) return;
    this.searchIndex = ((this.searchIndex + delta) % total + total) % total;
    this.updateSearchNav();
    await this.goToMatch();
  }

  /** All matches of a search are one jump, and so is another search from where the last one led. */
  private async goToMatch() {
    const { view, searchHits: hits, searchJump: last } = this;
    const hit = hits[this.searchIndex];
    if (!hit || !view) return;
    const goesOn = !!last && this.jumpStack.at(-1) === last.from && (last.hits === hits || !last.isLeft);
    const from = goesOn ? last.from : this.currentPlace ?? view.place();
    if (!goesOn) this.pushJumpBack(from);
    this.searchJump = from && { from, hits, isLeft: false };
    view.mark(hit.at);
    try {
      await this.arriveAt(hit.at);
    } catch (error) {
      if (!this.destroyed) this.fail("The match couldn't be opened", error);
    }
  }

  private closeSearchNav() {
    this.searchAbort?.();
    this.searchAbort = null;
    this.searchStreaming = false;
    this.searchNavActive = false;
    this.searchHits = [];
    this.searchIndex = -1;
    this.view?.mark(null);
    this.syncBottomChromeMode();
  }

  private openAppearance() {
    if (this.appearanceHandle) return;
    this.appearanceHandle = openAppearanceSheet(this.options.root, {
      format: this.format,
      global: this.globalSettings,
      pdf: this.pdfSettings,
      onChangeGlobal: patch => this.setGlobalSettings(patch),
      onChangePdf: patch => this.setPdfSettings(patch),
      onClose: () => {
        this.appearanceHandle = null;
      },
    });
  }

  private get globalSettings(): GlobalSettings { return this.settings.global; }
  private get pdfSettings(): PdfBookSettings {
    return this.sha256 ? this.settings.book(this.sha256) : { ...DEFAULT_PDF_SETTINGS, ...this.early };
  }

  private setGlobalSettings(patch: Partial<GlobalSettings>) {
    this.settings.change(patch);
  }

  private setPdfSettings(patch: Partial<PdfBookSettings>) {
    if (this.sha256) this.settings.changeBook(this.sha256, patch);
    else this.early = { ...this.early, ...patch };
  }

  private applySettings({ brightness, lastColor, ...appearance }: Partial<GlobalSettings & PdfBookSettings>) {
    if (appearance.theme !== undefined || brightness !== undefined) this.applyThemeAndBrightness();
    if (lastColor !== undefined) this.syncLastColor();
    if (!this.view || !Object.keys(appearance).length) return;
    void this.view.setAppearance(this.appearance()).then(() => this.lookForEndSoon()).catch(error => {
      if (!this.destroyed) this.fail("The appearance couldn't be changed", error);
    });
  }

  private applyThemeAndBrightness() {
    const { root } = this.options;
    if (this.globalSettings.theme === "obsidian") delete root.dataset["theme"];
    else root.dataset["theme"] = this.globalSettings.theme;
    root.style.setProperty("--ver-brightness", String(this.globalSettings.brightness));
  }

  private async openMenu(event: MouseEvent) {
    if (this.menuWaits) return;
    const doc = this.options.root.ownerDocument;
    const button = event.currentTarget instanceof doc.defaultView!.HTMLElement ? event.currentTarget : null;
    const anchor = button
      ? button.getBoundingClientRect()
      : { right: event.clientX, bottom: event.clientY };
    if (this.book && (this.shelf === undefined || this.favorite === undefined)) {
      // Not for long, though: in a large vault this can take a while, and the menu has more than the shelf.
      this.menuWaits = true;
      await Promise.race([this.needShelf(), new Promise(resolve => setTimeout(resolve, SLOW))]);
      this.menuWaits = false;
      if (this.destroyed) return;
    }
    const items: MenuAction[] = [];
    const { shelf, favorite } = this; // as the menu shows them, if known: a choice changes that, whatever a sync brings meanwhile
    if (this.book) {
      items.push(
        {
          label: "To Read",
          icon: "book-marked",
          ...(shelf !== undefined && { checked: shelf === "to-read" }),
          onClick: () => void this.setShelf({ shelf: shelf === "to-read" ? null : "to-read" }),
        },
        {
          label: "Reading Now",
          icon: "book-open",
          ...(shelf !== undefined && { checked: shelf === "reading-now" }),
          onClick: () => void this.setShelf({ shelf: shelf === "reading-now" ? null : "reading-now" }),
        },
        {
          label: "Have Read",
          icon: "check-circle",
          ...(shelf !== undefined && { checked: shelf === "have-read" }),
          onClick: () => void this.setShelf({ shelf: shelf === "have-read" ? null : "have-read" }),
        },
        {
          label: "Favorite",
          icon: "star",
          ...(favorite !== undefined && { checked: favorite }),
          onClick: () => void this.setShelf({ favorite: !favorite }),
        },
      );
      if (this.options.openNote) {
        const book = this.book;
        items.push({
          label: "Open book note",
          icon: "file-text",
          onClick: () => void this.options.openNote!(book),
        });
      }
    }
    if (this.view?.pickArea) {
      items.push({
        label: "Highlight area",
        icon: "square",
        onClick: () => void this.startAreaPick(),
      });
    }
    if (this.options.copyReport) {
      items.push({
        label: "Copy test report",
        icon: "clipboard",
        onClick: () => void this.options.copyReport!(),
      });
    }

    if (this.options.openMenu) {
      this.options.openMenu(event, items, button ?? undefined);
      return;
    }
    this.showFallbackMenu(anchor, items);
  }

  private showFallbackMenu(anchor: { right: number; bottom: number }, items: readonly MenuAction[]) {
    this.closeFallbackMenu();
    const doc = this.options.root.ownerDocument;
    let onHide: (() => void) | null = null;
    let guard: MenuGuard | undefined;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        close();
      }
    };
    const close = () => {
      const menu = this.fallbackMenu;
      this.fallbackMenu = null;
      const cleanup = this.cleanupFallbackMenu;
      this.cleanupFallbackMenu = null;
      cleanup?.();
      menu?.remove();
      const cb = onHide;
      onHide = null;
      cb?.();
    };
    const adapter = {
      hide: close,
      onHide: (callback: () => void) => { onHide = callback; },
    };
    guard = showGuardedMenu(doc, adapter, () => {
      const menu = doc.createElement("div");
      menu.className = "menu ver-menu";
      menu.setAttribute("role", "menu");
      for (const item of items) {
        const btn = doc.createElement("button");
        btn.type = "button";
        btn.className = "menu-item";
        btn.setAttribute("role", "menuitem");
        btn.textContent = item.label;
        if (item.checked) {
          btn.classList.add("is-checked");
          btn.setAttribute("aria-checked", "true");
        }
        btn.addEventListener("click", () => {
          guard?.disarm();
          close();
          item.onClick();
        });
        menu.append(btn);
      }
      menu.style.top = `${Math.max(8, anchor.bottom + 4)}px`;
      menu.style.right = `${Math.max(8, (doc.defaultView?.innerWidth ?? 800) - anchor.right)}px`;
      doc.body.append(menu);
      this.fallbackMenu = menu;
      doc.addEventListener("keydown", onKey, true);
    });
    if (!this.fallbackMenu) {
      doc.removeEventListener("keydown", onKey, true);
      guard.disarm();
      return;
    }
    this.cleanupFallbackMenu = () => {
      guard?.disarm();
      doc.removeEventListener("keydown", onKey, true);
    };
  }

  private closeFallbackMenu() {
    this.cleanupFallbackMenu?.();
    this.cleanupFallbackMenu = null;
    this.fallbackMenu?.remove();
    this.fallbackMenu = null;
  }

  private renderBanners() {
    const doc = this.options.root.ownerDocument;
    this.bannersEl.replaceChildren();

    const makeBanner = (className: string, text: string) => {
      const bar = doc.createElement("div");
      bar.className = `ver-banner ${className}`;
      const label = doc.createElement("span");
      label.className = "ver-banner-text";
      label.textContent = text;
      bar.append(label);
      this.bannersEl.append(bar);
      return bar;
    };

    const addButton = (bar: HTMLElement, label: string, onClick: () => void, isMain = false) => {
      const button = doc.createElement("button");
      button.type = "button";
      button.className = isMain ? "mod-cta ver-banner-action" : "ver-banner-action";
      button.textContent = label;
      button.addEventListener("click", onClick);
      bar.append(button);
      return button;
    };

    const { keeper } = this;
    if (keeper?.offer) {
      const { place, isOwn } = keeper.offer;
      const bar = makeBanner("is-continue", `Go to ${percentText(place.pos)}, ${isOwn ? "where you were" : `from ${place.device}`}`);
      addButton(bar, "Go", () => {
        keeper.answer(true);
        this.pushJumpBack(this.currentPlace ?? this.view?.place() ?? null);
        void this.goToSpot(place).catch(error => {
          if (!this.destroyed) this.fail("The place couldn't be opened", error);
        });
      }, true);
      addButton(bar, "Dismiss", () => keeper.answer(false));
    }

    // Those that can be undone for some seconds share a line, and Undo is for the last of them.
    const offered = this.deletions.all.filter(({ state }) => state === "offered");
    const last = offered.at(-1);
    if (last) {
      const bar = makeBanner("is-undo", offered.length === 1 ? "Highlight deleted." : `${offered.length} highlights deleted.`);
      addButton(bar, "Undo", () => void this.restoreDeleted(last), true);
    }
    for (const deletion of this.deletions.all) {
      if (deletion.state === "offered") continue;
      const isFailed = deletion.state === "failed";
      const bar = makeBanner("is-undo", isFailed ? "A deleted highlight couldn't be restored." : "Highlight deleted.");
      addButton(bar, "Undo", () => void this.restoreDeleted(deletion), true).disabled = !isFailed;
      if (isFailed) addButton(bar, "Dismiss", () => this.deletions.drop(deletion));
    }

    if (this.endBannerVisible) {
      const bar = makeBanner("is-end", "Finished reading?");
      addButton(bar, "Have Read", () => void this.setShelf({ shelf: "have-read" }), true);
      addButton(bar, "Dismiss", () => {
        this.endBannerDismissed = true;
        this.endBannerVisible = false;
        this.renderBanners();
      });
    }
  }

  private placeOf(id: string): Anchor | null {
    const placement = this.placements.get(id);
    if (placement?.state === "moved") return placement.at;
    return placement?.state === "exact" ? this.highlights.find(highlight => highlight.id === id)?.at ?? null : null;
  }

  /** Scrolls to a highlight, once the book is open. */
  async goToHighlight(id: string): Promise<void> {
    if (!this.keeper) this.hasMoved = true; // not to the saved place first
    await this.open();
    await this.jobs;
    const isKnown = () => this.highlights.some(highlight => highlight.id === id);
    if (this.view && !this.destroyed && !isKnown()) { // its note may not have been found yet
      this.say("Looking for the highlight…");
      try {
        await this.options.store.searched();
      } catch (error) {
        if (!this.destroyed) this.fail("The highlight couldn't be looked for", error);
        return;
      }
      await this.reload();
    }
    let at = this.placeOf(id);
    // A page that couldn't be read then may be readable now. The view only looks again when it is asked.
    if (!at && isKnown()) {
      await this.inTurn(() => this.show());
      at = this.placeOf(id);
    }
    if (!this.view || this.destroyed) return; // the reason is on screen
    if (!isKnown()) return this.options.notify("This highlight isn't in the book's note any more.");
    if (!at) return this.options.notify("This highlight couldn't be placed in the book.");
    this.pushJumpBack(this.currentPlace ?? this.view.place());
    try {
      await this.arriveAt(at);
    } catch (error) {
      this.fail("The highlight couldn't be opened", error);
    }
  }

  /** Goes to a part of the book, from 0 to 1, once it is open. */
  async goToPos(pos: number): Promise<void> {
    if (!this.keeper) this.hasMoved = true; // not to the saved place first
    await this.open();
    if (!this.view || this.destroyed) return; // the reason is on screen
    this.pushJumpBack(this.currentPlace ?? this.view.place());
    try {
      await this.arriveAt(pos);
    } catch (error) {
      if (!this.destroyed) this.fail("The place couldn't be opened", error);
    }
  }

  private appearance(): Appearance {
    return toAppearance(this.globalSettings, this.pdfSettings);
  }

  /** Shows what went wrong. Also if the book was closed meanwhile, over whatever is on screen then. */
  private fail(what: string, error: unknown) {
    logError(what, error);
    this.error = `${what}: ${reason(error)}`;
    this.render();
    this.options.notify(this.error);
  }

  /** Shows the error, or else what the owner should know about the highlights. */
  private render() {
    if (this.destroyed) return;
    const words: string[] = [];
    if (this.error) words.push(this.error);
    const { unplaced } = this.numbers();
    if (unplaced) words.push(count(unplaced, "highlight", "highlights") + " couldn't be placed in the book.");
    if (this.problems.length) {
      words.push(count(this.problems.length, "highlight", "highlights") + " in the book's notes couldn't be read.");
    }
    this.say(words.join(" "));
    this.message.classList.toggle("is-error", !!this.error);
    this.message.title = this.problems.join("\n");
  }

  /** For the test report. Only numbers. */
  numbers() {
    const states = this.highlights.map(({ id }) => this.placements.get(id)?.state ?? "unplaced");
    const of = (wanted: Placement["state"]) => states.filter(state => state === wanted).length;
    return {
      zoom: this.format === "pdf" ? this.pdfSettings.zoom : this.globalSettings.fontSize,
      opening: this.opening,
      exact: of("exact"),
      moved: of("moved"),
      unplaced: of("unplaced"),
      unreadable: this.problems.length,
      width: this.container.clientWidth,
      height: this.container.clientHeight,
    };
  }

  private say(text: string) {
    this.message.textContent = text;
  }
}
