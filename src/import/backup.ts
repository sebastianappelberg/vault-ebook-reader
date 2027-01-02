// Reads a ReadEra .bak zip, parses library.json defensively, maps colours, and describes its field structure.
import type { Color, Format, Shelf } from "../contract";
import { formatOf, now, sha256Hex } from "../shared";
import { COLORS } from "../ui";
import { BlobReader, configure, TextWriter, ZipReader } from "../../vendor/foliate-js/zip.js";

// Its workers would have to be loaded from separate files, which a plugin doesn't have.
configure({ useWebWorkers: false });

/*
 * ReadEra's own ids can be given to another book or highlight later, so ours add a fingerprint of what the backup says:
 *   book       <document>/<fingerprint of ReadEra's id and the file>
 *   highlight  <document>/<highlight>/<fingerprint of both ids and the file, and its words or else its place and date>
 * The file is known by its hash, or if the backup has none by its names, titles, authors and format. Entries with the same
 * id are one book. The fingerprint alone tells ids apart; what is before it is for reading.
 *
 * Only what is written in the backup goes in, and exactly so: never cleaned, decoded or parsed, as what differs there could
 * then come out the same. Something written differently next time is added again, which is better than being lost. Only the
 * order in lists and objects doesn't count, nor what `canonical` leaves out. The comment is left out, as it can change.
 *
 * The format isn't confirmed, so any value can be of any type. Check that before making a text of one.
 */

export interface BackupCitation {
  /** The same at every import, also if the comment or colour was changed since. */
  sourceId: string;
  quote: string;
  comment: string;
  page: number | null;
  /** 0 to 1 through the book, or null if unknown. */
  pos: number | null;
  color: Color;
  chapter: string | null;
  created: string;
}

export interface BackupBook {
  /** Used as `source.id` of a note without a file. */
  sourceId: string;
  /** To show, and for finding similar ones. `titles` and `authors` have all that the backup gives. */
  title: string;
  author: string;
  titles: readonly string[];
  authors: readonly string[];
  /** To show, and for finding similar names. */
  filename: string | null;
  /** Everything its file is called: as it is written, and also decoded if that is a URI. */
  exactNames: readonly string[];
  /** What it could be called if that was written like a URI after all. Too little to be certain. */
  possibleNames: readonly string[];
  format: Format | null;
  /** The SHA-256 of its file, or of several, in lower case. */
  sha256: readonly string[];
  /** Whether the ids have the file's hash: its SHA-256, or else its SHA-1 or MD5. */
  hasHash: boolean;
  lastReadTime: string | null;
  finishedTime: string | null;
  finished: boolean;
  shelf: Shelf | null;
  favorite: boolean;
  /** 0 to 1 through the book, or null if unknown. */
  progress: number | null;
  citations: BackupCitation[];
}

export interface ParsedBackup {
  books: BackupBook[];
  skippedEmpty: number;
  raw: unknown;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const asString = (value: unknown): string | null =>
  typeof value === "string" ? value : null;

const asNumber = (value: unknown): number | null => {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const n = Number(value);
    if (Number.isFinite(n)) return n;
  }
  return null;
};

const asBool = (value: unknown): boolean => {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value !== 0 && Number.isFinite(value);
  if (typeof value === "string") {
    const lower = value.trim().toLowerCase();
    return lower === "true" || lower === "1" || lower === "yes";
  }
  return false;
};

function firstEntry(
  objects: readonly Record<string, unknown>[],
  keys: readonly string[],
): { key: string; value: unknown } | null {
  for (const obj of objects) {
    for (const key of keys) {
      if (key in obj && obj[key] !== undefined && obj[key] !== null) return { key, value: obj[key] };
    }
  }
  return null;
}

function firstValue(objects: readonly Record<string, unknown>[], keys: readonly string[]): unknown {
  return firstEntry(objects, keys)?.value;
}

function firstString(objects: readonly Record<string, unknown>[], keys: readonly string[]): string | null {
  for (const obj of objects) {
    for (const key of keys) {
      const value = obj[key];
      if (typeof value === "string" && value.trim().length > 0) return value.trim();
    }
  }
  return null;
}

function firstTimestamp(objects: readonly Record<string, unknown>[], keys: readonly string[]): string | null {
  for (const obj of objects) {
    for (const key of keys) {
      const parsed = parseTimestamp(obj[key]);
      if (parsed !== null) return parsed;
    }
  }
  return null;
}

function firstBool(objects: readonly Record<string, unknown>[], keys: readonly string[]): boolean {
  for (const obj of objects) {
    for (const key of keys) {
      if (key in obj && asBool(obj[key])) return true;
    }
  }
  return false;
}

/** Whether there is nothing in it. Missing, null, blank and no number at all are the same. */
const isMissing = (value: unknown): boolean =>
  value === undefined || value === null || (typeof value === "string" && !value.trim()) || (typeof value === "number" && !Number.isFinite(value));

/** The first of these fields that has a value, as it is written. */
function firstRaw(objects: readonly Record<string, unknown>[], keys: readonly string[]): unknown {
  for (const object of objects) {
    for (const key of keys) {
      if (!isMissing(object[key])) return object[key];
    }
  }
  return null;
}

/** An id of ReadEra's, as it is written. Whatever is neither a text nor a number is none. */
function firstId(objects: readonly Record<string, unknown>[], keys: readonly string[]): string | number | null {
  for (const object of objects) {
    for (const key of keys) {
      const value = object[key];
      if ((typeof value === "string" || typeof value === "number") && !isMissing(value)) return value;
    }
  }
  return null;
}

const pick = (object: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> =>
  Object.fromEntries(keys.map(key => [key, object[key]]));

/** The value and everything inside it, at any depth, but not `except`. Not recursive, as there is no limit to the depth. */
function everythingIn(root: unknown, except?: unknown): unknown[] {
  const all: unknown[] = [root];
  for (const value of all) {
    if (typeof value === "object" && value !== null) for (const child of Object.values(value)) if (child !== except) all.push(child);
  }
  return all;
}

/**
 * The one text for values of the backup, for ids and for putting entries in order. Different values have different texts, as
 * JSON keeps types and bounds. But keys are sorted, a list is a set, and what is missing is left out, at every depth: how a
 * backup orders things may change each time.
 */
function canonical(root: unknown): string {
  const texts = new Map<unknown, string>();
  const textOf = (value: unknown): string | null =>
    (isMissing(value) ? null : typeof value === "object" ? texts.get(value)! : JSON.stringify(value));
  const join = (parts: string[]) => (parts.length > 1 ? [...new Set(parts)].sort().join(",") : parts[0] ?? "");
  for (const value of everythingIn(root).reverse()) { // what is inside comes first
    if (Array.isArray(value)) texts.set(value, `[${join(value.map(textOf).filter(text => text !== null))}]`);
    else if (isRecord(value)) {
      texts.set(value, `{${join(Object.entries(value).flatMap(([key, child]) => {
        const text = textOf(child);
        return text === null ? [] : [`${JSON.stringify(key)}:${text}`];
      }))}}`);
    }
  }
  return textOf(root) ?? "null";
}

/** The fingerprint of these parts. They have names, as in a list their order wouldn't count. */
const fingerprintOf = (parts: Record<string, unknown>): Promise<string> => shortHash(canonical(parts));

/** An id of ReadEra's to read in ours, unless it is long or strange, as it has to survive in a note's properties. */
function label(id: string | number | null): string {
  const text = typeof id === "number" ? JSON.stringify(id) : id ?? "";
  return /^[\w.-]{1,40}$/.test(text) ? text : "-";
}

/** Whether there is more than spaces and signs. By fixed ranges, as what counts as a letter depends on the device's Unicode. */
const hasWords = (text: string): boolean => /[^\s!-/:-@[-`{-~\u00a1-\u00bf\u2000-\u2bff\u3000-\u303f]/.test(text);

/** For sorting by a text made of raw values, so that the backup's order doesn't matter. */
const byOrder = (a: { order: string }, b: { order: string }): number => (a.order < b.order ? -1 : a.order > b.order ? 1 : 0);

/** All texts in these fields: by the order of the fields, and within one sorted, as a list has no order that counts. */
const textsIn = (objects: readonly Record<string, unknown>[], keys: readonly string[]): string[] =>
  [...new Set(objects.flatMap(object => keys.flatMap(key =>
    everythingIn(object[key]).filter(value => typeof value === "string" && !isMissing(value)).sort() as string[])))];

async function shortHash(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text);
  const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  return (await sha256Hex(buffer)).slice(0, 16);
}

/** Reads and parses library.json from a ReadEra .bak zip archive. Rejects with a readable message. */
export async function readBackupZip(data: ArrayBuffer): Promise<unknown> {
  if (!data.byteLength) throw new Error("The backup file is empty.");
  const reader = new ZipReader(new BlobReader(new Blob([data])));
  try {
    const entries = await reader.getEntries().catch(() => {
      throw new Error("The file isn't a valid ReadEra backup zip archive.");
    });
    const entry = entries.find(item => !item.directory && /(?:^|[\\/])library\.json$/i.test(item.filename));
    if (!entry) throw new Error("No library.json was found inside this backup archive.");
    if (entry.encrypted) throw new Error("The library.json inside this backup is password-protected.");
    const text = await entry.getData(new TextWriter()).catch(() => {
      throw new Error("Could not read library.json from the backup archive.");
    });
    try {
      return JSON.parse(text.replace(/^\ufeff/, ""));
    } catch {
      throw new Error("The library.json inside this backup isn't valid JSON.");
    }
  } finally {
    await reader.close().catch(() => {});
  }
}

// ---- Structure description (zero actual values)

const ALLOWED_KEY_SHAPE = /^[a-z][a-zA-Z0-9_]{0,40}$/;
const HEX_RUN = /^[0-9a-f]{16,}$/i;
const READERA_COLUMN_KEY = /^(?:doc|note)_[a-z0-9_]+$/;
const SCHEMA_WORDS = new Set([
  "doc", "docs", "note", "notes", "book", "books", "file", "files", "read", "reading",
  "shelf", "shelves", "fav", "favorite", "favorites", "tag", "tags", "col", "collection",
  "collections", "folder", "folders", "page", "pages", "pos", "position", "time", "timestamp",
  "date", "meta", "metadata", "created", "updated", "modified", "insert", "inserted",
  "open", "opened", "added", "deleted", "hash", "sha", "sha1", "sha256", "sha512", "md5",
  "checksum", "crc", "crc32", "author", "authors", "lang", "language", "color", "colors",
  "colour", "colours", "tint", "mark", "marks", "marked", "last", "have", "to", "is", "has",
  "version", "format", "id", "uid", "uuid", "title", "size", "ext", "extension", "type",
  "mime", "path", "uri", "uris", "name", "full", "items", "data", "citations", "citation",
  "bookmarks", "bookmark", "quotes", "quote", "highlights", "highlight", "progress", "status",
  "state", "style", "start", "end", "text", "body", "extra", "comment", "memo", "annotation",
  "content", "index", "ratio", "percent", "percentage", "total", "count", "number", "num",
  "chapter", "section", "toc", "library", "finished", "starred", "want", "at", "by", "of",
  "on", "in", "current", "sync", "synced", "archived", "pinned", "hidden", "dir", "series",
  "publisher", "isbn", "cover", "cfi", "offset", "length", "range", "anchor", "zoom", "scale",
  "sort", "order", "device", "backup", "source", "info", "width", "height", "left", "right",
  "top", "bottom",
]);
const MAX_DEPTH = 12;

type Schema =
  | string
  | { [key: string]: Schema }
  | Schema[];

const safeKey = (key: string): string => {
  if (!ALLOWED_KEY_SHAPE.test(key) || HEX_RUN.test(key)) return "<key>";
  if (READERA_COLUMN_KEY.test(key)) return key;
  const words = key.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase().split("_").filter(Boolean);
  if (words.length > 0 && words.every(word => SCHEMA_WORDS.has(word))) return key;
  return "<key>";
};

const typeNameOf = (schema: Schema): string => {
  if (typeof schema === "string") return schema;
  if (Array.isArray(schema)) return "array";
  return "object";
};

function mergeSchemas(a: Schema, b: Schema): Schema {
  if (typeof a === "string" && typeof b === "string") {
    const parts = new Set([...a.split(" | "), ...b.split(" | ")]);
    return [...parts].sort().join(" | ");
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    if (!a.length) return b;
    if (!b.length) return a;
    return [mergeSchemas(a[0]!, b[0]!)];
  }
  if (!Array.isArray(a) && typeof a === "object" && !Array.isArray(b) && typeof b === "object") {
    const out: Record<string, Schema> = {};
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    for (const key of [...keys].sort()) {
      const av = a[key];
      const bv = b[key];
      if (av !== undefined && bv !== undefined) out[key] = mergeSchemas(av, bv);
      else out[key] = av ?? bv!;
    }
    return out;
  }
  const types = new Set([
    ...(typeof a === "string" ? a.split(" | ") : [typeNameOf(a)]),
    ...(typeof b === "string" ? b.split(" | ") : [typeNameOf(b)]),
  ]);
  return [...types].sort().join(" | ");
}

function schemaOf(value: unknown, depth: number): Schema {
  if (value === null) return "null";
  if (value === undefined) return "undefined";
  const t = typeof value;
  if (t === "string" || t === "number" || t === "boolean") return t;
  if (depth >= MAX_DEPTH) return Array.isArray(value) ? "array" : "object";
  if (Array.isArray(value)) {
    if (!value.length) return [];
    let merged = schemaOf(value[0], depth + 1);
    for (let i = 1; i < value.length; i++) {
      merged = mergeSchemas(merged, schemaOf(value[i], depth + 1));
    }
    return [merged];
  }
  if (isRecord(value)) {
    const entries: [string, Schema][] = [];
    const merged: Record<string, Schema> = {};
    for (const [rawKey, child] of Object.entries(value)) {
      const key = safeKey(rawKey);
      const childSchema = schemaOf(child, depth + 1);
      merged[key] = key in merged ? mergeSchemas(merged[key]!, childSchema) : childSchema;
    }
    for (const key of Object.keys(merged).sort()) {
      entries.push([key, merged[key]!]);
    }
    return Object.fromEntries(entries);
  }
  return t;
}

/** Returns formatted JSON containing ONLY recursive field names and value types — zero actual values. */
export function describeStructure(raw: unknown): string {
  return JSON.stringify(schemaOf(raw, 0), null, 2) + "\n";
}

// ---- Colours

type Rgb = readonly [number, number, number];

function parseHexRgb(hex: string): Rgb | null {
  const clean = hex.trim();
  if (/^#?[0-9a-f]{3}$/i.test(clean)) {
    const h = clean.replace(/^#/, "");
    return [parseInt(h[0]! + h[0]!, 16), parseInt(h[1]! + h[1]!, 16), parseInt(h[2]! + h[2]!, 16)];
  }
  if (/^#?[0-9a-f]{6}$/i.test(clean)) {
    const h = clean.replace(/^#/, "");
    return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
  }
  if (/^#?[0-9a-f]{8}$/i.test(clean)) {
    // Android ARGB (#AARRGGBB)
    const h = clean.replace(/^#/, "");
    return [parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16), parseInt(h.slice(6, 8), 16)];
  }
  if (/^0x[0-9a-f]{6,8}$/i.test(clean)) {
    const h = clean.slice(2).padStart(8, "f");
    return [parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16), parseInt(h.slice(6, 8), 16)];
  }
  return null;
}

const PALETTE: readonly { color: Color; rgb: Rgb }[] = (Object.entries(COLORS) as [Color, string][]).map(
  ([color, hex]) => ({ color, rgb: parseHexRgb(hex)! }),
);

function nearestColor([r, g, b]: Rgb): Color {
  let best: Color = "yellow";
  let bestDist = Infinity;
  for (const entry of PALETTE) {
    const dr = r - entry.rgb[0];
    const dg = g - entry.rgb[1];
    const db = b - entry.rgb[2];
    const dist = dr * dr + dg * dg + db * db;
    if (dist < bestDist) {
      bestDist = dist;
      best = entry.color;
    }
  }
  return best;
}

const COLOR_NAMES: ReadonlyMap<string, Color> = new Map<string, Color>([
  ["yellow", "yellow"], ["gold", "yellow"], ["amber", "yellow"], ["orange", "yellow"],
  ["green", "green"], ["lime", "green"], ["mint", "green"], ["teal", "green"],
  ["blue", "blue"], ["cyan", "blue"], ["aqua", "blue"], ["indigo", "blue"], ["sky", "blue"],
  ["red", "red"], ["pink", "red"], ["rose", "red"], ["coral", "red"], ["crimson", "red"], ["magenta", "red"],
  ["purple", "purple"], ["violet", "purple"], ["lavender", "purple"], ["plum", "purple"],
]);

/** Maps a colour name, hex string, rgb()/rgba() string, or Android 32-bit ARGB integer to the nearest reader Colour. */
export function mapColor(raw: unknown): Color {
  if (typeof raw === "number" && Number.isInteger(raw)) {
    // Only treat 32-bit Android ARGB ints (negative signed ints or > 0xFFFF) as colours.
    if (raw < 0 || raw > 0xffff) {
      const argb = raw >>> 0;
      return nearestColor([(argb >>> 16) & 0xff, (argb >>> 8) & 0xff, argb & 0xff]);
    }
    return "yellow";
  }
  if (typeof raw !== "string") return "yellow";
  const text = raw.trim().toLowerCase();
  if (!text) return "yellow";
  const named = COLOR_NAMES.get(text);
  if (named) return named;
  const hex = parseHexRgb(text);
  if (hex) return nearestColor(hex);
  const rgbMatch = /^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})(?:\s*,\s*[\d.]+)?\s*\)$/.exec(text);
  if (rgbMatch) {
    return nearestColor([
      Math.min(255, Number(rgbMatch[1])),
      Math.min(255, Number(rgbMatch[2])),
      Math.min(255, Number(rgbMatch[3])),
    ]);
  }
  return "yellow";
}

// ---- Timestamps & text helpers

const MIN_VALID_MS = Date.UTC(1990, 0, 1);
const MAX_VALID_MS = Date.UTC(2100, 0, 1);

/** Parses Unix milliseconds, Unix seconds, or ISO date strings into whole-second UTC ISO 8601. */
export function parseTimestamp(raw: unknown): string | null {
  if (raw === null || raw === undefined || raw === "" || typeof raw === "boolean") return null;
  let ms: number;
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || raw <= 0) return null;
    ms = raw < 1e11 ? raw * 1000 : raw;
  } else if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      const num = Number(trimmed);
      if (!Number.isFinite(num) || num <= 0) return null;
      ms = num < 1e11 ? num * 1000 : num;
    } else {
      ms = Date.parse(trimmed);
    }
  } else {
    return null;
  }
  if (!Number.isFinite(ms) || ms < MIN_VALID_MS || ms > MAX_VALID_MS) return null;
  return new Date(ms).toISOString().replace(/\.\d+Z$/, "Z");
}

function normalizeQuote(raw: string): string {
  return raw
    .replace(/\r\n?|\u2028|\u2029/g, "\n")
    .split("\n")
    .map(line => line.replace(/[ \t\f\v]+/g, " ").trim())
    .filter(line => line.length > 0)
    .join("\n");
}

function stripBookExt(name: string): string {
  return name.replace(/\.(epub|pdf)$/i, "").trim();
}

const lastPart = (path: string, separator: string | RegExp): string => path.split(separator).pop() ?? "";

/** The name a URI stands for: without query and fragment, and decoded. */
function decodeName(raw: string): string {
  const cut = raw.trim().replace(/[?#].*$/s, "");
  try {
    return lastPart(decodeURIComponent(cut), /[\\/]/).trim();
  } catch {
    return lastPart(cut, /[\\/]/).trim();
  }
}

/** Whether it ends in the extension of a book format. */
const isBookFile = (name: string): boolean => formatOf(/.\.([^.]+)$/s.exec(name.trim())?.[1] ?? "") !== null;

/**
 * What book's file a text names, if any. `#`, `?`, `%` and `\` are allowed in names, so what is written comes first, and it is
 * only read as a URI if it is one.
 */
function namesOf(written: string): { exact: string[]; possible: string[] } {
  const literal = [lastPart(written, "/")].filter(isBookFile), decoded = [decodeName(written)].filter(isBookFile);
  const isUri = /^\s*[a-z][a-z\d+.-]*:\/\//i.test(written);
  return isUri ? { exact: [...literal, ...decoded], possible: [] } : { exact: literal, possible: decoded };
}

function extractFormat(objects: readonly Record<string, unknown>[], filename: string | null): Format | null {
  const raw = firstString(objects, FORMAT_KEYS);
  if (raw) {
    const lower = raw.toLowerCase().replace(/^\./, "");
    const direct = formatOf(lower);
    if (direct) return direct;
    if (lower.includes("epub")) return "epub";
    if (lower.includes("pdf")) return "pdf";
  }
  if (filename) {
    const dot = filename.lastIndexOf(".");
    if (dot >= 0) return formatOf(filename.slice(dot + 1));
  }
  return null;
}

/** The author in one field, or several in a list. */
function authorIn(field: unknown): string {
  if (typeof field === "string") return field.trim();
  if (!Array.isArray(field)) return "";
  return field.flatMap(item => (isRecord(item) ? firstString([item], ["name", "author", "full_name", "title"]) : asString(item)?.trim()) || []).join(", ");
}

/** The hashes of this many digits in these fields, as they are written. */
const hashesIn = (objects: readonly Record<string, unknown>[], keys: readonly string[], digits: number): string[] =>
  textsIn(objects, keys).filter(text => text.trim().length === digits && /^[0-9a-f]+$/i.test(text.trim()));

/** What the backup says about the book's file, and `identity`, which is all of it that goes into the ids. */
function extractFile(item: Record<string, unknown>, objects: readonly Record<string, unknown>[], citations: unknown) {
  const sha256 = hashesIn(objects, SHA256_KEYS, 64);
  const hashes = [sha256, hashesIn(objects, ["doc_sha1", "sha1", "file_sha1"], 40), hashesIn(objects, ["doc_md5", "md5", "file_md5"], 32)]
    .find(list => list.length);

  // Any text in the book's record that names a book's file counts, whatever its field. The first is only for showing and suggesting.
  const files = (everythingIn(item, citations).filter(value => typeof value === "string") as string[]).sort()
    .map(written => ({ written, ...namesOf(written) })).filter(({ exact, possible }) => exact.length || possible.length);
  const possibleNames = [...new Set(files.flatMap(({ possible }) => possible))];
  const named = files.flatMap(({ exact }) => exact.slice(-1))[0] ?? null;
  const filename = (named ?? possibleNames[0])?.trim() ?? null;
  const written = textsIn(objects, TITLE_KEYS);
  const titles = [...new Set((written.length ? written : named ? [named] : []).map(title => stripBookExt(title.trim())).filter(Boolean))];
  const authors = [...new Set(objects.flatMap(object => AUTHOR_KEYS.map(key => authorIn(object[key]))).filter(Boolean))];

  return {
    title: titles[0] ?? (stripBookExt(filename ?? "") || "Untitled book"),
    author: authors[0] ?? "",
    titles,
    authors,
    filename,
    exactNames: [...new Set(files.flatMap(({ exact }) => exact))],
    possibleNames,
    sha256: [...new Set(sha256.map(hash => hash.trim().toLowerCase()))],
    hasHash: hashes !== undefined,
    identity: hashes ?? {
      files: files.map(file => file.written),
      ...objects.map(object => pick(object, [...TITLE_KEYS, ...AUTHOR_KEYS, ...FORMAT_KEYS])),
    },
  };
}

/** One book from the entries with its id. The order of the list only decides which title, author and format are shown. */
function mergeBooks(list: readonly BackupBook[]): BackupBook {
  const all = (of: (book: BackupBook) => readonly string[]) => [...new Set(list.flatMap(of))];
  const latest = (a: string | null, b: string | null) => ((a ?? "") < (b ?? "") ? 1 : (a ?? "") > (b ?? "") ? -1 : 0);
  // The place that was read last, and of two from the same time the further one.
  const place = [...list].sort((a, b) => Number(b.progress !== null) - Number(a.progress !== null)
    || latest(a.lastReadTime, b.lastReadTime) || (b.progress ?? 0) - (a.progress ?? 0))[0]!;
  const shelf = (["have-read", "reading-now", "to-read"] as const).find(value => list.some(book => book.shelf === value)) ?? null;
  return {
    ...list[0]!,
    titles: all(book => book.titles), authors: all(book => book.authors), sha256: all(book => book.sha256),
    exactNames: all(book => book.exactNames), possibleNames: all(book => book.possibleNames),
    progress: place.progress, lastReadTime: place.lastReadTime,
    finished: shelf === "have-read", finishedTime: list.map(book => book.finishedTime).sort(latest)[0]!,
    shelf,
    favorite: list.some(book => book.favorite),
  };
}

/** Each highlight once, however often it is there exactly so. Those that share an id are numbered by `order`. */
function mergeCitations(list: readonly { order: string; citation: BackupCitation }[]): BackupCitation[] {
  const seen = new Map<string, number>(), merged = new Map<string, BackupCitation>();
  for (const { order, citation } of [...list].sort(byOrder)) {
    if (merged.has(order)) continue;
    const count = seen.get(citation.sourceId) ?? 0;
    seen.set(citation.sourceId, count + 1);
    merged.set(order, count ? { ...citation, sourceId: `${citation.sourceId}#${count}` } : citation);
  }
  return [...new Set(list.map(({ order }) => merged.get(order)!))]; // as the backup has them
}

function normalizeRatio(raw: unknown): number | null {
  const value = asNumber(raw);
  if (value === null || value < 0) return null;
  if (value <= 1) return value;
  if (value <= 100) return value / 100;
  return null;
}

function normalizePercent(raw: unknown): number | null {
  const value = asNumber(raw);
  if (value === null || value < 0 || value > 100) return null;
  return value / 100;
}

function extractProgress(
  objects: readonly Record<string, unknown>[],
  lastReadTime: string | null,
  finished: boolean,
): { progress: number | null; totalPages: number | null } {
  const totalPagesRaw = asNumber(firstValue(objects, ["doc_pages", "doc_page_count", "pages", "page_count", "total_pages"]));
  const totalPages = totalPagesRaw !== null && totalPagesRaw > 0 ? totalPagesRaw : null;

  let progress: number | null = null;
  const posEntry = firstEntry(objects, [
    "doc_position", "position", "read_position", "progress", "doc_progress",
    "read_progress", "doc_last_read_position", "last_position", "percent",
    "doc_percent", "reading_progress", "doc_read_percent",
  ]);
  if (posEntry) {
    if (isRecord(posEntry.value)) {
      const ratioVal = firstValue([posEntry.value], ["index", "progress", "ratio"]);
      progress = ratioVal !== undefined ? normalizeRatio(ratioVal) : null;
      if (progress === null) {
        const pctVal = firstValue([posEntry.value], ["percent"]);
        if (pctVal !== undefined) progress = normalizePercent(pctVal);
      }
      if (progress === null) {
        const page = asNumber(firstValue([posEntry.value], ["page", "page_number"]));
        const pages = asNumber(firstValue([posEntry.value], ["pages", "page_count", "total_pages"])) ?? totalPages;
        if (page !== null && page >= 0 && pages !== null && pages > 0) {
          progress = Math.min(1, page / pages);
        }
      }
    } else if (posEntry.key.includes("percent")) {
      progress = normalizePercent(posEntry.value);
    } else {
      progress = normalizeRatio(posEntry.value);
    }
  }

  if (progress === null && totalPages !== null) {
    const page = asNumber(firstValue(objects, ["doc_page", "current_page", "page"]));
    if (page !== null && page >= 0) {
      progress = Math.min(1, page / totalPages);
    }
  }

  if (progress === 0 && !lastReadTime && !finished) progress = null;
  return { progress, totalPages };
}

function extractShelf(objects: readonly Record<string, unknown>[], finishedTime: string | null): { finished: boolean; shelf: Shelf | null } {
  const statusStr = firstString(objects, ["status", "doc_status", "shelf", "doc_shelf"])?.toLowerCase() ?? "";
  const finished = finishedTime !== null
    || firstBool(objects, ["have_read", "doc_have_read", "is_finished", "finished"])
    || ["have-read", "have_read", "finished", "read"].includes(statusStr);
  if (finished) return { finished: true, shelf: "have-read" };
  const readingNow = firstTimestamp(objects, ["doc_reading_now_time", "reading_now_time"]) !== null
    || firstBool(objects, ["reading_now", "doc_reading_now"])
    || ["reading-now", "reading_now", "reading now", "reading"].includes(statusStr);
  if (readingNow) return { finished: false, shelf: "reading-now" };
  const toRead = firstTimestamp(objects, ["doc_to_read_time", "to_read_time"]) !== null
    || firstBool(objects, ["to_read", "doc_to_read"])
    || ["to-read", "to_read", "want_to_read"].includes(statusStr);
  return { finished: false, shelf: toRead ? "to-read" : null };
}

/** The first list in these fields that has entries, or else the first list. */
function firstList(objects: readonly Record<string, unknown>[], keys: readonly string[]): unknown[] | null {
  const lists = objects.flatMap(object => keys.map(key => object[key])).filter(value => Array.isArray(value)) as unknown[][];
  return lists.find(list => list.some(isRecord)) ?? lists[0] ?? null;
}

function findDocsArray(raw: unknown): unknown[] {
  if (Array.isArray(raw)) return raw;
  if (!isRecord(raw)) throw new Error("The backup's library.json has an unexpected structure.");
  const docs = firstList([raw], ["docs", "books", "library", "items"]);
  if (!docs) throw new Error("No list of books was found in this backup's library.json.");
  return docs;
}

const TITLE_KEYS = ["doc_title", "title", "book_title", "meta_title", "doc_file_name_title", "name"];
const AUTHOR_KEYS = ["doc_authors", "authors", "doc_author", "author", "book_author", "meta_author"];
const FORMAT_KEYS = ["doc_format", "format", "mime_type", "doc_mime_type", "ext", "extension"];
const SHA256_KEYS = ["doc_sha256", "sha256", "file_sha256", "hash_sha256", "doc_hash", "hash", "file_hash", "checksum", "doc_checksum"];
const BODY_KEYS = ["note_body", "quote", "text", "body", "citation", "content"];
const COMMENT_KEYS = ["note_extra", "comment", "note", "memo", "annotation"];
const COLOR_KEYS = ["note_color", "color", "note_mark", "mark", "highlight_color", "style", "color_id", "tint"];
const CHAPTER_KEYS = ["note_chapter", "chapter", "chapter_title", "section", "toc_title"];
const PAGE_KEYS = ["note_page", "page", "page_number"];
const POS_KEYS = ["note_index", "pos", "position", "index", "ratio", "progress"];
const DATE_KEYS = ["note_insert_time", "note_time", "note_created", "created_at", "created", "insert_time", "time", "timestamp", "date"];

/** Parses a decoded library.json object defensively without failing on missing or unexpected fields. */
export async function parseBackup(raw: unknown): Promise<ParsedBackup> {
  const docs = findDocsArray(raw);
  /** By the book's id. */
  const entries = new Map<string, { order: string; book: BackupBook; citations: { order: string; citation: BackupCitation }[] }[]>();
  const fallbackNow = now();

  for (const item of docs) {
    if (!isRecord(item)) continue;
    const data = isRecord(item["data"]) ? item["data"] : null;
    const objects = data ? [data, item] : [item];

    const rawCitations = firstList(data ? [item, data] : [item], ["citations", "quotes", "notes", "highlights"]);
    const { identity, ...file } = extractFile(item, objects, rawCitations);
    const format = extractFormat(objects, file.filename);

    const lastReadTime = firstTimestamp(objects, ["doc_last_read_time", "last_read_time", "doc_open_time", "open_time", "doc_modified_time", "modified_time", "updated_at"]);
    const finishedTime = firstTimestamp(objects, ["doc_have_read_time", "have_read_time", "finished_time", "doc_finished_time"]);
    const { finished, shelf } = extractShelf(objects, finishedTime);
    const favorite = firstTimestamp(objects, ["doc_favorite_time", "favorite_time"]) !== null
      || firstBool(objects, ["favorite", "doc_favorite", "is_favorite", "starred"]);
    const { progress, totalPages } = extractProgress(objects, lastReadTime, finished);

    const documentId = firstId(objects, ["doc_id", "id", "uid", "doc_uid"]);
    const sourceId = `${label(documentId)}/${await fingerprintOf({ document: documentId, file: identity })}`;

    const citations: { order: string; citation: BackupCitation }[] = [];
    for (const rawCitation of rawCitations ?? []) {
      if (!isRecord(rawCitation)) continue;
      const bodyRaw = firstString([rawCitation], BODY_KEYS) ?? "";
      const comment = (firstString([rawCitation], COMMENT_KEYS) ?? "").trim();
      const pageNum = asNumber(firstValue([rawCitation], PAGE_KEYS));
      const page = pageNum !== null && pageNum >= 0 ? pageNum : null;

      const normalizedQuote = normalizeQuote(bodyRaw);
      const quote = normalizedQuote || (page !== null ? `Note on page ${page}` : "(Empty quote)");

      let pos = normalizeRatio(firstValue([rawCitation], POS_KEYS));
      if (pos === null && page !== null && totalPages !== null && totalPages > 0) {
        pos = Math.min(1, page / totalPages);
      }

      const chapter = firstString([rawCitation], CHAPTER_KEYS);
      const color = mapColor(firstValue([rawCitation], COLOR_KEYS));
      const created = firstTimestamp([rawCitation], DATE_KEYS) ?? lastReadTime ?? fallbackNow;

      const id = firstId([rawCitation], ["note_id", "id", "uid", "note_uid"]);
      const [date, position, pageAsWritten] = [DATE_KEYS, POS_KEYS, PAGE_KEYS].map(keys => firstRaw([rawCitation], keys));
      // The page, and a position made from it, can change with the size of the text, so they're left out where they aren't needed.
      const isKnownByWords = id !== null && hasWords(bodyRaw);
      const fingerprint = await fingerprintOf({
        document: documentId, file: identity, highlight: id, words: pick(rawCitation, BODY_KEYS),
        place: isKnownByWords ? null : { date, position, page: pageAsWritten },
      });
      const citation: BackupCitation = { sourceId: `${label(documentId)}/${label(id)}/${fingerprint}`, quote, comment, page, pos, color, chapter, created };
      // By date first, as a new one that shares an id should come last. The rest includes the comment, so that only repeats are the same.
      citations.push({ citation, order: JSON.stringify([date, position, pageAsWritten, rawCitation].map(canonical)) });
    }

    const book: BackupBook = {
      sourceId, ...file, format,
      lastReadTime, finishedTime, finished, shelf, favorite, progress, citations: [],
    };
    entries.set(sourceId, [...entries.get(sourceId) ?? [], { order: canonical(item), book, citations }]);
  }

  const books: BackupBook[] = [];
  let skippedEmpty = 0;
  for (const list of entries.values()) {
    list.sort(byOrder);
    const book = { ...mergeBooks(list.map(entry => entry.book)), citations: mergeCitations(list.flatMap(entry => entry.citations)) };
    if (!book.citations.length && book.progress === null && book.shelf === null && !book.favorite) skippedEmpty++;
    else books.push(book);
  }

  return { books, skippedEmpty, raw };
}
