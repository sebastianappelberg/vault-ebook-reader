// The shared types of docs/design.md. Change them only together with it.

/** A place in a book. Only the view that made it understands it. */
export type Point = string;
export interface Anchor { start: Point; end: Point }

export type Color = "yellow" | "green" | "blue" | "red" | "purple";

export interface Highlight {
  id: string;                 // 10 random characters of 0-9a-z
  quote: string;              // whitespace collapsed to single spaces, trimmed
  comment: string;            // Markdown, may be empty
  color: Color;
  /** null: not placed yet, e.g. imported or its text wasn't found. */
  at: Anchor | null;
  /** 0 to 1 through the book. Sorts highlights, and is the hint for choosing between repeats. */
  pos: number | null;
  before: string;             // up to 40 characters of text before and after, same whitespace rule
  after: string;
  chapter: string | null;     // heading in the note
  created: string;            // ISO 8601, UTC
  /** Where an imported highlight came from. Absent for the reader's own. */
  source?: { from: string; id?: string };
}

/** What a selection gives. Everything needed to make a highlight, taken while the selection exists. */
export type Capture = Pick<Highlight, "quote" | "before" | "after" | "chapter"> & { at: Anchor; pos: number };

export type Placement =
  | { id: string; state: "exact" }                      // the stored position holds the quote
  | { id: string; state: "moved"; at: Anchor; pos: number } // found again through quote and context
  | { id: string; state: "unplaced" };

export interface BookView {
  /** Opens the book inside the element given to the factory. Rejects with a readable message. */
  open(data: ArrayBuffer): Promise<{ title: string; author?: string }>;
  /** Replaces all highlights shown. Resolves once each is placed or known not to be; needn't wait for drawing. */
  setHighlights(highlights: readonly Highlight[]): Promise<Placement[]>;
  /** The current selection, or null when empty or only whitespace. */
  capture(): Capture | null;
  clearSelection(): void;
  /** Called when the selection settles or changes. Returns an unsubscribe function. */
  onSelection(listener: (capture: Capture | null) => void): () => void;
  /** 1 is the default. PDF: zoom, relative to fit width. EPUB: font size. Keeps the reading place. */
  setScale(scale: number): Promise<void>;
  goTo(at: Anchor): Promise<void>;
  /** Frees everything: workers, canvases, blob URLs, listeners. Safe to call twice and during open(). */
  destroy(): void;
}
export type CreateView = (container: HTMLElement) => BookView;

export interface HighlightStore {
  /** All highlights of this book, from every note that has its hash. Also lists entries it couldn't read. */
  load(book: BookRef): Promise<{ highlights: Highlight[]; problems: string[] }>;
  add(book: BookRef, highlight: Highlight): Promise<void>;   // creates the note if needed; resolves once written
  remove(book: BookRef, id: string): Promise<void>;          // removes only that entry
  /** Resolves once the whole vault has been searched. Until then `load` may not know every note of a book. */
  searched(): Promise<void>;
  /** Another device's sync, or an edit by hand, changed this book's notes. */
  onChange(book: BookRef, listener: () => void): () => void;
}
export interface BookRef { path: string; sha256: string; title: string }
