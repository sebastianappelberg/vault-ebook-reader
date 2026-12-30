// The text of the pages, positions in it, and quotes from it. Pure functions.
import { collapse, describeQuote } from "../anchor";
import type { Anchor, Point } from "../contract";

/** What PDF.js says about a piece of text: the parts we use. */
export interface TextItem {
  str: string;
  dir: string;
  width: number;
  height: number;
  /** From the text's own units (1 is the font size) to the page's. */
  transform: number[];
  fontName: string;
  hasEOL: boolean;
}

/** A place in the book: a page, counted from 1, and an offset in its text. */
export interface Place { page: number; char: number }

/** A corner of a box on a PDF page, normalized 0..1 on the uncropped upright scale-1 page. */
export interface AreaPoint { page: number; x: number; y: number }

/** A normalized 0..1 box on a PDF page (x1 < x2, y1 < y2). */
export interface AreaSpan { page: number; x1: number; y1: number; x2: number; y2: number }

/** The text that positions count in. The design defines it, so it can never change. */
export function pageText(items: readonly TextItem[]): string {
  return items.map(({ str, hasEOL }) => (hasEOL ? str + "\n" : str)).join("");
}

export const toPoint = ({ page, char }: Place): Point => `page=${page}&char=${char}`;

export function fromPoint(point: Point): Place | null {
  const match = /^page=([1-9]\d{0,8})&char=(\d{1,9})$/.exec(point);
  return match && { page: Number(match[1]), char: Number(match[2]) };
}

const fmtCoord = (value: number) => Number(Math.min(1, Math.max(0, value)).toFixed(4)).toString();

export const toAreaPoint = ({ page, x, y }: AreaPoint): Point =>
  `page=${page}&area=${fmtCoord(x)},${fmtCoord(y)}`;

export function fromAreaPoint(point: Point): AreaPoint | null {
  const match = /^page=([1-9]\d{0,8})&area=((?:0(?:\.\d+)?|1(?:\.0+)?)),((?:0(?:\.\d+)?|1(?:\.0+)?))$/.exec(point);
  if (!match) return null;
  const page = Number(match[1]);
  const x = Number(match[2]);
  const y = Number(match[3]);
  if (x < 0 || x > 1 || y < 0 || y > 1) return null;
  return { page, x, y };
}

export function fromAreaAnchor(at: Anchor | null): AreaSpan | null {
  if (!at) return null;
  const a = fromAreaPoint(at.start);
  const b = fromAreaPoint(at.end);
  if (!a || !b || a.page !== b.page) return null;
  const x1 = Math.min(a.x, b.x);
  const x2 = Math.max(a.x, b.x);
  const y1 = Math.min(a.y, b.y);
  const y2 = Math.max(a.y, b.y);
  if (x2 <= x1 || y2 <= y1) return null;
  return { page: a.page, x1, y1, x2, y2 };
}

/**
 * Text as it reads without the ends of the lines. A word that goes on after a hyphen keeps the hyphen but
 * gets no space: "twenty-\nfive" and "under-\nstanding" become "twenty-five" and "under-standing". A PDF
 * doesn't say which hyphens belong to the word, so none is removed: the quote is what is printed, and it is
 * found again, as the search ignores whitespace but not hyphens. A soft hyphen is only ever there for the
 * break, and the search ignores it, so it goes.
 */
export function joinLines(text: string): string {
  return text
    .replace(/\u00ad\s*\n\s*/g, "")
    .replace(/(?<=[\p{L}\p{N}][-\u2010])[^\S\n]*\n\s*(?=[\p{L}\p{N}])/gu, "");
}

/** Enough text around a quote for its context. */
export const AROUND = 400;

/** The quote and its surroundings as a Capture holds them, from the texts before, in and after it. */
export function describe(before: string, quote: string, after: string) {
  const [left, middle, right] = [joinLines(before), joinLines(quote), joinLines(after)];
  const ctx = describeQuote(left + middle + right, left.length, left.length + middle.length);
  const lines = middle.split("\n").map(line => collapse(line)).filter(Boolean);
  return { quote: lines.join("\n"), before: ctx.before, after: ctx.after };
}

const MARKS = /\p{M}+/gu;
const LETTER_OR_DIGIT = /[\p{L}\p{N}]/u;

function foldUnit(text: string): string {
  return text.normalize("NFD").replace(MARKS, "").toLowerCase().replace(MARKS, "").replace(/\u03c2/g, "\u03c3");
}

/** Normalizes a search query: ignores case, accents, soft hyphens, and whitespace differences. */
export function normalizeQuery(query: string): string {
  return normalizeForSearch(query).plain.trim();
}

export interface SearchText {
  readonly plain: string;
  /** Inclusive start offset in the original text for each UTF-16 code unit of `plain`. */
  readonly starts: Uint32Array;
  /** Exclusive end offset in the original text for each UTF-16 code unit of `plain`. */
  readonly ends: Uint32Array;
}

/** Prepares text for accent-, case-, and whitespace-insensitive search while preserving exact UTF-16 offsets. */
export function normalizeForSearch(text: string): SearchText {
  const out: string[] = [];
  const starts: number[] = [];
  const ends: number[] = [];
  let inSpace = false;
  let lastChar = "";
  let prevChar = "";
  const len = text.length;

  for (let i = 0; i < len; ) {
    const cp = text.codePointAt(i)!;
    const step = cp > 0xffff ? 2 : 1;
    const ch = text.slice(i, i + step);

    // Soft hyphen (optionally followed by line break + whitespace).
    if (ch === "\u00ad") {
      let j = i + step;
      while (j < len && /[^\S\n]/.test(text[j]!)) j++;
      if (j < len && text[j] === "\n") {
        j++;
        while (j < len && /\s/.test(text[j]!)) j++;
        i = j;
        continue;
      }
      i += step;
      continue;
    }
    if (ch === "\u200b" || ch === "\u2060") {
      i += step;
      continue;
    }

    // Hyphenated line break: word + "-" or "\u2010" + optional spaces + "\n" + optional whitespace + word.
    if ((ch === "\n" || /[^\S\n]/.test(ch)) && (lastChar === "-" || lastChar === "\u2010") && LETTER_OR_DIGIT.test(prevChar)) {
      let j = i;
      while (j < len && /[^\S\n]/.test(text[j]!)) j++;
      if (j < len && text[j] === "\n") {
        j++;
        while (j < len && /\s/.test(text[j]!)) j++;
        const nextCp = j < len ? text.codePointAt(j)! : -1;
        const nextCh = nextCp >= 0 ? text.slice(j, j + (nextCp > 0xffff ? 2 : 1)) : "";
        if (nextCh && LETTER_OR_DIGIT.test(nextCh)) {
          i = j;
          inSpace = false;
          continue;
        }
      }
    }

    if (/\s/.test(ch)) {
      let j = i + step;
      while (j < len && /\s/.test(text[j]!)) j++;
      if (!inSpace && out.length > 0) {
        out.push(" ");
        starts.push(i);
        ends.push(j);
        inSpace = true;
      } else if (inSpace && ends.length > 0) {
        ends[ends.length - 1] = j;
      }
      i = j;
      continue;
    }

    const folded = foldUnit(ch);
    if (!folded) {
      // Combining mark attached to previous character: extend its end offset.
      if (ends.length > 0 && !inSpace) ends[ends.length - 1] = i + step;
      i += step;
      continue;
    }

    inSpace = false;
    prevChar = lastChar;
    lastChar = ch;
    for (let k = 0; k < folded.length; k++) {
      out.push(folded[k]!);
      starts.push(i);
      ends.push(i + step);
    }
    i += step;
  }

  return {
    plain: out.join(""),
    starts: Uint32Array.from(starts),
    ends: Uint32Array.from(ends),
  };
}
