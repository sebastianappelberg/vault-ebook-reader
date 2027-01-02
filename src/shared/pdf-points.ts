// The PDF position codec, shared with the offline quote reference resolver.
import type { Anchor, Point } from "../contract";

/** A place in the book: a page, counted from 1, and an offset in its text. */
export interface Place { page: number; char: number }

/** A corner of a box on a PDF page, normalized 0..1 on the uncropped upright scale-1 page. */
export interface AreaPoint { page: number; x: number; y: number }

/** A normalized 0..1 box on a PDF page (x1 < x2, y1 < y2). */
export interface AreaSpan { page: number; x1: number; y1: number; x2: number; y2: number }

/** Resolve a 0..1 slider position identically for preview and navigation. */
export function pdfPageAt(pos: number, total: number) {
  // Multiplication can round an exact boundary down (e.g. 0.29 * 100).
  const scaled = pos * total;
  const boundary = Math.round(scaled);
  if (boundary < total && pos === boundary / total) return { page: boundary + 1, fraction: 0 };
  const page = Math.min(total, Math.floor(scaled) + 1);
  return { page, fraction: scaled - (page - 1) };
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
