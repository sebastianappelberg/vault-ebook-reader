// Reads a ReadEra .bak zip, parses library.json defensively, maps colours, and describes its field structure.
import type { Color, Format, Shelf } from "../contract";
import { formatOf, now, sha256Hex } from "../shared";
import { COLORS } from "../ui";
import { BlobReader, configure, TextWriter, ZipReader } from "../../vendor/foliate-js/zip.js";

// Its workers would have to be loaded from separate files, which a plugin doesn't have.
configure({ useWebWorkers: false });

export interface BackupCitation {
  /** Deterministic id within the book, independent of editable comment/colour. */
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
  /** Deterministic id for the book, used as source.id for detached notes. */
  sourceId: string;
  title: string;
  author: string;
  filename: string | null;
  format: Format | null;
  sha256: string | null;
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

function firstId(objects: readonly Record<string, unknown>[], keys: readonly string[]): string | null {
  for (const obj of objects) {
    for (const key of keys) {
      const value = obj[key];
      if (typeof value === "string" && value.trim().length > 0) return value.trim();
      if (typeof value === "number" && Number.isFinite(value)) return String(value);
    }
  }
  return null;
}

const escapeIdPart = (raw: string): string => raw.replace(/[\\/#]/g, ch => `\\${ch}`);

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

function extractBasename(raw: string): string | null {
  const cleaned = raw.trim().replace(/[?#].*$/, "");
  if (!cleaned) return null;
  const last = cleaned.split(/[\\/]/).pop() ?? "";
  if (!last) return null;
  try {
    return decodeURIComponent(last).trim() || null;
  } catch {
    return last.trim() || null;
  }
}

function extractFormat(objects: readonly Record<string, unknown>[], filename: string | null): Format | null {
  const raw = firstString(objects, ["doc_format", "format", "mime_type", "doc_mime_type", "ext", "extension"]);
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

function extractAuthor(objects: readonly Record<string, unknown>[]): string {
  const raw = firstValue(objects, ["doc_authors", "authors", "doc_author", "author", "book_author", "meta_author"]);
  if (typeof raw === "string") return raw.trim();
  if (Array.isArray(raw)) {
    const parts = raw.flatMap(item => {
      if (typeof item === "string" && item.trim()) return [item.trim()];
      if (isRecord(item)) {
        const name = firstString([item], ["name", "author", "full_name", "title"]);
        if (name) return [name];
      }
      return [];
    });
    return parts.join(", ");
  }
  return "";
}

function extractFilenameAndHash(
  doc: Record<string, unknown>,
  objects: readonly Record<string, unknown>[],
  rawTitleField: string | null,
): { filename: string | null; sha256: string | null } {
  const uriRecords: Record<string, unknown>[] = [];
  const uriStrings: string[] = [];
  const uris = doc["uris"];
  if (Array.isArray(uris)) {
    for (const item of uris) {
      if (typeof item === "string" && item.trim()) uriStrings.push(item.trim());
      else if (isRecord(item)) uriRecords.push(item);
    }
  }
  const allObjects = [...objects, ...uriRecords];

  let sha256: string | null = null;
  for (const obj of allObjects) {
    for (const key of ["doc_sha256", "sha256", "file_sha256", "hash_sha256", "doc_hash", "hash", "file_hash", "checksum", "doc_checksum"]) {
      const value = asString(obj[key])?.trim();
      if (value && /^[0-9a-f]{64}$/i.test(value)) {
        sha256 = value.toLowerCase();
        break;
      }
    }
    if (sha256) break;
  }

  let filename: string | null = null;
  const candidate = firstString(allObjects, ["doc_file_name", "file_name", "filename", "doc_uri", "uri", "doc_path", "path", "file_path", "doc_file_path"])
    ?? uriStrings[0]
    ?? (rawTitleField && /\.(epub|pdf)$/i.test(rawTitleField) ? rawTitleField : null);
  if (candidate) filename = extractBasename(candidate);

  return { filename, sha256 };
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
  const toRead = firstTimestamp(objects, ["doc_to_read_time", "to_read_time"]) !== null
    || firstBool(objects, ["to_read", "doc_to_read"])
    || ["to-read", "to_read", "want_to_read"].includes(statusStr);
  return { finished: false, shelf: toRead ? "to-read" : null };
}

function findDocsArray(raw: unknown): unknown[] {
  if (Array.isArray(raw)) return raw;
  if (!isRecord(raw)) throw new Error("The backup's library.json has an unexpected structure.");
  for (const key of ["docs", "books", "library", "items"]) {
    const candidate = raw[key];
    if (Array.isArray(candidate)) return candidate;
  }
  throw new Error("No list of books was found in this backup's library.json.");
}

function findCitationsArray(doc: Record<string, unknown>, data: Record<string, unknown> | null): unknown[] {
  for (const obj of data ? [doc, data] : [doc]) {
    for (const key of ["citations", "quotes", "notes", "highlights"]) {
      const candidate = obj[key];
      if (Array.isArray(candidate)) return candidate;
    }
  }
  return [];
}

/** Parses a decoded library.json object defensively without failing on missing or unexpected fields. */
export async function parseBackup(raw: unknown): Promise<ParsedBackup> {
  const docs = findDocsArray(raw);
  const books: BackupBook[] = [];
  const seenBooks = new Map<string, number>();
  let skippedEmpty = 0;
  const fallbackNow = now();

  for (const item of docs) {
    if (!isRecord(item)) continue;
    const data = isRecord(item["data"]) ? item["data"] : null;
    const objects = data ? [data, item] : [item];

    const rawTitleField = firstString(objects, ["doc_title", "title", "book_title", "meta_title", "doc_file_name_title", "name"]);
    const { filename, sha256 } = extractFilenameAndHash(item, objects, rawTitleField);
    const title = (rawTitleField ? stripBookExt(rawTitleField) : "")
      || (filename ? stripBookExt(filename) : "")
      || "Untitled book";
    const author = extractAuthor(objects);
    const format = extractFormat(objects, filename);

    const lastReadTime = firstTimestamp(objects, ["doc_last_read_time", "last_read_time", "doc_open_time", "open_time", "doc_modified_time", "modified_time", "updated_at"]);
    const finishedTime = firstTimestamp(objects, ["doc_have_read_time", "have_read_time", "finished_time", "doc_finished_time"]);
    const { finished, shelf } = extractShelf(objects, finishedTime);
    const favorite = firstTimestamp(objects, ["doc_favorite_time", "favorite_time"]) !== null
      || firstBool(objects, ["favorite", "doc_favorite", "is_favorite", "starred"]);
    const { progress, totalPages } = extractProgress(objects, lastReadTime, finished);

    const explicitBookId = firstId(objects, ["doc_id", "id", "uid", "doc_uid", "doc_md5", "md5", "doc_sha256", "sha256"]);
    const rawBookBase = explicitBookId
      ?? sha256
      ?? await shortHash(JSON.stringify([filename?.toLowerCase() ?? "", title.toLowerCase(), author.toLowerCase(), format ?? ""]));
    const escapedBook = escapeIdPart(rawBookBase);
    const bookOcc = seenBooks.get(escapedBook) ?? 0;
    seenBooks.set(escapedBook, bookOcc + 1);
    const sourceId = bookOcc === 0 ? escapedBook : `${escapedBook}#${bookOcc}`;

    const rawCitations = findCitationsArray(item, data);
    const citations: BackupCitation[] = [];
    const seenCitations = new Map<string, number>();

    for (const rawCitation of rawCitations) {
      if (!isRecord(rawCitation)) continue;
      const bodyRaw = firstString([rawCitation], ["note_body", "quote", "text", "body", "citation", "content"]) ?? "";
      const comment = (firstString([rawCitation], ["note_extra", "comment", "note", "memo", "annotation"]) ?? "").trim();
      const pageNum = asNumber(firstValue([rawCitation], ["note_page", "page", "page_number"]));
      const page = pageNum !== null && pageNum >= 0 ? pageNum : null;

      const normalizedQuote = normalizeQuote(bodyRaw);
      const quote = normalizedQuote || (page !== null ? `Note on page ${page}` : "(Empty quote)");

      let pos = normalizeRatio(firstValue([rawCitation], ["note_index", "pos", "position", "index", "ratio", "progress"]));
      if (pos === null && page !== null && totalPages !== null && totalPages > 0) {
        pos = Math.min(1, page / totalPages);
      }

      const chapter = firstString([rawCitation], ["note_chapter", "chapter", "chapter_title", "section", "toc_title"]);
      const color = mapColor(firstValue([rawCitation], ["note_color", "color", "note_mark", "mark", "highlight_color", "style", "color_id", "tint"]));
      const created = firstTimestamp([rawCitation], ["note_insert_time", "note_time", "note_created", "created_at", "created", "insert_time", "time", "timestamp", "date"])
        ?? lastReadTime
        ?? fallbackNow;

      const explicitId = firstId([rawCitation], ["note_id", "id", "uid", "note_uid"]);
      const rawCitBase = explicitId !== null
        ? explicitId
        : await shortHash(JSON.stringify([quote, pos !== null ? pos.toFixed(6) : "", page ?? ""]));
      const escapedCit = escapeIdPart(rawCitBase);
      const citOcc = seenCitations.get(escapedCit) ?? 0;
      seenCitations.set(escapedCit, citOcc + 1);
      // Escape separator characters before appending #n and scope by ReadEra document id so IDs stay
      // unique across documents and stable when later backups introduce explicit ids containing "#1".
      const citationSourceId = citOcc === 0
        ? `${sourceId}/${escapedCit}`
        : `${sourceId}/${escapedCit}#${citOcc}`;

      citations.push({ sourceId: citationSourceId, quote, comment, page, pos, color, chapter, created });
    }

    if (citations.length === 0 && progress === null && shelf === null && !favorite) {
      skippedEmpty++;
      continue;
    }

    books.push({
      sourceId, title, author, filename, format, sha256,
      lastReadTime, finishedTime, finished, shelf, favorite, progress, citations,
    });
  }

  return { books, skippedEmpty, raw };
}
