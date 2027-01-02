// The text of a book's note: reading its highlights, adding, updating, removing, shelves and attaching. Pure functions.
//
// Everything works on whole lines, and only ever adds, updates in place, or takes out lines. Whatever isn't part of the
// entry in question stays as it is, byte for byte. Reading is lenient about what was edited by hand, and
// removing/updating touch only an entry that still reads as the owner saw it. docs/design.md and docs/full-design.md have the rules.

import type { BookInfo, BookNote, BookRef, Color, Highlight, HighlightChange, ImportedProgress, Placement, Shelf } from "../contract";

export const UNPLACED = "Not placed in the book";
/** The heading for highlights without a chapter where they would otherwise be under another chapter's. */
export const NO_CHAPTER = "No chapter";
const COLORS: readonly Color[] = ["yellow", "green", "blue", "red", "purple"];
/** The keys of the JSON line that we know. Others are kept. */
const KNOWN = ["id", "at", "pos", "before", "after", "created", "source", "chapter", "lines", "area", "publisherPages", "linkSum", "sum", "self"];

export interface Entry {
  highlight: Highlight;
  /** Keys of the JSON line that this version doesn't know. */
  extra: Record<string, unknown>;
}

export interface ParsedNote {
  /** In the order of the note. The same id can be there more than once after a merge. */
  entries: Entry[];
  /** What looks like a highlight but can't be read, for the owner. */
  problems: string[];
}

// ---- Markdown

const collapse = (text: string) => text.replace(/\s+/g, " ").trim();

/** Half an emoji can't be saved as UTF-8. */
const wellFormed = (text: string) =>
  text.replace(/[\ud800-\udbff][\udc00-\udfff]|[\ud800-\udfff]/g, found => (found.length === 2 ? found : "\ufffd"));

/** One line that Obsidian shows as exactly this text. A `:` is escaped where a web address would become a link. */
export function escapeMarkdown(text: string): string {
  return collapse(wellFormed(text)).replace(/[\\`*_~[\]<$#^]|==+|%%+|&(?=#?\w+;)|:(?=\/\/)/g, found => found.replace(/[^]/g, "\\$&"));
}

/** The same for the title of a callout (or a subsequent quote line), where a list or a quote can start. */
const escapeTitle = (text: string) => escapeMarkdown(text).replace(/^[-+>]|^(\d+)(?=[.)])/, (found, number) => (number ? found + "\\" : "\\" + found));

/** Obsidian finds links and tags in hidden comments too, and `%%` would end one. "~~~" would look like code. None of these occur unescaped in our strings. */
const hiddenJson = (data: object) => JSON.stringify(data).replace(/"(?:[^"\\]|\\.)*"/g, string =>
  string.replace(/[%[\]#<`~$]/g, found => "\\u" + found.charCodeAt(0).toString(16).padStart(4, "0")));

/**
 * The text that Obsidian shows for a line. Everything we write is escaped, so unescaped marks were added by
 * hand: a word made bold, marked or linked must not make the quote differ from the book.
 */
export function unescapeMarkdown(text: string): string {
  return text.replace(
    /\\([!-/:-@[-`{-~])|\[\[(?:[^\]|]*\|)?([^\]|]+)\]\]|(\*{1,3}|==|~~|`)(?![\s*])((?:\\[^]|[^\\])+?)\3/g,
    (_, escaped?: string, link?: string, _mark?: string, inner?: string) => escaped ?? unescapeMarkdown(link ?? inner ?? ""),
  );
}

/** Splits a quote into its collapsed lines, preserving empty lines for consecutive line breaks. */
const splitQuote = (quote: string): string[] =>
  wellFormed(quote).split(/\r\n|\r|\n/).map(collapse);

// ---- Lines

interface Heading { line: number; level: number; text: string }

interface FoundEntry extends Entry {
  /** The first line of the callout. */
  start: number;
  /** The line below its last one. */
  end: number;
  /** The link's line, or null on a detached note. */
  link: number | null;
  /** The JSON's line. */
  json: number;
  /** Number of quote lines stored in JSON (1 if absent). */
  quoteLines: number;
  /** The callout metadata suffix after `[!quote` (e.g. `|yellow`, `|orange`, or ``). */
  calloutMeta: string;
  linkSum?: string;
  /** Original `source` object from JSON so unknown nested keys survive rewrites. */
  rawSource?: Record<string, unknown>;
  /** Whether the JSON line matches the full plugin highlight schema. */
  validSchema: boolean;
}

/** A line with a highlight's JSON, whether or not the rest of the entry can be read. */
interface DataLine {
  line: number;
  /** Null if it is damaged beyond that. */
  id: string | null;
  /** The JSON itself is damaged. */
  broken: boolean;
  /** The line of its link, wherever in the line that is. */
  link: number | null;
  /** The first line of its callout, if everything from there to the JSON is exactly as the plugin wrote it. */
  written: number | null;
}

interface Note {
  /** With their line endings. */
  raw: string[];
  /** Without. */
  lines: string[];
  fences: Fences;
  headings: Heading[];
  data: DataLine[];
  entries: FoundEntry[];
  problems: string[];
}

/** The id as it is in an address. Half an emoji, as in a damaged id, can't be in one. */
const encodeId = (id: string) => encodeURIComponent(wellFormed(id));
const linkLine = (sha256: string, id: string) =>
  `[Open in book](obsidian://vault-ebook-reader?book=${sha256}&highlight=${encodeId(id)})`;
/** Only the link as the plugin writes it: the book's hash, and the highlight's id as it is in the address. */
const LINK = /\[Open in book\]\(obsidian:\/\/vault-ebook-reader\?book=([0-9a-f]{64})&highlight=([^&()\s]+)\)/;
const LINKS = new RegExp(LINK.source, "g");
const LINK_ONLY = new RegExp(`^${LINK.source}(?: · .+)?$`);

type Reference = (highlight: Highlight) => string | null;

function referencedLink(hash: string, highlight: Highlight, reference?: Reference) {
  const bare = linkLine(hash, highlight.id);
  const label = escapeMarkdown(reference?.(highlight) ?? "");
  if (!label) return { link: bare };
  const link = bare + " · " + label;
  return { link, linkSum: checksum([link]) };
}

/** The line we can replace or remove, independently of any changes to the callout or heading. */
function ownLink(note: Note, entry: FoundEntry, hash: string): number | null {
  if (entry.link === null) return null;
  const bare = linkLine(hash, entry.highlight.id);
  const line = note.lines[entry.link]!;
  const generated = entry.linkSum === undefined
    ? line === bare
    : line.startsWith(bare + " · ") && checksum([line]) === entry.linkSum;
  return generated ? entry.link : null;
}

const ID = /"id"\s*:\s*"([^"]*)/;
/** The line that makes an entry. The owner may have written something behind it, or indented it. */
const DATA = /^( {0,3})%%[ \t]*(\{(?:(?!%%)[^])*\})[ \t]*%%([^]*)$/;
/** The same, but perhaps damaged. */
const DATA_START = /^ {0,3}%%[ \t]*\{/;
const DATA_ANYWHERE = /%%[ \t]*(\{(?:(?!%%)[^])*\})[ \t]*%%/;
const QUOTED = /^ {0,3}>/;
const CALLOUT = /^ {0,3}>[ \t]*\[!quote((?:\|[^\]]*)?)\][+-]?([^]*)$/i;
const HEADING = /^ {0,3}(#{1,6})(?:[ \t]+([^]*?))?(?:[ \t]+#+)?[ \t]*$/;

/** A check (FNV-1a) of lines as they were written, to tell whether they still are. */
function checksum(lines: string[]): string {
  const text = lines.join("\n");
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193);
  return (hash >>> 0).toString(36);
}

/** The JSON line with a checksum of itself as its last key, as `sum` covers only the lines above it. */
function dataLine(data: object): string {
  const json = hiddenJson(data);
  return `%% ${json.slice(0, -1)},"self":"${checksum([json])}"} %%`;
}
const SELF = /^%% (\{[^]*),"self":"(\w+)"\} %%$/;
/** Whether a JSON line is exactly as `dataLine` wrote it. */
const isUntouched = (line: string) => {
  const [, json, self] = SELF.exec(line) ?? [];
  return json !== undefined && checksum([json + "}"]) === self;
};

const isBlank = (line: string) => !line.trim();
/** The line ending of a line, or the first one in a text: LF, CRLF or a lone CR, as in Markdown and Obsidian. */
const endOf = (text: string) => /\r\n|\r|\n/.exec(text)?.[0] ?? "";
const withoutEnd = (raw: string) => raw.slice(0, raw.length - endOf(raw).length);
/** The byte order mark that a text may start with. It isn't part of the first line, and has to stay in front. */
const markOf = (text: string) => (text.startsWith("\ufeff") ? "\ufeff" : "");
/** The lines, with their endings, but without that mark. */
const splitLines = (text: string) => text.slice(markOf(text).length).match(/[^\r\n]*(?:\r\n|\r|\n)|[^\r\n]+$/g) ?? [];

function parseObject(json: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(json);
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

const hasId = (data: Record<string, unknown> | null): data is Record<string, unknown> & { id: string } =>
  typeof data?.["id"] === "string" && data["id"] !== "";

const UTC_ISO = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?Z$/;

/** Parses a strict UTC ISO 8601 timestamp (`YYYY-MM-DDTHH:mm:ss(.sss)?Z`) and rejects invalid calendar dates. */
export function parseUtcIso(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const m = UTC_ISO.exec(value);
  if (!m) return null;
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) return null;
  const d = new Date(ms);
  if (
    d.getUTCFullYear() !== Number(m[1])
    || d.getUTCMonth() + 1 !== Number(m[2])
    || d.getUTCDate() !== Number(m[3])
    || d.getUTCHours() !== Number(m[4])
    || d.getUTCMinutes() !== Number(m[5])
    || d.getUTCSeconds() !== Number(m[6])
  ) return null;
  return ms;
}

/** Full plugin highlight JSON check, used when scanning detached notes and hiding Live Preview data. */
export function isHighlightSchema(data: Record<string, unknown>): boolean {
  if (!hasId(data)) return false;
  const at = data["at"];
  const validAt = at === null || (Array.isArray(at) && at.length === 2 && at.every(p => typeof p === "string" && p !== ""));
  const pos = data["pos"];
  const validPos = pos === null || (typeof pos === "number" && Number.isFinite(pos));
  const source = data["source"];
  const validSource = source === undefined
    || (!!source && typeof source === "object" && !Array.isArray(source)
      && typeof (source as Record<string, unknown>)["from"] === "string"
      && ((source as Record<string, unknown>)["id"] === undefined || typeof (source as Record<string, unknown>)["id"] === "string"));
  return validAt
    && validPos
    && validSource
    && typeof data["before"] === "string"
    && typeof data["after"] === "string"
    && typeof data["created"] === "string";
}

const SHA256_HEX = /^[0-9a-f]{64}$/i;

/** Full reading-place JSON check, shared by places.ts and editor.ts. */
export function isPlaceSchema(data: Record<string, unknown>): boolean {
  const pos = data["pos"];
  const at = data["at"];
  return typeof data["sha256"] === "string" && SHA256_HEX.test(data["sha256"])
    && typeof pos === "number" && Number.isFinite(pos) && pos >= 0 && pos <= 1
    && parseUtcIso(data["time"]) !== null
    && typeof data["title"] === "string"
    && (at === null || (typeof at === "string" && at !== ""));
}

/** Splits a simple single-line YAML scalar value from any trailing unquoted inline `# ...` comment (with preceding whitespace). */
function splitYamlValueAndComment(raw: string): { value: string; comment: string } {
  let i = 0;
  while (i < raw.length && /[ \t]/.test(raw[i]!)) i++;
  let quote: '"' | "'" | null = null;
  if (raw[i] === '"' || raw[i] === "'") {
    quote = raw[i] as '"' | "'";
    i++;
  }
  for (; i < raw.length; i++) {
    const ch = raw[i]!;
    if (quote === '"') {
      if (ch === "\\") { i++; continue; }
      if (ch === '"') quote = null;
      continue;
    }
    if (quote === "'") {
      if (ch === "'") {
        if (raw[i + 1] === "'") { i++; continue; }
        quote = null;
      }
      continue;
    }
    if (ch === "#" && i > 0 && /[ \t]/.test(raw[i - 1]!)) {
      let ws = i;
      while (ws > 0 && /[ \t]/.test(raw[ws - 1]!)) ws--;
      return { value: raw.slice(0, ws), comment: raw.slice(ws) };
    }
  }
  return { value: raw, comment: "" };
}

/** Parses a simple YAML scalar value from a frontmatter property line. */
function parseYamlScalar(raw: string): string {
  const trimmed = splitYamlValueAndComment(raw).value.trim();
  if (!trimmed) return "";
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (typeof parsed === "string") return parsed;
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
    return trimmed.slice(1, -1).replace(/''/g, "'");
  }
  return trimmed;
}

/** Whether anything is written there, `""` included. */
const hasValue = (raw: string) => splitYamlValueAndComment(raw).value.trim() !== "";

const PROPERTY = /^\s*(["']?)book-sha256\1\s*:\s*(["']?)([0-9a-fA-F]{64})\2\s*$/;
const UNQUOTED_READERA_ID = /^ *readera-id[ \t]*:(?:[ \t]|$)/;
const isYamlCommentLine = (line: string) => /^[ \t]*#/.test(line);

/** Parses a YAML mapping key at the exact given leading-space indent, preserving case and quoting status. */
function parseFrontmatterKey(line: string, indent: string): { key: string; quoted: boolean; rest: string } | null {
  if (!line.startsWith(indent)) return null;
  const body = line.slice(indent.length);
  if (!body || /^[ \t#]/.test(body) || /^-(?:[ \t]|$)/.test(body)) return null;

  if (body[0] === '"' || body[0] === "'") {
    const quote = body[0];
    let close = -1;
    for (let k = 1; k < body.length; k++) {
      const ch = body[k]!;
      if (quote === '"' && ch === "\\") { k++; continue; }
      if (quote === "'" && ch === "'" && body[k + 1] === "'") { k++; continue; }
      if (ch === quote) { close = k; break; }
    }
    if (close === -1) return null;
    const after = /^[ \t]*:(.*)$/.exec(body.slice(close + 1));
    if (!after) return null;
    const rest = after[1]!;
    if (rest && !/^[ \t]/.test(rest)) return null;
    const rawKey = body.slice(0, close + 1);
    let key: string;
    if (quote === '"') {
      try {
        const parsed: unknown = JSON.parse(rawKey);
        if (typeof parsed !== "string") return null;
        key = parsed;
      } catch {
        return null;
      }
    } else {
      key = rawKey.slice(1, -1).replace(/''/g, "'");
    }
    return { key, quoted: true, rest };
  }

  if (/^[\[\]{},&*!?|>'"%@`#]/.test(body)) return null;
  let colon = -1;
  for (let k = 0; k < body.length; k++) {
    if (body[k] === ":" && (k + 1 === body.length || body[k + 1] === " " || body[k + 1] === "\t")) {
      colon = k;
      break;
    }
  }
  if (colon <= 0) return null;
  const key = body.slice(0, colon).replace(/[ \t]+$/, "");
  if (!key) return null;
  return { key, quoted: false, rest: body.slice(colon + 1) };
}

const BLOCK_SCALAR_HEADER = /^[|>](?:[1-9][+-]?|[+-][1-9]?)?$/;

/** Whether a top-level YAML key's right-hand side can legitimately have indented lines beneath it. */
function allowsIndentedLines(rest: string): boolean {
  const value = splitYamlValueAndComment(rest).value.trim();
  if (!value) return true;
  if (BLOCK_SCALAR_HEADER.test(value)) return true;
  const withoutTags = value.replace(/^(?:(?:![^\s]*|&[^\s]+)[ \t]*)+/, "");
  if (!withoutTags || BLOCK_SCALAR_HEADER.test(withoutTags)) return true;
  if (withoutTags.startsWith("[") || withoutTags.startsWith("{")) {
    return !(withoutTags.endsWith("]") || withoutTags.endsWith("}"));
  }
  return false;
}

/** Detects a uniform leading-space indent across frontmatter keys; returns null for mixed or tab-indented YAML. */
function frontmatterIndent(lines: string[], fm: { start: number; end: number }): string | null {
  let indent: string | null = null;
  let allowsChildren = false;
  for (let i = fm.start + 1; i < fm.end; i++) {
    const line = lines[i]!;
    if (isBlank(line) || isYamlCommentLine(line)) continue;
    if (line.startsWith("\t")) return null;
    const lead = /^ */.exec(line)![0].length;
    if (indent === null) {
      indent = " ".repeat(lead);
      const parsed = parseFrontmatterKey(line, indent);
      if (!parsed) return null;
      allowsChildren = allowsIndentedLines(parsed.rest);
      continue;
    }
    if (lead < indent.length) return null;
    if (lead > indent.length) {
      if (!allowsChildren) return null;
      continue;
    }
    if (allowsChildren && /^-(?:[ \t]|$)/.test(line.slice(indent.length))) continue;
    const parsed = parseFrontmatterKey(line, indent);
    if (!parsed) return null;
    allowsChildren = allowsIndentedLines(parsed.rest);
  }
  return indent ?? "";
}

/**
 * Checks conservatively whether a YAML property is a plain single-line scalar (no flow/block collections,
 * no unclosed quotes, and no indented/sequence continuation lines relative to `indentLen`).
 */
function inspectSimpleYamlProperty(
  lines: string[],
  start: number,
  fmEnd: number,
  rawValue: string,
  indentLen = 0,
): { simple: true; value: string; comment: string } | { simple: false } {
  let i = 0;
  while (i < rawValue.length && /[ \t]/.test(rawValue[i]!)) i++;
  let value = "";
  let comment = "";

  if (i === rawValue.length) {
    value = "";
    comment = "";
  } else if (rawValue[i] === "#") {
    if (i > 0 && /[ \t]/.test(rawValue[i - 1]!)) {
      value = "";
      comment = rawValue;
    } else {
      return { simple: false };
    }
  } else if (rawValue[i] === '"' || rawValue[i] === "'") {
    const quote = rawValue[i]!;
    let close = -1;
    for (let k = i + 1; k < rawValue.length; k++) {
      const ch = rawValue[k]!;
      if (quote === '"' && ch === "\\") { k++; continue; }
      if (quote === "'" && ch === "'" && rawValue[k + 1] === "'") { k++; continue; }
      if (ch === quote) { close = k; break; }
    }
    if (close === -1) return { simple: false };
    const after = rawValue.slice(close + 1);
    if (after.trim() && !/^[ \t]+#/.test(after)) return { simple: false };
    comment = after.trim() ? after : "";
    value = parseYamlScalar(rawValue.slice(i, close + 1));
  } else {
    let ws = rawValue.length;
    for (let k = i; k < rawValue.length; k++) {
      if (rawValue[k] === "#" && k > 0 && /[ \t]/.test(rawValue[k - 1]!)) {
        ws = k;
        while (ws > i && /[ \t]/.test(rawValue[ws - 1]!)) ws--;
        comment = rawValue.slice(ws);
        break;
      }
    }
    const rawScalar = rawValue.slice(i, ws).trim();
    if (/[\[\]{}|>]/.test(rawScalar) || /^[&*!?@`%]/.test(rawScalar)) return { simple: false };
    value = rawScalar;
  }

  for (let j = start + 1; j < fmEnd; j++) {
    const line = lines[j]!;
    if (isBlank(line) || isYamlCommentLine(line)) continue;
    if (line.startsWith("\t")) return { simple: false };
    const lead = /^ */.exec(line)![0].length;
    if (lead > indentLen) return { simple: false };
    if (lead === indentLen && /^-(?:[ \t]|$)/.test(line.slice(indentLen))) return { simple: false };
    break;
  }

  return { simple: true, value, comment };
}

function bookOfLines(lines: string[], code: boolean[]): string | null {
  const line = lines.find((line, i) => !code[i] && PROPERTY.test(line));
  return line === undefined ? null : PROPERTY.exec(line)![3]!.toLowerCase();
}

function sourceOfFrontmatter(lines: string[], fm: { start: number; end: number } | null): { from: string; id: string } | null {
  if (!fm) return null;
  const indent = frontmatterIndent(lines, fm);
  if (indent === null) return null;
  let found: string | null = null;
  for (let i = fm.start + 1; i < fm.end; i++) {
    const parsed = parseFrontmatterKey(lines[i]!, indent);
    if (!parsed || parsed.key !== "readera-id") continue;
    if (parsed.quoted || found !== null) return null;
    const prop = inspectSimpleYamlProperty(lines, i, fm.end, parsed.rest, indent.length);
    if (!prop.simple || !prop.value) return null;
    found = prop.value;
  }
  return found ? { from: "readera", id: found } : null;
}

function sourceOfLines(lines: string[], code: boolean[]): { from: string; id: string } | null {
  return sourceOfFrontmatter(lines, findFrontmatterLines(lines, code));
}

export interface Fences {
  /** The lines in fenced code, with those that open and close it. Nothing there is read as the plugin's. */
  code: boolean[];
  /** The line that opens a block that is never closed. It runs to the end of the note. */
  open: number | null;
}

/** What opens or closes fenced code, after any mix of spaces, quote marks and list markers. */
const FENCE = /^((?:[ \t]|>|[-+*][ \t]|\d{1,9}[.)][ \t])*)(`{3,}|~{3,})/;
const LIST_ITEM = /^( {0,3}(?:[-+*]|\d{1,9}[.)])[ \t]+)/;

function canCloseFence(open: { prefix: string; maxCloseSpaces: number | null }, closePrefix: string): boolean {
  if (open.maxCloseSpaces !== null) return /^ *$/.test(closePrefix) && closePrefix.length <= open.maxCloseSpaces;
  if (!open.prefix.includes(">")) return !closePrefix.includes(">");
  return true;
}

/**
 * Finds fenced code. This comes before everything else, over the whole note. It is simpler than Markdown on
 * purpose, and can differ from it, so nothing may be deleted or rewritten because of what it finds.
 */
export function findFences(lines: string[]): Fences {
  const code: boolean[] = [];
  let fence: { line: number; marks: string; prefix: string; maxCloseSpaces: number | null } | null = null;
  let listIndent = 0;
  lines.forEach((line, i) => {
    const [start, prefix, marks] = FENCE.exec(line) ?? [];
    code[i] = !!fence || !!marks;
    if (!marks) {
      if (!fence) {
        const item = LIST_ITEM.exec(line);
        if (item) listIndent = item[1]!.length;
        else if (!isBlank(line) && !line.startsWith("\t") && /^ */.exec(line)![0].length < listIndent) listIndent = 0;
      }
      return;
    }
    if (!fence) {
      const maxCloseSpaces = /^ {0,3}$/.test(prefix!)
        ? (listIndent > 0 && prefix!.length >= listIndent ? listIndent + 3 : 3)
        : null;
      fence = { line: i, marks, prefix: prefix!, maxCloseSpaces };
    } else if (marks.startsWith(fence.marks) && isBlank(line.slice(start!.length)) && canCloseFence(fence, prefix!)) {
      fence = null;
      if (/^ *$/.test(prefix!) && prefix!.length < listIndent) listIndent = 0;
    }
  });
  return { code, open: (fence as { line: number } | null)?.line ?? null };
}

/** Marks the lines of the owner's comments of several lines, where a heading isn't one. Never reaches over an entry. */
function findComments(lines: string[], code: boolean[]): boolean[] {
  const hidden: boolean[] = [];
  const toggles = (line: string) => (line.replace(/\\%/g, "").match(/%%/g)?.length ?? 0) % 2 === 1;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (code[i] || QUOTED.test(line) || DATA_START.test(line)) continue;
    const ends = toggles(line) ? toggles : /<!--(?![^]*-->)/.test(line) ? (other: string) => other.includes("-->") : null;
    if (!ends) continue;
    for (let j = i + 1; j < lines.length && !DATA_START.test(lines[j]!); j++) {
      if (code[j] || QUOTED.test(lines[j]!) || !ends(lines[j]!)) continue; // quotes end nothing outside them
      for (; i < j; i++) hidden[i] = true;
      hidden[j] = true;
      break;
    }
  }
  return hidden;
}

function scan(text: string): Note {
  const raw = splitLines(text);
  const lines = raw.map(withoutEnd);
  const fences = findFences(lines);
  const { code, open } = fences;
  const hidden = findComments(lines, code);
  const detached = !bookOfLines(lines, code) && !!sourceOfLines(lines, code);
  const headings: Heading[] = [];
  for (let i = 0; i < lines.length; i++) {
    const [found, marks, title = ""] = (!code[i] && !hidden[i] && HEADING.exec(lines[i]!)) || [];
    if (found !== undefined) headings.push({ line: i, level: marks!.length, text: collapse(unescapeMarkdown(title)) });
  }

  /** The next line above that isn't blank. */
  const lineAbove = (line: number) => {
    do line--; while (line >= 0 && isBlank(lines[line]!));
    return line;
  };

  /** The lines of every link as the plugin writes it, by the id in it. */
  const links = new Map<string, number[]>();
  lines.forEach((line, i) => {
    if (code[i] || QUOTED.test(line)) return;
    for (const [, , id] of line.matchAll(LINKS)) links.set(id!, [...links.get(id!) ?? [], i]);
  });
  /** The link of the entry with this JSON line: the nearest one above with its id, whatever the owner wrote between. */
  const findLink = (json: number, id: string): number | null => links.get(encodeId(id))?.findLast(line => line < json) ?? null;

  /** The callout directly above a link (or JSON line on a detached note), with nothing but blank lines between. */
  const findCallout = (before: number, sum?: unknown, quoteLines = 1, includeBefore = true) => {
    const last = lineAbove(before);
    let top = last + 1;
    while (top > 0 && QUOTED.test(lines[top - 1]!)) top--;
    const checkEnd = includeBefore ? before + 1 : last + 1;
    // A quote of the owner's can stand right above it. What the plugin wrote is known by its checksum.
    let start = top;
    while (start < before && !(!code[start] && (lines[start]!.startsWith("> [!quote|") || lines[start]!.startsWith("> [!quote]")) && checksum(lines.slice(start, checkEnd)) === sum)) start++;
    const written = start < before;
    // Edited: then it is the last one, and what stands above that isn't part of the entry.
    if (!written) start = lines.findLastIndex((line: string, i: number) => i >= top && i <= last && !code[i] && CALLOUT.test(line));
    if (start < top) return null;
    const [, meta, title] = CALLOUT.exec(lines[start]!)!;
    const body = lines.slice(start + 1, last + 1).map(line => line.replace(/^ {0,3}> ?/, ""));
    const extraCount = Math.min(Math.max(0, quoteLines - 1), body.length);
    const quoteParts = [
      collapse(unescapeMarkdown(title!)),
      ...body.slice(0, extraCount).map(line => collapse(unescapeMarkdown(line))),
    ];
    let rest = body.slice(extraCount);
    if (quoteLines > 1 && rest.length >= 2 && rest[0] === "" && rest[1] === "---") {
      rest = rest.slice(2);
    }
    return {
      start,
      end: last + 1,
      written,
      quote: quoteParts.some(Boolean) ? quoteParts.join("\n") : "",
      comment: rest.join("\n"),
      color: meta!.toLowerCase().split("|").map(part => COLORS.find(color => color === part.trim())).find(Boolean) ?? "yellow" as const,
      calloutMeta: meta!,
    };
  };

  const data: DataLine[] = [];
  const entries: FoundEntry[] = [];
  const usedLinks = new Set<number>();
  const problems: [line: number, problem: string][] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (code[i] || !DATA_START.test(line)) continue;
    const json = parseObject(DATA.exec(line)?.[2] ?? "");
    if (!hasId(json)) {
      // Is it ours, or something the owner has hidden in a comment?
      const above = LINK.exec(lines[lineAbove(i)] ?? "")?.[2];
      const id = ID.exec(line)?.[1] ?? above;
      if (id === undefined) continue;
      data.push({ line: i, id, broken: true, link: null, written: null });
      problems.push([i, "the data of this highlight is damaged"]);
      continue;
    }
    const rawLines = json["lines"];
    const quoteLines = typeof rawLines === "number" && Number.isInteger(rawLines) && rawLines > 1 ? rawLines : 1;
    const validSchema = isHighlightSchema(json);
    const link = findLink(i, json.id);
    if (!validSchema && (detached || (link !== null && usedLinks.has(link)))) continue;
    const callout = link !== null
      ? findCallout(link, json["sum"], quoteLines, true)
      : detached ? findCallout(i, json["sum"], quoteLines, false) : null;
    const written = callout?.written && (link !== null ? link === i - 1 : callout.end === i) ? callout.start : null;
    if ((link === null && !detached) || !callout?.quote) {
      data.push({ line: i, id: json.id, broken: false, link, written });
      problems.push([i, link === null && !detached ? "the link that belongs to this highlight is missing"
        : callout ? "the quote of this highlight is empty"
        : link !== null ? "there is no quote directly above the link of this highlight"
        : "there is no quote directly above this highlight"]);
      continue;
    }
    const { start, end, quote, comment, color, calloutMeta } = callout;
    const section = headings.findLast(heading => heading.line < start && heading.level <= 2);
    const title = section?.level === 2 && section.text !== UNPLACED && section.text !== NO_CHAPTER && section.text || null;
    const string = (key: string) => (typeof json[key] === "string" ? json[key] : "");
    const { at, pos, source, chapter, area } = json as Record<string, any>;
    const rawSource = source && typeof source === "object" && !Array.isArray(source) && typeof source.from === "string"
      ? source as Record<string, unknown>
      : undefined;
    const highlight: Highlight = {
      id: json.id,
      quote,
      comment,
      color,
      at: Array.isArray(at) && at.length === 2 && at.every(point => point && typeof point === "string")
        ? { start: at[0], end: at[1], ...typeof json["publisherPages"] === "string" && { publisherPages: json["publisherPages"] } } : null,
      pos: typeof pos === "number" && Number.isFinite(pos) ? pos : null,
      before: string("before"),
      after: string("after"),
      chapter: typeof chapter === "string" || chapter === null ? chapter : title,
      created: string("created"),
      ...rawSource
        ? { source: { from: rawSource["from"] as string, ...typeof rawSource["id"] === "string" ? { id: rawSource["id"] } : {} } } : {},
      ...area === true ? { area: true as const } : {},
    };
    const extra = Object.fromEntries(Object.entries(json).filter(([key]) => !KNOWN.includes(key)));
    data.push({ line: i, id: json.id, broken: false, link, written });
    if (link !== null) usedLinks.add(link);
    entries.push({
      highlight, extra, start, end, link, json: i, quoteLines, calloutMeta, validSchema,
      ...typeof json["linkSum"] === "string" && { linkSum: json["linkSum"] },
      ...rawSource && { rawSource },
    });
  }

  // Entries that lost their JSON line, or that ended up where they aren't read.
  const seen = new Set(data.map(({ id }) => id));
  const inEntry: boolean[] = [];
  for (const { start, link, json } of entries) for (let i = start; i < (link ?? json); i++) inEntry[i] = true;
  for (let i = 0; i < lines.length; i++) {
    if (inEntry[i]) continue; // a comment may contain anything
    const linked = !code[i] ? LINK_ONLY.exec(lines[i]!)?.[2] : undefined;
    if (linked !== undefined && !seen.has(linked) && findCallout(i)) {
      problems.push([i, "the data of this highlight is missing"]);
      seen.add(linked);
    }
    const json = (code[i] || !DATA_START.test(lines[i]!)) && parseObject(DATA_ANYWHERE.exec(lines[i]!)?.[1] ?? "");
    // Whoever starts a code block without closing it hides everything below by accident.
    if (open !== null && i >= open) {
      if (json ? hasId(json) : DATA_START.test(lines[i]!) && ID.test(lines[i]!)) problems.push([i, "this highlight is in a code block that is never closed"]);
    } else if (json && hasId(json) && "at" in json && !seen.has(json.id)) {
      problems.push([i, "the data of this highlight isn't on a line of its own, outside code, quotes and lists"]);
      seen.add(json.id);
    }
  }
  problems.sort(([a], [b]) => a - b);
  return { raw, lines, fences, headings, data, entries, problems: problems.map(([line, problem]) => `line ${line + 1}: ${problem}`) };
}

export function parseNote(text: string): ParsedNote {
  const { entries, problems } = scan(text);
  return { entries: entries.map(({ highlight, extra }) => ({ highlight, extra })), problems };
}

// ---- The note itself

/**
 * The hash of the book that a note is about: the first line outside code blocks that is exactly this property,
 * wherever in the note it is.
 */
export function bookOf(text: string): string | null {
  if (!text.includes("book-sha256")) return null;
  const lines = splitLines(text).map(withoutEnd);
  const { code } = findFences(lines);
  return bookOfLines(lines, code);
}

/**
 * The import source of a detached book note: the first `readera-id` line outside code blocks.
 */
export function sourceOf(text: string): { from: string; id: string } | null {
  if (!text.includes("readera-id")) return null;
  const lines = splitLines(text).map(withoutEnd);
  const { code } = findFences(lines);
  return sourceOfLines(lines, code);
}

/** A line that can be among properties. */
const PROPERTY_LINE = /^(?:$|[\s#{}\]-]|[^%>[`~@|:][^:]*:(?:\s|$))/;
const isRule = (line: string) => /^---[ \t]*$/.test(line);

/** The first line below the properties, 0 if the note doesn't start with any, or null if they don't look intact. */
function belowProperties({ lines, fences, entries }: Note): number | null {
  if (!isRule(lines[0] ?? "")) return 0;
  const end = lines.findIndex((line, i) => i > 0 && isRule(line));
  const isIntact = end !== -1 && lines.slice(1, end).every((line, i) => !fences.code[i + 1] && PROPERTY_LINE.test(line))
    && !entries.some(({ start }) => start < end);
  return isIntact ? end + 1 : null;
}

/** Finds the note's intact YAML frontmatter block, whether at line 0 or below owner intro text. */
function findFrontmatterLines(
  lines: string[],
  code: boolean[],
  entries?: readonly { start: number }[],
): { start: number; end: number } | null {
  if (isRule(lines[0] ?? "")) {
    const end = lines.findIndex((line, i) => i > 0 && isRule(line));
    const isIntact = end !== -1 && lines.slice(1, end).every((line, i) => !code[i + 1] && PROPERTY_LINE.test(line))
      && (!entries || !entries.some(({ start }) => start < end));
    if (isIntact) return { start: 0, end };
  }

  const anchor = lines.findIndex((line, i) => !code[i] && (PROPERTY.test(line) || UNQUOTED_READERA_ID.test(line)));
  if (anchor === -1) return null;
  let start = -1;
  for (let i = anchor - 1; i >= 0; i--) {
    if (!code[i] && isRule(lines[i]!)) { start = i; break; }
  }
  let end = -1;
  for (let i = anchor + 1; i < lines.length; i++) {
    if (!code[i] && isRule(lines[i]!)) { end = i; break; }
  }
  if (start === -1 || end === -1) return null;
  const isIntact = lines.slice(start + 1, end).every((line, i) => !code[start + 1 + i] && PROPERTY_LINE.test(line))
    && (!entries || !entries.some(entry => entry.start >= start && entry.start < end));
  return isIntact ? { start, end } : null;
}

/** Finds the note's intact YAML frontmatter block, whether at line 0 or below owner intro text. */
function findFrontmatter(note: Note): { start: number; end: number } | null {
  return findFrontmatterLines(note.lines, note.fences.code, note.entries);
}

export function newNote({ path, sha256, title, author }: BookRef): string {
  const cleanTitle = collapse(wellFormed(title));
  const cleanAuthor = collapse(wellFormed(author));
  return [
    "---",
    `book: ${JSON.stringify(`[[${path}]]`)}`,
    `book-sha256: ${sha256}`,
    ...cleanTitle ? [`title: ${JSON.stringify(cleanTitle)}`] : [],
    ...cleanAuthor ? [`author: ${JSON.stringify(cleanAuthor)}`] : [],
    "---",
    "",
  ].join("\n");
}

export function newDetachedNote({ title, author }: BookInfo, source: { from: string; id: string }): string {
  const cleanTitle = collapse(wellFormed(title));
  const cleanAuthor = collapse(wellFormed(author));
  return [
    "---",
    ...cleanTitle ? [`title: ${JSON.stringify(cleanTitle)}`] : [],
    ...cleanAuthor ? [`author: ${JSON.stringify(cleanAuthor)}`] : [],
    ...source.from === "readera" ? [`readera-id: ${JSON.stringify(wellFormed(source.id))}`] : [],
    "---",
    "",
  ].join("\n");
}

const PROGRESS = "readera-progress";
const PROGRESS_VALUE = /^(\d{1,3}(?:\.\d+)?) ?%(?:, (\S+))?$/;

/** As the owner reads it: `43.21 %, 2024-05-03T10:20:30Z`. */
const progressValue = ({ pos, time }: ImportedProgress) =>
  `${Math.round(Math.max(0, Math.min(1, pos)) * 10000) / 100} %${parseUtcIso(time) === null ? "" : `, ${time}`}`;

function parseProgress(value: string): ImportedProgress | null {
  const [, percent, time] = PROGRESS_VALUE.exec(value) ?? [];
  if (percent === undefined || Number(percent) > 100 || (time !== undefined && parseUtcIso(time) === null)) return null;
  return { pos: Number(percent) / 100, time: time ?? null };
}

/** Reads a complete `BookNote` (metadata, shelves, highlights, problems) from its path and text. */
export function parseBookNote(path: string, text: string): BookNote {
  const note = scan(text);
  const sha256 = bookOfLines(note.lines, note.fences.code);
  const fm = findFrontmatter(note);
  const source = sourceOfFrontmatter(note.lines, fm);
  let bookPath: string | null = null;
  let title = "";
  let author = "";
  let shelf: Shelf | null = null;
  let favorite = false;
  let progress: ImportedProgress | null = null;
  const own: NonNullable<BookNote["own"]> = [];

  if (fm) {
    const indent = frontmatterIndent(note.lines, fm);
    if (indent === null) own.push("status", "favorite"); // for all we can tell
    else {
      for (let i = fm.start + 1; i < fm.end; i++) {
        const parsed = parseFrontmatterKey(note.lines[i]!, indent);
        if (!parsed) continue;
        const { key, rest } = parsed;
        if (parsed.quoted) {
          if (key === "status" || key === "favorite") own.push(key);
          continue;
        }
        const value = parseYamlScalar(rest);
        if (key === "book" && !bookPath && value) {
          const wiki = /^\[\[([^\]|]+)(?:\|[^\]]*)?\]\]$/.exec(value);
          bookPath = wiki ? wiki[1]! : value;
        } else if (key === "title" && !title) {
          title = value;
        } else if (key === "author" && !author) {
          author = value;
        } else if (key === "status" && shelf === null) {
          const prop = inspectSimpleYamlProperty(note.lines, i, fm.end, rest, indent.length);
          if (prop.simple && (prop.value === "to-read" || prop.value === "have-read")) shelf = prop.value;
          else if (!prop.simple || hasValue(rest)) own.push("status");
        } else if (key === "favorite") {
          const prop = inspectSimpleYamlProperty(note.lines, i, fm.end, rest, indent.length);
          if (prop.simple) favorite = prop.value.toLowerCase() === "true";
          if (!favorite && (!prop.simple || hasValue(rest))) own.push("favorite");
        } else if (key === PROGRESS && !progress) {
          const prop = inspectSimpleYamlProperty(note.lines, i, fm.end, rest, indent.length);
          if (prop.simple) progress = parseProgress(prop.value);
        }
      }
    }
  }

  const byId = new Map<string, Highlight>();
  for (const { highlight } of note.entries) {
    if (!byId.has(highlight.id)) byId.set(highlight.id, highlight);
  }

  return {
    path,
    sha256,
    bookPath,
    title,
    author,
    shelf,
    favorite,
    highlights: [...byId.values()],
    problems: note.problems,
    ...source ? { source } : {},
    ...progress ? { progress } : {},
    ...own.length ? { own } : {},
  };
}

/** A name for the note, without extension, that Windows, Android and iOS all accept and that links can contain. */
export function noteName({ title, path }: BookRef): string {
  const safe = (text: string) => {
    let name = "";
    const cleaned = collapse(wellFormed(text).normalize("NFC")
      .replace(/[\u0000-\u001f\u007f-\u009f\\/:*?"<>|#^[\]]/g, " ")
      .replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, "")).replace(/^[. ]+/, "");
    // File systems allow 255 bytes. Leaves room for a number, and for the suffixes of sync tools.
    for (const character of cleaned) {
      if (new TextEncoder().encode(name + character).length > 150) break;
      name += character;
    }
    name = name.replace(/[. ]+$/, "");
    return /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(name) ? "_" + name : name;
  };
  return safe(title) || safe(path.replace(/^.*\//, "").replace(/\.[^.]*$/, "")) || "Book";
}

// ---- Adding and updating

function entryLines(
  sha256: string | null,
  highlight: Highlight,
  extra: Record<string, unknown>,
  more: object,
  reference?: Reference,
  calloutMeta?: string,
  rawSource?: Record<string, unknown>,
  between: readonly string[] = [""],
): string[] {
  const { id, quote, comment, color, at, pos, before, after, created, source, area } = highlight;
  const quoteLines = splitQuote(quote);
  const first = quoteLines[0] ?? "";
  const extraQuote = quoteLines.slice(1);
  const commentLines = comment ? wellFormed(comment).split(/\r\n|\r|\n/).map(line => (line ? `> ${line}` : ">")) : [];
  const meta = calloutMeta ?? `|${color}`;
  const firstLine = first ? `> [!quote${meta}] ${escapeTitle(first)}` : `> [!quote${meta}]`;
  const callout = [
    firstLine,
    ...extraQuote.map(line => (line ? `> ${escapeTitle(line)}` : ">")),
    ...commentLines.length ? [...extraQuote.length ? [">", "> ---"] : [], ...commentLines] : [],
  ];
  const target = sha256 !== null ? referencedLink(sha256, highlight, reference) : null;
  const written = target ? [...callout, ...between, target.link] : callout;
  const data = {
    id,
    at: at && [at.start, at.end],
    publisherPages: at?.publisherPages,
    linkSum: target?.linkSum,
    pos,
    before,
    after,
    created,
    source: source ? (rawSource ? { ...rawSource, ...source } : source) : undefined,
    ...extraQuote.length ? { lines: quoteLines.length } : {},
    ...area ? { area: true } : {},
    ...more,
    sum: checksum(written),
    ...Object.fromEntries(Object.entries(extra).filter(([key]) => !KNOWN.includes(key))),
  };
  return [...written, dataLine(data)];
}

/** Whether a highlight of this chapter reads right in this section. */
const fits = (section: { level: number; text: string } | undefined, title: string) =>
  (section?.level === 2 ? section.text === title : title === NO_CHAPTER);

/** What the owner sees of the entries, to check that a change left the others alone. */
const contents = (entries: Entry[]) => entries
  .map(({ highlight: { id, quote, comment, color } }) => JSON.stringify([id, quote, comment, color])).sort().join("\n");

/**
 * Adds a batch of highlights in one pass, keeping each after the last entry with a position not above its own,
 * under its chapter's heading. Destinations are computed sequentially in ascending `pos` order against the evolving note.
 * `sha256` may be null for a detached imported note (no `[Open in book]` link).
 * Throws rather than return a note in which any highlight, or an existing one, can't be read.
 */
export function insertHighlights(
  text: string,
  sha256: string | null,
  highlights: readonly Highlight[],
  extras: readonly Record<string, unknown>[] = [],
  reference?: Reference,
): string {
  if (!highlights.length) return text;
  const note = scan(text);
  const { raw, lines, fences, headings, entries } = note;
  const sections = headings.filter(heading => heading.level <= 2);
  const sectionOf = (line: number) => sections.findLast(heading => heading.line < line);

  type VPos = readonly [line: number, seq: number];
  const cmpPos = (a: VPos, b: VPos) => (a[0] !== b[0] ? a[0] - b[0] : a[1] - b[1]);
  const afterPos = (p: VPos): VPos => [p[0], p[1] + 1];
  const insertSorted = <T>(list: T[], item: T, posOf: (value: T) => VPos) => {
    const pos = posOf(item);
    let idx = list.length;
    while (idx > 0 && cmpPos(posOf(list[idx - 1]!), pos) > 0) idx--;
    list.splice(idx, 0, item);
  };

  interface Placed {
    index: number;
    highlight: Highlight;
    extra: Record<string, unknown>;
    chapter: string | null;
    title: string;
    line: number;
    to: number;
  }

  const rankOf = (h: Highlight) => (!h.at ? 2 : h.pos !== null ? 0 : 1);
  const ordered = highlights.map((highlight, index) => {
    const chapter = highlight.chapter === null ? null : collapse(wellFormed(highlight.chapter)) || null;
    const title = highlight.at ? chapter ?? NO_CHAPTER : UNPLACED;
    return { index, highlight, extra: extras[index] ?? {}, chapter, title };
  });
  ordered.sort((a, b) => {
    const ra = rankOf(a.highlight);
    const rb = rankOf(b.highlight);
    if (ra !== rb) return ra - rb;
    if (ra === 0 && a.highlight.pos !== b.highlight.pos) return a.highlight.pos! - b.highlight.pos!;
    return a.index - b.index;
  });

  /** The end of the note, but above a code block that is never closed. */
  let bottom = fences.open ?? raw.length;
  if (fences.open !== null && QUOTED.test(lines[bottom]!)) { // not in the middle of the quote
    while (bottom > 0 && !fences.code[bottom - 1] && QUOTED.test(lines[bottom - 1]!)) bottom--;
  }
  const below = belowProperties(note);

  const vEntries: { start: VPos; json: VPos; at: boolean; pos: number | null }[] =
    entries.map(entry => ({ start: [entry.start, 0], json: [entry.json, 0], at: !!entry.highlight.at, pos: entry.highlight.pos }));
  const vHeadings: { pos: VPos; level: number; text: string }[] =
    headings.map(heading => ({ pos: [heading.line, 0], level: heading.level, text: heading.text }));
  const lineOfHeading = (pos: VPos) => (pos[1] === 0 ? pos[0] : pos[0] + 1);
  let seq = 0;

  const groups = new Map<number, Placed[]>();
  for (const item of ordered) {
    const { highlight, title } = item;
    const vSections = vHeadings.filter(heading => heading.level <= 2);
    const alike = vEntries.filter(entry => entry.at === !!highlight.at);
    const last = highlight.at && highlight.pos !== null
      ? alike.findLast(entry => entry.pos !== null && entry.pos <= highlight.pos!) : alike.at(-1);
    const next = last || highlight.at
      ? vEntries.find(entry => cmpPos(entry.start, last ? last.json : [-2, 0]) > 0) : undefined;
    const fromPos: VPos | null = last ? afterPos(last.json) : (below === null ? null : [below, 0]);

    let line: number;
    let toLine: number;
    if (fromPos === null) {
      line = bottom;
      toLine = raw.length;
    } else {
      let toPos: VPos;
      if (!next) {
        toLine = raw.length;
        toPos = [raw.length, 0];
      } else if (next.start[1] === 0) {
        toLine = next.start[0];
        // A quote right above the next one stays there: an entry between two quotes couldn't be taken out again without a trace.
        while (
          toLine > fromPos[0]
          && (toLine - 1 > fromPos[0] || fromPos[1] === 0)
          && !fences.code[toLine - 1]
          && QUOTED.test(lines[toLine - 1]!)
        ) toLine--;
        toPos = [toLine, 0];
      } else {
        toLine = next.start[0] + 1;
        toPos = next.start;
      }

      /** The end of what stands between two entries: text below a highlight is most likely about it. */
      const endLine = (startPos: VPos) => {
        const heading = vHeadings.find(h => cmpPos(h.pos, startPos) >= 0 && cmpPos(h.pos, toPos) < 0);
        return heading ? lineOfHeading(heading.pos) : Math.min(toLine, bottom);
      };

      const secBefore = vSections.findLast(heading => cmpPos(heading.pos, fromPos) < 0);
      if (last && fits(secBefore, title)) {
        line = endLine(fromPos);
      } else {
        const between = vSections.filter(heading => cmpPos(heading.pos, fromPos) >= 0 && cmpPos(heading.pos, toPos) < 0);
        // Unplaced ones go to the end, so not under a heading that was moved above placed ones.
        const isAtEnd = (pos: VPos) => !vEntries.some(entry => entry.at && cmpPos(entry.start, pos) > 0);
        const own = between.findLast(section => section.level === 2 && section.text === title && (!!highlight.at || isAtEnd(section.pos)));
        if (own) {
          line = endLine(afterPos(own.pos));
        } else if (!next) {
          const unplaced = highlight.at ? between.find(section => section.text === UNPLACED) : undefined;
          line = unplaced ? lineOfHeading(unplaced.pos) : bottom;
        } else if (last) {
          line = between[0] ? lineOfHeading(between[0].pos) : endLine(fromPos);
        } else {
          const section = between.at(-1);
          line = section?.level === 2 ? lineOfHeading(section.pos) : toLine;
        }
      }
    }

    const placed: Placed = { ...item, line, to: toLine };
    const list = groups.get(line);
    if (list) list.push(placed);
    else groups.set(line, [placed]);

    const probe: VPos = [line - 1, seq + 1];
    const secAt = vSections.findLast(heading => cmpPos(heading.pos, probe) < 0);
    if (!fits(secAt, title)) {
      insertSorted(vHeadings, { pos: [line - 1, ++seq], level: 2, text: title }, h => h.pos);
    }
    const entryPos: VPos = [line - 1, ++seq];
    insertSorted(vEntries, { start: entryPos, json: entryPos, at: !!highlight.at, pos: highlight.pos }, e => e.start);
  }

  const orderedLines = [...groups.keys()].sort((a, b) => a - b);
  const parts: string[] = [];
  let cursor = 0;

  for (const line of orderedLines) {
    const group = groups.get(line)!;
    if (line > cursor) parts.push(raw.slice(cursor, line).join(""));

    const origSection = sectionOf(line);
    let currentSection = origSection;
    let changedSection = false;
    const emitted: string[] = [];

    for (const item of group) {
      if (emitted.length) emitted.push("");
      const addHeading = !fits(currentSection, item.title);
      if (addHeading) {
        emitted.push(`## ${escapeMarkdown(item.title)}`, "");
        currentSection = { line, level: 2, text: item.title };
        changedSection = true;
      }
      const heading = addHeading || currentSection?.level === 2 ? item.title : null;
      const more = (heading === UNPLACED || heading === NO_CHAPTER ? null : heading) !== item.chapter
        ? { chapter: item.chapter } : {};
      emitted.push(...entryLines(sha256, item.highlight, item.extra, more, reference));
    }

    const minTo = group.reduce((min, item) => Math.min(min, item.to), raw.length);
    const origTitle = origSection?.level === 2 ? origSection.text : NO_CHAPTER;
    if (changedSection && minTo < raw.length && sectionOf(minTo) === origSection && !fits(currentSection, origTitle)) {
      emitted.push("", `## ${escapeMarkdown(origTitle)}`);
    }

    // One empty line goes in along with the inserted block: before it, or after it if there is one before it already,
    // or no line at all. Removing takes one out again.
    const above = raw[line - 1];
    const end = endOf(above ?? "") || endOf(text) || "\n";
    const entry = emitted.join(end);
    let piece: string;
    if (above === undefined || above === end) piece = entry + end + end;
    else if (endOf(above)) piece = end + entry + end;
    else piece = end + end + entry;
    parts.push(piece);
    cursor = line;
  }

  if (cursor < raw.length) parts.push(raw.slice(cursor).join(""));
  const result = markOf(text) + parts.join("");

  const after = scan(result).entries;
  if (after.length !== entries.length + highlights.length) {
    throw new Error("the book's note has a form that nothing can be added to safely");
  }
  const keyOf = ({ highlight: { id, quote, comment, color } }: Entry) => JSON.stringify([id, quote, comment, color]);
  const afterCounts = new Map<string, number>();
  const afterIds = new Map<string, string>();
  for (const entry of after) {
    const key = keyOf(entry);
    afterCounts.set(key, (afterCounts.get(key) ?? 0) + 1);
    afterIds.set(key, entry.highlight.id);
  }
  for (const entry of entries) {
    const key = keyOf(entry);
    const count = afterCounts.get(key) ?? 0;
    if (count === 0) throw new Error("the book's note has a form that nothing can be added to safely");
    if (count === 1) afterCounts.delete(key);
    else afterCounts.set(key, count - 1);
  }
  const remainingIds = new Map<string, number>();
  for (const [key, count] of afterCounts) {
    const id = afterIds.get(key)!;
    remainingIds.set(id, (remainingIds.get(id) ?? 0) + count);
  }
  const expectedIds = new Map<string, number>();
  for (const { id } of highlights) expectedIds.set(id, (expectedIds.get(id) ?? 0) + 1);
  if (remainingIds.size !== expectedIds.size) {
    throw new Error("the book's note has a form that nothing can be added to safely");
  }
  for (const [id, count] of expectedIds) {
    if (remainingIds.get(id) !== count) {
      throw new Error("the book's note has a form that nothing can be added to safely");
    }
  }
  return result;
}

/**
 * Adds a highlight after the last one with a position not above its own, under its chapter's heading.
 * `sha256` may be null for a detached imported note (no `[Open in book]` link).
 * Throws rather than return a note in which it, or another one, can't be read.
 */
export function insertHighlight(text: string, sha256: string | null, highlight: Highlight, extra: Record<string, unknown> = {}): string {
  return insertHighlights(text, sha256, [highlight], [extra]);
}

// ---- Removing

/** Whether two lines can stand together without an empty line, and still mean what they meant apart. */
function canMeet(above = "", below = ""): boolean {
  if (above.endsWith("\r") && below.startsWith("\n")) return false; // these would become one line ending
  return isBlank(above) || isBlank(below) || FENCE.test(below) || DATA_START.test(above) || HEADING.test(withoutEnd(above)) || isRule(withoutEnd(above))
    || HEADING.test(withoutEnd(below)) || (QUOTED.test(below) && !QUOTED.test(above));
}

/**
 * Takes out an untouched entry with the empty line that adding wrote: the one before it, or after it at the start
 * of the note. What was apart stays apart.
 */
function cutUntouched(raw: string[], from: number, to: number): string[] {
  const before = raw.slice(0, from);
  const after = raw.slice(to);
  const isEmpty = (line = "") => line !== "" && line === endOf(line);
  if (!before.length) {
    if (isEmpty(after[0])) after.shift();
  } else if (!after.length && !endOf(raw[to - 1]!)) {
    if (isEmpty(before.at(-1))) { // the note had no line ending at its end, so adding ended its last line like the empty one
      const end = before.pop()!;
      const last = before.pop() ?? "";
      before.push(endOf(last) === end ? withoutEnd(last) : last);
    }
  } else if (isEmpty(before.at(-1))) {
    if (canMeet(before.at(-2), after[0])) before.pop();
  } else if (!canMeet(before.at(-1), after[0])) before.push(endOf(raw[to - 1]!));
  return [...before, ...after];
}

/** Whether two highlights read the same in every field, whatever the order of their keys. */
function readSame(a: Highlight, b: Highlight): boolean {
  const sorted = (value: unknown): unknown => (value && typeof value === "object"
    ? Object.entries(value).filter(([, part]) => part !== undefined).sort(([a], [b]) => (a < b ? -1 : 1)).map(([key, part]) => [key, sorted(part)]) : value);
  return JSON.stringify(sorted(a)) === JSON.stringify(sorted(b));
}

/** Strips an entry's own lines from a copy of `raw` to check whether its id occurs anywhere else. */
function stripOwnEntry(mark: string, { raw, lines }: Note, { start: callout, end, json }: FoundEntry, own: number | null): string {
  const [, indent = "", , behind = ""] = DATA.exec(lines[json]!)!;
  const rest = indent + behind;
  const result = [...raw];
  result[json] = rest && rest + raw[json]!.slice(lines[json]!.length);
  result.fill("", callout, end);
  if (own !== null) result[own] = "";
  return mark + result.join("");
}

/**
 * Removes an entry: its callout, also if it was edited, its JSON, and its link if that is still what the plugin wrote.
 * Only an entry that nobody touched, its JSON included, takes an empty line along. From any other, nothing goes but its own lines.
 */
function removeEntry(mark: string, { raw, lines, entries }: Note, { start: callout, end, json }: FoundEntry, { written }: DataLine, own: number | null): string {
  const [, indent = "", , behind = ""] = DATA.exec(lines[json]!)!;
  const rest = indent + behind; // the owner's, byte for byte, even if it is only a space
  const start = own !== null ? written : null;
  // What is below a fence may be an example of the owner's. Only a note without any fence above rules that out for certain.
  if (lines.slice(0, start ?? json).some(line => /```|~~~/.test(line))) {
    throw new Error("the note has a code block above this highlight. Delete the highlight in the note by hand");
  }
  let result = [...raw];
  if (start !== null && isUntouched(lines[json]!)) result = cutUntouched(raw, start, json + 1);
  else {
    result[json] = rest && rest + raw[json]!.slice(lines[json]!.length);
    result.fill("", callout, end);
    if (start !== null) result.fill("", start, json);
    else if (own !== null) result[own] = "";
  }

  const left = mark + result.join("");
  if (contents(scan(left).entries) !== contents(entries.filter(entry => entry.json !== json))) {
    throw new Error("its entry can't be told apart from the rest of the note, so remove it there by hand");
  }
  return left;
}

/**
 * Removes a highlight, and gives back the text as it is if its id is nowhere in it. Never removes a heading.
 * Null if the id is still there without the entry: in a copy, in whatever state, or in a link.
 * Throws if the entry doesn't read as it was `shown`: the owner chose to delete that, and not what it says now.
 */
export function removeHighlight(text: string, sha256: string, shown: Highlight): string | null {
  const { id } = shown;
  if (!text.includes(id)) return text;
  const note = scan(text);
  const entry = note.entries.find(({ highlight }) => highlight.id === id);
  if (!entry) throw new Error("its entry in the note is damaged, so remove it there by hand");
  const left = removeEntry(markOf(text), note, entry, note.data.find(({ line }) => line === entry.json)!, ownLink(note, entry, sha256));
  if (left.includes(id)) return null;
  if (!readSame(entry.highlight, shown)) throw new Error("it has changed in the note meanwhile. Look at it again first");
  return left;
}

/**
 * Updates a highlight in place: rewrites its callout (first to last line, even if hand-edited), link and JSON,
 * keeping unknown JSON keys and all surrounding text byte for byte. Never moves the entry even if `pos` changed.
 * Returns null if the id occurs anywhere else in the note (including an edited link).
 * Throws if the entry is damaged or doesn't read as `shown`.
 */
export function updateHighlight(text: string, sha256: string, shown: Highlight, change: HighlightChange, reference?: Reference): string | null {
  const { id } = shown;
  if (!text.includes(id)) return text;
  const note = scan(text);
  const entry = note.entries.find(({ highlight }) => highlight.id === id);
  if (!entry) throw new Error("its entry in the note is damaged, so change it there by hand");
  const dataInfo = note.data.find(({ line }) => line === entry.json)!;
  const own = ownLink(note, entry, sha256);
  const start = own !== null ? dataInfo.written : null;
  if (note.lines.slice(0, start ?? entry.json).some(line => /```|~~~/.test(line))) {
    throw new Error("the note has a code block above this highlight. Change the highlight in the note by hand");
  }
  const stripped = stripOwnEntry(markOf(text), note, entry, own);
  if (own === null || stripped.includes(id)) return null;
  if (!readSame(entry.highlight, shown)) throw new Error("it has changed in the note meanwhile. Look at it again first");
  if (entry.link === null) throw new Error("its entry in the note is damaged, so change it there by hand");

  const updated: Highlight = { ...entry.highlight };
  if (change.quote !== undefined) updated.quote = change.quote;
  if (change.comment !== undefined) updated.comment = change.comment;
  if (change.color !== undefined) updated.color = change.color;
  if (change.at !== undefined) updated.at = change.at;
  if (change.pos !== undefined) updated.pos = change.pos;
  if (change.before !== undefined) updated.before = change.before;
  if (change.after !== undefined) updated.after = change.after;
  if (change.chapter !== undefined) updated.chapter = change.chapter;

  const section = note.headings.findLast(heading => heading.line < entry.start && heading.level <= 2);
  const heading = section?.level === 2 && section.text !== UNPLACED && section.text !== NO_CHAPTER && section.text || null;
  const chapter = updated.chapter === null ? null : collapse(wellFormed(updated.chapter)) || null;
  const more = heading !== chapter ? { chapter } : {};

  const calloutMeta = change.color === undefined ? entry.calloutMeta : undefined;
  const between = note.lines.slice(entry.end, entry.link);
  const writtenLines = entryLines(sha256, { ...updated, chapter }, entry.extra, more, reference, calloutMeta, entry.rawSource, between);
  const newData = writtenLines.at(-1)!;
  const newLink = writtenLines.at(-2)!;
  const newCallout = writtenLines.slice(0, -(between.length + 2));

  const result = [...note.raw];
  const lineEnding = endOf(note.raw[entry.start]!) || endOf(note.raw[entry.json]!) || endOf(text) || "\n";
  const lastCalloutEnding = endOf(note.raw[entry.end - 1]!) || lineEnding;
  const [, indent = "", , behind = ""] = DATA.exec(note.lines[entry.json]!)!;

  result[entry.json] = indent + newData + behind + note.raw[entry.json]!.slice(note.lines[entry.json]!.length);
  result[entry.link] = newLink + note.raw[entry.link]!.slice(note.lines[entry.link]!.length);
  result.splice(
    entry.start,
    entry.end - entry.start,
    ...newCallout.map((line, i) => line + (i === newCallout.length - 1 ? lastCalloutEnding : lineEnding)),
  );

  const out = markOf(text) + result.join("");
  const after = scan(out).entries;
  const changed = after.findIndex(other => other.highlight.id === id);
  const saved = after[changed]?.highlight;
  const expectedQuote = splitQuote(updated.quote).join("\n");
  const expectedComment = wellFormed(updated.comment).replace(/\r\n|\r/g, "\n");
  if (
    !saved
    || saved.quote !== expectedQuote
    || saved.comment !== expectedComment
    || saved.color !== updated.color
    || contents(after.toSpliced(changed, 1)) !== contents(note.entries.filter(other => other.json !== entry.json))
  ) {
    throw new Error("the highlight couldn't be changed safely");
  }
  return out;
}

/** Writes ReadEra's progress into the properties, or takes it out. Every other line stays byte for byte. */
function setProgressProperty(text: string, progress: ImportedProgress | null): string {
  const note = scan(text);
  const fm = findFrontmatter(note);
  const indent = fm && frontmatterIndent(note.lines, fm);
  if (!fm || indent === null || note.lines.slice(0, fm.start).some(line => /```|~~~/.test(line))) {
    throw new Error("the note's properties are damaged or use custom YAML formatting");
  }
  const end = endOf(note.raw[fm.start]!) || "\n";
  const at: number[] = [];
  for (let i = fm.start + 1; i < fm.end; i++) if (parseFrontmatterKey(note.lines[i]!, indent)?.key === PROGRESS) at.push(i);
  if (at.length > 1) throw new Error(`the note has ${PROGRESS} more than once`);
  const line = progress && `${indent}${PROGRESS}: ${JSON.stringify(progressValue(progress))}`;
  const result = [...note.raw];
  if (at[0] === undefined) {
    if (line) result.splice(fm.end, 0, line + end);
    return markOf(text) + result.join("");
  }
  const { rest, quoted } = parseFrontmatterKey(note.lines[at[0]]!, indent)!;
  const prop = inspectSimpleYamlProperty(note.lines, at[0], fm.end, rest, indent.length);
  // What the owner has made of it is theirs.
  if (quoted || !prop.simple || !parseProgress(prop.value)) return text;
  const comment = prop.comment && (line ? prop.comment : indent + prop.comment.trimStart());
  result.splice(at[0], 1, ...line || comment ? [(line ?? "") + comment + (endOf(note.raw[at[0]]!) || end)] : []);
  return markOf(text) + result.join("");
}

/** Without a date, nothing says that it is newer. */
const isNewer = (a: ImportedProgress, b: ImportedProgress) => (parseUtcIso(a.time) ?? -Infinity) > (parseUtcIso(b.time) ?? -Infinity);

/** The one rule for what an import brings: whatever the owner has written for it, in any of the book's notes, counts as set. */
const isSet = (notes: readonly BookNote[], key: "status" | "favorite") =>
  notes.some(({ shelf, favorite, own }) => (key === "status" ? shelf : favorite) || own?.includes(key));

/** Adds what an import knows of a book and neither this note nor the `others` have. Newer progress replaces older. */
export function fillIn(
  text: string,
  { shelf, favorite, progress }: { shelf?: Shelf | null; favorite?: boolean; progress?: ImportedProgress | null },
  others: readonly BookNote[] = [],
): string {
  const now = parseBookNote("", text);
  const filled = setShelfProperties(text, {
    ...shelf && !isSet([now, ...others], "status") ? { shelf } : {},
    ...favorite && !isSet([now, ...others], "favorite") ? { favorite } : {},
  });
  return progress && (!now.progress || isNewer(progress, now.progress)) ? setProgressProperty(filled, progress) : filled;
}

/** Replaces the progress, or takes it out. Null if it isn't `shown` any more. */
export function replaceProgress(text: string, shown: ImportedProgress, progress: ImportedProgress | null): string | null {
  const now = parseBookNote("", text).progress;
  return now?.pos === shown.pos && now.time === shown.time ? setProgressProperty(text, progress) : null;
}

/** Takes the shelf and favorite out of an imported note where the book's other notes have them set. */
export function yieldShelf(text: string, others: readonly BookNote[]): string {
  const { shelf, favorite } = parseBookNote("", text);
  return setShelfProperties(text, {
    ...shelf && isSet(others, "status") ? { shelf: null } : {},
    ...favorite && isSet(others, "favorite") ? { favorite: false } : {},
  });
}

/**
 * Updates only `status` and `favorite` inside the note's frontmatter, leaving every other line byte for byte.
 * Leaves an unknown owner `status` alone unless `shelf` is explicitly `"to-read"` or `"have-read"`.
 */
export function setShelfProperties(text: string, change: { shelf?: Shelf | null; favorite?: boolean }): string {
  if (change.shelf === undefined && change.favorite === undefined) return text;
  const note = scan(text);
  const fm = findFrontmatter(note);
  if (!fm) throw new Error("the note's properties are damaged, so change the shelf in the note by hand");
  if (note.lines.slice(0, fm.start).some(line => /```|~~~/.test(line))) {
    throw new Error("the note has a code block above its properties. Change the shelf in the note by hand");
  }
  const indent = frontmatterIndent(note.lines, fm);
  if (indent === null) throw new Error("the note's properties use custom YAML formatting; edit it in the note");

  const result = [...note.raw];
  const end = endOf(note.raw[fm.start]!) || endOf(text) || "\n";
  const body: string[] = [];
  let sawStatus = false;
  let sawFavorite = false;

  for (let i = fm.start + 1; i < fm.end; i++) {
    const rawLine = result[i]!;
    const line = note.lines[i]!;
    const lineEnding = endOf(rawLine) || end;
    const parsed = parseFrontmatterKey(line, indent);

    if (parsed?.key === "status" && change.shelf !== undefined) {
      if (sawStatus || parsed.quoted) throw new Error("the note's status property uses custom YAML formatting; edit it in the note");
      sawStatus = true;
      const prop = inspectSimpleYamlProperty(note.lines, i, fm.end, parsed.rest, indent.length);
      if (!prop.simple) throw new Error("the note's status property uses custom YAML formatting; edit it in the note");
      if (change.shelf === "to-read" || change.shelf === "have-read") {
        body.push(`${indent}status: ${change.shelf}${prop.comment}${lineEnding}`);
      } else {
        if (prop.value !== "to-read" && prop.value !== "have-read") body.push(rawLine);
        else if (prop.comment) body.push(`${indent}${prop.comment.trimStart()}${lineEnding}`);
      }
      continue;
    }

    if (parsed?.key === "favorite" && change.favorite !== undefined) {
      if (sawFavorite || parsed.quoted) throw new Error("the note's favorite property uses custom YAML formatting; edit it in the note");
      sawFavorite = true;
      const prop = inspectSimpleYamlProperty(note.lines, i, fm.end, parsed.rest, indent.length);
      if (!prop.simple) throw new Error("the note's favorite property uses custom YAML formatting; edit it in the note");
      if (change.favorite) {
        body.push(`${indent}favorite: true${prop.comment}${lineEnding}`);
      } else {
        if (prop.value.toLowerCase() !== "true" && prop.value.toLowerCase() !== "false") body.push(rawLine);
        else if (prop.comment) body.push(`${indent}${prop.comment.trimStart()}${lineEnding}`);
      }
      continue;
    }

    body.push(rawLine);
  }

  if (!sawStatus && (change.shelf === "to-read" || change.shelf === "have-read")) {
    body.push(`${indent}status: ${change.shelf}${end}`);
  }
  if (!sawFavorite && change.favorite === true) {
    body.push(`${indent}favorite: true${end}`);
  }

  result.splice(fm.start + 1, fm.end - fm.start - 1, ...body);
  return markOf(text) + result.join("");
}

/**
 * Connects a detached note to its book file: adds `book` and `book-sha256` to frontmatter without altering
 * existing properties, inserts `[Open in book]` links for entries, and applies `moved` placements.
 * Comments, hand-edits, unknown JSON keys and surrounding owner text are preserved.
 */
export function attachNote(
  text: string,
  book: BookRef,
  placements: readonly Placement[],
  expectedSource?: { from: string; id: string },
  placedHighlights?: readonly Highlight[],
  reference?: Reference,
): string {
  const note = scan(text);
  const existing = bookOfLines(note.lines, note.fences.code);
  if (existing !== null && existing !== book.sha256) {
    throw new Error("the note has another book already");
  }
  const fm = findFrontmatter(note);
  if (fm) {
    if (note.lines.slice(0, fm.start).some(line => /```|~~~/.test(line))) {
      throw new Error("the note has a code block above its properties. Connect the book in the note by hand");
    }
    if (frontmatterIndent(note.lines, fm) === null) {
      throw new Error("the note's properties use custom YAML formatting; connect the book in the note by hand");
    }
  }
  const actualSource = sourceOfFrontmatter(note.lines, fm);
  if (!actualSource) {
    throw new Error("the note isn't an imported book note any more");
  }
  if (expectedSource && (actualSource.from !== expectedSource.from || actualSource.id !== expectedSource.id)) {
    throw new Error("the note now belongs to another imported book");
  }
  if (!fm) {
    throw new Error("the note's properties are damaged, so connect the book in the note by hand");
  }
  const isOtherBookEntry = (entry: FoundEntry) => {
    if (entry.link === null) return false;
    const encoded = encodeId(entry.highlight.id);
    const match = [...note.lines[entry.link]!.matchAll(LINKS)].find(([, , id]) => id === encoded);
    return !!match && match[1]!.toLowerCase() !== book.sha256.toLowerCase();
  };
  for (const entry of note.entries) {
    if (isOtherBookEntry(entry) || !entry.validSchema) continue;
    const dataInfo = note.data.find(({ line }) => line === entry.json)!;
    const own = ownLink(note, entry, book.sha256);
    const start = (entry.link === null || own !== null) ? dataInfo.written : null;
    if (note.lines.slice(0, start ?? entry.json).some(line => /```|~~~/.test(line))) {
      throw new Error("the note has a code block above a highlight. Connect the book in the note by hand");
    }
  }

  const byId = new Map(placements.map(placement => [placement.id, placement]));
  const expectedQuotes = placedHighlights
    ? new Map(placedHighlights.map(highlight => [highlight.id, splitQuote(highlight.quote).join("\n")]))
    : null;
  const quotesById = new Map<string, Set<string>>();
  for (const entry of note.entries) {
    if (isOtherBookEntry(entry) || !entry.validSchema) continue;
    const quotes = quotesById.get(entry.highlight.id) ?? new Set<string>();
    quotes.add(entry.highlight.quote);
    quotesById.set(entry.highlight.id, quotes);
  }
  const expectedEntries: Highlight[] = note.entries.map(entry => entry.highlight);
  const result = [...note.raw];

  for (let idx = note.entries.length - 1; idx >= 0; idx--) {
    const entry = note.entries[idx]!;
    if (isOtherBookEntry(entry) || !entry.validSchema) continue;
    const placement = byId.get(entry.highlight.id);
    const quoteMatches = expectedQuotes
      ? expectedQuotes.get(entry.highlight.id) === entry.highlight.quote
      : quotesById.get(entry.highlight.id)!.size === 1;
    const applyMoved = placement?.state === "moved" && quoteMatches;
    const at = applyMoved ? placement.at : entry.highlight.at;
    const pos = applyMoved ? placement.pos : entry.highlight.pos;
    const { link: newLink, linkSum } = referencedLink(book.sha256, { ...entry.highlight, at }, reference);
    const replaceLink = entry.link === null || ownLink(note, entry, book.sha256) !== null;
    const section = note.headings.findLast(heading => heading.line < entry.start && heading.level <= 2);
    const heading = section?.level === 2 && section.text !== UNPLACED && section.text !== NO_CHAPTER && section.text || null;
    const more = heading !== entry.highlight.chapter ? { chapter: entry.highlight.chapter } : {};

    const hasBlank = entry.link === null && entry.end < entry.json && isBlank(note.lines[entry.json - 1]!);
    const finalLink = entry.link !== null && !replaceLink ? note.lines[entry.link]! : newLink;
    const sumLines = entry.link !== null
      ? [...note.lines.slice(entry.start, entry.link), finalLink]
      : hasBlank
        ? [...note.lines.slice(entry.start, entry.json), newLink]
        : [...note.lines.slice(entry.start, entry.end), "", newLink];

    const data = {
      id: entry.highlight.id,
      at: at && [at.start, at.end],
      publisherPages: at?.publisherPages,
      linkSum: replaceLink ? linkSum : entry.linkSum,
      pos,
      before: entry.highlight.before,
      after: entry.highlight.after,
      created: entry.highlight.created,
      source: entry.highlight.source
        ? (entry.rawSource ? { ...entry.rawSource, ...entry.highlight.source } : entry.highlight.source)
        : undefined,
      ...entry.quoteLines > 1 ? { lines: entry.quoteLines } : {},
      ...entry.highlight.area ? { area: true } : {},
      ...more,
      sum: checksum(sumLines),
      ...Object.fromEntries(Object.entries(entry.extra).filter(([key]) => !KNOWN.includes(key))),
    };

    const [, indent = "", , behind = ""] = DATA.exec(note.lines[entry.json]!)!;
    result[entry.json] = indent + dataLine(data) + behind + note.raw[entry.json]!.slice(note.lines[entry.json]!.length);

    if (entry.link !== null) {
      if (replaceLink) {
        result[entry.link] = newLink + note.raw[entry.link]!.slice(note.lines[entry.link]!.length);
      }
    } else {
      const entryEnd = endOf(note.raw[entry.json - 1]!) || endOf(note.raw[entry.start]!) || endOf(note.raw[entry.json]!) || endOf(text) || "\n";
      result.splice(entry.json, 0, hasBlank ? newLink + entryEnd : entryEnd + newLink + entryEnd);
    }

    expectedEntries[idx] = { ...entry.highlight, at, pos };
  }

  const withEntries = markOf(text) + result.join("");
  const note2 = scan(withEntries);
  const fm2 = findFrontmatter(note2);
  if (!fm2) throw new Error("the note's properties are damaged, so connect the book in the note by hand");

  const finalRaw = [...note2.raw];
  const end = endOf(note2.raw[fm2.start]!) || endOf(withEntries) || "\n";
  const indent = frontmatterIndent(note2.lines, fm2);
  if (indent === null) {
    throw new Error("the note's properties use custom YAML formatting; connect the book in the note by hand");
  }
  const body: string[] = [];
  let hasBook = false;
  let hasSha = false;

  for (let i = fm2.start + 1; i < fm2.end; i++) {
    const rawLine = finalRaw[i]!;
    const line = note2.lines[i]!;
    const lineEnding = endOf(rawLine) || end;
    const parsed = parseFrontmatterKey(line, indent);

    if (parsed?.key === "book") {
      hasBook = true;
      const prop = !parsed.quoted
        ? inspectSimpleYamlProperty(note2.lines, i, fm2.end, parsed.rest, indent.length)
        : null;
      if (prop?.simple && !prop.value) {
        body.push(`${indent}book: ${JSON.stringify(`[[${book.path}]]`)}${prop.comment}${lineEnding}`);
      } else {
        body.push(rawLine);
      }
      continue;
    }
    if (parsed?.key === "book-sha256") {
      hasSha = true;
      body.push(rawLine);
      continue;
    }
    body.push(rawLine);
  }

  if (!hasBook) body.push(`${indent}book: ${JSON.stringify(`[[${book.path}]]`)}${end}`);
  if (!hasSha) body.push(`${indent}book-sha256: ${book.sha256}${end}`);

  finalRaw.splice(fm2.start + 1, fm2.end - fm2.start - 1, ...body);
  const attached = markOf(withEntries) + finalRaw.join("");
  const after = scan(attached).entries;
  if (
    bookOf(attached) !== book.sha256
    || after.length !== expectedEntries.length
    || after.some((entry, i) => !readSame(entry.highlight, expectedEntries[i]!))
  ) {
    throw new Error("the note couldn't be connected safely");
  }
  return attached;
}
