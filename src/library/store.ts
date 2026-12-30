// What this device knows about the vault's book files, indexed one at a time in the background and cached in IndexedDB.
import { Platform, type Plugin, type TFile } from "obsidian";
import type { BookFile, BookInfo, Library, LibraryBook, Services } from "../contract";
import { formatOf, sha256Hex } from "../shared";
import { logError } from "../ui";
import { openBookCache, type CachedBook } from "./cache";
import { linkedFromNotes } from "./find";
import { registerBookGeneration } from "./state";

export const LIBRARY_VIEW_TYPE = "vault-ebook-library";
export const READER_VIEW_TYPE = "vault-ebook-reader";
export const MOBILE_MAX_BYTES = 60 * 1024 * 1024;
export const COVER_WIDTH = 320;

export interface CreateLibraryOptions {
  idb?: IDBFactory | null;
  isMobile?: boolean;
}

function isBookFile(file: unknown): file is TFile {
  if (!file || typeof file !== "object") return false;
  const candidate = file as Partial<TFile>;
  return typeof candidate.path === "string"
    && typeof candidate.basename === "string"
    && typeof candidate.extension === "string"
    && formatOf(candidate.extension) !== null
    && typeof candidate.stat?.size === "number";
}

function matchesFile(entry: CachedBook | undefined, file: TFile): boolean {
  return !!entry && entry.size === file.stat.size && entry.mtime === file.stat.mtime;
}

function errorText(error: unknown): string {
  return error instanceof Error && error.message ? error.message : String(error);
}

function canUseObjectUrls(): boolean {
  return typeof URL !== "undefined"
    && typeof URL.createObjectURL === "function"
    && typeof URL.revokeObjectURL === "function";
}

function makeCoverBlob(entry: CachedBook): Blob | null {
  if (!entry.coverBytes || entry.coverBytes.byteLength === 0) return null;
  return new Blob([entry.coverBytes], { type: entry.coverType || "image/png" });
}

export function createLibrary(
  plugin: Plugin,
  openBookFile: Services["openBookFile"],
  options: CreateLibraryOptions = {},
): Library {
  const { app } = plugin;
  const vaultName = typeof app.vault.getName === "function" ? app.vault.getName() : "default";
  const cache = openBookCache(`vault-ebook-reader-library:${vaultName}`, options.idb);

  const entries = new Map<string, CachedBook>();
  const coverUrls = new Map<string, string>();
  const failedInSession = new Set<string>();
  const pathGen = new Map<string, number>();
  const listeners = new Set<() => void>();

  const currentGen = (path: string): number => pathGen.get(path) ?? 0;
  const bumpGen = (path: string): number => {
    const next = currentGen(path) + 1;
    pathGen.set(path, next);
    return next;
  };
  const fileKey = (path: string, size: number, mtime: number, gen: number) => `${path}\0${size}\0${mtime}\0${gen}`;

  const isStillCurrent = (path: string, size: number, mtime: number, gen: number): boolean => {
    if (destroyed || currentGen(path) !== gen) return false;
    const still = currentFile(path);
    return !!still && still.stat.size === size && still.stat.mtime === mtime;
  };

  let pauseCount = 0;
  let indexing = false;
  let destroyed = false;
  let hydratePromise: Promise<void> | null = null;
  let hydrated = false;
  let scheduled = false;

  const emit = () => {
    for (const listener of [...listeners]) listener();
  };

  const revokeCover = (path: string) => {
    const url = coverUrls.get(path);
    if (!url) return;
    coverUrls.delete(path);
    if (canUseObjectUrls()) URL.revokeObjectURL(url);
  };

  const setCoverBlob = (path: string, blob: Blob | null) => {
    revokeCover(path);
    if (!blob || !canUseObjectUrls()) return;
    try {
      coverUrls.set(path, URL.createObjectURL(blob));
    } catch (error) {
      logError("a cover image URL can't be created", error);
    }
  };

  const isMobile = (): boolean => options.isMobile ?? Boolean(Platform?.isMobile);

  const isActive = (): boolean => {
    const ws = app.workspace;
    if (!ws || typeof ws.getLeavesOfType !== "function") return false;
    return ws.getLeavesOfType(LIBRARY_VIEW_TYPE).length > 0
      || ws.getLeavesOfType(READER_VIEW_TYPE).length > 0;
  };

  const bookFiles = (): TFile[] => app.vault.getFiles().filter(isBookFile);

  const currentFile = (path: string): TFile | null => {
    if (typeof app.vault.getFileByPath === "function") {
      const found = app.vault.getFileByPath(path);
      return isBookFile(found) ? found : null;
    }
    return bookFiles().find(file => file.path === path) ?? null;
  };

  const persist = (entry: CachedBook) => {
    void cache.put(entry).catch(error => logError("the library cache can't be written", error));
  };

  const removeEntry = (path: string) => {
    entries.delete(path);
    revokeCover(path);
    void cache.delete(path).catch(error => logError("the library cache can't be written", error));
  };

  const ensureHydrated = (): Promise<void> => {
    if (hydratePromise) return hydratePromise;
    hydratePromise = (async () => {
      const canPrune = app.workspace?.layoutReady !== false;
      const beforePaths = canPrune ? new Set(bookFiles().map(file => file.path)) : null;
      const rows = await cache.getAll();
      if (destroyed) return;
      const byPath = new Map(bookFiles().map(file => [file.path, file]));
      let changed = false;

      for (const row of rows) {
        if (currentGen(row.path) !== 0) continue;
        const file = beforePaths && !beforePaths.has(row.path) ? undefined : byPath.get(row.path);
        if (!file) {
          if (canPrune) {
            void cache.delete(row.path).catch(error => logError("the library cache can't be written", error));
          }
          continue;
        }
        if (!matchesFile(row, file)) {
          void cache.delete(row.path).catch(error => logError("the library cache can't be written", error));
          continue;
        }
        if (row.problem !== null) {
          void cache.delete(row.path).catch(error => logError("the library cache can't be written", error));
          continue;
        }
        const hydrated: CachedBook = row.sha256 === null && row.coverChecked
          ? { ...row, coverChecked: false }
          : row;
        // Keep fresher in-memory data if learn() or find() already populated this file.
        const existing = entries.get(row.path);
        if (matchesFile(existing, file)) continue;
        entries.set(row.path, hydrated);
        setCoverBlob(row.path, makeCoverBlob(hydrated));
        changed = true;
      }

      hydrated = true;
      if (changed && !destroyed) emit();
    })();
    return hydratePromise;
  };

  const validEntry = (file: TFile): CachedBook | undefined => {
    const entry = entries.get(file.path);
    return matchesFile(entry, file) ? entry : undefined;
  };

  const pickNext = (): TFile | null => {
    const mobile = isMobile();
    const candidates = bookFiles().filter(file => {
      if (mobile && file.stat.size > MOBILE_MAX_BYTES) return false;
      if (failedInSession.has(fileKey(file.path, file.stat.size, file.stat.mtime, currentGen(file.path)))) return false;
      const entry = validEntry(file);
      if (!entry) return true;
      return !entry.coverChecked && !entry.problem;
    });
    if (!candidates.length) return null;
    candidates.sort((a, b) => {
      const aHasHash = validEntry(a)?.sha256 != null;
      const bHasHash = validEntry(b)?.sha256 != null;
      if (aHasHash !== bHasHash) return aHasHash ? 1 : -1;
      return a.stat.size - b.stat.size;
    });
    return candidates[0]!;
  };

  const indexOne = async (file: TFile): Promise<void> => {
    const { path, extension } = file;
    const { size, mtime } = file.stat;
    const gen = currentGen(path);
    const format = formatOf(extension);
    if (!format) return;
    if (isMobile() && size > MOBILE_MAX_BYTES) return;

    const sameEntry = (): CachedBook | undefined => {
      const cur = entries.get(path);
      return cur && cur.size === size && cur.mtime === mtime ? cur : undefined;
    };
    const sameExisting = sameEntry();

    let data: ArrayBuffer;
    try {
      data = await app.vault.readBinary(file);
    } catch (error) {
      logError("a book file can't be read", error);
      if (!isStillCurrent(path, size, mtime, gen)) return;
      const latest = sameEntry();
      failedInSession.add(fileKey(path, size, mtime, gen));
      const entry: CachedBook = {
        path, size, mtime,
        sha256: latest?.sha256 ?? null,
        title: latest?.title ?? "",
        author: latest?.author ?? "",
        language: latest?.language ?? "",
        coverBytes: null,
        coverType: null,
        coverChecked: false,
        problem: errorText(error),
      };
      entries.set(path, entry);
      revokeCover(path);
      emit();
      return;
    }

    if (!isStillCurrent(path, size, mtime, gen)) return;

    let sha256 = sameEntry()?.sha256 ?? sameExisting?.sha256 ?? null;
    let hashFailed = false;
    if (!sha256) {
      try {
        // Compute hash BEFORE handing data to openBookFile, since PDF.js may transfer/detach it.
        sha256 = await sha256Hex(data);
      } catch (error) {
        hashFailed = true;
        logError("a book file can't be hashed", error);
      }
    }

    let info: BookInfo = {
      title: sameExisting?.title ?? "",
      author: sameExisting?.author ?? "",
      language: sameExisting?.language ?? "",
    };
    let coverBytes: ArrayBuffer | null = null;
    let coverType: string | null = null;
    let problem: string | null = null;
    let coverBlob: Blob | null = null;
    let coverFailed = false;

    let bookFile: BookFile | null = null;
    try {
      const opener = await openBookFile(format);
      bookFile = await opener(data);
      info = await bookFile.info();
      try {
        coverBlob = await bookFile.cover(COVER_WIDTH);
        if (coverBlob) {
          coverBytes = await coverBlob.arrayBuffer();
          coverType = coverBlob.type || "image/png";
        }
      } catch (error) {
        coverFailed = true;
        logError("a book cover can't be read", error);
        coverBlob = null;
        coverBytes = null;
        coverType = null;
      }
    } catch (error) {
      logError("a book can't be indexed", error);
      problem = errorText(error);
    } finally {
      bookFile?.destroy();
    }

    if (!isStillCurrent(path, size, mtime, gen)) return;

    const latest = sameEntry();
    const finalSha = sha256 ?? latest?.sha256 ?? null;
    const failed = problem !== null || coverFailed || hashFailed || finalSha === null;
    if (failed) {
      failedInSession.add(fileKey(path, size, mtime, gen));
    }

    const entry: CachedBook = {
      path,
      size,
      mtime,
      sha256: finalSha,
      title: problem !== null ? (latest?.title || info.title || "") : (info.title ?? ""),
      author: problem !== null ? (latest?.author || info.author || "") : (info.author ?? ""),
      language: problem !== null ? (latest?.language || info.language || "") : (info.language ?? ""),
      coverBytes,
      coverType,
      coverChecked: !failed,
      problem,
    };
    entries.set(path, entry);
    setCoverBlob(path, coverBytes ? makeCoverBlob(entry) : coverBlob);
    if (!failed) {
      persist(entry);
    } else if (finalSha !== null) {
      persist({ ...entry, coverChecked: false, problem: null });
    }
    emit();
  };

  const canRunBackground = (): boolean => !destroyed && pauseCount === 0 && isActive();

  const runLoop = async (): Promise<void> => {
    if (indexing || !canRunBackground()) return;
    indexing = true;
    try {
      await ensureHydrated();
      while (canRunBackground()) {
        if (!pickNext()) break;
        // Yield so scrolling or pause() calls can interrupt before reading the next file.
        await new Promise<void>(resolve => setTimeout(resolve, 0));
        if (!canRunBackground()) break;
        const next = pickNext();
        if (!next) break;
        await indexOne(next);
      }
    } finally {
      indexing = false;
      if (canRunBackground() && pickNext()) schedule();
    }
  };

  const schedule = () => {
    if (destroyed || scheduled || indexing || !canRunBackground()) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      void runLoop();
    });
  };

  const registerEvent = plugin.registerEvent?.bind(plugin);
  const onVault = app.vault.on?.bind(app.vault);
  if (onVault && registerEvent) {
    registerEvent(onVault("create", file => {
      if (!isBookFile(file)) return;
      const existing = entries.get(file.path);
      if (hydrated || existing || currentGen(file.path) !== 0) {
        if (!matchesFile(existing, file)) {
          if (existing) removeEntry(file.path);
          bumpGen(file.path);
        }
      }
      emit();
      schedule();
    }));
    registerEvent(onVault("modify", file => {
      if (!isBookFile(file)) return;
      bumpGen(file.path);
      removeEntry(file.path);
      emit();
      schedule();
    }));
    registerEvent(onVault("delete", file => {
      const book = isBookFile(file);
      const had = entries.has(file.path) || coverUrls.has(file.path);
      if (!book && !had) return;
      bumpGen(file.path);
      removeEntry(file.path);
      emit();
    }));
    registerEvent(onVault("rename", (file, oldPath) => {
      const moved = entries.get(oldPath);
      const url = coverUrls.get(oldPath);
      const oldExt = oldPath.includes(".") ? oldPath.slice(oldPath.lastIndexOf(".") + 1) : "";
      const oldFormat = formatOf(oldExt);
      const wasBook = oldFormat !== null;
      const isBook = isBookFile(file);
      const newFormat = isBook ? formatOf(file.extension) : null;
      const samePath = file.path === oldPath;
      if (moved || wasBook || isBook) {
        bumpGen(oldPath);
        if (!samePath) bumpGen(file.path);
      }
      if (moved) {
        entries.delete(oldPath);
        void cache.delete(oldPath).catch(error => logError("the library cache can't be written", error));
        const sameStamp = isBook
          && oldFormat !== null
          && oldFormat === newFormat
          && Number.isFinite(file.stat.size)
          && Number.isFinite(file.stat.mtime)
          && Number.isFinite(moved.size)
          && Number.isFinite(moved.mtime)
          && moved.size >= 0
          && moved.mtime >= 0
          && moved.size === file.stat.size
          && moved.mtime === file.stat.mtime;
        if (sameStamp) {
          if (!samePath) revokeCover(file.path);
          const updated: CachedBook = { ...moved, path: file.path };
          entries.set(file.path, updated);
          if (url) {
            coverUrls.delete(oldPath);
            coverUrls.set(file.path, url);
          }
          if (!updated.problem) {
            persist(updated);
          } else if (!samePath) {
            void cache.delete(file.path).catch(error => logError("the library cache can't be written", error));
          }
        } else {
          revokeCover(oldPath);
          if (isBook) removeEntry(file.path);
        }
      } else {
        if (url) revokeCover(oldPath);
        if (wasBook) {
          void cache.delete(oldPath).catch(error => logError("the library cache can't be written", error));
        }
        if (isBook) {
          if (!samePath) {
            removeEntry(file.path);
          } else {
            const existingAtDest = entries.get(file.path);
            if (existingAtDest && !matchesFile(existingAtDest, file)) {
              removeEntry(file.path);
            }
          }
        }
      }
      if (moved || wasBook || isBook) {
        emit();
        schedule();
      }
    }));
  }

  const onWorkspace = app.workspace?.on?.bind(app.workspace);
  if (onWorkspace && registerEvent) {
    registerEvent(onWorkspace("layout-change", schedule));
    registerEvent(onWorkspace("active-leaf-change", schedule));
  }

  if (typeof app.workspace?.onLayoutReady === "function") {
    app.workspace.onLayoutReady(() => {
      if (destroyed) return;
      void ensureHydrated().then(() => schedule());
    });
  } else {
    queueMicrotask(() => {
      if (destroyed) return;
      void ensureHydrated().then(() => schedule());
    });
  }

  plugin.register?.(() => {
    destroyed = true;
    for (const path of [...coverUrls.keys()]) revokeCover(path);
    cache.close();
  });

  const library: Library = {
    books(): LibraryBook[] {
      return bookFiles().map(file => {
        const entry = entries.get(file.path);
        const valid = matchesFile(entry, file) ? entry : undefined;
        return {
          path: file.path,
          format: formatOf(file.extension)!,
          size: file.stat.size,
          added: file.stat.ctime,
          title: valid?.title || file.basename,
          author: valid?.author ?? "",
          language: valid?.language ?? "",
          sha256: valid?.sha256 ?? null,
          cover: valid ? coverUrls.get(file.path) ?? null : null,
          problem: valid?.problem ?? null,
        };
      });
    },

    onChange(listener) {
      const entry = () => listener();
      listeners.add(entry);
      return () => { listeners.delete(entry); };
    },

    async find(sha256) {
      await ensureHydrated();
      const files = bookFiles();
      for (const file of files) {
        if (validEntry(file)?.sha256 === sha256) return file.path;
      }

      const linked = linkedFromNotes(app, sha256).filter(file => validEntry(file)?.sha256 == null);
      const linkedSet = new Set(linked.map(file => file.path));
      const rest = files
        .filter(file => !linkedSet.has(file.path) && validEntry(file)?.sha256 == null)
        .sort((a, b) => a.stat.size - b.stat.size);

      for (const file of [...linked, ...rest]) {
        if (destroyed) return null;
        if (!isBookFile(file) || !currentFile(file.path)) continue;
        const known = validEntry(file);
        if (known?.sha256 === sha256) return file.path;
        if (known?.sha256 != null) continue;
        const { path } = file;
        const { size, mtime } = file.stat;
        const gen = currentGen(path);
        try {
          const data = await app.vault.readBinary(file);
          const hash = await sha256Hex(data);
          if (!isStillCurrent(path, size, mtime, gen)) {
            const still = currentFile(path);
            if (!destroyed && still && validEntry(still)?.sha256 === sha256) return still.path;
            continue;
          }
          const existing = entries.get(path);
          const same = existing && existing.size === size && existing.mtime === mtime ? existing : undefined;
          const entry: CachedBook = {
            path,
            size,
            mtime,
            sha256: hash,
            title: same?.title ?? "",
            author: same?.author ?? "",
            language: same?.language ?? "",
            coverBytes: same?.coverBytes ?? null,
            coverType: same?.coverType ?? null,
            coverChecked: same?.coverChecked ?? false,
            problem: same?.problem ?? null,
          };
          entries.set(path, entry);
          if (!entry.problem) {
            persist(entry);
          } else {
            persist({ ...entry, coverChecked: false, problem: null });
          }
          emit();
          if (hash === sha256) return path;
        } catch (error) {
          logError("a book file can't be hashed", error);
        }
      }
      if (!destroyed) {
        for (const file of bookFiles()) {
          if (validEntry(file)?.sha256 === sha256) return file.path;
        }
      }
      return null;
    },

    learn(path, sha256, info) {
      const file = currentFile(path);
      if (!file) return;
      const existing = entries.get(path);
      const same = matchesFile(existing, file) ? existing : undefined;
      if (same && same.sha256 !== null && same.sha256 !== sha256) return;
      bumpGen(path);
      const title = info.title
        ? (same?.coverChecked && same.title && info.title === file.basename ? same.title : info.title)
        : (same?.title ?? "");
      const author = info.author || same?.author || "";
      const language = info.language || same?.language || "";
      const entry: CachedBook = {
        path,
        size: file.stat.size,
        mtime: file.stat.mtime,
        sha256,
        title,
        author,
        language,
        coverBytes: same?.coverBytes ?? null,
        coverType: same?.coverType ?? null,
        coverChecked: same?.coverChecked ?? false,
        problem: null,
      };
      entries.set(path, entry);
      persist(entry);
      emit();
      schedule();
    },

    pause() {
      pauseCount++;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        pauseCount = Math.max(0, pauseCount - 1);
        if (pauseCount === 0) schedule();
      };
    },
  };

  registerBookGeneration(library, currentGen);
  return library;
}
