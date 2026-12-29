# Stage 0 design: shared interfaces

Settled before the work is split. Change it only through the orchestrating session. Code must match it; if it proves wrong, say so in your final reply instead of quietly diverging.

## Modules and who may edit them

| Path | Holds | May import |
|---|---|---|
| `src/contract.ts` | The types below. No logic. | nothing |
| `src/main.ts`, `src/shell/` | Plugin, the Obsidian view, toolbar, commands | everything |
| `src/notes/` | Highlight format (pure text functions) and storage | `obsidian` only in `store.ts` |
| `src/anchor/` | Finding a quote in text (pure) | nothing |
| `src/epub/` | EPUB view | contract, anchor, foliate-js. Never `obsidian` |
| `src/pdf/` | PDF view | contract, anchor. Never `obsidian`; PDF.js is passed in |
| `src/ui/` | Small helpers both views share: line rectangles from a Range, the highlight layer, touch isolation | contract |

The views don't import `obsidian`, so the same code can also run in a plain page in Chromium and in WebKit (the iPhone's engine family) under Playwright. That is extra evidence, not a device check.

## Contract

```ts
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
  /** Another device's sync, or an edit by hand, changed this book's notes. */
  onChange(book: BookRef, listener: () => void): () => void;
}
export interface BookRef { path: string; sha256: string; title: string }
```

## Highlight format (one Markdown note per book)

Notes live in the visible folder `Book notes/`, named after the book's title, or its file name if there is none (made safe for Windows, Android and iOS; numbered if taken by a note of another book).

```markdown
---
book: "[[Books/Example.epub]]"
book-sha256: 3b1f…
---

## Chapter 3

> [!quote|yellow] The highlighted sentence.
> My comment on it.

[Open in book](obsidian://vault-ebook-reader?book=3b1f…&highlight=h7k2m9x0qa)
%% {"id":"h7k2m9x0qa","at":["<start>","<end>"],"pos":0.4213,"before":"…","after":"…","created":"2026-12-28T20:00:00Z"} %%
```

- **An entry** is the quote callout, the link line and the `%% {json} %%` line. The JSON line is what makes it an entry. It is one line, and `%` inside it is written `\u0025`, so nothing in a book can end the comment early.
- **The quote** is the callout's title line, always one line; paragraphs are joined by a space. Markdown characters are backslash-escaped so it displays as written, and unescaped when read. The lines below are the comment, as raw Markdown.
- **Colour** comes from `|yellow`. An unknown or missing colour reads as yellow and is not rewritten.
- **`at` is null** for an unplaced highlight. `source` is `{"from":"readera","id":"…"}` for imported ones. Stage 3 needs nothing else.
- **Unknown JSON keys and frontmatter keys are kept** whenever an entry is rewritten.
- `status` and `favorite` are added by a later stage; stage 0 doesn't write them.
- **Order:** a new entry goes after the last one with a `pos` not above its own, under a `##` heading for its chapter, which is added if the neighbouring entry's heading differs. No chapter: no heading. Unplaced entries go under `## Not placed in the book` at the end.
- **Never rewritten:** any text outside the entry being changed, byte for byte, including line endings, and a note whose frontmatter the owner has edited. All writes go through `vault.process`, so they work from the latest text and don't race a sync or the editor. If the text in an open editor hasn't been saved yet it must survive too.
- **Damaged entries** (bad JSON, missing callout) stay in the note untouched and are reported as problems. If the JSON is good but the callout was edited by hand, the callout wins for quote, comment and colour.
- **The same id twice** (after a merge): shown once, both kept in the note.
- **Finding the note:** by `book-sha256`, never by name, so renaming or moving the note or the book doesn't matter. Don't rely on the metadata cache being ready: a book opened right after start, or a note that has just synced, must still be found, and a second note must not be created.
- The link leaves out the vault name because it can differ between devices.

## Positions

- **EPUB:** an EPUB CFI (`epubcfi(/6/8!/4/2/1:15)`) for each end, computed against the chapter as it is in the book file, not our rendered copy. The two ends may be in different chapters.
- **PDF:** `page=12&char=345` for each end. The page is 1-based, and the character counts UTF-16 units in that page's text: the `str` of the text items joined, with `\n` where an item has `hasEOL`. The two ends may be on different pages.
- **Placing:** read the text at the stored position; if it equals the quote ignoring whitespace, it is exact. Otherwise search for the quote, using `before`, `after` and `pos` to choose between repeats. Otherwise it is unplaced. The search covers the whole book without rendering it. It ignores differences in whitespace, soft hyphens and Unicode composition (NFC). A view never changes a placement by itself: what `setHighlights` resolved with stays true until it is called again, which places everything afresh. If a page or chapter that couldn't be read is read later, it shows the highlights already placed on it, and unplaced ones stay unplaced until then.
- A moved or unplaced highlight isn't rewritten in the note in stage 0; it is only shown and counted.

## Views

- One vertical scroll. Chapters or pages load as they come near and are freed when far, but never while they hold part of the selection. Inserting or resizing content above the reading place must not make it jump. WebKit has no scroll anchoring, so do it ourselves.
- **Selection is the device's own**, with its own handles. Don't build custom handles in stage 0: that is the fallback if the device test fails.
- **Touch:** the system's selection menu can't be moved, so the Highlight button sits in a fixed bar at the bottom. Tapping it must work even if the tap clears the selection: the shell keeps the last capture. Obsidian's swipe gestures must not fire while selecting.
- **The highlight layer** is drawn by us from the text's rectangles, one per line, without overlaps that look darker. It never intercepts touches, and doesn't disturb selection. It is redrawn after scale, width or rotation changes and after late fonts or images. Don't use the CSS Custom Highlight API: older iPhones lack it, and two ways to draw doubles the testing.
- **EPUB:** all chapters go into one same-origin iframe, so a selection can cross chapters, and Obsidian's styles and the book's don't mix. Chapters are sanitised (no scripts, event handlers, forms or nested frames), and a Content Security Policy blocks scripts and all remote loading. WebKit doesn't deliver events to our listeners in a sandboxed iframe without `allow-scripts`; the policy is what blocks scripts. The view survives the iframe being reloaded when Obsidian moves the tab. The reader shows everything unfolded. It drops transforms, animations and fixed heights from books. Resources that can't be read are tried again when the book is reopened.
- **PDF:** pages are drawn on canvases, with a text layer for selection. Canvas memory is bounded, as an iPhone stops giving out canvases at a few hundred MB: cap pixels per page, keep only pages near the screen, and set a canvas to zero size when done. Empty space between lines must not make the selection jump to the end of the page (see how the PDF.js viewer uses `endOfContent`). Handle rotated pages.
- Loading files uses only APIs that Obsidian has on mobile. No Node or Electron imports in `src/`.
