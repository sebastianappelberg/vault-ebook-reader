# Design: shared interfaces, notes and positions

Written for stage 0, and brought up to date for the full reader, which `docs/full-design.md` describes. Where the two differ, that one wins. Change it only through the orchestrating session. Code must match it; if it proves wrong, say so in your final reply instead of quietly diverging.

## Modules and who may edit them

| Path | Holds | May import |
|---|---|---|
| `src/contract.ts` | The types below. No logic. | nothing |
| `src/main.ts`, `src/shell/` | Plugin, the reader's tab, its bars and commands | everything |
| `src/notes/` | The notes' format (`format.ts`, pure text functions), the stores for highlights and reading places, the editor extension | contract, shared, ui, `obsidian`; `@codemirror/state` and `@codemirror/view` only in `editor.ts`; `format.ts` only the contract |
| `src/library/` | What is known of the vault's books, and the library's tab | contract, shared, ui, anchor, `obsidian` |
| `src/import/` | The import from ReadEra | the same, and zip.js |
| `src/epub/` | EPUB view and file | contract, shared, ui, anchor, foliate-js. Never `obsidian` |
| `src/pdf/` | PDF view and file | contract, shared, ui, anchor. Never `obsidian`; PDF.js is passed in |
| `src/ui/` | Line rectangles from a Range, the highlight layer, touch isolation, sheet, buttons, choices, sliders, colours | contract |
| `src/anchor/` | Finding a quote in text (pure) | nothing |
| `src/shared/` | Hashes, ids, the default appearance, PDF position codec and quote references (no DOM) | contract |

The library, the import and the reader don't import each other. `src/main.ts` connects them through `Services`.

The views don't import `obsidian`, so the same code can also run in a plain page in Chromium and in WebKit (the iPhone's engine family) under Playwright. That is extra evidence, not a device check.

## Contract

```ts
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

[Open in book](obsidian://vault-ebook-reader?book=3b1f…&highlight=h7k2m9x0qa) · Chapter 3
%% {"id":"h7k2m9x0qa","at":["<start>","<end>"],"linkSum":"…","pos":0.4213,"before":"…","after":"…","created":"2026-12-28T20:00:00Z","sum":"…","self":"…"} %%
```

- **An entry** is the quote callout, the link line and the `%% {json} %%` line. The JSON line is what makes it an entry. It is one line that starts with `%%`.
- **Escapes in the JSON:** inside its strings, `%`, `[`, `]`, `#`, `<`, `` ` ``, `~` and `$` are written as `\u0025` and so on. `%%` would end the comment early, Obsidian indexes links and tags even inside comments, and three backticks or tildes would count as a code block when removing.
- **The quote** starts as the callout's title. If it has more lines, they follow in the callout, and the JSON has `"lines": n`, the number of quote lines. Without `lines`, the quote is the title alone. Markdown characters are backslash-escaped so it displays as written, and unescaped when read. What follows is the comment, as raw Markdown. The empty `>` line and the `> ---` that the plugin writes between the two aren't part of it.
- **Colour** comes from `|yellow`. An unknown or missing colour reads as yellow and is not rewritten.
- **`at` is null** for an unplaced highlight. `source` is `{"from":"readera","id":"…"}` for imported ones. Stage 3 needs nothing else.
- **`sum`** is a checksum (32-bit FNV-1a, base 36) of the callout's lines, the empty line and the link line as the plugin wrote them, joined by `\n` whatever the note's line endings are. Whoever rewrites an entry must write it anew.
- **`self`**, always the last key, is the same checksum of the JSON without it. It tells whether anything on the JSON line was edited, which `sum` doesn't cover.
- **`chapter`** is there only if the highlight's chapter differs from the heading it is under, such as for an unplaced one. It wins over the heading, and can be null.
- **Unknown JSON keys and frontmatter keys are kept** whenever an entry is rewritten.
- **`status` and `favorite`** in the properties are the shelves. `docs/full-design.md` describes them, and `title`, `author`, `readera-id` and `readera-progress`.
- **Order:** a new entry goes after the last one with a `pos` not above its own, under a `##` heading for its chapter, which is added if there is none at that place. Between two entries of another chapter, that chapter's heading is written again below the new entry. Unplaced entries go under `## Not placed in the book` at the end. Such a heading that has placed entries below it isn't used for a first one; a new one is added at the end.
- **No chapter:** no heading, unless the entry would then be under another chapter's. Then it is `## No chapter`.
- **The link** leaves out the vault name because it can differ between devices. Append ` · Page 12`, ` · Pages 12–13` or the escaped chapter name when known, outside the link. A bare link still works. The optional `linkSum` checks the whole generated link line with the same checksum as `sum`, independently of edits to the callout. A changed suffix is owner text and follows the edited-link rules. Only generate a reference on writing that entry, including attachment and bounds changes. Never migrate other entries on a save.
- **Publisher pages** resolved from an EPUB page list travel with the anchor as optional `publisherPages` and are stored beside the unchanged two-point `at` array. PDF page numbers come directly from the saved points through the shared PDF codec.

### Reading

- **Lines** end in LF, CRLF or a lone CR, mixed or not. A new entry uses the ending of the line above it.
- **One scan over the whole note, from its first line.** Every line outside fenced code is treated the same, wherever it stands. Reading and removing don't know of properties, as their ends can be deleted or doubled.
- **Fenced code** is found first, in one simple scan. A line that starts with three or more backticks or tildes, after any mix of spaces, `>` and list markers, opens a block. The next such line of the same character closes it, if it is at least as long and has nothing behind it. Otherwise the block runs to the end of the note, also when it was opened in a quote. No line in fenced code is read as the plugin's: no hash, link, callout or JSON line. The one exception is code in the comment of an entry, which is a part of its callout. The scan doesn't follow Markdown's nesting, so it can be wrong, and nothing is ever deleted on the strength of it: see Removing.
- **JSON lines in a block that is never closed** are reported as problems, as such a fence is mostly an accident and hides what is below it.
- Lenient about callouts edited by hand: the callout wins for quote, comment and colour. But only the callout directly above the link counts, with nothing but empty lines between. If its checksum fails, that is the last `> [!quote` at the outermost level above the link. What stands above it isn't part of the entry.
- **The link of an entry** is the nearest line above its JSON line, outside fenced code and quotes, that has the link in the form the plugin writes, with the same id. There may be other text on its line. Nothing in between stops the search, be it headings or other JSON lines.
- **Damaged entries** stay in the note untouched and are reported as problems, and never stop the rest of the note from being read: bad JSON, no link, other text between callout and link, a JSON line inside code, a quote or a list.
- **The same id more than once** (after a merge, or copied by hand): shown once, all kept in the notes.

### Changing

- **Adding without an entry to follow** puts the new one below the properties, if they look intact: `---`, only lines that can be properties, `---`. If they don't, it goes to the end of the note. A new entry never goes into what the scan takes for code: if a block is never closed, the end of the note is right above it, or above the quote it is in. If the entry couldn't be read afterwards, as when its own comment opens a block and doesn't close it, adding fails and changes nothing. A quote right above the next entry stays with that one.
- **Never rewritten:** any text outside the entry being changed, byte for byte, including line endings, and a note whose frontmatter the owner has edited.
- **Removing** takes out callout, link and JSON line, also if the callout was edited by hand, provided the entry in the note reads the same as the highlight that the reader showed. Otherwise it fails with a message and changes nothing. The link goes only if its line is byte for byte the one generated for this book's hash and this id. A link to another book is never removed. Everything else stays as ordinary text. What the owner typed on the JSON's line, before or behind it, stays byte for byte, even if it is only a space.
- **Only an untouched entry takes a separator along**, which is one with nothing edited on any of its lines: `sum` and `self` both match, and nothing else is on the JSON line. From any other, exactly the lines named above are cut out, each with its own line ending if it has one. No line ending or empty line before them goes, and none is put in, so an empty line can stay, and text below an edited quote can end up right under it.
- **Adding and then removing gives back the same bytes**, except for headings that adding wrote, unless removing refuses. Adding writes one empty line along with an entry: above it, or below it if there is an empty line above already or it is the first thing in the note. Removing takes one out, above the entry or, at the start of the note, below it, unless two paragraphs or quotes, or a CR and an LF, would then become one. If none is there to keep them apart, one is left.
- **Headings are never removed.** An empty one is used again by a later highlight of that chapter.
- **Removing refuses if there is a code block above.** If any line above the entry contains three backticks or three tildes, wherever in the line, nothing changes. It doesn't matter whose line it is or whether the block seems closed. This is a plain search of the text, with no parsing. If callout and link aren't exactly as written, every line above the JSON line counts, the entry's own comment too. The message says so, and that the highlight can be deleted in the note by hand.
- **Removing refuses if the id occurs anywhere else.** The entry is taken out of the text. If the literal text of its id is still in the rest of that note, or in any other note of the book, nothing changes: copies aren't interpreted, so it doesn't matter whether they are equal, damaged, in the properties, in code or only a link. This includes the entry's own link if it was edited and so has to stay. The message names the notes, so that the owner can delete the others by hand. This is checked on the current text, including unsaved text in open editors, before anything is written. The write then touches one note, and checks again inside `process`.
- **Removing resolves only** after the entry was really taken out, or when a complete search with no changes during it shows that the id is nowhere. If the note isn't there any more, or Obsidian has reported a change of any note meanwhile, it searches again, up to ten times, and then fails. Waiting for reported changes to be read counts as one of these times, so notes that never stop changing can't hold up what comes after. Creating a note is bounded in the same way.
- Removing also changes nothing and fails with a message if any note of the vault can't be read, or if the entry can't be read, as when its JSON is damaged or its callout is gone. Such an entry was never shown.
- All writes go through `vault.process`, so they work from the latest text and don't race a sync. What was typed in an open editor and not saved yet is written in the same step, if the editor started from what is in the file; otherwise Obsidian merges it. This uses `lastSavedData` of Obsidian's editor, which isn't in its declared interface.

### Finding the note

- **A note is about a book** if, outside fenced code, it has a line that is exactly `book-sha256: <64 hex digits>`. Quotes and surrounding spaces are allowed, and the first such line counts. It doesn't matter whether text stands above the properties, whether any highlight is left, or where the note is. No other clue is used.
- **One complete search per session:** the first time a book is opened, all the vault's notes are read once in the background, and which note is about which book is remembered. Vault events keep that up to date, by reading the changed file again. Obsidian's index and `Book notes/` only decide what is read first, so that known highlights show quickly. If the search finds more for an open book, its `onChange` listeners are called. A link to a highlight that isn't known yet waits for the search.
- Adding to a note already found doesn't wait for the search. Creating a note, and removing, do.
- **When a book's note goes missing**, for whatever reason (a delete event, a file that isn't there when it is read, or one that has become something else), the search no longer counts as complete. Creating and removing then wait for a new one. It reads every note in the list of files on the disk, not in Obsidian's, as Obsidian may not have reported yet where the note is now. A note that was really deleted, or renamed, costs one such search. If a folder can't be read for it, creating and removing fail with a message.
- **A byte order mark** at the start isn't part of the first line. It stays where it is.
- **Creating:** if the wanted name exists, in any capitals, that file is read at that moment. If it is this book's note, it is used. If it is anything else, an empty file included, the next number is tried. Nothing is remembered between attempts. If a note that may be the book's has been reported by the time the file would be created, it starts over.
- A file that can't be read is reported and tried again each time. It blocks only removing, and creating a book's first note.

### Out of scope

- A file replaced by one with the same size and time before Obsidian reports it. The event that follows loads it again.
- Obsidian not reporting a change at all.
- Changes between the last check inside `process` and Obsidian's own write.
- Two devices that each create a note while offline. Both notes are read.
- A sync that moves or replaces a note in the very moment of a write. A second note for the book may appear then. That is accepted as long as both are read and no text is lost.
- Fenced code in unusual nestings, where the simple scan can differ from Markdown. An example copied from a book note may then be shown as a highlight, a highlight may be hidden until the fence is fixed, or a new highlight may be written inside a code block. This is accepted, as no existing text is ever changed or deleted by it.
- Deliberate forgery of the plugin's own lines, such as an id written with Unicode escapes.

In scope: anything the owner may plausibly type or edit in a note, a sync that arrives at any moment, and a failed read.

## Positions

- **EPUB:** an EPUB CFI (`epubcfi(/6/8!/4/2/1:15)`) for each end, computed against the chapter as it is in the book file, not our rendered copy. The two ends may be in different chapters.
- **PDF:** `page=12&char=345` for each end. The page is 1-based, and the character counts UTF-16 units in that page's text: the `str` of the text items joined, with `\n` where an item has `hasEOL`. The two ends may be on different pages.
- **Placing:** read the text at the stored position; if it equals the quote ignoring whitespace, it is exact. Otherwise search for the quote, using `before`, `after` and `pos` to choose between repeats. Otherwise it is unplaced. The search covers the whole book without rendering it. It ignores differences in whitespace, soft hyphens and Unicode composition (NFC). A view never changes a placement by itself: what `setHighlights` resolved with stays true until it is called again, which places everything afresh. If a page or chapter that couldn't be read is read later, it shows the highlights already placed on it, and unplaced ones stay unplaced until then.
- A moved or unplaced highlight isn't rewritten in the note for that; it is only shown.

## Views

- One vertical scroll. Chapters or pages load as they come near and are freed when far, but never while they hold part of the selection. Inserting or resizing content above the reading place must not make it jump. WebKit has no scroll anchoring, so do it ourselves.
- **Selection is the device's own**, with its own handles. Only `adjust` has handles of ours, for a highlight that is there already.
- **Touch:** the system's selection menu can't be moved, so the colours and buttons for a selection sit in a fixed bar at the bottom. Tapping it must work even if the tap clears the selection: the shell keeps the last capture. Obsidian's swipe gestures must not fire while selecting.
- **The highlight layer** is drawn by us from the text's rectangles, one per line, without overlaps that look darker. It never intercepts touches, and doesn't disturb selection. It is redrawn after scale, width or rotation changes and after late fonts or images. Don't use the CSS Custom Highlight API: older iPhones lack it, and two ways to draw doubles the testing.
- **EPUB:** all chapters go into one same-origin iframe, so a selection can cross chapters, and Obsidian's styles and the book's don't mix. Chapters are sanitised (no scripts, event handlers, forms or nested frames), and a Content Security Policy blocks scripts and all remote loading. WebKit doesn't deliver events to our listeners in a sandboxed iframe without `allow-scripts`; the policy is what blocks scripts. The view survives the iframe being reloaded when Obsidian moves the tab. The reader shows everything unfolded. It drops transforms, animations and fixed heights from books. Resources that can't be read are tried again when the book is reopened.
- **PDF:** pages are drawn on canvases, with a text layer for selection. On Android the view and file loader disable system font substitution, so PDF.js uses Obsidian’s bundled standard fonts for unembedded standard faces. Other platforms keep the PDF.js default. Canvas memory is bounded, as an iPhone stops giving out canvases at a few hundred MB: cap pixels per page, keep only pages near the screen, and set a canvas to zero size when done. Empty space between lines must not make the selection jump to the end of the page (see how the PDF.js viewer uses `endOfContent`). Handle rotated pages.
- Loading files uses only APIs that Obsidian has on mobile. No Node or Electron imports in `src/`.
