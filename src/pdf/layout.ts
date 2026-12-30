// Where each character of a page is printed, and which part of the page belongs to which line. No DOM.
//
// Lengths are in points of the page as it is shown at scale 1: from its top left corner, turned upright.
import type { TextItem } from "./text";

export interface FontStyle { fontFamily: string; vertical?: boolean }

/** How wide a font prints a character or a ligature ("fi"), in font sizes. Undefined if it isn't known. */
export type Widths = (character: string) => number | undefined;

/** Characters that follow each other in a line and are shown with the same distance between them. */
export interface Run {
  /** Offset of its first character in the page's text. */
  start: number;
  text: string;
  family: string;
  size: number;
  /** From the line's start to the run's, along the line. */
  x: number;
  /** Where the run ends if it is printed as we lay it out. */
  end: number;
  /** How far its baseline is below the line's, as with subscripts. */
  drop: number;
  /** Added after each character. */
  spacing: number;
}

export interface Rect { left: number; top: number; right: number; bottom: number }

export interface Line {
  /** Start of the baseline. */
  x: number;
  y: number;
  /** Clockwise, in radians. */
  angle: number;
  width: number;
  size: number;
  runs: Run[];
  /** Text whose letters join or stack. It is laid out as a whole, and stretched to its width. */
  whole?: { rtl: boolean; stretch: number };
  /**
   * What belongs to this line: pointing here means its nearest character. Infinite at the edges of the page.
   * Undefined: only the line itself.
   */
  region?: Rect;
}

/** How far a line's box reaches above and below its baseline, in font sizes. */
export const ASCENT = 0.9;
export const DESCENT = 0.22;

/** The furthest that a character may be from where it is printed, in font sizes. */
const TOLERANCE = 0.04;
/** With more runs than this on a page, lines are laid out as a whole, less exactly. */
const MAX_RUNS = 6000;
/** With more lines than this, each gets only its own place. */
const MAX_LINES = 2500;

/** Letters that are printed otherwise next to each other than alone, or that run to the left. */
const JOINED = /[\u0590-\u08ff\u0900-\u109f\u1780-\u18af\ufb1d-\ufdff\ufe70-\ufefc]/;
const LIGATURE = /^(ff[il]?|f[ijlt]|[sc]t|Th)$/;
const CHARACTERS = /\P{M}\p{M}*|\p{M}+/gu;

type Matrix = readonly number[];
const multiply = (a: Matrix, b: Matrix): number[] => [
  a[0]! * b[0]! + a[2]! * b[1]!, a[1]! * b[0]! + a[3]! * b[1]!,
  a[0]! * b[2]! + a[2]! * b[3]!, a[1]! * b[2]! + a[3]! * b[3]!,
  a[0]! * b[4]! + a[2]! * b[5]! + a[4]!, a[1]! * b[4]! + a[3]! * b[5]! + a[5]!,
];

export interface PageContent { items: readonly TextItem[]; styles: Record<string, FontStyle> }

export interface LayoutOptions {
  /** From the page's own coordinates to those shown: PDF.js's viewport.transform at scale 1. */
  transform: Matrix;
  /** Where characters were printed: x and y in turn. */
  glyphs?: readonly number[];
  /** Widths in the font of the file. */
  printed(fontName: string): Widths;
  /** Widths in the font that the browser will use. */
  shown(family: string): (character: string) => number;
}

/** Where a piece of text starts, which way it runs and how long it is. */
function place(item: TextItem, style: FontStyle | undefined, transform: Matrix) {
  const matrix = multiply(transform, item.transform);
  const unit = Math.hypot(transform[0]!, transform[1]!);
  const size = Math.hypot(matrix[2]!, matrix[3]!) || Math.hypot(matrix[0]!, matrix[1]!) || 1;
  let angle = Math.atan2(matrix[1]!, matrix[0]!);
  let [x, y] = [matrix[4]!, matrix[5]!];
  if (style?.vertical) {
    // Characters stand below each other, centred on the line. We lay them on their side.
    angle += Math.PI / 2;
    const middle = size * (ASCENT - DESCENT) / 2;
    x -= Math.sin(angle) * middle;
    y += Math.cos(angle) * middle;
  }
  return {
    x, y, angle, size, across: Math.hypot(matrix[0]!, matrix[1]!) || size,
    length: (style?.vertical ? item.height : item.width) * unit,
  };
}

/** The width of each character in the file's font. The letters of a ligature share its width. */
function printedWidths(characters: string[], printed: Widths, ligatures: boolean): (number | undefined)[] {
  const widths: (number | undefined)[] = [];
  for (let i = 0; i < characters.length;) {
    let joined = 1;
    let width: number | undefined;
    for (let n = 3; ligatures && n > 1 && width === undefined; n--) {
      const text = characters.slice(i, i + n).join("");
      if (i + n <= characters.length && LIGATURE.test(text)) width = printed(text);
      if (width !== undefined) joined = n;
    }
    if (joined === 1) width = characters[i]!.trim() ? printed(characters[i]!) : 0;
    for (let n = 0; n < joined; n++) widths.push(width! / joined);
    if (width === undefined) widths[i] = undefined;
    i += joined;
  }
  return widths;
}

/** Where the start of each character is, from the start of the item, and at last where the item ends. */
function positions(characters: string[], length: number, across: number, printed: Widths, shown: (c: string) => number): number[] {
  const spaces = characters.filter(c => !c.trim()).length;
  const total = (all: readonly number[]) => all.reduce((a, b) => a + b, 0);
  let widths: number[] | null = null;
  for (const ligatures of [true, false]) {
    const known = printedWidths(characters, printed, ligatures);
    if (!known.every(width => width !== undefined)) continue;
    const candidate = known.map(width => width * across);
    if (!widths || (!spaces && Math.abs(length - total(candidate)) < Math.abs(length - total(widths)) - 0.01 * across)) widths = candidate;
  }
  // The item's length is exact. In a font we know, what the letters leave over is the spaces.
  const rest = widths ? length - total(widths) : 0;
  if (widths && spaces && rest > 0.05 * across * spaces) {
    characters.forEach((c, i) => { if (!c.trim()) widths![i] = rest / spaces; });
  } else if (widths && !spaces && Math.abs(rest) < 0.5 * total(widths)) {
    widths = widths.map(width => width + rest / characters.length); // letters set apart, or closer
  } else {
    widths = characters.map(c => shown(c) * across);
    const all = total(widths) || 1;
    widths = widths.map(width => width * length / all);
  }
  const at = [0];
  for (const width of widths) at.push(at.at(-1)! + width);
  return at;
}

/** Finds printed characters along a line across the page or down it. */
function glyphIndex(glyphs: readonly number[]) {
  const sorted = (axis: 0 | 1) => Uint32Array.from({ length: glyphs.length / 2 }, (_, i) => i * 2 + axis).sort((a, b) => glyphs[a]! - glyphs[b]!);
  const orders: Uint32Array[] = [];
  /** Distances from the start of the line, in order. */
  return ({ x, y, angle, size, length }: ReturnType<typeof place>): number[] => {
    const turns = Math.round(angle / (Math.PI / 2));
    if (Math.abs(angle - turns * Math.PI / 2) > 0.001) return [];
    const axis = turns % 2 ? 0 : 1;
    const order = orders[axis] ??= sorted(axis);
    const level = axis ? y : x;
    const near = 0.04 * size;
    let [low, high] = [0, order.length];
    while (low < high) {
      const middle = (low + high) >> 1;
      if (glyphs[order[middle]!]! < level - near) low = middle + 1;
      else high = middle;
    }
    const found: number[] = [];
    for (; low < order.length && glyphs[order[low]!]! <= level + near; low++) {
      const i = order[low]! - axis;
      const along = (glyphs[i]! - x) * Math.round(Math.cos(angle)) + (glyphs[i + 1]! - y) * Math.round(Math.sin(angle));
      if (along > -near && along < length + near) found.push(along);
    }
    return found.sort((a, b) => a - b);
  };
}

/**
 * Corrects positions with those of the printed characters: a file can move any letter, and has spaces of any
 * width. Returns null if the two don't agree, as when text was drawn in another way.
 */
function corrected(characters: string[], at: readonly number[], glyphs: readonly number[], across: number): number[] | null {
  if (!glyphs.length || Math.abs(glyphs[0]!) > 0.05 * across) return null;
  const result = [...at];
  let next = 0;
  for (let i = 0; i < characters.length; i++) {
    if (!characters[i]!.trim()) {
      result[i + 1] = Math.max(result[i]!, at[i + 1]!);
      continue;
    }
    const spaced = i > 0 && !characters[i - 1]!.trim();
    let from = i;
    while (from > 0 && !characters[from - 1]!.trim()) from--;
    const expected = result[from]!;
    while (next < glyphs.length && glyphs[next]! < expected + (spaced ? 0.06 : -0.15) * across) next++;
    if (!spaced) {
      while (next + 1 < glyphs.length && Math.abs(glyphs[next + 1]! - expected) < Math.abs(glyphs[next]! - expected)) next++;
    }
    const printed = glyphs[next];
    if (printed === undefined) return null;
    if (spaced || Math.abs(printed - expected) < 0.15 * across) {
      result[i] = printed;
      next++;
    } else if (!LIGATURE.test(characters.slice(Math.max(0, i - 1), i + 1).join("")) && !LIGATURE.test(characters.slice(Math.max(0, i - 2), i + 1).join(""))) return null;
    result[i + 1] = result[i]! + at[i + 1]! - at[i]!;
  }
  // A mistake would add up to the end.
  if (Math.abs(result.at(-1)! - at.at(-1)!) > 0.15 * across) return null;
  result[result.length - 1] = at.at(-1)!;
  return result.every((x, i) => !i || x >= result[i - 1]!) ? result : null;
}

/** Splits an item so that in each run, with one spacing, every character is close to where it is printed. */
function runsOf(characters: string[], at: number[], shown: (c: string) => number, base: Omit<Run, "text" | "end" | "spacing">, tolerance: number): Run[] {
  const runs: Run[] = [];
  const natural = [0];
  for (const c of characters) natural.push(natural.at(-1)! + shown(c) * base.size);
  let start = base.start;
  for (let from = 0; from < characters.length;) {
    const spacing = (to: number) => (at[to]! - at[from]! - natural[to]! + natural[from]!) / (to - from);
    const fits = (to: number) => {
      const each = spacing(to);
      for (let i = from + 1; i < to; i++) {
        if (Math.abs(natural[i]! - natural[from]! + each * (i - from) - at[i]! + at[from]!) > tolerance) return false;
      }
      return true;
    };
    let to = from + 1;
    while (to < characters.length && fits(to + 1)) to++;
    const text = characters.slice(from, to).join("");
    runs.push({ ...base, start, text, x: base.x + at[from]!, end: base.x + at[to]!, spacing: spacing(to) });
    start += text.length;
    from = to;
  }
  return runs;
}

/** The lines of a page in the order of its text, each with the region that belongs to it. */
export function layoutPage({ items, styles }: PageContent, options: LayoutOptions): Line[] {
  const glyphsOf = glyphIndex(options.glyphs ?? []);
  const lines: Line[] = [];
  let line: Line | null = null; // that may go on
  let end = 0; // of the line so far
  let gap: { start: number; text: string } | null = null; // whitespace after it, whose width isn't reliable
  let count = 0;

  const closeGap = (to?: number) => {
    if (line && gap) {
      const family = line.runs.at(-1)!.family;
      const until = to ?? end + 0.25 * line.size;
      const shown = options.shown(family)(" ") * line.size;
      line.runs.push({
        ...gap, family, size: line.size, x: end, end: until, drop: 0,
        spacing: (until - end) / gap.text.length - shown,
      });
      line.width = Math.max(line.width, until);
      end = until;
    }
    gap = null;
  };

  let start = 0;
  for (const item of items) {
    const { str } = item;
    if (!str.trim()) {
      if (str && line) gap = gap ? { start: (gap as { start: number }).start, text: (gap as { text: string }).text + str } : { start, text: str };
    } else {
      const style = styles[item.fontName];
      const family = style?.fontFamily || "sans-serif";
      const placed = place(item, style, options.transform);
      const { x, y, angle, size, across, length } = placed;
      const shown = options.shown(family);
      if (JOINED.test(str) || item.dir === "rtl") {
        closeGap();
        const natural = shown(str) * size;
        lines.push({
          x, y, angle, size, width: length,
          runs: [{ start, text: str, family, size, x: 0, end: length, drop: 0, spacing: 0 }],
          whole: { rtl: item.dir === "rtl", stretch: natural && length ? length / natural : 1 },
        });
        line = null;
      } else {
        const characters = str.match(CHARACTERS)!;
        const guess = positions(characters, length, across, options.printed(item.fontName), shown);
        const at = (style?.vertical ? null : corrected(characters, guess, glyphsOf(placed), across)) ?? guess;
        let along = 0;
        let drop = 0;
        let joins = false;
        if (line) {
          const { x: x0, y: y0, angle: turned, size: before } = line as Line;
          along = (x - x0) * Math.cos(turned) + (y - y0) * Math.sin(turned);
          drop = (y - y0) * Math.cos(turned) - (x - x0) * Math.sin(turned);
          const larger = Math.max(size, before);
          joins = Math.abs(angle - turned) < 0.01 && Math.abs(drop) < 0.4 * larger
            && along > end - 0.3 * larger && along < end + 1.2 * larger;
        }
        if (joins) closeGap(Math.max(along, end));
        else {
          closeGap();
          along = drop = 0;
          lines.push(line = { x, y, angle, size, width: 0, runs: [] });
        }
        const base = { start, family, size, x: along, drop };
        const runs = runsOf(characters, at, shown, base, count < MAX_RUNS ? TOLERANCE * size : Infinity);
        count += runs.length;
        const current: Line = line!;
        current.runs.push(...runs);
        end = along + length;
        current.width = Math.max(current.width, end);
        current.size = Math.max(current.size, size);
      }
    }
    start += str.length;
    if (item.hasEOL) {
      closeGap();
      line = null;
      start++;
    }
  }
  closeGap();
  assignRegions(lines);
  return lines;
}

/** The upright box around a part of a line, between two heights in font sizes above the baseline. */
export function boxOf({ x, y, angle, width, size }: Line, above: number, below: number): Rect {
  const [cos, sin] = [Math.cos(angle), Math.sin(angle)];
  const corners = [[0, -above * size], [width, -above * size], [0, below * size], [width, below * size]]
    .map(([along, down]) => [x + along! * cos - down! * sin, y + along! * sin + down! * cos] as const);
  const xs = corners.map(([x]) => x);
  const ys = corners.map(([, y]) => y);
  return { left: Math.min(...xs), top: Math.min(...ys), right: Math.max(...xs), bottom: Math.max(...ys) };
}

interface Cut { gap: number; at: number; before: Entry[]; after: Entry[] }
interface Entry { line: Line; box: Rect }

/** The widest empty strip between lines, down the page or across it. */
function widestGap(entries: Entry[], from: "left" | "top", to: "right" | "bottom"): Cut | null {
  const sorted = [...entries].sort((a, b) => a.box[from] - b.box[from]);
  let reached = -Infinity;
  let best = 0;
  let gap = 0;
  let at = 0;
  sorted.forEach(({ box }, i) => {
    if (i && box[from] - reached > gap) {
      best = i;
      gap = box[from] - reached;
      at = (box[from] + reached) / 2;
    }
    reached = Math.max(reached, box[to]);
  });
  return best ? { gap, at, before: sorted.slice(0, best), after: sorted.slice(best) } : null;
}

/**
 * Divides the whole page among its lines, without overlaps or anything left over. A touch between lines,
 * beside one or in a margin then always means a character close by. Where a page has empty space instead,
 * browsers take the start or end of everything, and the selection jumps.
 *
 * The page is cut along its widest empty strip, again and again: columns first, so that below the end of a
 * short column is still that column, then lines.
 */
function assignRegions(lines: Line[]) {
  if (!lines.length || lines.length > MAX_LINES) return;
  const sizes = lines.map(({ size }) => size).sort((a, b) => a - b);
  const wide = sizes[sizes.length >> 1]!;
  const page = { left: -Infinity, top: -Infinity, right: Infinity, bottom: Infinity };
  // The heights of small letters only: tight lines overlap otherwise.
  const work = [{ entries: lines.map(line => ({ line, box: boxOf(line, 0.5, 0) })), region: page }];
  for (let part = work.pop(); part; part = work.pop()) {
    const { entries, region } = part;
    if (entries.length === 1) {
      entries[0]!.line.region = region;
      continue;
    }
    const down = widestGap(entries, "left", "right");
    const across = widestGap(entries, "top", "bottom");
    const columns = down && down.gap >= wide && down.before.length > 2 && down.after.length > 2;
    if (down && (columns || !across)) {
      work.push({ entries: down.before, region: { ...region, right: down.at } }, { entries: down.after, region: { ...region, left: down.at } });
    } else if (across) {
      work.push({ entries: across.before, region: { ...region, bottom: across.at } }, { entries: across.after, region: { ...region, top: across.at } });
    } else {
      // Printed over each other. The longest gets the space around, and the others lie on top of it.
      entries.reduce((a, b) => (b.line.width > a.line.width ? b : a)).line.region = region;
    }
  }
}

/** Where a character is on the page, close enough to scroll to it. */
export function whereIs({ items, styles }: PageContent, transform: Matrix, char: number): { x: number; y: number } | null {
  let start = 0;
  let last: { x: number; y: number } | null = null;
  for (const item of items) {
    if (item.str.trim()) {
      const { x, y, angle, length } = place(item, styles[item.fontName], transform);
      const part = Math.min(Math.max(0, char - start) / item.str.length, 1);
      const along = length * (item.dir === "rtl" ? 1 - part : part); // from the left, also where the text starts at the right
      last = { x: x + Math.cos(angle) * along, y: y + Math.sin(angle) * along };
      if (char < start + item.str.length) return last;
    }
    start += item.str.length + (item.hasEOL ? 1 : 0);
  }
  return last;
}

/** Bounding box of all non-whitespace text on the upright scale-1 page, clamped to [0, width] x [0, height]. */
export function textBounds({ items, styles }: PageContent, transform: Matrix, width: number, height: number): Rect | null {
  let left = Infinity;
  let top = Infinity;
  let right = -Infinity;
  let bottom = -Infinity;
  for (const item of items) {
    if (!item.str.trim()) continue;
    const placed = place(item, styles[item.fontName], transform);
    const box = boxOf({ x: placed.x, y: placed.y, angle: placed.angle, width: placed.length, size: placed.size, runs: [] }, ASCENT, DESCENT);
    left = Math.min(left, box.left);
    top = Math.min(top, box.top);
    right = Math.max(right, box.right);
    bottom = Math.max(bottom, box.bottom);
  }
  if (!Number.isFinite(left)) return null;
  left = Math.max(0, Math.min(width, left));
  top = Math.max(0, Math.min(height, top));
  right = Math.max(0, Math.min(width, right));
  bottom = Math.max(0, Math.min(height, bottom));
  return right > left && bottom > top ? { left, top, right, bottom } : null;
}

/** Maximum pixel area of the offscreen canvas used to probe empty margins for cropping. */
export const CROP_PROBE_PIXELS = 65_536;
const CROP_PROBE_WIDTH = 160;

/** Computes bounded crop-probe canvas dimensions so `width * height <= CROP_PROBE_PIXELS`. */
export function probeCanvasSize(pageWidth: number, pageHeight: number): { width: number; height: number } {
  const w = Math.max(1, pageWidth);
  const h = Math.max(1, pageHeight);
  const scale = Math.min(CROP_PROBE_WIDTH / w, Math.sqrt(CROP_PROBE_PIXELS / (w * h)));
  const width = Math.min(CROP_PROBE_PIXELS, Math.max(1, Math.floor(w * scale)));
  const height = Math.max(1, Math.min(Math.floor(CROP_PROBE_PIXELS / width), Math.floor(h * scale)));
  return { width, height };
}

/** Computes a crop rectangle in upright scale-1 points from rendered RGBA pixels and optional text bounds. */
export function cropFromPixels(
  data: Uint8ClampedArray, w: number, h: number, pageW: number, pageH: number, textBox: Rect | null,
): Rect {
  const full: Rect = { left: 0, top: 0, right: pageW, bottom: pageH };
  let minX = w;
  let minY = h;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < h; y++) {
    const row = y * w * 4;
    for (let x = 0; x < w; x++) {
      const i = row + x * 4;
      if (data[i]! < 245 || data[i + 1]! < 245 || data[i + 2]! < 245) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }

  let left = Infinity;
  let top = Infinity;
  let right = -Infinity;
  let bottom = -Infinity;
  if (maxX >= minX && maxY >= minY && w > 0 && h > 0) {
    left = (minX / w) * pageW;
    top = (minY / h) * pageH;
    right = ((maxX + 1) / w) * pageW;
    bottom = ((maxY + 1) / h) * pageH;
  }
  if (textBox) {
    left = Math.min(left, textBox.left);
    top = Math.min(top, textBox.top);
    right = Math.max(right, textBox.right);
    bottom = Math.max(bottom, textBox.bottom);
  }
  if (!Number.isFinite(left)) return full;

  const pad = Math.min(12, 0.02 * Math.min(pageW, pageH));
  left -= pad;
  top -= pad;
  right += pad;
  bottom += pad;

  // Enforce a minimum crop size of 20% of each dimension centered on content so sparse pages stay readable.
  const minW = pageW * 0.2;
  const minH = pageH * 0.2;
  if (right - left < minW) {
    const cx = (left + right) / 2;
    left = cx - minW / 2;
    right = cx + minW / 2;
  }
  if (bottom - top < minH) {
    const cy = (top + bottom) / 2;
    top = cy - minH / 2;
    bottom = cy + minH / 2;
  }

  if (left < 0) { right = Math.min(pageW, right - left); left = 0; }
  if (right > pageW) { left = Math.max(0, left - (right - pageW)); right = pageW; }
  if (top < 0) { bottom = Math.min(pageH, bottom - top); top = 0; }
  if (bottom > pageH) { top = Math.max(0, top - (bottom - pageH)); bottom = pageH; }

  return {
    left: Math.max(0, left),
    top: Math.max(0, top),
    right: Math.min(pageW, Math.max(left + 1, right)),
    bottom: Math.min(pageH, Math.max(top + 1, bottom)),
  };
}

export interface VisibleBounds { left?: number; right?: number; bottom?: number }

function clipParam(p0: number, d: number, lo: number, hi: number, range: [number, number]): boolean {
  if (Math.abs(d) < 1e-9) return p0 >= lo && p0 <= hi;
  const a = (lo - p0) / d;
  const b = (hi - p0) / d;
  const [min, max] = d > 0 ? [a, b] : [b, a];
  if (min > range[0]) range[0] = min;
  if (max < range[1]) range[1] = max;
  return range[0] <= range[1];
}

/** First non-whitespace character offset whose line box intersects the visible area below `y` (upright scale-1 points). */
export function findFirstCharBelow(
  { items, styles }: PageContent,
  transform: Matrix,
  y: number,
  bounds?: VisibleBounds,
): number | null {
  let start = 0;
  for (const item of items) {
    const leading = item.str.search(/\S/);
    if (leading >= 0) {
      const placed = place(item, styles[item.fontName], transform);
      const box = boxOf({ x: placed.x, y: placed.y, angle: placed.angle, width: placed.length, size: placed.size, runs: [] }, ASCENT, DESCENT);
      const verticalOk = box.bottom >= y && (bounds?.bottom === undefined || box.top <= bounds.bottom);
      const horizontalOk = (bounds?.left === undefined || box.right > bounds.left)
        && (bounds?.right === undefined || box.left < bounds.right);
      if (verticalOk && horizontalOk) {
        const cos = Math.cos(placed.angle);
        const sin = Math.sin(placed.angle);
        const rtl = item.dir === "rtl";
        const p0x = rtl ? placed.x + placed.length * cos : placed.x;
        const p0y = rtl ? placed.y + placed.length * sin : placed.y;
        const dx = (rtl ? -1 : 1) * placed.length * cos;
        const dy = (rtl ? -1 : 1) * placed.length * sin;
        const minDx = Math.min(ASCENT * placed.size * sin, -DESCENT * placed.size * sin);
        const maxDx = Math.max(ASCENT * placed.size * sin, -DESCENT * placed.size * sin);
        const minDy = Math.min(-ASCENT * placed.size * cos, DESCENT * placed.size * cos);
        const maxDy = Math.max(-ASCENT * placed.size * cos, DESCENT * placed.size * cos);

        const range: [number, number] = [0, 1];
        const ok = clipParam(p0y, dy, y - maxDy, bounds?.bottom !== undefined ? bounds.bottom - minDy : Infinity, range)
          && clipParam(
            p0x, dx,
            bounds?.left !== undefined ? bounds.left - maxDx : -Infinity,
            bounds?.right !== undefined ? bounds.right - minDx : Infinity,
            range,
          );
        if (ok) {
          const n = item.str.length;
          const rawMax = range[1] > range[0] ? Math.ceil(range[1] * n) - 1 : Math.floor(range[1] * n);
          const maxIdx = Math.min(n - 1, Math.max(0, rawMax));
          let idx = Math.max(leading, Math.min(maxIdx, Math.ceil(range[0] * n)));
          if (idx > leading && /[\udc00-\udfff]/.test(item.str[idx]!) && /[\ud800-\udbff]/.test(item.str[idx - 1]!)) {
            idx--;
          }
          while (idx <= maxIdx && !item.str[idx]!.trim()) idx++;
          if (idx <= maxIdx) return start + idx;
        }
      }
    }
    start += item.str.length + (item.hasEOL ? 1 : 0);
  }
  return null;
}
