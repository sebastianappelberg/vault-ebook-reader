// Library UI (Books & Quotes). Imports no `obsidian`, so it runs in both Obsidian and the Playwright harness.
import { quoteReference } from "../shared/reference";
import type { BookNote, BookRef, Color, LibraryBook, Point, SavedPlace, Services, Shelf } from "../contract";
import { sha256Hex, takeProgress } from "../shared";
import { COLORS, iconButton, logError, openSheet, segmented, type Sheet } from "../ui";
import { renderFallbackCover } from "./cover";
import {
  buildBookItems, buildQuotes, filterAndSortBooks, filterAndSortQuotes, findDetachedMatches, groupBooks, quoteBookOptions,
  type BookItem, type DetachedMatch, type QuoteItem,
} from "./match";
import {
  bookGeneration, loadPrefs, savePrefs,
  type BookGroup, type BookSort, type LibraryPrefs, type QuoteSort, type ShelfFilter,
} from "./state";

export interface LibraryMenuItem {
  label: string;
  /** Begins a part of the menu with this above it. */
  heading?: string;
  icon?: string;
  checked?: boolean;
  onClick(): void;
}

export interface BookFileStamp {
  size: number;
  mtime: number;
  gen?: number;
}

export interface LibraryHost {
  services: Services;
  openNote(notePath: string): Promise<void>;
  revealInFiles(bookPath: string): Promise<void>;
  readBook(bookPath: string): Promise<ArrayBuffer>;
  fileStamp?(bookPath: string): BookFileStamp | null;
  notify(message: string): void;
  /** `title` says what the menu is for where that can't be seen, such as the book. */
  showMenu?(anchor: { x: number; y: number } | HTMLElement, items: LibraryMenuItem[], title?: string): void;
  storage?: Pick<Storage, "getItem" | "setItem"> | null;
}

const SHELF_CHOICES: readonly { value: ShelfFilter; label: string }[] = [
  { value: "all", label: "All" },
  { value: "to-read", label: "To Read" },
  { value: "reading-now", label: "Reading Now" },
  { value: "have-read", label: "Have Read" },
  { value: "favorites", label: "Favorites" },
];

const SORT_CHOICES: readonly { value: BookSort; label: string }[] = [
  { value: "recent", label: "Recently read" },
  { value: "title", label: "Title" },
  { value: "author", label: "Author" },
  { value: "added", label: "Date added" },
];

const GROUP_CHOICES: readonly { value: BookGroup; label: string }[] = [
  { value: "none", label: "No grouping" },
  { value: "author", label: "By author" },
  { value: "format", label: "By format" },
];

const QUOTE_SORT_CHOICES: readonly { value: QuoteSort; label: string }[] = [
  { value: "newest", label: "Newest first" },
  { value: "book", label: "By book" },
];

const COLOR_ORDER = Object.keys(COLORS) as Color[];
const LONG_PRESS_MS = 500;
const MOVE_CANCEL_PX = 10;

function shelfLabel(shelf: Shelf): string {
  return SHELF_CHOICES.find(choice => choice.value === shelf)!.label;
}

function progressPercent(place: SavedPlace | null): number | null {
  if (!place || typeof place.pos !== "number" || !Number.isFinite(place.pos)) return null;
  return Math.max(0, Math.min(100, Math.round(place.pos * 100)));
}

function colorLabel(color: Color): string {
  return color[0]!.toUpperCase() + color.slice(1);
}

function errorMessage(error: unknown): string {
  return error instanceof Error && error.message ? error.message : String(error);
}

export class LibraryUI {
  private readonly doc: Document;
  private readonly root: HTMLElement;
  private readonly host: LibraryHost;
  private readonly unsubs: (() => void)[] = [];

  private prefs: LibraryPrefs;
  private bookSearch = "";
  private quoteSearch = "";
  private quoteColor: Color | "all" = "all";
  private quoteBookKey: string | "all" = "all";

  private books: LibraryBook[] = [];
  private notes: BookNote[] = [];
  private places = new Map<string, SavedPlace>();
  private dismissedMatches = new Set<string>();
  private selectedMatchPaths = new Map<string, string>();
  private connectingNotes = new Set<string>();
  private loadError = "";

  private destroyed = false;
  private refreshQueued = false;
  private reloadSeq = 0;
  private activeSheet: Sheet | null = null;
  private suppressClickPath: string | null = null;
  private suppressClickUntil = 0;
  private suppressContextUntil = 0;
  private suppressMenuClick = false;
  private pressTimer: ReturnType<typeof setTimeout> | null = null;
  private menuReleaseTimer: ReturnType<typeof setTimeout> | null = null;

  private readonly booksPane: HTMLElement;
  private readonly quotesPane: HTMLElement;
  private readonly shelfButtons = new Map<ShelfFilter, HTMLButtonElement>();
  private readonly errorBanner: HTMLElement;
  private readonly connectList: HTMLElement;
  private readonly booksScroll: HTMLElement;
  private readonly booksContent: HTMLElement;
  private readonly quoteBookSelect: HTMLSelectElement;
  private readonly colorButtons = new Map<Color | "all", HTMLButtonElement>();
  private readonly quotesScroll: HTMLElement;
  private readonly arranged = new WeakMap<HTMLElement, Map<string, HTMLElement>>();

  constructor(container: HTMLElement, host: LibraryHost) {
    this.doc = container.ownerDocument;
    this.host = host;
    this.prefs = loadPrefs(host.storage);

    container.replaceChildren();
    this.root = this.make(container, "div", "ver-library");

    // Header: Books / Quotes switcher + menu button
    const header = this.make(this.root, "div", "ver-library-header");
    segmented(header, {
      label: "Library view",
      choices: [
        { value: "books" as const, label: "Books" },
        { value: "quotes" as const, label: "Quotes" },
      ],
      value: this.prefs.tab,
      onChange: tab => {
        this.updatePrefs({ tab });
        this.applyTab();
      },
    });
    this.make(header, "div", "ver-library-header-spacer");
    const menuBtn = iconButton(header, {
      icon: "more-vertical",
      label: "Library menu",
      onClick: () => this.openLibraryMenu(menuBtn.element),
    });

    // Books pane
    this.booksPane = this.make(this.root, "div", "ver-library-pane");
    const bookControls = this.make(this.booksPane, "div", "ver-library-controls");

    const shelfRow = this.make(bookControls, "div", "ver-shelf-tabs");
    shelfRow.setAttribute("role", "group");
    shelfRow.setAttribute("aria-label", "Shelves");
    for (const choice of SHELF_CHOICES) {
      const btn = this.make(shelfRow, "button", "ver-chip");
      btn.type = "button";
      btn.textContent = choice.label;
      btn.setAttribute("aria-pressed", String(this.prefs.shelf === choice.value));
      btn.addEventListener("click", () => {
        this.updatePrefs({ shelf: choice.value });
        this.syncShelfButtons();
        this.renderBooks();
      });
      this.shelfButtons.set(choice.value, btn);
    }

    const bookToolbar = this.make(bookControls, "div", "ver-library-toolbar");
    this.createSearchBox(bookToolbar, "Search books", "Clear book search", value => {
      this.bookSearch = value;
      this.renderBooks();
    });

    const arrangeBtn = iconButton(bookToolbar, {
      icon: "sliders-horizontal",
      label: "Sort and group",
      onClick: () => this.openArrangeMenu(arrangeBtn.element),
    });
    // Not in that menu, which would then be too long for a phone to show at once.
    const viewBtn = iconButton(bookToolbar, {
      icon: this.prefs.viewMode === "grid" ? "list" : "layout-grid",
      label: this.prefs.viewMode === "grid" ? "List view" : "Grid view",
      onClick: () => {
        const next = this.prefs.viewMode === "grid" ? "list" : "grid";
        this.updatePrefs({ viewMode: next });
        viewBtn.set(next === "grid" ? "list" : "layout-grid", next === "grid" ? "List view" : "Grid view");
        this.renderBooks();
      },
    });

    this.errorBanner = this.make(this.booksPane, "div", "ver-library-error");
    this.errorBanner.hidden = true;
    this.booksScroll = this.make(this.booksPane, "div", "ver-library-scroll");
    this.connectList = this.make(this.booksScroll, "div", "ver-connect-list");
    this.booksContent = this.make(this.booksScroll, "div", "ver-books-content");

    // Quotes pane
    this.quotesPane = this.make(this.root, "div", "ver-library-pane");
    const quoteControls = this.make(this.quotesPane, "div", "ver-library-controls");
    const quoteToolbar = this.make(quoteControls, "div", "ver-library-toolbar");

    this.createSearchBox(quoteToolbar, "Search quotes", "Clear quote search", value => {
      this.quoteSearch = value;
      this.renderQuotes();
    });

    this.quoteBookSelect = this.make(quoteToolbar, "select", "dropdown ver-library-select");
    this.quoteBookSelect.setAttribute("aria-label", "Filter by book");
    this.quoteBookSelect.addEventListener("change", () => {
      this.quoteBookKey = this.quoteBookSelect.value || "all";
      this.renderQuotes();
    });

    const sortBtn = iconButton(quoteToolbar, {
      icon: "sliders-horizontal",
      label: "Sort quotes",
      onClick: () => this.showMenu(sortBtn.element, "Sort quotes", this.choices("Sort by", QUOTE_SORT_CHOICES, this.prefs.quoteSort, quoteSort => {
        this.updatePrefs({ quoteSort });
        this.renderQuotes();
      })),
    });

    const colorRow = this.make(quoteControls, "div", "ver-color-filters");
    colorRow.setAttribute("role", "group");
    colorRow.setAttribute("aria-label", "Filter by colour");

    const allColorBtn = this.make(colorRow, "button", "ver-chip");
    allColorBtn.type = "button";
    allColorBtn.textContent = "All";
    allColorBtn.setAttribute("aria-label", "All colours");
    allColorBtn.setAttribute("aria-pressed", "true");
    allColorBtn.addEventListener("click", () => this.setColorFilter("all"));
    this.colorButtons.set("all", allColorBtn);

    for (const color of COLOR_ORDER) {
      const btn = this.make(colorRow, "button", "ver-chip");
      btn.type = "button";
      const swatch = this.make(btn, "span", "ver-color-swatch");
      swatch.style.backgroundColor = `var(--ver-${color})`;
      this.make(btn, "span", "ver-color-name").textContent = colorLabel(color);
      btn.setAttribute("aria-label", colorLabel(color)); // phones show only the colour
      btn.setAttribute("aria-pressed", "false");
      btn.addEventListener("click", () => this.setColorFilter(color));
      this.colorButtons.set(color, btn);
    }

    this.quotesScroll = this.make(this.quotesPane, "div", "ver-library-scroll");

    // Subscriptions
    const { library, highlights, places } = host.services;
    this.unsubs.push(
      library.onChange(() => this.scheduleReload()),
      highlights.onAnyChange(() => this.scheduleReload()),
      places.onChange(() => this.scheduleReload()),
    );

    this.applyTab();
    this.books = library.books();
    this.render();
    void this.reload();
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.clearPressTimer();
    if (this.menuReleaseTimer !== null) {
      clearTimeout(this.menuReleaseTimer);
      this.menuReleaseTimer = null;
    }
    this.activeSheet?.destroy();
    this.activeSheet = null;
    for (const unsub of this.unsubs.splice(0)) unsub();
    this.root.remove();
  }

  private make<K extends keyof HTMLElementTagNameMap>(
    parent: HTMLElement,
    tag: K,
    className: string,
  ): HTMLElementTagNameMap[K] {
    const el = this.doc.createElement(tag);
    if (className) el.className = className;
    parent.append(el);
    return el;
  }

  /**
   * Shows these elements in this order. A key says all that its element shows: one with the same key stays as it is, as
   * replacing what is under a finger loses the tap, and books are read in all the time.
   */
  private arrange<T extends HTMLElement>(parent: HTMLElement, items: readonly { key: string; make(): T }[]): T[] {
    const before = this.arranged.get(parent) as Map<string, T> | undefined;
    const now = new Map(items.map(({ key, make }) => [key, before?.get(key) ?? make()]));
    for (const [key, element] of before ?? []) if (!now.has(key)) element.remove();
    let next = parent.firstElementChild;
    for (const element of now.values()) {
      if (element === next) next = next.nextElementSibling;
      else parent.insertBefore(element, next);
    }
    this.arranged.set(parent, now);
    return [...now.values()];
  }

  private textElement(tag: "div" | "h3", className: string, text: string): HTMLElement {
    const element = this.doc.createElement(tag);
    element.className = className;
    element.textContent = text;
    return element;
  }

  private updatePrefs(change: Partial<LibraryPrefs>) {
    this.prefs = { ...this.prefs, ...change };
    savePrefs(this.prefs, this.host.storage);
  }

  private applyTab() {
    this.booksPane.hidden = this.prefs.tab !== "books";
    this.quotesPane.hidden = this.prefs.tab !== "quotes";
  }

  private syncShelfButtons() {
    for (const [value, btn] of this.shelfButtons) {
      btn.setAttribute("aria-pressed", String(this.prefs.shelf === value));
    }
  }

  private setColorFilter(color: Color | "all") {
    this.quoteColor = color;
    for (const [key, btn] of this.colorButtons) {
      btn.setAttribute("aria-pressed", String(key === color));
    }
    this.renderQuotes();
  }

  private createSearchBox(
    parent: HTMLElement,
    label: string,
    clearLabel: string,
    onInput: (value: string) => void,
  ) {
    const wrap = this.make(parent, "div", "ver-search-wrap");
    const input = this.make(wrap, "input", "");
    input.type = "search";
    input.placeholder = `${label}…`;
    input.setAttribute("aria-label", label);
    const clear = iconButton(wrap, {
      icon: "x",
      label: clearLabel,
      onClick: () => {
        input.value = "";
        clear.element.hidden = true;
        onInput("");
        input.focus();
      },
    });
    clear.element.classList.add("ver-search-clear");
    clear.element.hidden = true;
    input.addEventListener("input", () => {
      clear.element.hidden = input.value.length === 0;
      onInput(input.value);
    });
  }

  private scheduleReload() {
    if (this.destroyed || this.refreshQueued) return;
    this.refreshQueued = true;
    queueMicrotask(() => {
      this.refreshQueued = false;
      if (!this.destroyed) void this.reload();
    });
  }

  private async reload() {
    const seq = ++this.reloadSeq;
    const { library, highlights, places } = this.host.services;
    this.books = library.books();
    this.render();

    const [notesResult, placesResult] = await Promise.allSettled([
      highlights.notes(),
      places.all(),
    ]);
    if (this.destroyed || seq !== this.reloadSeq) return;

    const problems: string[] = [];
    if (notesResult.status === "fulfilled") {
      this.notes = notesResult.value;
    } else {
      logError("book notes can't be loaded for the library", notesResult.reason);
      problems.push(`Notes couldn't be loaded: ${errorMessage(notesResult.reason)}`);
    }

    if (placesResult.status === "fulfilled") {
      this.places = placesResult.value;
    } else {
      logError("reading places can't be loaded for the library", placesResult.reason);
      problems.push(`Reading progress couldn't be loaded: ${errorMessage(placesResult.reason)}`);
    }

    this.loadError = problems.join(" ");
    this.render();
  }

  private render() {
    this.errorBanner.textContent = this.loadError;
    this.errorBanner.hidden = !this.loadError;
    this.renderConnectBanner();
    this.renderBooks();
    this.renderQuotes();
  }

  private renderConnectBanner() {
    const matchKey = (note: BookNote, books: readonly LibraryBook[]) =>
      `${note.path}\0${books.map(b => b.path).sort().join("\0")}`;
    const matches = findDetachedMatches(this.notes, this.books)
      .filter(match => !this.dismissedMatches.has(matchKey(match.note, match.books)));

    const activeKeys = new Set(matches.map(match => matchKey(match.note, match.books)));
    for (const key of [...this.selectedMatchPaths.keys()]) {
      if (!activeKeys.has(key)) this.selectedMatchPaths.delete(key);
    }

    this.arrange(this.connectList, matches.map(match => {
      const key = matchKey(match.note, match.books);
      const busy = this.connectingNotes.has(match.note.path);
      const shown = match.books.map(({ path, title, author }) => [path, title, author]);
      return { key: JSON.stringify([key, match.note, busy, shown]), make: () => this.renderConnectCard(match, key, busy) };
    }));
  }

  private renderConnectCard(match: DetachedMatch, key: string, busy: boolean): HTMLElement {
    const card = this.doc.createElement("div");
    card.className = "ver-connect-card";
    const info = this.make(card, "div", "ver-connect-info");
    const text = this.make(info, "div", "ver-connect-text");

    let selectedPath = this.selectedMatchPaths.get(key);
    if (!selectedPath || !match.books.some(b => b.path === selectedPath)) {
      selectedPath = match.books[0]!.path;
      this.selectedMatchPaths.set(key, selectedPath);
    }

    if (match.books.length === 1) {
      text.textContent = `Found matching book for imported notes: ${match.note.title}`;
      const pathEl = this.make(info, "div", "ver-connect-path");
      pathEl.textContent = match.books[0]!.path;
    } else {
      text.textContent = `Found ${match.books.length} matching books for imported notes: ${match.note.title}`;
      const select = this.make(info, "select", "dropdown ver-library-select ver-connect-select");
      select.setAttribute("aria-label", `Choose book for ${match.note.title}`);
      select.disabled = busy;
      for (const candidate of match.books) {
        const option = this.make(select, "option", "");
        option.value = candidate.path;
        option.textContent = candidate.author ? `${candidate.path} — ${candidate.author}` : candidate.path;
        if (candidate.path === selectedPath) option.selected = true;
      }
      select.addEventListener("change", () => {
        selectedPath = select.value;
        this.selectedMatchPaths.set(key, selectedPath);
      });
    }

    const actions = this.make(card, "div", "ver-connect-actions");
    const connectBtn = this.make(actions, "button", "mod-cta");
    connectBtn.type = "button";
    connectBtn.disabled = busy;
    connectBtn.textContent = busy ? "Connecting…" : "Connect";
    connectBtn.addEventListener("click", () => {
      const chosen = match.books.find(b => b.path === selectedPath) ?? match.books[0]!;
      void this.connectMatch(match.note, chosen);
    });

    const dismissBtn = this.make(actions, "button", "");
    dismissBtn.type = "button";
    dismissBtn.disabled = busy;
    dismissBtn.textContent = "Dismiss";
    dismissBtn.addEventListener("click", () => {
      this.dismissedMatches.add(key);
      this.selectedMatchPaths.delete(key);
      this.renderConnectBanner();
    });
    return card;
  }

  private isBookUnchanged(
    path: string,
    beforeBook: LibraryBook | null,
    beforeStamp: BookFileStamp | null | undefined,
    readByteLength: number,
    sha256: string | null,
    beforeGen?: number,
  ): boolean {
    if (beforeGen !== undefined && bookGeneration(this.host.services.library, path) !== beforeGen) {
      return false;
    }
    if (beforeStamp !== undefined) {
      const afterStamp = this.host.fileStamp?.(path) ?? null;
      if (
        !beforeStamp
        || !afterStamp
        || afterStamp.size !== beforeStamp.size
        || afterStamp.mtime !== beforeStamp.mtime
        || afterStamp.size !== readByteLength
        || (beforeStamp.gen !== undefined && afterStamp.gen !== beforeStamp.gen)
      ) {
        return false;
      }
    }
    const currentBook = this.host.services.library.books().find(b => b.path === path) ?? null;
    if (!currentBook) return false;
    if (beforeBook) {
      if (currentBook.size !== beforeBook.size || currentBook.added !== beforeBook.added) return false;
      if (
        sha256 !== null
        && currentBook.sha256 !== null
        && currentBook.sha256 !== beforeBook.sha256
        && currentBook.sha256 !== sha256
      ) {
        return false;
      }
    }
    return true;
  }

  private async connectMatch(note: BookNote, book: LibraryBook) {
    if (this.connectingNotes.has(note.path)) return;
    this.connectingNotes.add(note.path);
    this.renderConnectBanner();

    try {
      const { services } = this.host;
      const beforeBook = services.library.books().find(b => b.path === book.path) ?? null;
      const beforeStamp = this.host.fileStamp ? this.host.fileStamp(book.path) : undefined;
      const beforeGen = bookGeneration(services.library, book.path);

      let data: ArrayBuffer;
      try {
        data = await this.host.readBook(book.path);
      } catch (error) {
        logError("a book file can't be read to connect notes", error);
        this.host.notify(`Couldn't read ${book.title}: ${errorMessage(error)}`);
        return;
      }

      const readByteLength = data.byteLength;
      if (!this.isBookUnchanged(book.path, beforeBook, beforeStamp, readByteLength, null, beforeGen)) {
        this.host.notify(`${book.title} changed while reading. Try again.`);
        await this.reload();
        return;
      }

      let sha256: string;
      try {
        // Always hash the freshly read bytes BEFORE opening with openBookFile,
        // because the file may have changed since rendering and PDF.js may transfer/detach data.
        sha256 = await sha256Hex(data);
      } catch (error) {
        logError("a book file can't be hashed to connect notes", error);
        this.host.notify(`Couldn't hash ${book.title}: ${errorMessage(error)}`);
        return;
      }

      let bookFile = null as Awaited<ReturnType<Awaited<ReturnType<Services["openBookFile"]>>>> | null;
      try {
        const opener = await services.openBookFile(book.format);
        bookFile = await opener(data);
        const info = await bookFile.info();
        const placements = await bookFile.place(note.highlights);

        if (!this.isBookUnchanged(book.path, beforeBook, beforeStamp, readByteLength, sha256, beforeGen)) {
          this.host.notify(`${book.title} changed while connecting. Try again.`);
          await this.reload();
          return;
        }

        const ref: BookRef = {
          path: book.path,
          sha256,
          title: info.title || book.title,
          author: info.author || book.author,
        };
        await services.highlights.attach(note, ref, placements);
        if (this.isBookUnchanged(book.path, beforeBook, beforeStamp, readByteLength, sha256, beforeGen)) {
          services.library.learn(book.path, sha256, info);
        }
        const progress = note.progress ? await this.applyProgress(ref, pos => bookFile!.pointAt(pos)) : "";
        const unplaced = placements.filter(placement => placement.state === "unplaced").length;
        const placed = placements.length - unplaced;
        this.host.notify(
          (unplaced > 0
            ? `Connected ${ref.title}: ${placed} placed, ${unplaced} not placed.`
            : `Connected ${ref.title}: ${placed} ${placed === 1 ? "highlight" : "highlights"} placed.`) + progress,
        );
        await this.reload();
      } catch (error) {
        logError("imported notes can't be connected to a book", error);
        this.host.notify(`Couldn't connect ${note.title}: ${errorMessage(error)}`);
      } finally {
        bookFile?.destroy();
      }
    } finally {
      this.connectingNotes.delete(note.path);
      if (!this.destroyed) this.renderConnectBanner();
    }
  }

  /** Makes ReadEra's progress the reading place of a book that was just connected, and returns what to tell. */
  private async applyProgress(book: BookRef, pointAt: (pos: number) => Promise<Point | null>): Promise<string> {
    const taken = await takeProgress(this.host.services, book, null, pos => pointAt(pos).catch(error => {
      logError("the place of an imported book can't be found", error);
      return null;
    }), logError);
    switch (taken.state) {
      case "none": return "";
      case "saved": return ` Reading progress: ${Math.round(taken.pos * 100)} %.`;
      case "already": return " Your reading place in it stays as it was.";
      case "failed":
        logError("the progress of an imported book can't be saved", taken.error);
        return ` Its reading progress couldn't be saved (${errorMessage(taken.error)}). It is still in the book's note, and importing again saves it.`;
    }
  }

  private renderBooks() {
    const items = buildBookItems(this.books, this.notes, this.places);
    const filtered = filterAndSortBooks(items, {
      shelf: this.prefs.shelf,
      search: this.bookSearch,
      sort: this.prefs.sort,
    });
    const groups = groupBooks(filtered, this.prefs.group);

    if (!filtered.length) {
      const text = this.books.length === 0 ? "No EPUB or PDF books in this vault yet." : "No books match the current filter.";
      this.arrange(this.booksContent, [{ key: text, make: () => this.textElement("div", "ver-library-empty", text) }]);
      return;
    }

    const isGrid = this.prefs.viewMode === "grid";
    const sections = this.arrange(this.booksContent, groups.flatMap(({ label }) => [
      ...(label ? [{ key: `heading ${label}`, make: () => this.textElement("h3", "ver-group-heading", label) }] : []),
      { key: `${this.prefs.viewMode} ${label ?? ""}`, make: () => this.textElement("div", isGrid ? "ver-books-grid" : "ver-books-list", "") },
    ])).filter(element => element.tagName === "DIV");
    groups.forEach(({ items }, i) => this.arrange(sections[i]!, items.map(item => ({
      key: JSON.stringify([item.book, item.shelf, item.favorite, item.highlightCount, item.notes.map(({ path }) => path), progressPercent(item.place)]),
      make: () => (isGrid ? this.renderBookCard(item) : this.renderBookRow(item)),
    }))));
  }

  private renderCoverElement(book: LibraryBook): HTMLElement {
    const frame = this.doc.createElement("div");
    frame.className = "ver-cover-frame";
    if (book.cover) {
      const img = this.doc.createElement("img");
      img.src = book.cover;
      img.alt = "";
      img.loading = "lazy";
      img.addEventListener("error", () => {
        frame.replaceChildren(renderFallbackCover(this.doc, book));
      });
      frame.append(img);
    } else {
      frame.append(renderFallbackCover(this.doc, book));
    }
    return frame;
  }

  private renderBookMeta(item: BookItem, includeBadges: boolean): HTMLElement {
    const meta = this.doc.createElement("div");
    meta.className = "ver-book-meta";

    const title = this.make(meta, "div", "ver-book-title");
    title.textContent = item.book.title;

    if (item.book.author) {
      const author = this.make(meta, "div", "ver-book-author");
      author.textContent = item.book.author;
    }

    const sub = this.make(meta, "div", "ver-book-sub");
    const percent = progressPercent(item.place);
    const parts: string[] = [item.book.format.toUpperCase()];
    if (percent !== null) parts.push(`${percent} %`);
    if (item.highlightCount > 0) {
      parts.push(`${item.highlightCount} ${item.highlightCount === 1 ? "quote" : "quotes"}`);
    }
    const info = this.make(sub, "span", "");
    info.textContent = parts.join(" · ");

    if (includeBadges) {
      if (item.shelf) {
        const badge = this.make(sub, "span", "ver-badge is-inline");
        badge.textContent = shelfLabel(item.shelf);
      }
      if (item.favorite) {
        const fav = this.make(sub, "span", "ver-badge is-inline");
        fav.textContent = "Favorite";
      }
    }

    if (percent !== null) {
      const bar = this.make(meta, "div", "ver-book-progress");
      const fill = this.make(bar, "div", "ver-book-progress-fill");
      fill.style.width = `${percent}%`;
    }

    if (item.book.problem) {
      const problem = this.make(meta, "div", "ver-book-problem");
      problem.textContent = item.book.problem;
    }

    return meta;
  }

  private bindBookGestures(target: HTMLElement, item: BookItem) {
    // A new press is deliberate even just after a long press on this book.
    target.addEventListener("pointerdown", () => {
      this.suppressClickPath = null;
      this.suppressContextUntil = 0;
    });
    target.addEventListener("contextmenu", event => {
      event.preventDefault();
      if (performance.now() < this.suppressContextUntil) return;
      this.openBookMenu({ x: event.clientX, y: event.clientY }, item);
    });

    let startX = 0;
    let startY = 0;
    let fired = false;
    const releaseMenuGuard = () => {
      if (!fired) return;
      fired = false;
      if (this.menuReleaseTimer !== null) clearTimeout(this.menuReleaseTimer);
      this.menuReleaseTimer = setTimeout(() => {
        this.menuReleaseTimer = null;
        this.suppressMenuClick = false;
      }, 100);
    };

    target.addEventListener("touchstart", event => {
      this.clearPressTimer();
      fired = false;
      const [touch, second] = event.touches;
      if (!touch || second) return;
      startX = touch.clientX;
      startY = touch.clientY;
      this.pressTimer = setTimeout(() => {
        this.pressTimer = null;
        fired = true;
        this.suppressClickPath = item.book.path;
        this.suppressClickUntil = performance.now() + 800;
        this.suppressContextUntil = performance.now() + 800;
        this.suppressMenuClick = true;
        if (this.menuReleaseTimer !== null) clearTimeout(this.menuReleaseTimer);
        this.menuReleaseTimer = setTimeout(() => {
          this.menuReleaseTimer = null;
          this.suppressMenuClick = false;
        }, 1500);
        this.openBookMenu({ x: startX, y: startY }, item);
      }, LONG_PRESS_MS);
    }, { passive: true });

    target.addEventListener("touchmove", event => {
      if (!this.pressTimer) return;
      const touch = event.touches[0];
      if (!touch || Math.hypot(touch.clientX - startX, touch.clientY - startY) > MOVE_CANCEL_PX) {
        this.clearPressTimer();
      }
    }, { passive: true });

    target.addEventListener("touchend", () => {
      this.clearPressTimer();
      releaseMenuGuard();
    }, { passive: true });
    target.addEventListener("touchcancel", () => {
      this.clearPressTimer();
      releaseMenuGuard();
    }, { passive: true });
  }

  private clearPressTimer() {
    if (this.pressTimer !== null) {
      clearTimeout(this.pressTimer);
      this.pressTimer = null;
    }
  }

  private isClickSuppressed(path: string): boolean {
    return this.suppressClickPath === path && performance.now() < this.suppressClickUntil;
  }

  private renderBookCard(item: BookItem): HTMLElement {
    const card = this.doc.createElement("div");
    card.className = "ver-book-card";
    card.dataset["path"] = item.book.path;

    const openBtn = this.make(card, "button", "ver-book-card-open");
    openBtn.type = "button";
    openBtn.setAttribute("aria-label", item.book.title);
    openBtn.append(this.renderCoverElement(item.book), this.renderBookMeta(item, true));
    openBtn.addEventListener("click", () => {
      if (this.isClickSuppressed(item.book.path)) return;
      void this.host.services.openBook(item.book.path);
    });
    this.bindBookGestures(openBtn, item);

    const actionsBtn = iconButton(card, {
      icon: "more-vertical",
      label: `Actions for ${item.book.title}`,
      onClick: event => {
        event.stopPropagation();
        this.openBookMenu(actionsBtn.element, item);
      },
    });
    actionsBtn.element.classList.add("ver-book-menu-btn");

    return card;
  }

  private renderBookRow(item: BookItem): HTMLElement {
    const row = this.doc.createElement("div");
    row.className = "ver-book-row";
    row.dataset["path"] = item.book.path;

    const openBtn = this.make(row, "button", "ver-book-row-open");
    openBtn.type = "button";
    openBtn.setAttribute("aria-label", item.book.title);
    openBtn.append(this.renderCoverElement(item.book), this.renderBookMeta(item, true));
    openBtn.addEventListener("click", () => {
      if (this.isClickSuppressed(item.book.path)) return;
      void this.host.services.openBook(item.book.path);
    });
    this.bindBookGestures(openBtn, item);

    const actionsBtn = iconButton(row, {
      icon: "more-vertical",
      label: `Actions for ${item.book.title}`,
      onClick: event => {
        event.stopPropagation();
        this.openBookMenu(actionsBtn.element, item);
      },
    });
    void actionsBtn;

    return row;
  }

  private choices<T extends string>(
    heading: string,
    choices: readonly { value: T; label: string }[],
    value: T,
    onChange: (value: T) => void,
  ): LibraryMenuItem[] {
    return choices.map((choice, i) => ({
      label: choice.label,
      checked: choice.value === value,
      onClick: () => onChange(choice.value),
      ...i ? {} : { heading },
    }));
  }

  private openArrangeMenu(anchor: HTMLElement) {
    const change = (prefs: Partial<LibraryPrefs>) => {
      this.updatePrefs(prefs);
      this.renderBooks();
    };
    this.showMenu(anchor, "Sort and group", [
      ...this.choices("Sort by", SORT_CHOICES, this.prefs.sort, sort => change({ sort })),
      ...this.choices("Group", GROUP_CHOICES, this.prefs.group, group => change({ group })),
    ]);
  }

  private openLibraryMenu(anchor: HTMLElement) {
    this.showMenu(anchor, "Library", [
      {
        label: "Import from ReadEra",
        icon: "download",
        onClick: () => {
          void this.host.services.startImport().catch(error => {
            logError("import from ReadEra can't be started", error);
            this.host.notify(`Couldn't start import: ${errorMessage(error)}`);
          });
        },
      },
    ]);
  }

  private openBookMenu(anchor: { x: number; y: number } | HTMLElement, item: BookItem) {
    const menuStamp = this.host.fileStamp ? this.host.fileStamp(item.book.path) : undefined;
    const menuGen = bookGeneration(this.host.services.library, item.book.path);
    const items: LibraryMenuItem[] = [
      {
        label: "To Read",
        icon: "book-marked",
        checked: item.shelf === "to-read",
        onClick: () => void this.setBookShelf(item, { shelf: "to-read" }, menuStamp, menuGen),
      },
      {
        label: "Reading Now",
        icon: "book-open",
        checked: item.shelf === "reading-now",
        onClick: () => void this.setBookShelf(item, { shelf: "reading-now" }, menuStamp, menuGen),
      },
      {
        label: "Have Read",
        icon: "check-circle",
        checked: item.shelf === "have-read",
        onClick: () => void this.setBookShelf(item, { shelf: "have-read" }, menuStamp, menuGen),
      },
    ];
    if (item.shelf !== null) {
      items.push({
        label: "Clear shelf",
        icon: "x",
        onClick: () => void this.setBookShelf(item, { shelf: null }, menuStamp, menuGen),
      });
    }
    items.push({
      label: item.favorite ? "Remove from Favorites" : "Favorite",
      icon: "star",
      checked: item.favorite,
      onClick: () => void this.setBookShelf(item, { favorite: !item.favorite }, menuStamp, menuGen),
    });
    if (item.notes.length > 0) {
      items.push({
        label: "Open book note",
        icon: "file-text",
        onClick: () => void this.host.openNote(item.notes[0]!.path).catch(error => {
          logError("a book note can't be opened", error);
          this.host.notify(`Couldn't open note: ${errorMessage(error)}`);
        }),
      });
    }
    items.push({
      label: "Show in file list",
      icon: "folder-open",
      onClick: () => void this.host.revealInFiles(item.book.path).catch(error => {
        logError("a book can't be revealed in files", error);
        this.host.notify(`Couldn't show file: ${errorMessage(error)}`);
      }),
    });
    this.showMenu(anchor, item.book.title, items, true);
  }

  private showMenu(anchor: { x: number; y: number } | HTMLElement, title: string, items: LibraryMenuItem[], isNamed = false) {
    if (this.host.showMenu) {
      this.host.showMenu(anchor, items, isNamed ? title : undefined);
      return;
    }
    this.activeSheet?.destroy();
    this.activeSheet = openSheet(this.root, {
      title,
      content: (body, sheet) => {
        const list = this.make(body, "div", "ver-menu-sheet");
        for (const item of items) {
          if (item.heading) this.make(list, "div", "ver-menu-heading").textContent = item.heading;
          const btn = this.make(list, "button", "");
          btn.type = "button";
          const label = this.doc.createElement("span");
          label.textContent = item.label;
          btn.append(label);
          if (item.checked) {
            const check = this.doc.createElement("span");
            check.textContent = "✓";
            check.setAttribute("aria-hidden", "true");
            btn.append(check);
          }
          // A fresh press starting on the menu button is an intentional choice, never the lifting long-press finger.
          btn.addEventListener("pointerdown", () => {
            this.suppressMenuClick = false;
            if (this.menuReleaseTimer !== null) {
              clearTimeout(this.menuReleaseTimer);
              this.menuReleaseTimer = null;
            }
          });
          btn.addEventListener("click", () => {
            if (this.suppressMenuClick) return;
            void sheet.close().then(() => item.onClick());
          });
        }
      },
      onClose: () => { this.activeSheet = null; },
    });
  }

  private async resolveBookRef(book: LibraryBook, menuStamp?: BookFileStamp | null, menuGen?: number): Promise<BookRef> {
    const current = this.host.services.library.books().find(b => b.path === book.path) ?? null;
    if (!current) {
      throw new Error("This book isn't in the vault any more.");
    }
    if (current.size !== book.size || current.added !== book.added) {
      throw new Error("The book file changed. Try again.");
    }
    if (menuGen !== undefined && bookGeneration(this.host.services.library, book.path) !== menuGen) {
      throw new Error("The book file changed. Try again.");
    }
    if (menuStamp !== undefined) {
      const nowStamp = this.host.fileStamp?.(book.path) ?? null;
      if (
        !menuStamp
        || !nowStamp
        || nowStamp.size !== menuStamp.size
        || nowStamp.mtime !== menuStamp.mtime
        || (menuStamp.gen !== undefined && nowStamp.gen !== menuStamp.gen)
      ) {
        throw new Error("The book file changed. Try again.");
      }
    }

    if (book.sha256) {
      // F13: Require current.sha256 to still match book.sha256 (reject null after cache invalidation or a different hash).
      if (current.sha256 !== book.sha256) {
        throw new Error("The book file changed. Try again.");
      }
      return { path: current.path, sha256: current.sha256, title: current.title, author: current.author };
    }

    // F14: If background indexing already finished while the menu was open, use the fresh entry directly without learn().
    if (current.sha256) {
      return { path: current.path, sha256: current.sha256, title: current.title, author: current.author };
    }

    const MAX_READ_ATTEMPTS = 3;
    const initialStamp = menuStamp !== undefined ? menuStamp : (this.host.fileStamp ? this.host.fileStamp(book.path) : undefined);
    let beforeStamp = initialStamp;
    let beforeGen = menuGen !== undefined ? menuGen : bookGeneration(this.host.services.library, book.path);
    let attemptBook = current;

    for (let attempt = 0; attempt < MAX_READ_ATTEMPTS; attempt++) {
      const data = await this.host.readBook(book.path);
      const readByteLength = data.byteLength;
      const sha256 = await sha256Hex(data);

      if (this.isBookUnchanged(book.path, attemptBook, beforeStamp, readByteLength, sha256, beforeGen)) {
        // Re-check whether background indexing populated metadata while readBook/sha256Hex ran.
        const latest = this.host.services.library.books().find(b => b.path === book.path) ?? attemptBook;
        if (latest.sha256 === sha256) {
          return { path: latest.path, sha256, title: latest.title, author: latest.author };
        }
        this.host.services.library.learn(book.path, sha256, {
          title: latest.title,
          author: latest.author,
          language: latest.language,
        });
        return { path: latest.path, sha256, title: latest.title, author: latest.author };
      }

      // Only retry on a same-stat generation bump; abort immediately if the file disappeared or its stats changed.
      const nextBook = this.host.services.library.books().find(b => b.path === book.path) ?? null;
      if (!nextBook) {
        throw new Error("This book isn't in the vault any more.");
      }
      if (nextBook.size !== current.size || nextBook.added !== current.added) {
        throw new Error("The book file changed while reading it. Try again.");
      }
      const nextStamp = initialStamp !== undefined ? (this.host.fileStamp?.(book.path) ?? null) : undefined;
      if (
        initialStamp !== undefined
        && (!initialStamp || !nextStamp || nextStamp.size !== initialStamp.size || nextStamp.mtime !== initialStamp.mtime)
      ) {
        throw new Error("The book file changed while reading it. Try again.");
      }
      const nextGen = bookGeneration(this.host.services.library, book.path);
      const genChanged =
        (beforeGen !== undefined && nextGen !== beforeGen)
        || (beforeStamp?.gen !== undefined && nextStamp != null && nextStamp.gen !== beforeStamp.gen);
      if (!genChanged) {
        throw new Error("The book file changed while reading it. Try again.");
      }

      // If indexing or another reader already populated the replacement's hash after the bump, use it directly.
      if (nextBook.sha256) {
        return { path: nextBook.path, sha256: nextBook.sha256, title: nextBook.title, author: nextBook.author };
      }

      attemptBook = nextBook;
      beforeStamp = nextStamp;
      beforeGen = nextGen;
    }

    throw new Error("The book file changed while reading it. Try again.");
  }

  private async setBookShelf(
    item: BookItem,
    change: { shelf?: Shelf | null; favorite?: boolean },
    menuStamp?: BookFileStamp | null,
    menuGen?: number,
  ) {
    try {
      const ref = await this.resolveBookRef(item.book, menuStamp, menuGen);
      await this.host.services.highlights.setShelf(ref, change);
      await this.reload();
    } catch (error) {
      logError("a book shelf can't be updated", error);
      this.host.notify(`Couldn't update ${item.book.title}: ${errorMessage(error)}`);
      void this.reload();
    }
  }

  private renderQuotes() {
    const allQuotes = buildQuotes(this.notes, this.books);
    const options = quoteBookOptions(allQuotes);

    // Keep book filter selection if still valid.
    const validKeys = new Set(options.map(option => option.key));
    if (this.quoteBookKey !== "all" && !validKeys.has(this.quoteBookKey)) {
      this.quoteBookKey = "all";
    }
    const choices: [value: string, label: string][] = [["all", "All books"], ...options.map(({ key, title, detached }): [string, string] => (
      [key, detached ? `${title} (not in vault)` : title]))];
    this.arrange(this.quoteBookSelect, choices.map(([value, label]) => ({
      key: JSON.stringify([value, label]),
      make: () => {
        const option = this.doc.createElement("option");
        option.value = value;
        option.textContent = label;
        return option;
      },
    })));
    this.quoteBookSelect.value = this.quoteBookKey;

    const filtered = filterAndSortQuotes(allQuotes, {
      search: this.quoteSearch,
      color: this.quoteColor,
      bookKey: this.quoteBookKey,
      sort: this.prefs.quoteSort,
    });

    if (!filtered.length) {
      const text = allQuotes.length === 0 ? "No highlights yet." : "No quotes match the current filter.";
      this.arrange(this.quotesScroll, [{ key: text, make: () => this.textElement("div", "ver-library-empty", text) }]);
      return;
    }
    const [list] = this.arrange(this.quotesScroll, [{ key: "list", make: () => this.textElement("div", "ver-quotes-list", "") }]);
    this.arrange(list!, filtered.map(item => ({
      key: JSON.stringify([item.bookKey, item.note.path, item.book?.path, item.book?.sha256, item.bookTitle, item.bookAuthor, item.highlight]),
      make: () => this.renderQuote(item),
    })));
  }

  private renderQuote(item: QuoteItem): HTMLElement {
    const card = this.doc.createElement("button");
    card.className = "ver-quote-card";
    card.type = "button";
    card.dataset["color"] = item.highlight.color;
    card.dataset["highlightId"] = item.highlight.id;

    const quoteEl = this.make(card, "div", "ver-quote-text");
    quoteEl.dir = "auto"; // by the text's own direction
    quoteEl.textContent = item.highlight.quote;

    if (item.highlight.comment) {
      const commentEl = this.make(card, "div", "ver-quote-comment");
      commentEl.dir = "auto";
      commentEl.textContent = item.highlight.comment;
    }

    const footer = this.make(card, "div", "ver-quote-footer");
    const metaParts = [item.bookTitle];
    if (item.bookAuthor) metaParts.push(item.bookAuthor);
    const reference = quoteReference(item.highlight);
    if (reference && reference !== item.highlight.chapter) metaParts.push(reference);
    if (item.highlight.chapter) metaParts.push(item.highlight.chapter);
    if (item.detached) metaParts.push("Not in vault");
    const meta = this.make(footer, "span", "");
    meta.textContent = metaParts.join(" · ");

    card.addEventListener("click", () => void this.openQuote(item));
    return card;
  }

  private async openQuote(item: QuoteItem) {
    try {
      if (item.book && (!item.note.sha256 || item.book.sha256 === item.note.sha256)) {
        await this.host.services.openBook(item.book.path, { highlight: item.highlight.id });
        return;
      }
      if (item.note.sha256) {
        const path = await this.host.services.library.find(item.note.sha256);
        if (path) {
          await this.host.services.openBook(path, { highlight: item.highlight.id });
          return;
        }
      }
      this.host.notify("This book isn't in the vault. Opening its note.");
      await this.host.openNote(item.note.path);
    } catch (error) {
      logError("a quote can't be opened", error);
      this.host.notify(`Couldn't open quote: ${errorMessage(error)}`);
    }
  }
}
