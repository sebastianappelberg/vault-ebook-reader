// Runs a confirmed ReadEra import plan and produces a reconciled per-book and total report.
import type { BookFile, BookInfo, BookNote, BookRef, Highlight, LibraryBook, Placement, Services, Shelf } from "../contract";
import { newId, sha256Hex } from "../shared";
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

const MAX_CHANGE_RETRIES = 10;

const DETACHED_META_NOTE =
  "Reading progress and shelf aren't saved, as the book isn't in the vault. Import again once it is: nothing is added twice.";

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
        notes: [],
      };
      const hasDeferredMeta = book.progress !== null || book.shelf !== null || book.favorite;
      if (found === 0) {
        if (hasDeferredMeta) report.notes.push(DETACHED_META_NOTE);
        reports.push(report);
        continue;
      }
      try {
        // Whatever is in a note already isn't added again, whether that has a file or not.
        const currentNotes = await services.highlights.notes();
        const own = notesOf(book, currentNotes);
        const attached = own.find(note => note.sha256 !== null);
        const existingSourceIds = new Set(
          currentNotes.flatMap(n => n.highlights.map(readeraSourceId).filter((id): id is string => id !== null)),
        );
        const missing = candidates.filter(candidate => !existingSourceIds.has(readeraSourceId(candidate)!));
        if (missing.length === 0) {
          report.alreadyThere = found;
          const ids = new Set(candidates.map(readeraSourceId));
          report.detached = !currentNotes.some(note => note.sha256 !== null && note.highlights.some(h => ids.has(readeraSourceId(h))));
          if (!report.detached) report.notes.push("All highlights are already in an existing book note in the vault.");
          else if (hasDeferredMeta) report.notes.push(DETACHED_META_NOTE);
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
          if (hasDeferredMeta) report.notes.push(DETACHED_META_NOTE);
        } else {
          const addedIds = await services.highlights.addDetached(
            { title: book.title, author: book.author, language: "" },
            own.find(({ source }) => source?.from === "readera")?.source ?? { from: "readera", id: book.sourceId },
            missing,
          );
          report.unplaced = addedIds.length;
          report.alreadyThere = found - addedIds.length;
          if (hasDeferredMeta) report.notes.push(DETACHED_META_NOTE);
        }
      } catch (error) {
        logError("importing detached book from ReadEra", error);
        report.failed = found;
        report.error = errorMessage(error);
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

      // Reading progress: never overwrite an existing place from this reader, and verify persistence.
      // Subscribe to onChange before reading so an in-flight reader save triggers a re-read before saving.
      if (book.progress !== null) {
        let dirty = false;
        const offPlace = services.places.onChange(() => { dirty = true; });
        try {
          const beforePlace = await services.places.load(sha256);
          if (!beforePlace.own && !beforePlace.other) {
            const at = bookFile
              ? await bookFile.pointAt(book.progress).catch(error => {
                logError("finding reading position for ReadEra import", error);
                return null;
              })
              : null;
            let existing = false;
            let ready = false;
            for (let attempt = 0; attempt < MAX_CHANGE_RETRIES; attempt++) {
              dirty = false;
              const afterPlace = await services.places.load(sha256);
              if (afterPlace.own || afterPlace.other) {
                existing = true;
                break;
              }
              if (dirty) continue;
              ready = true;
              break;
            }
            if (!existing && ready) {
              await services.places.save(bookRef, { at, pos: book.progress }, book.lastReadTime ?? undefined);
              const verifiedPlace = await services.places.load(sha256);
              if (verifiedPlace.own) {
                report.progressSaved = true;
              } else {
                report.notes.push("Reading progress wasn't saved (reading-place storage isn't available yet).");
              }
            } else if (!existing && !ready) {
              report.notes.push("Reading progress wasn't saved because the reading position kept changing.");
            }
          }
        } catch (error) {
          logError("saving reading progress from ReadEra", error);
          report.notes.push(`Reading progress couldn't be saved (${errorMessage(error)}).`);
        } finally {
          offPlace();
        }
      }

      // Shelf and favorite: subscribe before reading notes() and re-read if a change fires in flight
      // so a concurrent shelf edit is never overwritten within the settled contract API.
      if (book.shelf !== null || book.favorite) {
        let dirty = false;
        const markDirty = () => { dirty = true; };
        const offBook = services.highlights.onChange(bookRef, markDirty);
        const offAny = services.highlights.onAnyChange(markDirty);
        try {
          let settled = false;
          for (let attempt = 0; attempt < MAX_CHANGE_RETRIES; attempt++) {
            dirty = false;
            const latestNotes = await services.highlights.notes();
            if (dirty) continue;
            const bookNotes = latestNotes.filter(note => note.sha256 === sha256);
            const hasShelf = bookNotes.some(note => note.shelf !== null);
            const hasFavorite = bookNotes.some(note => note.favorite);
            const change: { shelf?: Shelf | null; favorite?: boolean } = {};
            if (book.shelf && !hasShelf) change.shelf = book.shelf;
            if (book.favorite && !hasFavorite) change.favorite = true;
            if (change.shelf !== undefined || change.favorite !== undefined) {
              await services.highlights.setShelf(bookRef, change);
              if (change.shelf) report.shelfSet = change.shelf;
              if (change.favorite) report.favoriteSet = true;
            }
            settled = true;
            break;
          }
          if (!settled) {
            report.notes.push("Shelf status wasn't saved because notes kept changing.");
          }
        } catch (error) {
          logError("saving shelf from ReadEra", error);
          report.notes.push(`Shelf status couldn't be saved (${errorMessage(error)}).`);
        } finally {
          offBook();
          offAny();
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
  for (const r of reports) {
    found += r.found;
    placed += r.placed;
    unplaced += r.unplaced;
    alreadyThere += r.alreadyThere;
    failed += r.failed;
    if (r.detached && !r.error && (r.unplaced > 0 || r.alreadyThere > 0)) detachedCount++;
  }

  return { books: reports, found, placed, unplaced, alreadyThere, failed, detachedCount, cancelled };
}
