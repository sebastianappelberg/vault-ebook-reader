// The shared types of docs/design.md. Change them only together with it.

/** A place in a book. Opaque outside the format’s position codec and engine. */
export type Point = string;
export interface Anchor {
  start: Point; end: Point;
  /** Stable page label or range from an EPUB publisher's page list, when known. */
  publisherPages?: string;
}

export type Format = "epub" | "pdf";
export type Color = "yellow" | "green" | "blue" | "red" | "purple";

export interface Highlight {
  id: string;                 // 10 random characters of 0-9a-z
  /** Lines joined by "\n": a line for each paragraph, heading, list item or <br>. Within a line, single spaces. */
  quote: string;
  comment: string;            // Markdown, may be empty
  color: Color;
  /** null: not placed yet, e.g. imported or its text wasn't found. */
  at: Anchor | null;
  /** 0 to 1 through the book. Sorts highlights, and is the hint for choosing between repeats. */
  pos: number | null;
  before: string;             // up to 40 characters of text before and after, whitespace collapsed to single spaces
  after: string;
  chapter: string | null;     // heading in the note
  created: string;            // ISO 8601, UTC
  /** Where an imported highlight came from. Absent for the reader's own. */
  source?: { from: string; id?: string };
  /** A box drawn on a PDF page. `quote` is then a label such as "Area on page 12", and only `at` places it. */
  area?: true;
}

/** What a selection gives. Everything needed to make a highlight, taken while the selection exists. */
export type Capture = Pick<Highlight, "quote" | "before" | "after" | "chapter" | "area"> & { at: Anchor; pos: number };

export type Placement =
  | { id: string; state: "exact" }                      // the stored position holds the quote
  | { id: string; state: "moved"; at: Anchor; pos: number } // found again through quote and context
  | { id: string; state: "unplaced" };

export interface TocItem { label: string; at: Point | null; children: TocItem[] }
export interface BookInfo { title: string; author: string; language: string }   // "" if unknown
export interface OpenedBook extends BookInfo { toc: TocItem[] }

/** Where the reader is: the first text visible below the top edge. */
export interface Place { at: Point; pos: number; chapter: string | null; page: { number: number; total: number } | null }

export interface SearchHit { at: Anchor; pos: number; chapter: string | null; before: string; match: string; after: string }

/** x and y are in the container's coordinates. `box` surrounds the highlight's lines on screen. */
export interface Tap { highlight: string | null; x: number; y: number; box: { top: number; bottom: number } | null }

export interface Appearance {
  theme: "obsidian" | "sepia" | "console";
  // EPUB
  fontSize: number;             // 1 is the default
  font: string;                 // a CSS font family; "" is the book's own
  weight: number | null;        // 300 to 800; null is the book's own
  lineSpacing: number | null;   // 1 to 2.4; null is the book's own
  margin: number;               // 0 to 1: from almost none to wide
  hyphenate: boolean;
  // PDF
  zoom: number;                 // relative to fit width
  crop: boolean;                // cut off the pages' empty margins
  originalColors: boolean;      // pages stay as printed, whatever the theme
}

export interface BookView {
  /** Opens the book inside the element given to the factory. Rejects with a readable message. */
  open(data: ArrayBuffer, appearance: Appearance): Promise<OpenedBook>;
  /** Resolved contents destinations on the 0..1 scale of numeric goTo, without moving the view. */
  chapterMarks(): Promise<{ label: string; pos: number }[]>;
  /** Keeps the reading place. */
  setAppearance(appearance: Appearance): Promise<void>;
  /** Replaces all highlights shown. Resolves once each is placed or known not to be; needn't wait for drawing. */
  setHighlights(highlights: readonly Highlight[]): Promise<Placement[]>;
  /** Outlines this highlight through redraws and adjustment, or clears the outline. Independent of mark. */
  setActiveHighlight(id: string | null): void;
  /** The current selection, or null when empty or only whitespace. */
  capture(): Capture | null;
  clearSelection(): void;
  /** Called when the selection settles or changes. Returns an unsubscribe function, as every `on…` does. */
  onSelection(listener: (capture: Capture | null) => void): () => void;
  /** Null until the book is open. */
  place(): Place | null;
  /** While the book is scrolling, for whatever reason: at least once before the `onPlace` that follows. */
  onScroll(listener: () => void): () => void;
  /** After scrolling settles, also if that is where it began. */
  onPlace(listener: (place: Place) => void): () => void;
  /** A number is 0 to 1 through the book. The target ends up in the upper third, clear of the bars. */
  goTo(target: Anchor | Point | number): Promise<void>;
  /** A tap or click that neither made nor dismissed a text selection and followed no link. */
  onTap(listener: (tap: Tap) => void): () => void;
  /** The reader followed a link within the book. `from` is where they were, to go back. */
  onJump(listener: (from: Place) => void): () => void;
  /** All matches in the order of the book, as they are found. Ignores case, accents and differences in whitespace. */
  search(query: string, signal: AbortSignal): AsyncIterable<SearchHit>;
  /** Marks one passage, such as the current match, in a way that can't be taken for a highlight. */
  mark(at: Anchor | null): void;
  /** Shows handles at both ends of a placed highlight, to drag. Calls back with the new passage whenever one is dropped. */
  adjust(id: string, listener: (capture: Capture) => void): { stop(): void };
  /** PDF only: the next drag draws a box. Null if cancelled. */
  pickArea?(signal: AbortSignal): Promise<Capture | null>;
  /** PDF only: the reader pinched to another zoom. */
  onZoom?(listener: (zoom: number) => void): () => void;
  /** Frees everything: workers, canvases, blob URLs, listeners. Safe to call twice and during open(). */
  destroy(): void;
}
export type CreateView = (container: HTMLElement) => BookView;

/** A book without a view, for the library and the import. */
export interface BookFile {
  info(): Promise<BookInfo>;
  /** At most `width` pixels wide, as JPEG or PNG. Null if there is none. */
  cover(width: number): Promise<Blob | null>;
  /** The same rules as setHighlights. */
  place(highlights: readonly Highlight[]): Promise<Placement[]>;
  pointAt(pos: number): Promise<Point | null>;
  destroy(): void;
}
/** Rejects with a readable message. */
export type OpenBookFile = (data: ArrayBuffer) => Promise<BookFile>;

/** `author` is "" if unknown. */
export interface BookRef { path: string; sha256: string; title: string; author: string }

export type Shelf = "to-read" | "reading-now" | "have-read";
/** How far ReadEra was, 0 to 1, and when (ISO 8601, UTC; null if the backup doesn't say). */
export interface ImportedProgress { pos: number; time: string | null }
/** One book note. `sha256` is null while an imported book has no file in the vault. */
export interface BookNote {
  path: string; sha256: string | null; bookPath: string | null; title: string; author: string;
  shelf: Shelf | null; favorite: boolean;
  highlights: Highlight[]; problems: string[];
  source?: { from: string; id: string };
  /** Waits in the note until the book has a file and this is its reading place. */
  progress?: ImportedProgress;
  /** What the owner has set in a way of their own, and no import may change: another `status`, or `favorite: false`. */
  own?: ("status" | "favorite")[];
}
export type HighlightChange = Partial<Pick<Highlight, "quote" | "comment" | "color" | "at" | "pos" | "before" | "after" | "chapter">>;

export interface HighlightStore {
  /** All highlights of this book, from every note that has its hash. Also lists entries it couldn't read. */
  load(book: BookRef): Promise<{ highlights: Highlight[]; problems: string[] }>;
  add(book: BookRef, highlight: Highlight): Promise<void>;   // creates the note if needed; resolves once written
  /** Removes only that entry. `shown` is the highlight as the reader showed it. */
  remove(book: BookRef, shown: Highlight): Promise<void>;
  update(book: BookRef, shown: Highlight, change: HighlightChange): Promise<void>;
  /** In one write. Skips any whose `source` is in the book's notes already, and returns the ids added. */
  addMany(book: BookRef, highlights: readonly Highlight[]): Promise<string[]>;
  /** Queue on open before later manual choices. Wait for the initial eligibility check, then recheck all notes at write time. */
  markReadingNow(book: BookRef, eligible?: Promise<boolean>): Promise<void>;
  setShelf(book: BookRef, change: { shelf?: Shelf | null; favorite?: boolean }): Promise<void>;
  /**
   * For an import: sets only what none of the book's notes has with any value, as they are at the moment of writing, open
   * editors included. Resolves with what it set.
   */
  fillShelf(book: BookRef, kept: { shelf: Shelf | null; favorite: boolean }): Promise<{ shelf: Shelf | null; favorite: boolean }>;
  /** Every book note of the vault, after a complete search. */
  notes(): Promise<BookNote[]>;
  /** Resolves once the whole vault has been searched. Until then `load` may not know every note of a book. */
  searched(): Promise<void>;
  /** Another device's sync, or an edit by hand, changed this book's notes. */
  onChange(book: BookRef, listener: () => void): () => void;
  /** The same for any book's notes. */
  onAnyChange(listener: () => void): () => void;
  /** A note for an imported book whose file isn't in the vault. The same `source` gives the same note. Returns the ids added. */
  addDetached(info: BookInfo, source: { from: string; id: string }, highlights: readonly Highlight[]): Promise<string[]>;
  /**
   * Keeps these in such a note until the file is there. Whatever shelf, favorite or progress is in it already stays, but
   * older progress gives way to newer. Rejects if there is no such note without a file.
   */
  keepDetached(source: { from: string; id: string }, kept: { shelf?: Shelf | null; favorite?: boolean; progress?: ImportedProgress | null }): Promise<void>;
  /** Gives such a note its book, once the file is there, with the places found for its highlights. What the book's other notes say of shelf and favorite wins. */
  attach(note: BookNote, book: BookRef, placements: readonly Placement[]): Promise<void>;
  /**
   * Replaces the progress of a note, or takes it out, once the book has a place. Changes nothing and resolves with false
   * if the note isn't that book's any more, or has other progress by now.
   */
  setProgress(note: BookNote, progress: ImportedProgress | null): Promise<boolean>;
}

export interface SavedPlace { sha256: string; title: string; at: Point | null; pos: number; time: string; device: string }
export interface PlaceStore {
  /** The newest of this device and the newest of the others. */
  load(sha256: string): Promise<{ own: SavedPlace | null; other: SavedPlace | null }>;
  /** `time` is ISO 8601, UTC; now if left out. */
  save(book: BookRef, place: { at: Point | null; pos: number }, time?: string): Promise<void>;
  /**
   * Saves a place from elsewhere, unless the book has one of any device by then. Resolves with whether it did, and
   * rejects if it couldn't. `time` is now if null.
   */
  saveImported(book: BookRef, place: { at: Point | null; pos: number }, time: string | null): Promise<boolean>;
  all(): Promise<Map<string, SavedPlace>>;                    // the newest per book, by its hash, for the library
  onChange(listener: () => void): () => void;
}

/** What this device knows about the book files of the vault. A cache: losing it loses nothing. */
export interface LibraryBook extends BookInfo {
  path: string; format: Format; size: number; added: number;  // bytes, and milliseconds since 1970
  sha256: string | null; cover: string | null;                // an object URL
  problem: string | null;
}
export interface Library {
  /** Every EPUB and PDF, at once; details follow as they are read in the background. */
  books(): LibraryBook[];
  onChange(listener: () => void): () => void;
  /** The file with this hash, reading files that aren't known yet if needed. */
  find(sha256: string): Promise<string | null>;
  /** The reader has just read this file anyway. */
  learn(path: string, sha256: string, info: BookInfo): void;
  /**
   * The reader is loading or being scrolled: starts reading no further file in the background until the returned function
   * is called, and until everyone else who paused it has done so too. `find` still reads. Calling it twice does no harm.
   */
  pause(): () => void;
}

/** What `src/main.ts` gives to the library and the import. */
export interface Services {
  highlights: HighlightStore;
  places: PlaceStore;
  library: Library;
  openBookFile(format: Format): Promise<OpenBookFile>;
  /** Shows a book in the reader, in its tab if it has one. Tells the owner itself if that fails. */
  openBook(path: string, to?: { highlight?: string; pos?: number }): Promise<void>;
  /** What `registerLibrary` and `registerImport` return, for the other parts. */
  openLibrary(): Promise<void>;
  startImport(): Promise<void>;
}
