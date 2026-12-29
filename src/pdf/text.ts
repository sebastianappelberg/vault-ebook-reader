// The text of the pages, positions in it, and quotes from it. Pure functions.
import { describeQuote } from "../anchor";
import type { Point } from "../contract";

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

/** The text that positions count in. The design defines it, so it can never change. */
export function pageText(items: readonly TextItem[]): string {
  return items.map(({ str, hasEOL }) => (hasEOL ? str + "\n" : str)).join("");
}

export const toPoint = ({ page, char }: Place): Point => `page=${page}&char=${char}`;

export function fromPoint(point: Point): Place | null {
  const match = /^page=([1-9]\d{0,8})&char=(\d{1,9})$/.exec(point);
  return match && { page: Number(match[1]), char: Number(match[2]) };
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
  return describeQuote(left + middle + right, left.length, left.length + middle.length);
}
