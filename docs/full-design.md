# Design: the full reader (stages 1 to 4)

Settled before the work is split. Change it only through the orchestrating session, as `docs/design.md`.

The owner has tried stage 0 on the devices and it passed. All remaining features are now built together, and tried by the owner end to end afterwards. This adds to `docs/design.md`; where they differ, this wins. The rules there for positions, placing, finding notes and never losing the owner's text stay.

**Feel:** as close to ReadEra as Obsidian allows. The book fills the screen, one tap shows or hides the controls, everything is reachable with a thumb, and nothing needs explaining.

**Not built:** bookmarks, sideways page turning, reading aloud, separate day and night themes, other formats.

## Contract

These replace or extend the types of stage 0. `src/contract.ts` and `docs/design.md` have them all in full, with those that stayed the same.

```ts
export type Format = "epub" | "pdf";

export interface Highlight {
  // …as before, with these changes:
  /** Lines joined by "\n": a line for each paragraph, heading, list item or <br>. Within a line, single spaces. */
  quote: string;
  /** A box drawn on a PDF page. `quote` is then a label such as "Area on page 12", and only `at` places it. */
  area?: true;
}
export type Capture = Pick<Highlight, "quote" | "before" | "after" | "chapter" | "area"> & { at: Anchor; pos: number };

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
  open(data: ArrayBuffer, appearance: Appearance): Promise<OpenedBook>;
  chapterMarks(): Promise<{ label: string; pos: number }[]>; // resolved destinations on the numeric goTo scale
  setAppearance(appearance: Appearance): Promise<void>;       // replaces setScale; keeps the reading place
  setHighlights(highlights: readonly Highlight[]): Promise<Placement[]>;
  /** Outlines this highlight through redraws and adjustment, or clears the outline. Independent of mark. */
  setActiveHighlight(id: string | null): void;
  capture(): Capture | null;
  clearSelection(): void;
  onSelection(listener: (capture: Capture | null) => void): () => void;
  place(): Place | null;
  onScroll(listener: () => void): () => void;                 // while the book is scrolling: at least once before `onPlace`
  onPlace(listener: (place: Place) => void): () => void;      // after scrolling settles, also if that is where it began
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
  destroy(): void;
}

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
export type OpenBookFile = (data: ArrayBuffer) => Promise<BookFile>;

export interface BookRef { path: string; sha256: string; title: string; author: string }   // `author` is "" if unknown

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
  load; add; searched; onChange;                              // as before
  /** `shown` is the highlight as the reader showed it. */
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
  onAnyChange(listener: () => void): () => void;
  /** A note for an imported book whose file isn't in the vault. The same `source` gives the same note. */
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
  save(book: BookRef, place: { at: Point | null; pos: number }, time?: string): Promise<void>;
  /**
   * Saves a place from elsewhere, unless the book has one of any device by then. Resolves with whether it did, and
   * rejects if it couldn't. `time` is now if null.
   */
  saveImported(book: BookRef, place: { at: Point | null; pos: number }, time: string | null): Promise<boolean>;
  all(): Promise<Map<string, SavedPlace>>;                    // the newest per book, for the library
  onChange(listener: () => void): () => void;
}

/** What this device knows about the book files of the vault. A cache: losing it loses nothing. */
export interface LibraryBook extends BookInfo {
  path: string; format: Format; size: number; added: number;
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
  /** Starts reading no further file in the background until everyone who paused it has called the returned function. */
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

### Between the parts

- **Room for the bars.** The reader sets how much of the container its bars cover at the top and the bottom, with `setRoom` of `src/ui`, also while they are hidden. The views read it with `roomOf` when they open and when their size or the appearance changes. They leave that much room above the first and below the last text, count what is "visible below the top edge" from there, and go to places clear of it.
- **Keys in an EPUB.** Its frame keeps the keys pressed in it, so Escape would never reach the reader. The EPUB view passes them on: for each `keydown` in the frame that wasn't used there, it dispatches a copy on the container, and cancels the original if the copy was cancelled.
- **Themes.** The colours of sepia and console are `THEMES` in `src/ui`, so that both views and the reader have the same.
- **What is on screen.** A view tells only what is at the top. For the end of the book and the width of the text, `src/shell/page.ts` looks at what the views put on the page: `.ver-chapter` with its `ver-scope` in the EPUB's frame, and `[data-page]` with `.ver-pdf-page`, `.ver-pdf-text` and `.ver-pdf-failed` in `.ver-pdf-pages` of a PDF. Whoever renames these changes that file too.
- **Background reading.** The reader calls `library.pause()` when it starts to load a book and at the first `onScroll`, and what that returned once the book is open or has failed, at the `onPlace` that follows, and when the book is closed.
- **Library, reader and import** open each other through `Services`, never by importing.

## Notes

**Quote sources.** Show the location beside the Markdown link and in the metadata of Quotes and Highlights, separate from quote and comment. Use the reader’s one-based PDF page or inclusive page range, including the page of an area. For EPUB use stable publisher page labels when the page list identifies both ends, otherwise the chapter. Keep chapter information in the lists. Resolve saved references without opening a book. In Highlights use the current placement, including a moved anchor. Never estimate an unknown page from progress. Update generated references when saving that entry, preserving the link address, id, hand-written text and all other entries.

**Quotes keep their line breaks.** The owner found them missing. The first line is the callout's title, the others follow in the callout. The JSON then has `"lines": n`, the number of quote lines, and what follows them is the comment. Without `lines`, the quote is the title line alone, so notes from 0.0.1 read as before. Between quote and comment the plugin writes an empty `>` line and `> ---`, which aren't part of the comment.

```markdown
> [!quote|green] The first paragraph.
> The second paragraph.
>
> ---
> My comment, as Markdown.
```

**The `%%` line is hidden while editing.** The owner sees it in the editor and finds it annoying. An editor extension hides the JSON lines of entries in Live Preview, also when the cursor is near, and arrow keys and deleting step over them. Only source mode shows them. The format stays, so nothing depends on the plugin to be readable.

**Changing an entry** (`update`) rewrites its callout, link and JSON in place, under these rules: the entry as it is in the note now must read the same as `shown`, otherwise it fails with a message and the reader loads again. The callout is replaced from its first to its last line, also if it was edited by hand. All other text stays. Moving an end so far that the order changes doesn't move the entry.

**Removing** now takes the callout out as well if it was edited by hand, provided the entry reads the same as `shown`: the owner saw exactly that text and chose to delete it. Anything else in the note stays. The other conditions for refusing stay.

**Shelves** use one property, `status: to-read`, `status: reading-now` or `status: have-read`. The library and reader offer all three choices. Successfully opening an EPUB or PDF in the reader moves it from To Read or no shelf to Reading Now. This happens once per open, so a later manual change stands. Reading Now, Have Read and custom statuses are left alone, including in other notes of the same book. Failed opens, background reads and imports do not trigger this change. `favorite: true` is independent. Only those lines are added, changed or taken out; the rest of the properties stays byte for byte. A book without a note gets one. On automatic shelving, the reader creates it without a shelf and waits for confirmation before setting Reading Now. If copies disagree, Have Read wins in both the library and reader. An unknown `status` of the owner's is left alone until they choose a shelf. If a book has several notes, a rare leftover of syncing or copying, a change goes to all of them; if one can't be written, that is reported and those already changed are put back where that is safe. Files in a vault can't be changed together atomically, so if the app is closed between two of those notes they may differ, also when shelf and favorite change together. Nothing is lost, the library shows a valid shelf, and choosing the shelf or favorite again brings all notes back in line.

**Title and author** are written as `title` and `author` when a note is created, and never changed afterwards.

**Imported books without a file:** the note has `title`, `author` and `readera-id` but no `book-sha256`. Shelf and favorite are in their ordinary properties, and ReadEra's progress with its date is in `readera-progress: "43.21 %, 2024-05-03T10:20:30Z"`, or without the date if the backup has none. `keepDetached` writes these. It changes nothing that is there, be it a shelf, another `status`, `favorite: false` or progress rewritten by hand, except that progress with a newer date replaces older or undated progress. `attach` adds `book` and `book-sha256`. It connects nothing while a note that may be the book's can't be read.

**Shelves from an import** have one rule, in the store: they only fill in what none of the book's notes has. `status` and `favorite` with any value count as set, also `status: reading`, `favorite: false` and quotes with nothing in them. A property with nothing after its colon doesn't. That is decided in the write itself, on the text it changes and on open editors. `fillShelf` and `keepDetached` write nothing that is set, and `attach` takes out of the imported note what another note of the book has. Opening the book can move To Read to Reading Now as above. Other replacements require the owner's choice.

`setProgress` takes the progress out once the book has a reading place.

**Areas** have `"area":true` in the JSON.

**Reading places:** one Markdown note per device, `Book notes/Reading places/<device>.md`, as every sync tool carries Markdown. It says what it is in one sentence, then has one readable line per book with a `%% {json} %%` behind it, hidden like the others. A device writes only its own file. The device's name is a readable kind plus four random characters (`iPhone k3f9`), kept in this device's local storage. Saved 5 seconds after scrolling ends, when the tab is hidden or closed, and when the app goes to the background; not if nothing changed. Damaged lines are ignored, and replaced only in the device's own file.

## The reader

- **The book fills the whole tab** and never changes its size when controls come or go. The bars lie over it and leave the safe areas of phones free. The views leave room above the first and below the last text.
- **A tap on plain text** shows or hides the reader bars in the current window mode. A tap that finishes a selection or dismisses highlight actions does only that.
- **Top bar** has Library, the title, contents, search, appearance, a menu and Full screen. Books open in normal Obsidian tabs. The view header uses Obsidian’s file menu and tab navigation. The reader’s More menu holds book-specific actions and Copy test report. The first outside press, including its release, only dismisses it. The Full screen button or the Toggle full screen command (assignable to a hotkey) fills the window and hides Obsidian’s controls. Exit full screen appears only in the top bar. If the book is already open, entering full screen hides both reader bars. During loading or after an opening failure both stay visible. A tap on the empty reader background or returning to the app can also reveal both bars in full screen if the book cannot report taps. The button, command, Escape or leaving the reader restores Obsidian’s controls.
- **Bottom bar:** a slider through the book with the percentage, the page for PDFs, and the chapter. All sliders centre the thumb on the track at the end of the fill, including at both limits. Chapter ticks use that same span and the destinations resolved by the view (EPUB file sizes and fragment offsets, PDF pages and destination heights). Group overlapping ticks, omit unknown destinations and leave the track unmarked without contents. Dragging previews the destination without moving the book. In a dense PDF, drag slowly from the thumb to move one page per 8 CSS pixels with a mouse or 12 by touch, or sweep quickly or press elsewhere on the track to seek across the book. Arrow keys step by page. Cancelling leaves the book in place. Release jumps once and keeps the starting place for Jump back. After any jump, a button leads back to where the reader was. All matches of a search are one jump, which leads back to where the search began. So is a new search, unless the reader has scrolled since the last match.
- **Colours of the bars:** in sepia and console the bars have the colours of the page. Sheets, the panel and menus keep Obsidian's.
- **Selecting text** shows a bar at the bottom: five colours, comment, copy, translate. A tap on a colour highlights at once. The colour used last is marked. Copy keeps line breaks. Translate opens `https://translate.google.com/?sl=auto&tl=<Obsidian's language>&op=translate&text=…` in the browser, only when tapped; for long text it says that it was shortened.
- **A tap on a highlight** shows the same bar for it: colours to change it, comment, adjust, copy, translate, delete. Deleting asks nothing but offers Undo for some seconds. If highlights overlap, the shortest is meant. A high-contrast outline follows the active passage or PDF area while its actions or adjustment handles are open. Switching highlights moves the outline immediately, even between identical colours. Dismissal or deletion clears it. The saved colour and search mark remain independent.
- **Comments** are written in a sheet that stays above the phone's keyboard, starts focused, and never loses text: closing it saves, and if saving fails the text stays on screen. Accepted limit: text typed since the last save is lost if the app is killed without first going to the background, or if the notice that holds an unsaved text is dismissed.
- **Adjust** shows the view's handles and Done / Cancel. Each new passage is saved on Done.
- **Panel** (a side panel on wide screens, a full sheet on phones) with three tabs: Contents with the current chapter marked, Highlights in the order of the book with colour, comment, chapter and quote source, and those that couldn't be placed at the end with the reason; and Search with results as they come, a count, and next / previous. If the panel would lie over the text, it closes at a match, and a bar at the bottom has the count, next and previous.
- **Appearance:** theme, brightness, and for EPUB size, font, weight, line spacing, margins and hyphenation, for PDF zoom, crop and original colours. Changes show at once behind the sheet, which on a phone covers less than half of the screen and scrolls. Theme, brightness and text settings apply to all books of this device; zoom and crop per book. Kept in the device's local storage.
- **Brightness** dims the page and the bars with a layer that takes no touches. Sheets and the panel stay bright. It says that it can't go above the device's own.
- **Opening** goes to this device's last place. If another device has a newer one more than one percent away, a bar offers "Go to 43 %, from iPhone" and doesn't go away until used, dismissed or the reader has scrolled on for a while. If this device's own last place can be read only after the reader has moved, it is offered in the same way, before another device's, and isn't overwritten while it is offered, unless it is within that one percent, which counts as the same place. If a sync brings a newer place of another device while the book is open, it is offered under the same rules, unless the owner has already moved in this book since opening it here: then the next opening offers it. A link to a highlight goes to the highlight instead.
- **At the end of a book** the reader offers to put it on Have Read, once the last text is on screen and the offer doesn't cover it. Not as the book opens, only after a sign of reading: scrolling, a jump, or 20 seconds. The offer comes and goes too when another size of the letters, the page or the window moves the end. It isn't made when the last part can't be shown.

### Failures

The reader handles one failure at a time: a read or write that fails, is slow, or succeeds but is reported as failed; a change synced from another device between showing something and acting on it; a tab that is closed, hidden or moved to another window at any moment. In all of these no highlight or comment is lost, overwritten or deleted without the owner's say, and the reader says what went wrong.

Several independent failures in a row, and the app being killed during a write, may cost what was being done at that moment: the last text typed, an Undo, a highlight that has to be made again or is there twice, or a reading place that is somewhat old. They never damage highlights or comments that were stored before.

The same book open in several tabs shares its highlights and its place; the last movement counts. Nothing else is kept in step between tabs.

Accepted limits: a failed Adjust has to be drawn again. A newer place that is synced after the owner has moved in the open book is offered at the next opening. If the book's file is replaced while it is open, highlights go to the old version until it is opened again.

## The library

- A tab of its own, opened by a ribbon icon, a command and the reader's back button. Obsidian restores it.
- A grid of covers with title, author and progress, or a list. Recently read first; also by title, author, date added. Shelves as tabs: All, To Read, Reading Now, Have Read, Favorites. Search over title, author and file name. Grouping by author or format. The choice is remembered on this device.
- A long press or right click, or a button on the book, opens Obsidian’s menu with shelves, favorite, open the note and show in the file list. The first outside press, including its release, only dismisses a library menu.
- On every device, the menu of a book has its title at the top, shortened if it is long, as on a phone the menu covers the book. Sorting and grouping are in one menu. All filters are visible without a swipe: on narrow screens the colours have no names.
- A book without a cover gets one drawn from its title and author.
- **Reading files in the background** is done one at a time, only while the library or the reader is open, never while the reader is loading or being scrolled. On phones and tablets, files over 60 MB are read only when they are opened. Results are kept in IndexedDB, by path, size and time.
- **Quotes:** a second tab of the library with the highlights and quote sources of all books, newest first or by book, searchable, and filtered by colour and book. A tap opens the passage. Imported books without a file are listed too.

## Import from ReadEra

From the library's menu and a command. The backup is chosen with the system's file picker or from the vault, and is only read.

1. **Read** the zip's `library.json`. Known from the owner's public tool: `docs[]` with `data.doc_file_name_title`, `data.doc_have_read_time`, `data.doc_last_read_time`, and `citations[]` with `note_body`, `note_extra`, `note_page`, `note_index` (0 to 1). Everything else is unconfirmed: use what is there defensively, and never fail on what is missing or strange. Any value can be of any type, and is checked before it's used as text. Only JSON without any list of books is refused.
   - **File names** are all texts in the book's entry, outside its highlights, whose last part ends in `.epub` or `.pdf`, whatever the field and however deep.
   - **Entries with the same id (step 4) are one book.** It gets the highlights of all, the reading place that was read last (the further one if the times are the same), and a shelf or favorite if any has one; Have Read takes precedence over Reading Now, then To Read. Reading Now requires an explicit shelf indication. Progress alone leaves the shelf unset. A highlight that is there more than once, exactly the same with its comment, is one highlight and counts once.
2. **Match** each book to a file of the vault, in this order:
   - **An earlier import.** It's known by a note that has a highlight of the same id, and its file by its hash, never by its path. It comes first because the owner may have chosen that file, and in another one its highlights would be there twice. It's certain only if the backup has a hash of the book's file, which is then in the id. Without one it's only suggested: "Used last time, please check". It's uncertain too if the highlights are in notes of several books, and if its file can't be found, no other one is certain.
   - **The hash**, if the backup has one. The one file that has it is certain.
   - **The file name, or title and author.** Certain if exactly one file in the vault matches any of the names, or any title with any author, that the backup gives, whatever its format and whether or not it has been read. If several do, it's uncertain. The format, and which name comes first, only decide what is suggested. A name is compared as it is written, without its folders, spaces around it or regard to capitals. `#`, `?` and `%` can be part of it, so it's decoded only after that, and the decoded name is exact only if the backup has a URI.
   - **What looks similar** is never certain.
3. **Preview** before anything is written: each book with its match, which the owner can change or set to "not in the vault", its number of highlights, and its progress. Uncertain matches are marked and listed first. It keeps up while the vault is still being read: the file of an earlier import, once found, replaces any other suggestion, but never what the owner has chosen. A selector that is in use changes only when the owner has left it.
4. **Import:** highlights are placed through `BookFile.place`; those that can't be are kept as not placed. Colours are mapped to the nearest of ours if the backup has them. The original dates, and `source: { from: "readera", id }` with an id that is the same each time the same highlight is imported, also if its comment was changed since. "Already there" means the same id and nothing else.
   - ReadEra can give its own ids to something else later, so ours add a fingerprint: `<document>/<highlight>/<fingerprint>`, and `<document>/<fingerprint>` for `readera-id`. Both are made from ReadEra's ids and the hash of the book's file, or if the backup has none every file name with its path, title, author and format it gives. A highlight's also has its words, and if it has none, or no id of ReadEra's, its page, position and date. An id of ReadEra's is a text or a number, and anything else counts as none. A long, strange or missing one is written as `-`, and is in the fingerprint only.
   - Fingerprints hold only what is written in the backup, exactly as it is written there and with its type: nothing cleaned, decoded, parsed or made up, and not the comment. Missing, null and blank are the same. Order never counts: the keys of objects are sorted, and a list is a set, so its order and repeats don't matter, at any depth. One function (`canonical`) makes that text.
   - Highlights that have the same id even so get a number, in the order of their raw date, position, page and then everything else, comment included, compared as text.
5. **Progress:** a place of this reader is never overwritten. Otherwise ReadEra's becomes the saved place, with ReadEra's time. Finished books go to Have Read unless a shelf is set. A `status` or `favorite: false` that the owner wrote stays too.
   - **A book without a file** keeps all this in its note, as "Notes" describes, and it applies by the same rules when the note gets its file, through the library's offer or another import. Of the note's progress and the backup's, the newer counts. If the place can't be saved then, the library or the report says so, and the newer progress stays in the note. Importing again saves it.
6. **Report:** found, placed, not placed, already there, per book and in total; they add up to the number of highlights in the backup, repeats counted once. It can be cancelled between books and run again, which adds only what is missing.
7. **Copy the backup's structure** copies only the names and types of the backup's fields, without any value, for finding out what the backup holds.

**Limits of importing again:**
- Whatever a backup writes differently than the one before is added again. Without a hash that goes for all highlights of a book that was renamed or moved in ReadEra or got another path there, or if a later backup has a hash. With one, it goes for all if a later backup has more hashes. For highlights without words, or without an id of ReadEra's, it goes for their page and position.
- Without a hash, every book imported before has to be checked again, and two books with the same ReadEra id, names, titles, authors and format count as one. A highlight that got the id of a deleted one in the same book, and has the same words, counts as already there.
- If a later backup has a new highlight with the id and words of another, and it comes first in the order above, the wrong one can count as already there. Those that differ only in their comment are all kept.
- A book that isn't in the vault and has only progress or a shelf, but no highlights, gets no note, so nothing of it is kept. The report says so, and importing again once its file is there brings it in.
- **Decided:** connecting a note, or importing, takes the progress it finds and tries to save it once. Newer progress that a sync brings in the middle stays in the note. The next import takes it out without using it if a reading place exists by then, as a place that exists is never overwritten. So that newer place of ReadEra can be lost, which the failure model accepts ("a reading place that is somewhat old"), and ReadEra's own backup still has it. If saving the place fails, the progress always stays in the note and the next import applies it.
- A match the owner corrected for a book with only progress or a shelf isn't remembered.
- A file with exactly the book's name is taken as certain even if its contents differ from what ReadEra had, and so is the only match of a file name that stands in the book's entry for another reason.
- A hash counts only in the fields of the book itself, not deeper.

When a file is added to the vault that matches an imported book without one, the library offers to connect them.

## Who builds what

| Part | Source | Its tests |
|---|---|---|
| Storage | `src/notes/` (store, format, places, editor extension) | `test/notes*`, `test/places*`, `test/obsidian/notes.e2e.ts` |
| EPUB | `src/epub/` | `test/epub*`, `test/engines/epub.engine.ts`, `test/obsidian/epub.e2e.ts` |
| PDF | `src/pdf/` | `test/pdf*`, `test/engines/pdf.engine.ts`, `test/obsidian/pdf.e2e.ts` |
| Reader | `src/shell/`, `src/main.ts` | `test/shell*`, `test/report.test.ts`, `test/engines/shell.engine.ts`, `test/obsidian/shell.e2e.ts`, `journey.e2e.ts` |
| Library | `src/library/` | `test/library*`, `test/engines/library.engine.ts`, `test/obsidian/library.e2e.ts` |
| Import | `src/import/` | `test/import*`, `test/obsidian/import.e2e.ts` |
| Shared | `src/ui/`, `src/anchor/`, `src/shared/`, `src/contract.ts`, `test/fakes/`, `test/support/` | `test/ui*`, `test/anchor*`, `test/fakes.test.ts`, `test/engines/ui.engine.ts`, `test/obsidian/ui.e2e.ts` |

`src/main.ts` makes the stores, the library and `services`, and calls `registerLibrary(plugin, services)` and `registerImport(plugin, services)`. Each returns a function that opens its part, which becomes `services.openLibrary` and `services.startImport`. So only the reader's session edits `main.ts`.
