// Persisted view preferences for the library tab, stored in localStorage on this device.
import type { Library, Shelf } from "../contract";

export type LibraryTab = "books" | "quotes";
export type BookViewMode = "grid" | "list";
export type ShelfFilter = "all" | Shelf | "favorites";
export type BookSort = "recent" | "title" | "author" | "added";
export type BookGroup = "none" | "author" | "format";
export type QuoteSort = "newest" | "book";

export interface LibraryPrefs {
  tab: LibraryTab;
  viewMode: BookViewMode;
  shelf: ShelfFilter;
  sort: BookSort;
  group: BookGroup;
  quoteSort: QuoteSort;
}

export const PREFS_KEY = "vault-ebook-reader:library-prefs";

const TABS: readonly LibraryTab[] = ["books", "quotes"];
const VIEW_MODES: readonly BookViewMode[] = ["grid", "list"];
const SHELVES: readonly ShelfFilter[] = ["all", "to-read", "reading-now", "have-read", "favorites"];
const SORTS: readonly BookSort[] = ["recent", "title", "author", "added"];
const GROUPS: readonly BookGroup[] = ["none", "author", "format"];
const QUOTE_SORTS: readonly QuoteSort[] = ["newest", "book"];

export const DEFAULT_PREFS: Readonly<LibraryPrefs> = {
  tab: "books",
  viewMode: "grid",
  shelf: "all",
  sort: "recent",
  group: "none",
  quoteSort: "newest",
};

function pick<T extends string>(allowed: readonly T[], value: unknown, fallback: T): T {
  return typeof value === "string" && (allowed as readonly string[]).includes(value) ? value as T : fallback;
}

function defaultStorage(): Storage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

export function loadPrefs(storage?: Pick<Storage, "getItem"> | null): LibraryPrefs {
  const store = storage === undefined ? defaultStorage() : storage;
  if (!store) return { ...DEFAULT_PREFS };
  try {
    const raw = store.getItem(PREFS_KEY);
    if (!raw) return { ...DEFAULT_PREFS };
    const parsed = JSON.parse(raw) as Record<string, unknown> | null;
    if (!parsed || typeof parsed !== "object") return { ...DEFAULT_PREFS };
    return {
      tab: pick(TABS, parsed["tab"], DEFAULT_PREFS.tab),
      viewMode: pick(VIEW_MODES, parsed["viewMode"], DEFAULT_PREFS.viewMode),
      shelf: pick(SHELVES, parsed["shelf"], DEFAULT_PREFS.shelf),
      sort: pick(SORTS, parsed["sort"], DEFAULT_PREFS.sort),
      group: pick(GROUPS, parsed["group"], DEFAULT_PREFS.group),
      quoteSort: pick(QUOTE_SORTS, parsed["quoteSort"], DEFAULT_PREFS.quoteSort),
    };
  } catch {
    return { ...DEFAULT_PREFS };
  }
}

export function savePrefs(prefs: LibraryPrefs, storage?: Pick<Storage, "setItem"> | null): void {
  const store = storage === undefined ? defaultStorage() : storage;
  if (!store) return;
  try {
    store.setItem(PREFS_KEY, JSON.stringify(prefs));
  } catch {
    // Storage may be full or disabled in private browsing; ignore.
  }
}

const generationReaders = new WeakMap<Library, (path: string) => number>();

export function registerBookGeneration(library: Library, read: (path: string) => number): void {
  generationReaders.set(library, read);
}

export function bookGeneration(library: Library, path: string): number | undefined {
  return generationReaders.get(library)?.(path);
}
