// Shared PDF metadata, outline (TOC), destination resolution, and highlight placement.
import { findQuote, indexText, sameText, type TextIndex } from "../anchor";
import type { BookInfo, Highlight, Placement, TocItem } from "../contract";
import { fromAreaAnchor, fromPoint, toPoint, type AreaSpan, type Place } from "./text";

/** Stands for the text of a page that couldn't be loaded. No text has it, so no quote is found across it. */
export const MISSING = "\uffff";

export interface BookIndex {
  index: TextIndex;
  starts: number[];
  texts: (string | undefined)[];
}

export type PlacedEntry =
  | { kind: "text"; start: Place; end: Place; highlight: Highlight }
  | { kind: "area"; area: AreaSpan; highlight: Highlight };

const comparePlace = (a: Place, b: Place) => a.page - b.page || a.char - b.char;

export async function readInfo(pdf: any): Promise<BookInfo> {
  const meta = await pdf.getMetadata().catch(() => null);
  const info = meta?.info;
  const xmp = meta?.metadata;
  const text = (value: unknown) => {
    if (typeof value === "string") return value.trim();
    if (Array.isArray(value)) {
      const first = value.find(item => typeof item === "string" && item.trim());
      return typeof first === "string" ? first.trim() : "";
    }
    return "";
  };
  const fromXmp = (key: string) => {
    try { return text(xmp?.get?.(key)); } catch { return ""; }
  };
  return {
    title: text(info?.Title) || fromXmp("dc:title"),
    author: text(info?.Author) || fromXmp("dc:creator"),
    language: text(info?.Language) || fromXmp("dc:language"),
  };
}

export interface ResolvedDest {
  page: number; // 1-based
  x?: number; // PDF user space
  y?: number; // PDF user space
}

export interface DestViewport {
  width: number;
  height: number;
  transform: readonly number[];
  convertToViewportPoint(x: number, y: number): number[];
}

/** Maps optional PDF user-space destination coordinates to normalized upright viewport coordinates (0..1). */
export function destToPagePoint(viewport: DestViewport, destX?: number, destY?: number): { x: number; y: number } {
  const { width, height, transform } = viewport;
  const [a = 1, b = 0, c = 0, d = -1] = transform;
  const [vx = 0, vy = 0] = viewport.convertToViewportPoint(destX ?? 0, destY ?? 0);
  const hasX = (Math.abs(a) > 1e-6 && destX !== undefined) || (Math.abs(c) > 1e-6 && destY !== undefined);
  const hasY = (Math.abs(b) > 1e-6 && destX !== undefined) || (Math.abs(d) > 1e-6 && destY !== undefined);
  const clamp = (v: number) => Math.min(1, Math.max(0, v));
  return {
    x: hasX && width > 0 ? clamp(vx / width) : 0.5,
    y: hasY && height > 0 ? clamp(vy / height) : 0,
  };
}

export async function resolveDest(
  pdf: any,
  dest: string | readonly any[] | null | undefined,
  numPages: number,
  refCache = new Map<string, number>(),
): Promise<ResolvedDest | null> {
  if (!dest) return null;
  let explicit: readonly any[] | null = null;
  try {
    explicit = typeof dest === "string" ? await pdf.getDestination(dest) : dest;
  } catch {
    return null;
  }
  if (!Array.isArray(explicit) || !explicit.length) return null;
  const ref = explicit[0];
  let index = -1;
  if (typeof ref === "number" && Number.isInteger(ref)) {
    index = ref;
  } else if (ref && typeof ref === "object") {
    const key = ref.num !== undefined ? `${ref.num}:${ref.gen ?? 0}` : null;
    if (key && refCache.has(key)) {
      index = refCache.get(key)!;
    } else {
      try {
        index = await pdf.getPageIndex(ref);
        if (key && Number.isInteger(index)) refCache.set(key, index);
      } catch {
        return null;
      }
    }
  }
  if (!Number.isInteger(index) || index < 0 || index >= numPages) return null;

  const result: ResolvedDest = { page: index + 1 };
  const type = typeof explicit[1] === "string" ? explicit[1] : explicit[1]?.name;
  const num = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : undefined);
  if (type === "XYZ") {
    result.x = num(explicit[2]);
    result.y = num(explicit[3]);
  } else if (type === "FitH" || type === "FitBH") {
    result.y = num(explicit[2]);
  } else if (type === "FitV" || type === "FitBV") {
    result.x = num(explicit[2]);
  } else if (type === "FitR") {
    result.x = num(explicit[2]);
    result.y = num(explicit[5]);
  }
  return result;
}

export async function readToc(pdf: any, numPages: number, destinations?: { label: string; dest: ResolvedDest }[]): Promise<TocItem[]> {
  let outline: any;
  try {
    outline = await pdf.getOutline();
  } catch {
    return [];
  }
  if (!Array.isArray(outline) || !outline.length) return [];
  const refCache = new Map<string, number>();

  const walk = async (items: readonly any[], depth: number): Promise<TocItem[]> => {
    if (depth > 32) return [];
    const result: TocItem[] = [];
    for (const item of items) {
      if (!item || typeof item !== "object") continue;
      const label = typeof item.title === "string" ? item.title.trim() : "";
      const resolved = item.dest ? await resolveDest(pdf, item.dest, numPages, refCache) : null;
      if (resolved && label) destinations?.push({ label, dest: resolved });
      const children = Array.isArray(item.items) && item.items.length ? await walk(item.items, depth + 1) : [];
      result.push({ label, at: resolved ? toPoint({ page: resolved.page, char: 0 }) : null, children });
    }
    return result;
  };
  return walk(outline, 0);
}

export interface FlatTocEntry { label: string; page: number }

export function flattenToc(toc: readonly TocItem[]): FlatTocEntry[] {
  const entries: FlatTocEntry[] = [];
  const walk = (items: readonly TocItem[]) => {
    for (const item of items) {
      const point = item.at ? fromPoint(item.at) : null;
      if (point && item.label) entries.push({ label: item.label, page: point.page });
      if (item.children.length) walk(item.children);
    }
  };
  walk(toc);
  // Stable sort by page so pre-order wins within the same page.
  entries.sort((a, b) => a.page - b.page);
  return entries;
}

export function chapterForPage(entries: readonly FlatTocEntry[], page: number): string | null {
  let found: string | null = null;
  for (const entry of entries) {
    if (entry.page <= page) found = entry.label;
    else break;
  }
  return found;
}

export function buildBookIndex(texts: readonly (string | undefined)[]): BookIndex {
  const starts: number[] = [];
  let all = "";
  for (const text of texts) {
    starts.push(all.length);
    all += (text ?? MISSING) + "\n";
  }
  return { index: indexText(all), starts, texts: [...texts] };
}

export interface PlaceOptions {
  count: number;
  highlights: readonly Highlight[];
  textOf(page: number): string | undefined;
  loadPage(page: number): Promise<void>;
  readAll(): Promise<BookIndex>;
  onBatch?(entries: readonly PlacedEntry[]): void;
  breathe?(): Promise<void>;
  isCancelled?(): boolean;
}

export async function placeHighlights(options: PlaceOptions): Promise<{ placements: Placement[]; shown: PlacedEntry[] }> {
  const { count, highlights, textOf, loadPage, readAll, onBatch, breathe, isCancelled } = options;
  const failed = new Set<number>();
  const placements: Placement[] = [];
  const shown: PlacedEntry[] = [];
  const lost: number[] = [];

  const between = (start: Place, end: Place, read: (page: number) => string | undefined): string | null => {
    const parts: string[] = [];
    for (let page = start.page; page <= end.page; page++) {
      const text = read(page);
      if (text === undefined) return null;
      parts.push(text.slice(page === start.page ? start.char : 0, page === end.page ? end.char : undefined));
    }
    return parts.join("\n");
  };

  const posOf = ({ page, char }: Place) =>
    (page - 1 + Math.min(1, char / Math.max(1, textOf(page)?.length ?? 1))) / count;

  const exact = async (highlight: Highlight): Promise<{ start: Place; end: Place } | null> => {
    const start = highlight.at && fromPoint(highlight.at.start);
    const end = highlight.at && fromPoint(highlight.at.end);
    if (!start || !end || comparePlace(start, end) >= 0 || end.page > count) return null;
    if (end.page - start.page > 50) return null;
    const texts = new Map<number, string>();
    for (let page = start.page; page <= end.page; page++) {
      if (!failed.has(page)) await loadPage(page);
      const text = textOf(page);
      if (text === undefined) {
        failed.add(page);
        return null;
      }
      texts.set(page, text);
    }
    if (start.char > texts.get(start.page)!.length || end.char > texts.get(end.page)!.length) return null;
    return sameText(between(start, end, page => texts.get(page))!, highlight.quote) ? { start, end } : null;
  };

  const uncertain = ({ at, pos, quote }: Highlight, { texts }: BookIndex): boolean => {
    const missing = (page: number) => page <= count && texts[page - 1] === undefined;
    const start = at && fromPoint(at.start);
    const end = at && fromPoint(at.end);
    if ((start && missing(start.page)) || (end && missing(end.page))) return true;
    for (let page = start?.page ?? Infinity; end && page < Math.min(end.page, count); page++) {
      if (missing(page)) return true;
    }
    if (pos === null) return false;
    const letters = (text: string) => text.replace(/[\s\u00ad]+/g, "").length;
    const place = Math.max(0, pos) * count;
    let page = Math.min(Math.floor(place), count - 1) + 1;
    let char = Math.round((place - page + 1) * (texts[page - 1]?.length ?? 0));
    for (let left = letters(quote); left > 0 && page <= count; page++, char = 0) {
      if (missing(page)) return true;
      left -= letters(texts[page - 1]!.slice(char));
    }
    return false;
  };

  for (const [i, highlight] of highlights.entries()) {
    if (isCancelled?.()) throw new Error("The book was closed.");
    if (highlight.area) {
      // Fixes F8: area highlights are placed ONLY by their area anchor, never by text search.
      const area = fromAreaAnchor(highlight.at);
      if (area && area.page <= count) {
        placements[i] = { id: highlight.id, state: "exact" };
        shown.push({ kind: "area", area, highlight });
      } else {
        placements[i] = { id: highlight.id, state: "unplaced" };
      }
      if (breathe) await breathe();
      continue;
    }
    const span = await exact(highlight);
    if (span) {
      placements[i] = { id: highlight.id, state: "exact" };
      shown.push({ kind: "text", ...span, highlight });
    } else {
      lost.push(i);
    }
    if (breathe) await breathe();
  }

  onBatch?.(shown);

  if (lost.length) {
    const book = await readAll();
    const { index, starts, texts } = book;
    for (const i of lost) {
      if (isCancelled?.()) throw new Error("The book was closed.");
      const highlight = highlights[i]!;
      if (uncertain(highlight, book)) {
        placements[i] = { id: highlight.id, state: "unplaced" };
        continue;
      }
      let hint: number | null = null;
      if (highlight.pos !== null) {
        const page = Math.min(Math.floor(Math.max(0, highlight.pos) * count), count - 1);
        hint = (starts[page]! + (highlight.pos * count - page) * (texts[page]?.length ?? 0)) / Math.max(1, index.text.length);
      }
      const found = findQuote(index, highlight.quote, { before: highlight.before, after: highlight.after, hint });
      if (found) {
        const placeAt = (offset: number): Place => {
          const page = starts.findLastIndex(start => start <= offset) + 1;
          return { page, char: offset - starts[page - 1]! };
        };
        const last = placeAt(found.end - 1);
        const span = { start: placeAt(found.start), end: { page: last.page, char: last.char + 1 } };
        const at = { start: toPoint(span.start), end: toPoint(span.end) };
        placements[i] = { id: highlight.id, state: "moved", at, pos: posOf(span.start) };
        shown.push({ kind: "text", ...span, highlight });
      } else {
        placements[i] = { id: highlight.id, state: "unplaced" };
      }
      if (breathe) await breathe();
    }
    onBatch?.(shown);
  }

  return { placements, shown };
}
