// Pure helpers for combining vault books, notes, places, filtering, sorting, grouping, and matching detached notes.
import type { BookNote, Color, Highlight, LibraryBook, SavedPlace, Shelf } from "../contract";
import type { BookGroup, BookSort, QuoteSort, ShelfFilter } from "./state";

export interface BookItem {
  book: LibraryBook;
  notes: BookNote[];
  shelf: Shelf | null;
  favorite: boolean;
  place: SavedPlace | null;
  highlightCount: number;
}

export interface BookGroupSection {
  label: string | null;
  items: BookItem[];
}

export interface DetachedMatch {
  note: BookNote;
  books: LibraryBook[];
}

export interface QuoteItem {
  highlight: Highlight;
  note: BookNote;
  book: LibraryBook | null;
  bookKey: string;
  bookTitle: string;
  bookAuthor: string;
  detached: boolean;
}

export interface QuoteBookOption {
  key: string;
  title: string;
  detached: boolean;
}

export function normalizeSearch(text: string): string {
  return text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/\s+/g, " ").trim();
}

export function normalizeKey(text: string): string {
  return normalizeSearch(text).replace(/[^\p{L}\p{N}]+/gu, " ").replace(/\s+/g, " ").trim();
}

export function basenameOf(path: string): string {
  return path.replace(/^.*\//, "").replace(/\.[^.]+$/, "");
}

function noteMatchesBook(note: BookNote, book: LibraryBook): boolean {
  if (book.sha256 && note.sha256) return note.sha256 === book.sha256;
  return note.sha256 !== null && note.bookPath === book.path;
}

function countUniqueHighlights(notes: readonly BookNote[]): number {
  const ids = new Set<string>();
  for (const note of notes) {
    for (const highlight of note.highlights) ids.add(highlight.id);
  }
  return ids.size;
}

function resolveShelf(notes: readonly BookNote[]): Shelf | null {
  for (const note of notes) {
    if (note.shelf) return note.shelf;
  }
  return null;
}

export function buildBookItems(
  books: readonly LibraryBook[],
  notes: readonly BookNote[],
  places: ReadonlyMap<string, SavedPlace>,
): BookItem[] {
  const notesBySha = new Map<string, BookNote[]>();
  const notesByPath = new Map<string, BookNote[]>();
  for (const note of notes) {
    if (note.sha256) {
      let list = notesBySha.get(note.sha256);
      if (!list) notesBySha.set(note.sha256, list = []);
      list.push(note);
    }
    if (note.bookPath && note.sha256 !== null) {
      let list = notesByPath.get(note.bookPath);
      if (!list) notesByPath.set(note.bookPath, list = []);
      list.push(note);
    }
  }

  return books.map(book => {
    const matched = new Set<BookNote>();
    if (book.sha256) {
      for (const note of notesBySha.get(book.sha256) ?? []) matched.add(note);
    }
    for (const note of notesByPath.get(book.path) ?? []) {
      if (noteMatchesBook(note, book)) matched.add(note);
    }
    const bookNotes = [...matched];
    const place = book.sha256 ? places.get(book.sha256) ?? null : null;
    return {
      book,
      notes: bookNotes,
      shelf: resolveShelf(bookNotes),
      favorite: bookNotes.some(note => note.favorite),
      place,
      highlightCount: countUniqueHighlights(bookNotes),
    };
  });
}

function compareText(a: string, b: string): number {
  return a.localeCompare(b, undefined, { sensitivity: "base", numeric: true });
}

function timeOf(place: SavedPlace | null): number {
  if (!place) return Number.NEGATIVE_INFINITY;
  const parsed = Date.parse(place.time);
  return Number.isNaN(parsed) ? Number.NEGATIVE_INFINITY : parsed;
}

export function filterAndSortBooks(
  items: readonly BookItem[],
  options: { shelf: ShelfFilter; search: string; sort: BookSort },
): BookItem[] {
  const query = normalizeSearch(options.search);
  const filtered = items.filter(item => {
    if (options.shelf === "to-read" && item.shelf !== "to-read") return false;
    if (options.shelf === "have-read" && item.shelf !== "have-read") return false;
    if (options.shelf === "favorites" && !item.favorite) return false;
    if (!query) return true;
    const haystack = normalizeSearch(`${item.book.title} ${item.book.author} ${item.book.path}`);
    return haystack.includes(query);
  });

  return filtered.sort((a, b) => {
    switch (options.sort) {
      case "recent": {
        const ta = timeOf(a.place);
        const tb = timeOf(b.place);
        if (ta !== tb) return tb - ta;
        if (a.book.added !== b.book.added) return b.book.added - a.book.added;
        return compareText(a.book.title, b.book.title) || compareText(a.book.path, b.book.path);
      }
      case "title":
        return compareText(a.book.title, b.book.title) || compareText(a.book.path, b.book.path);
      case "author": {
        const aa = a.book.author.trim();
        const ab = b.book.author.trim();
        if (aa && !ab) return -1;
        if (!aa && ab) return 1;
        if (aa && ab) {
          const cmp = compareText(aa, ab);
          if (cmp !== 0) return cmp;
        }
        return compareText(a.book.title, b.book.title) || compareText(a.book.path, b.book.path);
      }
      case "added":
        if (a.book.added !== b.book.added) return b.book.added - a.book.added;
        return compareText(a.book.title, b.book.title) || compareText(a.book.path, b.book.path);
    }
  });
}

export function groupBooks(items: readonly BookItem[], group: BookGroup): BookGroupSection[] {
  if (group === "none") return [{ label: null, items: [...items] }];
  if (group === "format") {
    const epubs = items.filter(item => item.book.format === "epub");
    const pdfs = items.filter(item => item.book.format === "pdf");
    const sections: BookGroupSection[] = [];
    if (epubs.length) sections.push({ label: "EPUB", items: epubs });
    if (pdfs.length) sections.push({ label: "PDF", items: pdfs });
    return sections;
  }
  const byAuthor = new Map<string, BookItem[]>();
  for (const item of items) {
    const key = item.book.author.trim() || "Unknown author";
    let list = byAuthor.get(key);
    if (!list) byAuthor.set(key, list = []);
    list.push(item);
  }
  return [...byAuthor.entries()]
    .sort(([a], [b]) => {
      if (a === "Unknown author") return 1;
      if (b === "Unknown author") return -1;
      return compareText(a, b);
    })
    .map(([label, list]) => ({ label, items: list }));
}

function authorsCompatible(noteAuthor: string, bookAuthor: string): boolean {
  if (!noteAuthor || !bookAuthor) return true;
  return noteAuthor === bookAuthor || noteAuthor.includes(bookAuthor) || bookAuthor.includes(noteAuthor);
}

export function findDetachedMatches(
  notes: readonly BookNote[],
  books: readonly LibraryBook[],
): DetachedMatch[] {
  const attachedShas = new Set<string>();
  for (const note of notes) {
    if (note.sha256) attachedShas.add(note.sha256);
  }

  const matches: DetachedMatch[] = [];
  for (const note of notes) {
    if (note.sha256 !== null) continue;
    const noteTitle = normalizeKey(note.title);
    if (!noteTitle) continue;
    const noteAuthor = normalizeKey(note.author);

    const candidates = books.filter(book => {
      const bookTitle = normalizeKey(book.title);
      const fileTitle = normalizeKey(basenameOf(book.path));
      if (noteTitle !== bookTitle && noteTitle !== fileTitle) return false;
      return authorsCompatible(noteAuthor, normalizeKey(book.author));
    });
    if (!candidates.length) continue;

    // Sort deterministically: books without an already-attached note first, then by path.
    candidates.sort((a, b) => {
      const aUnattached = !a.sha256 || !attachedShas.has(a.sha256);
      const bUnattached = !b.sha256 || !attachedShas.has(b.sha256);
      if (aUnattached !== bUnattached) return aUnattached ? -1 : 1;
      return compareText(a.path, b.path);
    });
    matches.push({ note, books: candidates });
  }
  return matches;
}

export function buildQuotes(notes: readonly BookNote[], books: readonly LibraryBook[]): QuoteItem[] {
  const bookBySha = new Map<string, LibraryBook>();
  const bookByPath = new Map<string, LibraryBook>();
  for (const book of books) {
    if (book.sha256 && !bookBySha.has(book.sha256)) bookBySha.set(book.sha256, book);
    bookByPath.set(book.path, book);
  }

  const seen = new Set<string>();
  const items: QuoteItem[] = [];
  for (const note of notes) {
    const bySha = note.sha256 ? bookBySha.get(note.sha256) : undefined;
    const byPathCandidate = note.bookPath ? bookByPath.get(note.bookPath) : undefined;
    const byPath = byPathCandidate && noteMatchesBook(note, byPathCandidate) ? byPathCandidate : undefined;
    const book = bySha ?? byPath ?? null;
    const bookKey = note.sha256 ?? `note:${note.path}`;
    const bookTitle = book?.title || note.title || (note.bookPath ? basenameOf(note.bookPath) : basenameOf(note.path));
    const bookAuthor = book?.author || note.author || "";
    const detached = note.sha256 === null;

    for (const highlight of note.highlights) {
      const dedupKey = `${bookKey}\0${highlight.id}`;
      if (seen.has(dedupKey)) continue;
      seen.add(dedupKey);
      items.push({ highlight, note, book, bookKey, bookTitle, bookAuthor, detached });
    }
  }
  return items;
}

export function quoteBookOptions(quotes: readonly QuoteItem[]): QuoteBookOption[] {
  const map = new Map<string, QuoteBookOption>();
  for (const item of quotes) {
    if (!map.has(item.bookKey)) {
      map.set(item.bookKey, { key: item.bookKey, title: item.bookTitle, detached: item.detached });
    }
  }
  return [...map.values()].sort((a, b) => compareText(a.title, b.title));
}

export function filterAndSortQuotes(
  quotes: readonly QuoteItem[],
  options: { search: string; color: Color | "all"; bookKey: string | "all"; sort: QuoteSort },
): QuoteItem[] {
  const query = normalizeSearch(options.search);
  const filtered = quotes.filter(item => {
    if (options.color !== "all" && item.highlight.color !== options.color) return false;
    if (options.bookKey !== "all" && item.bookKey !== options.bookKey) return false;
    if (!query) return true;
    const haystack = normalizeSearch(
      `${item.highlight.quote} ${item.highlight.comment} ${item.bookTitle} ${item.bookAuthor}`,
    );
    return haystack.includes(query);
  });

  return filtered.sort((a, b) => {
    if (options.sort === "book") {
      const bookCmp = compareText(a.bookTitle, b.bookTitle) || compareText(a.bookKey, b.bookKey);
      if (bookCmp !== 0) return bookCmp;
      const pa = a.highlight.pos ?? Number.POSITIVE_INFINITY;
      const pb = b.highlight.pos ?? Number.POSITIVE_INFINITY;
      if (pa !== pb) return pa - pb;
      return (Date.parse(a.highlight.created) || 0) - (Date.parse(b.highlight.created) || 0)
        || compareText(a.highlight.id, b.highlight.id);
    }
    const ta = Date.parse(a.highlight.created) || 0;
    const tb = Date.parse(b.highlight.created) || 0;
    if (ta !== tb) return tb - ta;
    return compareText(a.highlight.id, b.highlight.id);
  });
}
