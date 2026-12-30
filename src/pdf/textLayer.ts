// The invisible text over a page, for the device's own selection.
//
// PDF.js's viewer has a box for each piece of text and nothing in between. A touch beside the text hits the
// page itself, and browsers then take the start or end of everything: the selection jumps. Its viewer hides
// that with an unselectable element, `endOfContent`, that it moves next to the end of the selection at each
// change of it (not in Firefox, which doesn't jump). Here the lines divide the whole page among them, so
// there is no such place, and the document isn't changed while the device's handles are being dragged.
import { lineRects, type Box } from "../ui";
import { ASCENT, DESCENT, boxOf, type Line, type Rect } from "./layout";

/** Layout pixels per point. More than 1, as browsers round lengths and have smallest font sizes. */
const UNITS = 4;

const INFINITE: Rect = { left: -Infinity, top: -Infinity, right: Infinity, bottom: Infinity };

interface Piece { node: Text; start: number; end: number; line: number }

export interface TextLayer {
  readonly element: HTMLElement;
  /** Sets how many CSS pixels a point has, how far the text answers for the space around the page, and optional crop offset in points. */
  fit(scale: number, bounds: Rect, offset?: { x: number; y: number }): void;
  /** Offset in the page's text of a place in the document, if it is in this layer. */
  charAt(node: Node, offset: number): number | null;
  /** Offset in the page's text nearest to a viewport client coordinate. */
  charAtPoint(clientX: number, clientY: number): number | null;
  /** Direction and axis of the line holding the character at a highlight endpoint. */
  orientationAt(char: number, edge: "start" | "end"): { vertical: boolean; reverse: boolean };
  /** Rectangles of a part of the text, one per line, in the coordinates of the window. */
  boxes(start: number, end: number): Box[];
}

/**
 * The line's region as seen from the start of its baseline, turned with it. It never reaches beyond the space
 * around the page: WebKit gives memory to boxes over a canvas even if all of it is clipped, and crashes.
 */
function reach({ x, y, angle, width, size, region }: Line, bounds: Rect): Rect {
  const own = { left: 0, top: -ASCENT * size, right: width, bottom: DESCENT * size };
  const turns = angle / (Math.PI / 2);
  if (!region || Math.abs(turns - Math.round(turns)) > 0.01) {
    return { left: own.left - 0.2 * size, top: own.top, right: own.right + 0.2 * size, bottom: own.bottom };
  }
  const [cos, sin] = [Math.round(Math.cos(angle)), Math.round(Math.sin(angle))];
  const turned = [
    [Math.max(region.left, bounds.left), Math.max(region.top, bounds.top)],
    [Math.min(region.right, bounds.right), Math.min(region.bottom, bounds.bottom)],
  ].map(([a, b]) => [
    (a! - x) * cos + (b! - y) * sin, (b! - y) * cos - (a! - x) * sin,
  ] as const);
  const [along, down] = [turned.map(([a]) => a), turned.map(([, b]) => b)];
  return {
    left: Math.min(0, ...along), top: Math.min(-0.3 * size, ...down),
    right: Math.max(width, ...along), bottom: Math.max(0, ...down),
  };
}

/**
 * Tight lines overlap a little: each pair meets in the middle of it. Not by mergeLines, which goes by height
 * alone: a line of one column can lie between two lines of the next, and would join them.
 */
export function meet(boxes: Box[], start: "top" | "left", end: "bottom" | "right", from: "left" | "top", to: "right" | "bottom") {
  boxes.sort((a, b) => a[start] - b[start]);
  const starts = boxes.map(box => box[start]); // still in order when the boxes' own no longer are
  boxes.forEach((upper, i) => {
    for (let k = i + 1; k < boxes.length && starts[k]! < upper[end]; k++) {
      const lower = boxes[k]!;
      if (lower[start] >= upper[end] || lower[from] >= upper[to] || upper[from] >= lower[to] || lower[end] <= upper[end]) continue;
      upper[end] = lower[start] = (lower[start] + upper[end]) / 2;
    }
  });
}

function lineAxis(line: Line): { vertical: boolean; reverse: boolean } {
  const dir = line.whole?.rtl ? -1 : 1;
  const dx = Math.cos(line.angle) * dir;
  const dy = Math.sin(line.angle) * dir;
  const vertical = Math.abs(dy) > Math.abs(dx);
  return { vertical, reverse: vertical ? dy < 0 : dx < 0 };
}

export function createTextLayer(doc: Document, lines: readonly Line[]): TextLayer {
  const element = doc.createElement("div");
  element.className = "ver-pdf-text";
  const pieces: Piece[] = [];
  const byNode = new Map<Node, Piece>();
  const px = (points: number) => (points * UNITS).toFixed(3) + "px";

  const place = (div: HTMLElement, line: Line, bounds: Rect) => {
    const { x, y, angle, size, width } = line;
    const box = reach(line, bounds);
    // Never into the next line's part, where tight lines overlap.
    const above = Math.min(ASCENT * size, -box.top);
    const below = Math.min(DESCENT * size, box.bottom);
    Object.assign(div.style, {
      left: px(x + box.left), top: px(y + box.top), height: px(above + below),
      padding: [-box.top - above, box.right - width, box.bottom - below, -box.left].map(px).join(" "),
    });
    div.style.setProperty("--ver-height", px(above + below));
    div.style.setProperty("--ver-below", px(-below));
    if (angle) div.style.transformOrigin = `${px(-box.left)} ${px(-box.top)}`;
  };
  const atEdge: [HTMLElement, Line][] = [];

  lines.forEach((line, index) => {
    const { angle, size, width, runs, whole, region } = line;
    const div = doc.createElement("div");
    div.className = "ver-pdf-line";
    Object.assign(div.style, { width: px(width), fontSize: px(size), zIndex: region ? "" : "1" });
    if (angle) div.style.transform = `rotate(${angle}rad)`;
    if (region && !Object.values(region).every(Number.isFinite)) atEdge.push([div, line]);
    else place(div, line, INFINITE);
    let end = 0; // of the run before, from where the browser goes on
    for (const run of runs) {
      const span = doc.createElement("span");
      const node = doc.createTextNode(run.text);
      span.append(node);
      span.style.fontFamily = run.family;
      if (run.size !== size) span.style.fontSize = px(run.size);
      if (run.drop) span.style.verticalAlign = px(-run.drop);
      if (whole) {
        span.className = "ver-pdf-whole";
        span.dir = whole.rtl ? "rtl" : "ltr";
        span.style.transform = `scaleX(${whole.stretch})`;
        span.style.marginRight = px(run.end - run.end / whole.stretch);
      } else span.style.letterSpacing = px(run.spacing);
      // Pieces can be printed closer than their letters are wide, or apart without a space.
      if (Math.abs(run.x - end) > 0.001) span.style.marginLeft = px(run.x - end);
      end = run.end;
      const piece = { node, start: run.start, end: run.start + run.text.length, line: index };
      pieces.push(piece);
      byNode.set(node, piece);
      div.append(span);
    }
    // For the device's own Copy, which would join the last word of a line to the next line's first.
    div.append(doc.createElement("br"));
    element.append(div);
  });

  /** The first piece that ends after this offset. */
  const pieceAt = (char: number) => {
    let [low, high] = [0, pieces.length];
    while (low < high) {
      const middle = (low + high) >> 1;
      if (pieces[middle]!.end > char) high = middle;
      else low = middle + 1;
    }
    return low;
  };

  let currentScale = 1;

  return {
    element,
    fit(scale, bounds, offset) {
      currentScale = scale;
      const move = offset && (offset.x || offset.y)
        ? `translate(${-offset.x * scale}px, ${-offset.y * scale}px) `
        : "";
      element.style.transform = `${move}scale(${scale / UNITS})`;
      for (const [div, line] of atEdge) place(div, line, bounds);
    },
    charAt(node, offset) {
      const piece = byNode.get(node);
      if (piece) return piece.start + offset;
      if (!element.contains(node)) return null;
      // Between elements: before the first text that follows.
      const range = doc.createRange();
      range.setStart(node, offset);
      const next = pieces.find(piece => range.comparePoint(piece.node, 0) >= 0);
      return next ? next.start : pieces.at(-1)?.end ?? 0;
    },
    charAtPoint(clientX, clientY) {
      if (!pieces.length) return null;
      const origin = element.getBoundingClientRect();
      const px = (clientX - origin.left) / (currentScale || 1);
      const py = (clientY - origin.top) / (currentScale || 1);
      let lineIndex = lines.findIndex(({ region }) =>
        region && px >= region.left && px < region.right && py >= region.top && py < region.bottom);
      if (lineIndex < 0) {
        let best = Infinity;
        for (let i = 0; i < lines.length; i++) {
          const line = lines[i]!;
          if (!line.runs.length) continue;
          const box = boxOf(line, ASCENT, DESCENT);
          const dx = Math.max(box.left - px, 0, px - box.right);
          const dy = Math.max(box.top - py, 0, py - box.bottom);
          const dist = dx * dx + dy * dy;
          if (dist < best) {
            best = dist;
            lineIndex = i;
          }
        }
      }
      if (lineIndex < 0) return null;
      const linePieces = pieces.filter(piece => piece.line === lineIndex);
      if (!linePieces.length) return null;
      const line = lines[lineIndex]!;
      const { vertical, reverse } = lineAxis(line);
      const range = doc.createRange();
      let bestOffset = linePieces[0]!.start;
      let bestDist = Infinity;
      for (const piece of linePieces) {
        const text = piece.node.data;
        for (let k = 0; k < text.length;) {
          const step = (text.codePointAt(k) ?? 0) > 0xffff ? 2 : 1;
          range.setStart(piece.node, k);
          range.setEnd(piece.node, k + step);
          const rects = range.getClientRects();
          const rect = rects[0];
          if (rect) {
            const dx = Math.max(rect.left - clientX, 0, clientX - rect.right);
            const dy = Math.max(rect.top - clientY, 0, clientY - rect.bottom);
            const dist = dx * dx + dy * dy;
            if (dist < bestDist) {
              bestDist = dist;
              const after = vertical
                ? (reverse ? clientY < (rect.top + rect.bottom) / 2 : clientY > (rect.top + rect.bottom) / 2)
                : (reverse ? clientX < (rect.left + rect.right) / 2 : clientX > (rect.left + rect.right) / 2);
              bestOffset = piece.start + k + (after ? step : 0);
            }
          }
          k += step;
        }
      }
      return bestOffset;
    },
    orientationAt(char, edge) {
      if (!pieces.length) return { vertical: false, reverse: false };
      let index: number;
      if (edge === "end") {
        let [low, high] = [0, pieces.length - 1];
        while (low < high) {
          const middle = (low + high + 1) >> 1;
          if (pieces[middle]!.start < char) low = middle;
          else high = middle - 1;
        }
        index = low;
      } else {
        index = Math.min(pieceAt(char), pieces.length - 1);
      }
      return lineAxis(lines[pieces[index]!.line]!);
    },
    boxes(start, end) {
      const range = doc.createRange();
      const flat: Box[] = [];
      const upright: Box[] = [];
      const all: Box[] = [];
      for (let i = pieceAt(start); i < pieces.length && pieces[i]!.start < end;) {
        const { line } = pieces[i]!;
        const from = i;
        while (i < pieces.length && pieces[i]!.line === line && pieces[i]!.start < end) i++;
        const [first, last] = [pieces[from]!, pieces[i - 1]!];
        const [a, b] = [Math.max(0, start - first.start), Math.min(last.node.length, end - last.start)];
        const turns = lines[line]!.angle / (Math.PI / 2);
        if (Math.abs(turns - Math.round(turns)) < 0.01) {
          range.setStart(first.node, a);
          range.setEnd(last.node, b);
          const vertical = Math.round(turns) % 2 !== 0;
          const rects = lineRects(range, { gap: Infinity, vertical });
          (vertical ? upright : flat).push(...rects);
          all.push(...rects);
        } else {
          // Slanted: small upright boxes follow it better than one large one.
          for (const piece of pieces.slice(from, i)) {
            const data = piece.node.data;
            const limit = piece === last ? b : piece.node.length;
            for (let k = piece === first ? a : 0; k < limit;) {
              const step = Math.min(limit - k, (data.codePointAt(k) ?? 0) > 0xffff ? 2 : 1);
              range.setStart(piece.node, k);
              range.setEnd(piece.node, k + step);
              if (range.toString().trim()) all.push(...lineRects(range));
              k += step;
            }
          }
        }
      }
      meet(flat, "top", "bottom", "left", "right");
      meet(upright, "left", "right", "top", "bottom");
      return all;
    },
  };
}
