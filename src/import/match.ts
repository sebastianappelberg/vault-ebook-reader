// Matches parsed ReadEra books to vault books by earlier imports, hash, filename, title+author, and fuzzy fallbacks.
import type { BookNote, LibraryBook } from "../contract";
import type { BackupBook } from "./backup";

export type MatchConfidence = "certain" | "uncertain" | "none";

export interface BookMatch {
  book: BackupBook;
  target: LibraryBook | null;
  confidence: MatchConfidence;
  reason: string;
  /** Whether an earlier import went into the target. Anywhere else, the highlights would be there twice. */
  isEarlier?: boolean;
}

/** Paths in a vault only have `/`, and a `\` can be part of a name. */
export const basenameOf = (path: string): string => path.split("/").pop() ?? path;
const stemOf = (name: string): string => name.replace(/\.[^.]+$/, "");

const normalize = (text: string): string =>
  text.normalize("NFC").replace(/\s+/g, " ").trim().toLowerCase();

const nameKey = (name: string): string => name.normalize("NFC").trim().toLowerCase();

/** The authors in a text, in any order. */
const authorKey = (text: string): string => [...new Set(normalize(text).split(",").map(name => name.trim()).filter(Boolean))].sort().join(",");

const loose = (text: string): string =>
  text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

const ORDER: Readonly<Record<MatchConfidence, number>> = {
  uncertain: 0,
  certain: 1,
  none: 2,
};

/** The notes into which an earlier import put this book of the backup: a highlight's id shows it. */
export const earlierNotes = (book: BackupBook, notes: readonly BookNote[]): BookNote[] => {
  const ids = new Set(book.citations.map(({ sourceId }) => sourceId));
  return notes.filter(({ highlights }) => highlights.some(({ source }) => source?.from === "readera" && ids.has(source.id ?? "")));
};

const sameFormat = (book: BackupBook, list: LibraryBook[]): LibraryBook[] => {
  if (!book.format || list.length <= 1) return list;
  const same = list.filter(vb => vb.format === book.format);
  return same.length > 0 ? same : list;
};

const withFileName = (name: string, vaultBooks: readonly LibraryBook[]): LibraryBook[] =>
  vaultBooks.filter(vb => nameKey(basenameOf(vb.path)) === nameKey(name));

function findMatch(book: BackupBook, vaultBooks: readonly LibraryBook[], notes: readonly BookNote[]): BookMatch {
  // Where an earlier import put it comes first: the owner may have chosen that, and elsewhere its highlights would be there twice.
  const earlier = earlierNotes(book, notes).filter(({ sha256 }) => sha256 !== null);
  if (!earlier.length) return findFile(book, vaultBooks);

  const before = vaultBooks.filter(vb => earlier.some(({ sha256 }) => sha256 === vb.sha256));
  if (before[0]) {
    const match = { book, target: before[0], isEarlier: true };
    if (new Set(earlier.map(({ sha256 }) => sha256)).size > 1) {
      return { ...match, confidence: "uncertain", reason: "Imported into more than one book before; please verify" };
    }
    // Only a hash shows that it's still the same book.
    return book.hasHash
      ? { ...match, confidence: "certain", reason: "Imported into this book before" }
      : { ...match, confidence: "uncertain", reason: "Used last time, please check" };
  }

  // By its path alone it could be another file by now. Without a target, what is new goes into the note it has already.
  const unread = vaultBooks.find(vb => !vb.sha256 && earlier.some(({ bookPath }) => bookPath === vb.path));
  if (unread) {
    return { book, target: null, confidence: "uncertain", reason: `Imported before into ${basenameOf(unread.path)}; choose it if it's still the same book` };
  }
  const match = findFile(book, vaultBooks);
  return match.confidence === "certain"
    ? { ...match, confidence: "uncertain", reason: "Imported before into a file that can't be found now; please verify" }
    : match;
}

function findFile(book: BackupBook, vaultBooks: readonly LibraryBook[]): BookMatch {
  // 1. Exact SHA-256 hash match.
  if (book.sha256.length) {
    const hits = vaultBooks.filter(vb => vb.sha256 && book.sha256.includes(vb.sha256.toLowerCase()));
    if (hits.length === 1) return { book, target: hits[0]!, confidence: "certain", reason: "Matched by file hash" };
    if (hits.length > 1) return { book, target: hits[0]!, confidence: "uncertain", reason: "Multiple vault files have this book's hash" };
  }

  // 2. Exact file name (in any case), then exact normalized title and author. Certain only if no other file has either, whatever
  // its format: that, and which name comes first, only decide what is suggested.
  const named = [...new Set(book.exactNames.flatMap(name => withFileName(name, vaultBooks)))];
  const titles = new Set(book.titles.map(normalize)), authors = new Set(book.authors.map(authorKey).filter(Boolean));
  const titled = vaultBooks.filter(vb => titles.has(normalize(vb.title)) && authors.has(authorKey(vb.author)));
  const all = [...new Set([...named, ...sameFormat(book, titled), ...titled])];
  if (all.length === 1) return { book, target: all[0]!, confidence: "certain", reason: named.length ? "Matched by file name" : "Matched by title and author" };
  if (all.length > 1) {
    return {
      book, target: all[0]!, confidence: "uncertain",
      reason: named.length > 1 ? "Multiple vault files have this book's file name"
        : named.length ? "File name matches, but another file has this title and author; please verify"
        : "Multiple vault files have this title and author",
    };
  }

  // 3. Uncertain fallbacks: a name that could be meant, title only, filename stem, or loose match.
  const possible = book.possibleNames.flatMap(name => withFileName(name, vaultBooks));
  if (possible[0]) return { book, target: possible[0], confidence: "uncertain", reason: "Similar file name; please verify" };

  const normTitle = normalize(book.title);
  if (normTitle) {
    const exactTitle = sameFormat(book, vaultBooks.filter(vb => normalize(vb.title) === normTitle));
    if (exactTitle.length > 0) {
      return {
        book, target: exactTitle[0]!, confidence: "uncertain",
        reason: exactTitle.length > 1 ? "Multiple books share this title" : "Title matches; please verify author",
      };
    }
    const stemMatches = sameFormat(book, vaultBooks.filter(vb => normalize(stemOf(basenameOf(vb.path))) === normTitle));
    if (stemMatches.length > 0) {
      return { book, target: stemMatches[0]!, confidence: "uncertain", reason: "Title matches file name; please verify" };
    }
  }

  const looseTitle = loose(book.title);
  if (looseTitle.length >= 4) {
    const looseTitleHits = sameFormat(book, vaultBooks.filter(vb => {
      const candidate = loose(vb.title);
      if (candidate.length < 4) return false;
      return candidate === looseTitle || candidate.includes(looseTitle) || looseTitle.includes(candidate);
    }));
    if (looseTitleHits.length > 0) {
      return { book, target: looseTitleHits[0]!, confidence: "uncertain", reason: "Similar title; please verify" };
    }
  }

  if (book.filename) {
    const looseStem = loose(stemOf(book.filename));
    if (looseStem.length >= 4) {
      const looseFileHits = sameFormat(book, vaultBooks.filter(vb => {
        const candidate = loose(stemOf(basenameOf(vb.path)));
        return candidate.length >= 4 && candidate === looseStem;
      }));
      if (looseFileHits.length > 0) {
        return { book, target: looseFileHits[0]!, confidence: "uncertain", reason: "Similar file name; please verify" };
      }
    }
  }

  return { book, target: null, confidence: "none", reason: "Not found in vault" };
}

/** Matches backup books to vault books, returning uncertain matches first. `notes` say where earlier imports went. */
export function matchBooks(backupBooks: readonly BackupBook[], vaultBooks: readonly LibraryBook[], notes: readonly BookNote[] = []): BookMatch[] {
  return backupBooks
    .map((book, index) => ({ match: findMatch(book, vaultBooks, notes), index }))
    .sort((a, b) => ORDER[a.match.confidence] - ORDER[b.match.confidence] || a.index - b.index)
    .map(({ match }) => match);
}
