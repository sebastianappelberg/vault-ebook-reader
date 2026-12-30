// Matches parsed ReadEra books to vault books by hash, filename, title+author, and fuzzy fallbacks.
import type { LibraryBook } from "../contract";
import type { BackupBook } from "./backup";

export type MatchConfidence = "certain" | "uncertain" | "none";

export interface BookMatch {
  book: BackupBook;
  target: LibraryBook | null;
  confidence: MatchConfidence;
  reason: string;
}

const basenameOf = (path: string): string => path.split(/[\\/]/).pop() ?? path;
const stemOf = (name: string): string => name.replace(/\.[^.]+$/, "");

const normalize = (text: string): string =>
  text.normalize("NFC").replace(/\s+/g, " ").trim().toLowerCase();

const loose = (text: string): string =>
  text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

const ORDER: Readonly<Record<MatchConfidence, number>> = {
  uncertain: 0,
  certain: 1,
  none: 2,
};

function findMatch(book: BackupBook, vaultBooks: readonly LibraryBook[]): BookMatch {
  const byFormat = (list: LibraryBook[]) => {
    if (!book.format || list.length <= 1) return list;
    const same = list.filter(vb => vb.format === book.format);
    return same.length > 0 ? same : list;
  };

  // 1. Exact SHA-256 hash match.
  if (book.sha256) {
    const hits = vaultBooks.filter(vb => vb.sha256?.toLowerCase() === book.sha256);
    if (hits.length === 1) return { book, target: hits[0]!, confidence: "certain", reason: "Matched by file hash" };
    if (hits.length > 1) return { book, target: hits[0]!, confidence: "uncertain", reason: "Multiple vault files share this hash" };
  }

  // 2. Exact filename match (case-insensitive basename).
  if (book.filename) {
    const wanted = book.filename.toLowerCase();
    const hits = vaultBooks.filter(vb => basenameOf(vb.path).toLowerCase() === wanted);
    if (hits.length === 1) return { book, target: hits[0]!, confidence: "certain", reason: "Matched by file name" };
    if (hits.length > 1) return { book, target: hits[0]!, confidence: "uncertain", reason: "Multiple vault files share this file name" };
  }

  // 3. Exact normalized title + author match (both non-empty).
  const normTitle = normalize(book.title);
  const normAuthor = normalize(book.author);
  if (normTitle && normAuthor) {
    const hits = byFormat(vaultBooks.filter(vb => normalize(vb.title) === normTitle && normalize(vb.author) === normAuthor));
    if (hits.length === 1) return { book, target: hits[0]!, confidence: "certain", reason: "Matched by title and author" };
    if (hits.length > 1) return { book, target: hits[0]!, confidence: "uncertain", reason: "Multiple vault files share this title and author" };
  }

  // 4. Uncertain fallbacks: title only, filename stem, or loose match.
  if (normTitle) {
    const exactTitle = byFormat(vaultBooks.filter(vb => normalize(vb.title) === normTitle));
    if (exactTitle.length > 0) {
      return {
        book, target: exactTitle[0]!, confidence: "uncertain",
        reason: exactTitle.length > 1 ? "Multiple books share this title" : "Title matches; please verify author",
      };
    }
    const stemMatches = byFormat(vaultBooks.filter(vb => normalize(stemOf(basenameOf(vb.path))) === normTitle));
    if (stemMatches.length > 0) {
      return { book, target: stemMatches[0]!, confidence: "uncertain", reason: "Title matches file name; please verify" };
    }
  }

  const looseTitle = loose(book.title);
  if (looseTitle.length >= 4) {
    const looseTitleHits = byFormat(vaultBooks.filter(vb => {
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
      const looseFileHits = byFormat(vaultBooks.filter(vb => {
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

/** Matches backup books to vault books, returning uncertain matches first. */
export function matchBooks(backupBooks: readonly BackupBook[], vaultBooks: readonly LibraryBook[]): BookMatch[] {
  return backupBooks
    .map((book, index) => ({ match: findMatch(book, vaultBooks), index }))
    .sort((a, b) => ORDER[a.match.confidence] - ORDER[b.match.confidence] || a.index - b.index)
    .map(({ match }) => match);
}
