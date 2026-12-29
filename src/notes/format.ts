// The text of a book's note: reading its highlights, adding one and removing one. Pure functions.
//
// Everything works on whole lines, and only ever adds or takes out lines. Whatever isn't part of the
// entry in question stays as it is, byte for byte. Reading is lenient about what was edited by hand, and
// removing takes out only an entry that still reads as the owner saw it. docs/design.md has the rules.

import type { BookRef, Color, Highlight } from "../contract";

export const UNPLACED = "Not placed in the book";
/** The heading for highlights without a chapter where they would otherwise be under another chapter's. */
export const NO_CHAPTER = "No chapter";
const COLORS: readonly Color[] = ["yellow", "green", "blue", "red", "purple"];
/** The keys of the JSON line that we know. Others are kept. */
const KNOWN = ["id", "at", "pos", "before", "after", "created", "source", "chapter", "sum", "self"];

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

/** The same for the title of a callout, where a list or a quote can start. */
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

// ---- Lines

interface Heading { line: number; level: number; text: string }

interface FoundEntry extends Entry {
  /** The first line of the callout. */
  start: number;
  /** The line below its last one. */
  end: number;
  /** The link's line. */
  link: number;
  /** The JSON's line. */
  json: number;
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
const LINK_ONLY = new RegExp(`^${LINK.source}$`);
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

interface Fences {
  /** The lines in fenced code, with those that open and close it. Nothing there is read as the plugin's. */
  code: boolean[];
  /** The line that opens a block that is never closed. It runs to the end of the note. */
  open: number | null;
}

/** What opens or closes fenced code, after any mix of spaces, quote marks and list markers. */
const FENCE = /^(?:[ \t]|>|[-+*][ \t]|\d{1,9}[.)][ \t])*(`{3,}|~{3,})/;

/**
 * Finds fenced code. This comes before everything else, over the whole note. It is simpler than Markdown on
 * purpose, and can differ from it, so nothing may be deleted because of what it finds: see `removeEntry`.
 */
function findFences(lines: string[]): Fences {
  const code: boolean[] = [];
  let fence: { line: number; marks: string } | null = null;
  lines.forEach((line, i) => {
    const [start, marks] = FENCE.exec(line) ?? [];
    code[i] = !!fence || !!marks;
    if (!marks) return;
    if (!fence) fence = { line: i, marks };
    else if (marks.startsWith(fence.marks) && isBlank(line.slice(start!.length))) fence = null;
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

  /** The callout directly above a link, with nothing but blank lines between. */
  const findCallout = (link: number, sum?: unknown) => {
    const last = lineAbove(link);
    let top = last + 1;
    while (top > 0 && QUOTED.test(lines[top - 1]!)) top--;
    // A quote of the owner's can stand right above it. What the plugin wrote is known by its checksum.
    let start = top;
    while (start < link && !(!code[start] && lines[start]!.startsWith("> [!quote|") && checksum(lines.slice(start, link + 1)) === sum)) start++;
    const written = start < link;
    // Edited: then it is the last one, and what stands above that isn't part of the entry.
    if (!written) start = lines.findLastIndex((line: string, i: number) => i >= top && i <= last && !code[i] && CALLOUT.test(line));
    if (start < top) return null;
    const [, meta, title] = CALLOUT.exec(lines[start]!)!;
    return {
      start,
      end: last + 1,
      written,
      quote: collapse(unescapeMarkdown(title!)),
      comment: lines.slice(start + 1, last + 1).map(line => line.replace(/^ {0,3}> ?/, "")).join("\n"),
      color: meta!.toLowerCase().split("|").map(part => COLORS.find(color => color === part.trim())).find(Boolean) ?? "yellow" as const,
    };
  };

  const data: DataLine[] = [];
  const entries: FoundEntry[] = [];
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
    const link = findLink(i, json.id);
    const callout = link === null ? null : findCallout(link, json["sum"]);
    const written = callout?.written && link === i - 1 ? callout.start : null;
    if (link === null || !callout?.quote) {
      data.push({ line: i, id: json.id, broken: false, link, written });
      problems.push([i, link === null ? "the link that belongs to this highlight is missing"
        : callout ? "the quote of this highlight is empty" : "there is no quote directly above the link of this highlight"]);
      continue;
    }
    const { start, end, quote, comment, color } = callout;
    const section = headings.findLast(heading => heading.line < start && heading.level <= 2);
    const title = section?.level === 2 && section.text !== UNPLACED && section.text !== NO_CHAPTER && section.text || null;
    const string = (key: string) => (typeof json[key] === "string" ? json[key] : "");
    const { at, pos, source, chapter } = json as Record<string, any>;
    const highlight = {
      id: json.id,
      quote,
      comment,
      color,
      at: Array.isArray(at) && at.length === 2 && at.every(point => point && typeof point === "string")
        ? { start: at[0], end: at[1] } : null,
      pos: typeof pos === "number" && Number.isFinite(pos) ? pos : null,
      before: string("before"),
      after: string("after"),
      chapter: typeof chapter === "string" || chapter === null ? chapter : title,
      created: string("created"),
      ...typeof source?.from === "string"
        ? { source: { from: source.from, ...typeof source.id === "string" ? { id: source.id } : {} } } : {},
    };
    const extra = Object.fromEntries(Object.entries(json).filter(([key]) => !KNOWN.includes(key)));
    data.push({ line: i, id: json.id, broken: false, link, written });
    entries.push({ highlight, extra, start, end, link, json: i });
  }

  // Entries that lost their JSON line, or that ended up where they aren't read.
  const seen = new Set(data.map(({ id }) => id));
  const inEntry: boolean[] = [];
  for (const { start, link } of entries) for (let i = start; i < link; i++) inEntry[i] = true;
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

const PROPERTY = /^\s*(["']?)book-sha256\1\s*:\s*(["']?)([0-9a-fA-F]{64})\2\s*$/;

/**
 * The hash of the book that a note is about: the first line outside code blocks that is exactly this property,
 * wherever in the note it is.
 */
export function bookOf(text: string): string | null {
  if (!text.includes("book-sha256")) return null;
  const lines = splitLines(text).map(withoutEnd);
  const { code } = findFences(lines);
  const line = lines.find((line, i) => !code[i] && PROPERTY.test(line));
  return line === undefined ? null : PROPERTY.exec(line)![3]!.toLowerCase();
}

export function newNote({ path, sha256 }: BookRef): string {
  return `---\nbook: ${JSON.stringify(`[[${path}]]`)}\nbook-sha256: ${sha256}\n---\n`;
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

// ---- Adding

// STAND-IN (Storage): a quote is written as one line, `area` isn't kept, and a new note has no title and author
function entryLines(sha256: string, highlight: Highlight, extra: Record<string, unknown>, more: object): string[] {
  const { id, quote, comment, color, at, pos, before, after, created, source } = highlight;
  const written = [
    `> [!quote|${color}] ${escapeTitle(quote)}`,
    ...comment ? wellFormed(comment).split(/\r\n|\r|\n/).map(line => (line ? `> ${line}` : ">")) : [],
    "",
    linkLine(sha256, id),
  ];
  const data = {
    id, at: at && [at.start, at.end], pos, before, after, created, source, ...more, sum: checksum(written),
    ...Object.fromEntries(Object.entries(extra).filter(([key]) => !KNOWN.includes(key))),
  };
  return [...written, dataLine(data)];
}

/** Whether a highlight of this chapter reads right in this section. */
const fits = (section: Heading | undefined, title: string) =>
  (section?.level === 2 ? section.text === title : title === NO_CHAPTER);

/** A line that can be among properties. */
const PROPERTY_LINE = /^(?:$|[\s#{}\]-]|[^%>[`~@|:][^:]*:(?:\s|$))/;

/** The first line below the properties, 0 if the note doesn't start with any, or null if they don't look intact. */
function belowProperties({ lines, fences, entries }: Note): number | null {
  const isEnd = (line: string) => /^---[ \t]*$/.test(line);
  if (!isEnd(lines[0] ?? "")) return 0;
  const end = lines.findIndex((line, i) => i > 0 && isEnd(line));
  const isIntact = end !== -1 && lines.slice(1, end).every((line, i) => !fences.code[i + 1] && PROPERTY_LINE.test(line))
    && !entries.some(({ start }) => start < end);
  return isIntact ? end + 1 : null;
}

/** The line before which a new entry goes, and where the next one is. Neither is inside a code block. */
function findPlace(note: Note, { at, pos }: Highlight, title: string): { line: number; to: number } {
  const { entries, headings, raw, lines, fences } = note;
  const sections = headings.filter(heading => heading.level <= 2);
  /** The end of the note, but above a code block that is never closed. */
  let bottom = fences.open ?? raw.length;
  if (fences.open !== null && QUOTED.test(lines[bottom]!)) { // not in the middle of the quote
    while (bottom > 0 && !fences.code[bottom - 1] && QUOTED.test(lines[bottom - 1]!)) bottom--;
  }
  const alike = entries.filter(({ highlight }) => !highlight.at === !at);
  const last = at && pos !== null
    ? alike.findLast(({ highlight }) => highlight.pos !== null && highlight.pos <= pos) : alike.at(-1);
  const next = last || at ? entries.find(entry => entry.start > (last?.json ?? -1)) : undefined;
  const from = last ? last.json + 1 : belowProperties(note);
  if (from === null) return { line: bottom, to: raw.length };
  let to = next?.start ?? raw.length;
  // A quote right above the next one stays there: an entry between two quotes couldn't be taken out again without a trace.
  while (next && to > from && !fences.code[to - 1] && QUOTED.test(lines[to - 1]!)) to--;
  /** The end of what stands between two entries: text below a highlight is most likely about it. */
  const end = (from: number) => headings.find(({ line }) => line >= from && line < to)?.line ?? Math.min(to, bottom);

  if (last && fits(sections.findLast(heading => heading.line < from), title)) return { line: end(from), to };
  const between = sections.filter(({ line }) => line >= from && line < to);
  // Unplaced ones go to the end, so not under a heading that was moved above placed ones.
  const isAtEnd = (line: number) => !entries.some(entry => entry.highlight.at && entry.start > line);
  const own = between.findLast(section => section.level === 2 && section.text === title && (at || isAtEnd(section.line)));
  if (own) return { line: end(own.line + 1), to };
  if (!next) return { line: (at && between.find(section => section.text === UNPLACED)?.line) || bottom, to };
  if (last) return { line: between[0]?.line ?? end(from), to };
  const section = between.at(-1);
  return { line: section?.level === 2 ? section.line : to, to };
}

/** What the owner sees of the entries, to check that a change left the others alone. */
const contents = (entries: Entry[]) => entries
  .map(({ highlight: { id, quote, comment, color } }) => JSON.stringify([id, quote, comment, color])).sort().join("\n");

/**
 * Adds a highlight after the last one with a position not above its own, under its chapter's heading.
 * Throws rather than return a note in which it, or another one, can't be read.
 */
export function insertHighlight(text: string, sha256: string, highlight: Highlight, extra: Record<string, unknown> = {}): string {
  const note = scan(text);
  const { raw, headings, entries } = note;
  const chapter = highlight.chapter === null ? null : collapse(wellFormed(highlight.chapter)) || null;
  const title = highlight.at ? chapter ?? NO_CHAPTER : UNPLACED;
  const { line, to } = findPlace(note, highlight, title);

  const sectionOf = (line: number) => headings.findLast(heading => heading.level <= 2 && heading.line < line);
  const section = sectionOf(line);
  const addHeading = !fits(section, title);
  const heading = addHeading || section?.level === 2 ? title : null;
  // What follows would now be under the new heading, so its own is written once more.
  const resumes = addHeading && to < raw.length && sectionOf(to) === section
    ? section?.level === 2 ? section.text : NO_CHAPTER : null;
  const lines = entryLines(sha256, highlight, extra,
    (heading === UNPLACED || heading === NO_CHAPTER ? null : heading) !== chapter ? { chapter } : {});
  if (addHeading) lines.unshift(`## ${escapeMarkdown(title)}`, "");
  if (resumes !== null) lines.push("", `## ${escapeMarkdown(resumes)}`);

  // One empty line goes in along with the entry: before it, or after it if there is one before it already, or no line at all.
  // Removing takes one out again.
  const above = raw[line - 1];
  const end = endOf(above ?? "") || endOf(text) || "\n";
  const entry = lines.join(end);
  let piece: string;
  if (above === undefined || above === end) piece = entry + end + end;
  else if (endOf(above)) piece = end + entry + end;
  else piece = end + end + entry;
  const result = markOf(text) + raw.slice(0, line).join("") + piece + raw.slice(line).join("");

  const after = scan(result).entries;
  const added = after.findIndex(entry => entry.highlight.id === highlight.id && entry.json >= line);
  if (added === -1 || contents(after.toSpliced(added, 1)) !== contents(entries)) {
    throw new Error("the book's note has a form that nothing can be added to safely");
  }
  return result;
}

// ---- Removing

/** Whether two lines can stand together without an empty line, and still mean what they meant apart. */
function canMeet(above = "", below = ""): boolean {
  if (above.endsWith("\r") && below.startsWith("\n")) return false; // these would become one line ending
  return isBlank(above) || isBlank(below) || FENCE.test(below) || DATA_START.test(above) || HEADING.test(withoutEnd(above)) || /^---[ \t]*$/.test(withoutEnd(above))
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

/**
 * Removes an entry: its callout, also if it was edited, its JSON, and its link if that is still what the plugin wrote.
 * Only an entry that nobody touched, its JSON included, takes an empty line along. From any other, nothing goes but its own lines.
 */
function removeEntry(mark: string, { raw, lines, entries }: Note, { start: callout, end, json }: FoundEntry, { link, written }: DataLine, generated: string): string {
  const [, indent = "", , behind = ""] = DATA.exec(lines[json]!)!;
  const rest = indent + behind; // the owner's, byte for byte, even if it is only a space
  const own = link !== null && lines[link] === generated ? link : null;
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
  const left = removeEntry(markOf(text), note, entry, note.data.find(({ line }) => line === entry.json)!, linkLine(sha256, id));
  if (left.includes(id)) return null;
  if (!readSame(entry.highlight, shown)) throw new Error("it has changed in the note meanwhile. Look at it again first");
  return left;
}
