// Where the owner is in each book, in one note per device. docs/full-design.md describes it under "Reading places".
import { type App, type EventRef, Platform, TFile, TFolder, type TAbstractFile } from "obsidian";
import type { BookRef, PlaceStore, SavedPlace } from "../contract";
import { newId, now } from "../shared";
import { logError } from "../ui";
import { isPlaceSchema, parseUtcIso } from "./format";

const ROOT_FOLDER = "Book notes";
const SUB_FOLDER = "Reading places";
const STORAGE_KEY = "vault-ebook-reader:device";
const INTRO = "Where this device last was in each book. Managed by Vault Ebook Reader.";

const PLACE_DATA = /%%[ \t]*(\{(?:(?!%%)[^])*\})[ \t]*%%[ \t]*$/;
const VALID_PLACE_LINE = /^- .*%%[ \t]*(\{(?:(?!%%)[^])*\})[ \t]*%%[ \t]*$/;
const DAMAGED_PLACE_LINE = /^- .*%%[ \t]*\{.*"sha256"[ \t]*:/;
const SAFE_DEVICE = /^[^\u0000-\u001f\u007f-\u009f\\/:*?"<>|#^[\]]+$/;

const endOf = (text: string) => /\r\n|\r|\n/.exec(text)?.[0] ?? "";
const withoutEnd = (raw: string) => raw.slice(0, raw.length - endOf(raw).length);
const markOf = (text: string) => (text.startsWith("\ufeff") ? "\ufeff" : "");
const splitLines = (text: string) => text.slice(markOf(text).length).match(/[^\r\n]*(?:\r\n|\r|\n)|[^\r\n]+$/g) ?? [];
const collapse = (text: string) => text.replace(/\s+/g, " ").trim();
const wellFormed = (text: string) =>
  text.replace(/[\ud800-\udbff][\udc00-\udfff]|[\ud800-\udfff]/g, found => (found.length === 2 ? found : "\ufffd"));

/** Escapes Markdown characters and `%%` so Obsidian never indexes links/tags or breaks the hidden comment. */
const escapePlaceTitle = (text: string) =>
  collapse(wellFormed(text)).replace(/[\\`*_~[\]<$#^]|==+|%%+/g, found => found.replace(/[^]/g, "\\$&"));

const hiddenJson = (data: object) => JSON.stringify(data).replace(/"(?:[^"\\]|\\.)*"/g, string =>
  string.replace(/[%[\]#<`~$]/g, found => "\\u" + found.charCodeAt(0).toString(16).padStart(4, "0")));

const clamp01 = (pos: number) => Math.max(0, Math.min(1, Number.isFinite(pos) ? pos : 0));

function deviceKind(): string {
  const p = Platform as Partial<typeof Platform> | undefined;
  if (!p) return "Computer";
  if (p.isIosApp) return p.isTablet ? "iPad" : "iPhone";
  if (p.isAndroidApp) return p.isTablet ? "Android tablet" : p.isPhone ? "Android phone" : "Android";
  if (p.isTablet) return "Tablet";
  if (p.isPhone) return "Phone";
  if (p.isWin) return "Windows";
  if (p.isMacOS) return "Mac";
  if (p.isLinux) return "Linux";
  return "Computer";
}

function getDeviceName(): string {
  try {
    const saved = globalThis.localStorage?.getItem(STORAGE_KEY)?.trim();
    if (saved && SAFE_DEVICE.test(saved) && !saved.startsWith(".") && !saved.endsWith(".")) return saved;
  } catch {
    // localStorage may be unavailable in restricted contexts.
  }
  const generated = `${deviceKind()} ${newId().slice(0, 4)}`;
  try {
    globalThis.localStorage?.setItem(STORAGE_KEY, generated);
  } catch {
    // Keep using the generated name for this session.
  }
  return generated;
}

function formatLine({ sha256, title, at, pos, time }: SavedPlace): string {
  const label = escapePlaceTitle(title) || "Book";
  const clampedPos = clamp01(pos);
  const cleanAt = typeof at === "string" && at !== "" ? at : null;
  const percent = Math.round(clampedPos * 100);
  return `- ${label} — ${percent} % %% ${hiddenJson({ sha256, title: wellFormed(title), at: cleanAt, pos: clampedPos, time })} %%`;
}

export function formatPlaces(places: Iterable<SavedPlace>, end = "\n"): string {
  const lines = [...places].sort((a, b) => a.sha256.localeCompare(b.sha256)).map(formatLine);
  return `${INTRO}${end}${end}${lines.join(end)}${lines.length ? end : ""}`;
}

function parseObject(json: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(json);
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

const timeOf = (value: string): number => parseUtcIso(value) ?? -Infinity;

const isNewer = (candidate: SavedPlace, current: SavedPlace | null): boolean => {
  if (!current) return true;
  const a = timeOf(candidate.time);
  const b = timeOf(current.time);
  if (a !== b) return a > b;
  if (candidate.time !== current.time) return candidate.time > current.time;
  return candidate.device < current.device;
};

export function parsePlaces(text: string, device: string): Map<string, SavedPlace> {
  const result = new Map<string, SavedPlace>();
  const lines = splitLines(text).map(withoutEnd);
  for (const line of lines) {
    const json = PLACE_DATA.exec(line)?.[1];
    if (!json) continue;
    const data = parseObject(json);
    if (!data || !isPlaceSchema(data)) continue;
    const sha256 = (data["sha256"] as string).toLowerCase();
    const rawPos = data["pos"] as number;
    const pos = rawPos === 0 ? 0 : rawPos;
    const time = data["time"] as string;
    const at = data["at"] as string | null;
    const title = data["title"] as string;
    const place: SavedPlace = { sha256, title, at, pos, time, device };
    const existing = result.get(sha256) ?? null;
    if (isNewer(place, existing)) result.set(sha256, place);
  }
  return result;
}

/** Strict allowlist verifying that an existing file at the device path is a reading-places file. */
function isReadingPlacesFile(text: string): boolean {
  const nonBlank = splitLines(text).map(withoutEnd).filter(line => line.trim() !== "");
  if (nonBlank.length === 0) return true;
  const hasIntro = nonBlank[0]! === INTRO;
  const start = hasIntro ? 1 : 0;
  for (let i = start; i < nonBlank.length; i++) {
    const line = nonBlank[i]!;
    const match = VALID_PLACE_LINE.exec(line);
    if (match) {
      const data = parseObject(match[1]!);
      if (data && isPlaceSchema(data)) continue;
    }
    if (hasIntro && DAMAGED_PLACE_LINE.test(line)) continue;
    return false;
  }
  return true;
}

const DEFAULT_FOLDER = `${ROOT_FOLDER}/${SUB_FOLDER}`;
const deviceFromPath = (path: string) => path.slice(path.lastIndexOf("/") + 1).replace(/\.md$/i, "");
const isMarkdown = (path: string) => /\.md$/i.test(path);
const isAt = (path: string, folder: string) =>
  path.toLowerCase() === folder.toLowerCase() || path.toLowerCase().startsWith(folder.toLowerCase() + "/");
const inPlacesFolder = (path: string) => {
  const parts = path.split("/");
  return parts.length === 3
    && parts[0]!.toLowerCase() === ROOT_FOLDER.toLowerCase()
    && parts[1]!.toLowerCase() === SUB_FOLDER.toLowerCase()
    && isMarkdown(parts[2]!);
};

/** `register` keeps an event's handler until the plugin is unloaded. */
export function createPlaceStore(app: App, register: (event: EventRef) => void): PlaceStore {
  const { vault } = app;
  const ownDevice = getDeviceName();
  const listeners = new Set<() => void>();
  let started = false;
  let writing: Promise<unknown> = Promise.resolve();

  const fire = () => {
    for (const listener of [...listeners]) listener();
  };

  function start() {
    if (started) return;
    started = true;
    const relevant = (path: string) => inPlacesFolder(path) || isAt(path, DEFAULT_FOLDER) || DEFAULT_FOLDER.toLowerCase().startsWith(path.toLowerCase() + "/");
    const onFile = (file: TAbstractFile, oldPath?: string) => {
      if (relevant(file.path) || (oldPath !== undefined && relevant(oldPath))) fire();
    };
    register(vault.on("create", file => onFile(file)));
    register(vault.on("modify", file => onFile(file)));
    register(vault.on("delete", file => onFile(file)));
    register(vault.on("rename", (file, oldPath) => onFile(file, oldPath)));
  }

  function inTurn<T>(job: () => Promise<T>): Promise<T> {
    const result = writing.then(job);
    writing = result.catch(() => {});
    return result;
  }

  const findRootFolder = () =>
    vault.getRoot().children.find((child): child is TFolder => child instanceof TFolder && child.name.toLowerCase() === ROOT_FOLDER.toLowerCase());

  const findPlacesFolder = () => {
    const root = findRootFolder();
    return root?.children.find((child): child is TFolder => child instanceof TFolder && child.name.toLowerCase() === SUB_FOLDER.toLowerCase());
  };

  const placesFolderPath = () => findPlacesFolder()?.path ?? `${findRootFolder()?.path ?? ROOT_FOLDER}/${SUB_FOLDER}`;

  const exists = (path: string) => vault.adapter.exists(path);

  async function ensureFolder(path: string): Promise<void> {
    if (await exists(path)) return;
    await vault.createFolder(path).catch(async error => {
      if (!await exists(path)) throw error;
    });
  }

  async function listPlaceFiles(): Promise<string[]> {
    const paths = new Map<string, string>();
    for (const file of vault.getMarkdownFiles()) {
      if (inPlacesFolder(file.path)) paths.set(file.path.toLowerCase(), file.path);
    }
    const folder = placesFolderPath();
    try {
      if (await exists(folder)) {
        const listed = await vault.adapter.list(folder);
        for (const path of listed.files) {
          if (isMarkdown(path)) paths.set(path.toLowerCase(), path);
        }
      }
    } catch (error) {
      if (!await exists(folder).catch(() => true)) return [...paths.values()].sort();
      logError("reading places folder couldn't be listed", error);
      throw error;
    }
    return [...paths.values()].sort();
  }

  async function readAll(): Promise<{ device: string; isOwn: boolean; places: Map<string, SavedPlace> }[]> {
    const files = await listPlaceFiles();
    const results = await Promise.all(files.map(async path => {
      let text: string;
      try {
        text = await vault.adapter.read(path);
      } catch (error) {
        const stillExists = await exists(path).catch(() => true);
        if (!stillExists) return null;
        logError("a reading place note couldn't be read", error);
        throw error;
      }
      const device = deviceFromPath(path);
      const isOwn = device.toLowerCase() === ownDevice.toLowerCase();
      return { device, isOwn, places: parsePlaces(text, device) };
    }));
    return results.filter((entry): entry is NonNullable<typeof entry> => entry !== null);
  }

  /** Resolves with whether it did: `mayWrite` is asked at the last moment, with the place of this device. */
  async function saveNow(
    book: BookRef, place: { at: SavedPlace["at"]; pos: number }, time = now(), mayWrite = (_?: SavedPlace) => true,
  ): Promise<boolean> {
    const sha256 = book.sha256.toLowerCase();
    const rootPath = findRootFolder()?.path ?? ROOT_FOLDER;
    await ensureFolder(rootPath);
    const folderPath = findPlacesFolder()?.path ?? `${rootPath}/${SUB_FOLDER}`;
    await ensureFolder(folderPath);

    const files = await listPlaceFiles();
    const ownPath = files.find(path => deviceFromPath(path).toLowerCase() === ownDevice.toLowerCase()) ?? `${folderPath}/${ownDevice}.md`;
    const cleanAt = typeof place.at === "string" && place.at !== "" ? place.at : null;
    const entry: SavedPlace = { sha256, title: book.title, at: cleanAt, pos: clamp01(place.pos), time, device: ownDevice };

    let saved = false;
    const update = (disk: string) => {
      if (!isReadingPlacesFile(disk)) {
        const error = new Error("the reading places file contains other content and was not overwritten");
        logError("a reading place note has unexpected content", error);
        throw error;
      }
      const end = endOf(disk) || "\n";
      const entries = parsePlaces(disk, ownDevice);
      saved = mayWrite(entries.get(sha256));
      if (!saved) return disk;
      entries.set(sha256, entry);
      return formatPlaces(entries.values(), end);
    };

    if (!await exists(ownPath)) {
      if (!mayWrite()) return false;
      try {
        await vault.create(ownPath, formatPlaces([entry]));
        return true;
      } catch (error) {
        if (!await exists(ownPath)) throw error;
      }
    }

    const file = vault.getFileByPath(ownPath);
    if (file instanceof TFile) {
      await vault.process(file, update);
    } else {
      await vault.adapter.process(ownPath, update);
      if (saved) fire();
    }
    return saved;
  }

  async function load(sha256: string): Promise<{ own: SavedPlace | null; other: SavedPlace | null }> {
    const key = sha256.toLowerCase();
    const allFiles = await readAll();
    let own: SavedPlace | null = null;
    let other: SavedPlace | null = null;
    for (const file of allFiles) {
      const found = file.places.get(key);
      if (!found) continue;
      if (file.isOwn) {
        if (isNewer(found, own)) own = found;
      } else if (isNewer(found, other)) {
        other = found;
      }
    }
    return { own, other };
  }

  function onChange(listener: () => void): () => void {
    start();
    const entry = () => listener();
    listeners.add(entry);
    return () => { listeners.delete(entry); };
  }

  async function saveImportedNow(book: BookRef, place: { at: SavedPlace["at"]; pos: number }, time: string | null): Promise<boolean> {
    let changed = false;
    const off = onChange(() => { changed = true; });
    try {
      for (let attempt = 0; attempt < 10; attempt++) {
        changed = false;
        const { own, other } = await load(book.sha256);
        if (own || other) return false;
        // A sync may have brought one since, of this device or another.
        if (changed || !await saveNow(book, place, time ?? undefined, there => !there && !changed)) continue;
        if (!(await load(book.sha256)).own) throw new Error("reading places can't be stored yet");
        return true;
      }
      throw new Error("the reading places kept changing");
    } finally {
      off();
    }
  }

  return {
    load,
    save: (book, place, time) => inTurn(async () => { await saveNow(book, place, time); }),
    saveImported: (book, place, time) => inTurn(() => saveImportedNow(book, place, time)),
    async all() {
      const allFiles = await readAll();
      const newest = new Map<string, SavedPlace>();
      for (const file of allFiles) {
        for (const [sha256, place] of file.places) {
          const current = newest.get(sha256) ?? null;
          if (isNewer(place, current)) newest.set(sha256, place);
        }
      }
      return newest;
    },
    onChange,
  };
}
