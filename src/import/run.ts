// Runs a confirmed ReadEra import plan and produces a reconciled per-book and total report.
import type { BookFile, BookInfo, BookNote, BookRef, Highlight, ImportedProgress, LibraryBook, Placement, Services, Shelf } from "../contract";
import { newId, sha256Hex, takeProgress } from "../shared";
import { logError } from "../ui";
import type { BackupBook } from "./backup";
import { earlierNotes } from "./match";

export interface ImportPlanItem {
  book: BackupBook;
  /** Selected vault book, or null to save as a detached book note. */
  target: LibraryBook | null;
}

export interface ImportProgress {
  current: number;
  total: number;
  title: string;
}

export interface BookImportReport {
  title: string;
  targetPath: string | null;
  detached: boolean;
  found: number;
  placed: number;
  unplaced: number;
  alreadyThere: number;
  failed: number;
  progressSaved: boolean;
  shelfSet: Shelf | null;
  favoriteSet: boolean;
  attached: boolean;
  /** Progress or a shelf was there, but nothing to keep it in. */
  metaLost: boolean;
  /** They couldn't be kept in the note, whatever the reason. */
  metaFailed: boolean;
  notes: string[];
  error?: string;
}

export interface ImportReport {
  books: BookImportReport[];
  found: number;
  placed: number;
  unplaced: number;
  alreadyThere: number;
  failed: number;
  detachedCount: number;
  metaLostCount: number;
  /** Of `detachedCount`. */
  metaFailedCount: number;
  cancelled: boolean;
}

export interface RunImportOptions {
  services: Services;
  readBook(path: string): Promise<ArrayBuffer>;
  signal?: AbortSignal;
  onProgress?(progress: ImportProgress): void;
}

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const makeHighlights = (book: BackupBook): Highlight[] =>
  book.citations.map(citation => ({
    id: newId(),
    quote: citation.quote,
    comment: citation.comment,
    color: citation.color,
    at: null,
    pos: citation.pos,
    before: "",
    after: "",
    chapter: citation.chapter,
    created: citation.created,
    source: { from: "readera", id: citation.sourceId },
  }));

const readeraSourceId = (highlight: Highlight): string | null =>
  highlight.source?.from === "readera" && highlight.source.id !== undefined ? highlight.source.id : null;

/** The notes of this book of the backup: with its id, or with a highlight that shows it. */
const notesOf = (book: BackupBook, notes: readonly BookNote[]): BookNote[] => {
  const earlier = new Set(earlierNotes(book, notes));
  return notes.filter(note => earlier.has(note) || (note.source?.from === "readera" && note.source.id === book.sourceId));
};

const ofBackup = ({ progress, lastReadTime }: BackupBook): ImportedProgress | null =>
  (progress === null ? null : { pos: progress, time: lastReadTime });

export async function runImport(plan: readonly ImportPlanItem[], options: RunImportOptions): Promise<ImportReport> {
  const { services, readBook, signal, onProgress } = options;
  const reports: BookImportReport[] = [];
  let cancelled = false;

  for (let i = 0; i < plan.length; i++) {
    if (signal?.aborted) {
      cancelled = true;
      break;
    }
    const item = plan[i]!;
    const { book, target } = item;
    onProgress?.({ current: i + 1, total: plan.length, title: book.title });

    const candidates = makeHighlights(book);
    const found = candidates.length;

    if (!target) {
      const report: BookImportReport = {
        title: book.title,
        targetPath: null,
        detached: true,
        found,
        placed: 0,
        unplaced: 0,
        alreadyThere: 0,
        failed: 0,
        progressSaved: false,
        shelfSet: null,
        favoriteSet: false,
        attached: false,
        metaLost: false,
        metaFailed: false,
        notes: [],
      };
      const meta = [
        ...book.progress !== null ? ["reading progress"] : [], ...book.shelf ? ["shelf"] : [], ...book.favorite ? ["favorite"] : [],
      ].join(", ").replace(/, (?=[^,]*$)/, " and ").replace(/^./, first => first.toUpperCase());
      if (found === 0 && !meta) {
        reports.push(report);
        continue;
      }
      /** The note without a file that keeps the progress and the shelf. */
      let source: BookNote["source"];
      try {
        // Whatever is in a note already isn't added again, whether that has a file or not.
        const currentNotes = await services.highlights.notes();
        const own = notesOf(book, currentNotes);
        const attached = own.find(note => note.sha256 !== null);
        const existingSourceIds = new Set(
          currentNotes.flatMap(n => n.highlights.map(readeraSourceId).filter((id): id is string => id !== null)),
        );
        const missing = candidates.filter(candidate => !existingSourceIds.has(readeraSourceId(candidate)!));
        source = own.find(note => note.sha256 === null && note.source?.from === "readera")?.source;
        if (missing.length === 0) {
          report.alreadyThere = found;
          const ids = new Set(candidates.map(readeraSourceId));
          report.detached = found
            ? !currentNotes.some(note => note.sha256 !== null && note.highlights.some(h => ids.has(readeraSourceId(h))))
            : !attached;
          if (!report.detached && found) report.notes.push("All highlights are already in an existing book note in the vault.");
        } else if (attached) {
          report.detached = false;
          const existingRef: BookRef = {
            path: attached.bookPath ?? "",
            sha256: attached.sha256!,
            title: attached.title || book.title,
            author: attached.author || book.author,
          };
          const addedIds = await services.highlights.addMany(existingRef, missing);
          report.unplaced = addedIds.length;
          report.alreadyThere = found - addedIds.length;
        } else {
          source = own.find(note => note.source?.from === "readera")?.source ?? { from: "readera", id: book.sourceId };
          const addedIds = await services.highlights.addDetached({ title: book.title, author: book.author, language: "" }, source, missing);
          report.unplaced = addedIds.length;
          report.alreadyThere = found - addedIds.length;
        }
      } catch (error) {
        logError("importing detached book from ReadEra", error);
        report.failed = found;
        report.error = errorMessage(error);
      }
      if (meta && !report.error) {
        const verb = / and /.test(meta) ? "are" : "is";
        if (source) {
          try {
            await services.highlights.keepDetached(source, { shelf: book.shelf, favorite: book.favorite, progress: ofBackup(book) });
            report.notes.push(`${meta} ${verb} kept in the note until it is connected to the book's file.`);
          } catch (error) {
            logError("keeping progress and shelf from ReadEra", error);
            report.metaFailed = true;
            report.notes.push(`${meta} couldn't be kept (${errorMessage(error)}). Import again once the book is in the vault.`);
          }
        } else if (!report.detached) {
          report.notes.push(`${meta} ${verb} not saved, as no file was chosen for this book. Its note has one already: import again and choose it.`);
        } else {
          report.metaLost = true;
          report.notes.push(`${meta} ${verb} not saved: the book isn't in the vault and has no highlights, so it gets no note. Import again once its file is there.`);
        }
      }
      reports.push(report);
      continue;
    }

    const report: BookImportReport = {
      title: book.title,
      targetPath: target.path,
      detached: false,
      found,
      placed: 0,
      unplaced: 0,
      alreadyThere: 0,
      failed: 0,
      progressSaved: false,
      shelfSet: null,
      favoriteSet: false,
      attached: false,
      metaLost: false,
      metaFailed: false,
      notes: [],
    };

    let bookFile: BookFile | null = null;
    let info: BookInfo | null = null;
    try {
      // Always read and hash the file from disk before passing bytes to openBookFile (PDF.js may transfer the buffer).
      const bytes = await readBook(target.path);
      const actualSha256 = await sha256Hex(bytes);
      if (target.sha256 && target.sha256.toLowerCase() !== actualSha256) {
        throw new Error("The book file changed since preview; re-run import to confirm the match.");
      }
      const sha256 = actualSha256;

      // Fail closed if notes() rejects so we never miss an earlier detached note or overwrite an existing shelf.
      const currentNotes: BookNote[] = await services.highlights.notes();
      const detachedNotes = notesOf(book, currentNotes).filter(({ sha256, source }) => sha256 === null && source?.from === "readera");

      const needsBookFile = found > 0 || book.progress !== null || detachedNotes.length > 0 || !target.sha256;
      if (needsBookFile) {
        try {
          const openFile = await services.openBookFile(target.format);
          bookFile = await openFile(bytes);
          if (!target.sha256) {
            info = await bookFile.info().catch(() => null);
            services.library.learn(target.path, sha256, info ?? { title: target.title, author: target.author, language: target.language });
          }
        } catch (error) {
          logError("opening book file for ReadEra import", error);
          report.notes.push(`Could not open the book file to place highlights (${errorMessage(error)}).`);
        }
      }

      const bookRef: BookRef = {
        path: target.path,
        sha256,
        // As the reader has them: ReadEra often knows only the file's name.
        title: info?.title || target.title || book.title,
        author: info?.author || target.author || book.author,
      };

      // If any detached note already existed for this ReadEra book, attach it before adding highlights.
      // Fail closed on attach error so we never create a second note with duplicate highlights.
      // Never delete highlights from any note: Storage reads all notes for a book together.
      if (detachedNotes.length > 0) {
        for (const detachedNote of detachedNotes) {
          let placements: Placement[] = [];
          if (bookFile && detachedNote.highlights.length > 0) {
            placements = await bookFile.place(detachedNote.highlights).catch(error => {
              logError("placing detached highlights on attach", error);
              return [];
            });
          }
          await services.highlights.attach(detachedNote, bookRef, placements);
          report.attached = true;
        }
      }

      // Import highlights (skipping any whose readera source.id is already in the book's notes).
      if (found > 0) {
        const loaded = await services.highlights.load(bookRef).catch(error => {
          logError("loading existing highlights for ReadEra import", error);
          return { highlights: [] as Highlight[], problems: [] as string[] };
        });
        const existingSourceIds = new Set(
          loaded.highlights.map(readeraSourceId).filter((id): id is string => id !== null),
        );
        const toAdd = candidates.filter(candidate => !existingSourceIds.has(readeraSourceId(candidate)!));

        if (toAdd.length === 0) {
          report.alreadyThere = found;
        } else {
          const placedIds = new Set<string>();
          if (bookFile) {
            try {
              const placements = await bookFile.place(toAdd);
              const byId = new Map(toAdd.map(h => [h.id, h]));
              for (const placement of placements) {
                const highlight = byId.get(placement.id);
                if (!highlight) continue;
                if (placement.state === "moved") {
                  highlight.at = placement.at;
                  highlight.pos = placement.pos;
                  placedIds.add(highlight.id);
                } else if (placement.state === "exact") {
                  placedIds.add(highlight.id);
                }
              }
            } catch (error) {
              logError("placing imported highlights", error);
              report.notes.push(`Highlights were saved unplaced because placing failed (${errorMessage(error)}).`);
            }
          }

          const addedIds = await services.highlights.addMany(bookRef, toAdd);
          const addedSet = new Set(addedIds);
          let placed = 0;
          for (const highlight of toAdd) {
            if (addedSet.has(highlight.id) && placedIds.has(highlight.id)) placed++;
          }
          report.placed = placed;
          report.unplaced = addedIds.length - placed;
          report.alreadyThere = found - addedIds.length;
        }
      }

      // Reading progress: the newest of the backup's and of what waits in the book's notes, unless there is a place.
      if (book.progress !== null || [...detachedNotes, ...currentNotes.filter(note => note.sha256 === sha256)].some(note => note.progress)) {
        const taken = await takeProgress(services, bookRef, ofBackup(book), async pos =>
          await bookFile?.pointAt(pos).catch(error => {
            logError("finding reading position for ReadEra import", error);
            return null;
          }) ?? null, logError);
        report.progressSaved = taken.state === "saved";
        if (taken.state === "failed") {
          logError("saving reading progress from ReadEra", taken.error);
          report.notes.push(`Reading progress wasn't saved (${errorMessage(taken.error)}).${taken.kept ? " It is kept in the book's note, and importing again saves it." : ""}`);
        }
      }

      if (book.shelf || book.favorite) {
        try {
          const set = await services.highlights.fillShelf(bookRef, { shelf: book.shelf, favorite: book.favorite });
          report.shelfSet = set.shelf;
          report.favoriteSet = set.favorite;
        } catch (error) {
          logError("saving shelf from ReadEra", error);
          report.notes.push(`Shelf status couldn't be saved (${errorMessage(error)}).`);
        }
      }
    } catch (error) {
      logError("importing matched book from ReadEra", error);
      report.failed = Math.max(0, found - report.placed - report.unplaced - report.alreadyThere);
      report.error = errorMessage(error);
    } finally {
      bookFile?.destroy();
    }

    reports.push(report);
  }

  let found = 0;
  let placed = 0;
  let unplaced = 0;
  let alreadyThere = 0;
  let failed = 0;
  let detachedCount = 0;
  let metaLostCount = 0;
  let metaFailedCount = 0;
  for (const r of reports) {
    found += r.found;
    placed += r.placed;
    unplaced += r.unplaced;
    alreadyThere += r.alreadyThere;
    failed += r.failed;
    if (r.detached && !r.error && (r.unplaced > 0 || r.alreadyThere > 0)) {
      detachedCount++;
      if (r.metaFailed) metaFailedCount++;
    }
    if (r.metaLost) metaLostCount++;
  }

  return { books: reports, found, placed, unplaced, alreadyThere, failed, detachedCount, metaLostCount, metaFailedCount, cancelled };
}
