// The rectangles that cover a stretch of text, one per line.

/** In the coordinates of the window that shows the text, like getClientRects. */
export interface Box { left: number; top: number; right: number; bottom: number }

export interface LineOptions {
  /**
   * The widest space between two pieces of a line that is still filled, in line heights. PDF text layers
   * have no text between words, so they need about 1. Default 0.25.
   */
  gap?: number;
  /** The lines run down the screen instead of across it, as on some rotated pages. */
  vertical?: boolean;
}

const width = (box: Box) => box.right - box.left;
const height = (box: Box) => box.bottom - box.top;
const flip = ({ left, top, right, bottom }: Box): Box => ({ left: top, top: left, right: bottom, bottom: right });

/** The rectangles of a selected or highlighted text. */
export function lineRects(range: Range, options: LineOptions = {}): Box[] {
  return joinPieces(textRects(range), options);
}

/** `blank`: only spaces. It fills the line between two words, but adds nothing at the ends or alone. */
interface Piece extends Box { blank?: boolean }

/** One rectangle per piece of text. Range.getClientRects alone would add the boxes of whole paragraphs. */
function textRects(range: Range): Piece[] {
  const root = range.commonAncestorContainer;
  const doc = root.ownerDocument ?? (root as Document);
  const walker = doc.createTreeWalker(root, 4 /* NodeFilter.SHOW_TEXT */);
  const boxes: Piece[] = [];
  const part = doc.createRange();
  let node: Node | null = root.nodeType === 3 ? root : walker.nextNode();
  for (; node; node = walker.nextNode()) {
    if (!range.intersectsNode(node)) {
      if (range.comparePoint(node, 0) > 0) break;
      continue;
    }
    const text = (node as Text).data;
    const from = node === range.startContainer ? range.startOffset : 0;
    const to = node === range.endContainer ? range.endOffset : text.length;
    const blank = !text.slice(from, to).trim();
    part.setStart(node, from);
    part.setEnd(node, to);
    for (const { left, top, right, bottom } of part.getClientRects()) boxes.push({ left, top, right, bottom, blank });
  }
  return boxes;
}

/** Joins the pieces of each line. The result has no overlaps, so it can be drawn see-through. */
export function mergeLines(boxes: readonly Box[], options: LineOptions = {}): Box[] {
  return joinPieces(boxes, options);
}

function joinPieces(boxes: readonly Piece[], { gap = 0.25, vertical = false }: LineOptions): Box[] {
  if (vertical) return joinPieces(boxes.map(box => ({ ...flip(box), blank: box.blank })), { gap }).map(flip);

  // Which line a piece belongs to can't depend on its order: right-to-left text comes in another one.
  const lines: { main: Box; boxes: Piece[] }[] = [];
  const pieces = boxes.filter(box => width(box) > 0 && height(box) > 0);
  // The tallest first, so that superscripts join the line they belong to.
  for (const box of [...pieces].sort((a, b) => height(b) - height(a))) {
    const middle = (box.top + box.bottom) / 2;
    let nearest: (typeof lines)[number] | undefined;
    let distance = Infinity;
    for (const line of lines) {
      const { main } = line;
      // An initial that is several lines tall isn't part of any of them.
      if (middle < main.top || middle > main.bottom || height(main) > 2.5 * height(box)) continue;
      const away = Math.abs(middle - (main.top + main.bottom) / 2);
      if (away < distance) {
        nearest = line;
        distance = away;
      }
    }
    if (nearest) nearest.boxes.push(box);
    else lines.push({ main: box, boxes: [box] });
  }

  const runs = lines.flatMap(({ main, boxes: parts }) => {
    parts.sort((a, b) => a.left - b.left);
    const space = gap * height(main);
    // A line can be level with two lines of the column beside it, and belongs to neither of them then.
    const stacks = parts.flatMap((a, i) => parts.slice(i + 1).filter(b => areStacked(a, b)).map(b => [a, b] as const));
    const beside = new Set(parts.filter(part => stacks.some(stack =>
      stack.every(other => height(part) >= height(other) && areLevel(part, other)))));
    if (!beside.size) return findRuns(parts, space);
    // So the lines of that column are put together first, and only what is in none of them can join it.
    const others = findRuns(parts.filter(part => !beside.has(part)), space);
    const rows = others.filter(run => others.some(other => areStacked(cover(run), cover(other))));
    const inRows = new Set(rows.flat());
    return [...rows, ...findRuns(parts.filter(part => !inRows.has(part)), space)];
  });
  return separate(runs.map(run => run.filter(({ blank }) => !blank)).filter(run => run.length).map(cover));
}

/** Pieces, sorted from left to right, that go on at one height with no more than `space` between them. */
function findRuns(parts: readonly Piece[], space: number): Piece[][] {
  const runs: { parts: Piece[]; right: number; tallest: Piece }[] = [];
  for (const part of parts) {
    const run = runs.findLast(({ right, tallest }) => part.left - right <= space && areLevel(tallest, part));
    if (run) {
      run.parts.push(part);
      run.right = Math.max(run.right, part.right);
      if (height(part) > height(run.tallest)) run.tallest = part;
    } else runs.push({ parts: [part], right: part.right, tallest: part });
  }
  return runs.map(({ parts }) => parts);
}

function cover(boxes: readonly Box[]): Box {
  return {
    left: Math.min(...boxes.map(({ left }) => left)),
    top: Math.min(...boxes.map(({ top }) => top)),
    right: Math.max(...boxes.map(({ right }) => right)),
    bottom: Math.max(...boxes.map(({ bottom }) => bottom)),
  };
}

/** Whether two pieces can be in one line: the middle of the less tall one is within the other. */
function areLevel(a: Box, b: Box): boolean {
  const [tall, low] = height(a) < height(b) ? [b, a] : [a, b];
  const middle = (low.top + low.bottom) / 2;
  return middle >= tall.top && middle <= tall.bottom;
}

/** Whether one is above the other, as two lines of a column are. */
function areStacked(a: Box, b: Box): boolean {
  return a.left < b.right && b.left < a.right && !areLevel(a, b);
}

/**
 * Tight lines overlap a little. Each pair meets in the middle of its overlap instead. Boxes only ever
 * shrink here, so a pair that has been separated stays so.
 */
function separate(boxes: Box[]): Box[] {
  boxes.sort((a, b) => a.top - b.top || a.left - b.left);
  const tops = boxes.map(box => box.top); // still in order when the boxes' own no longer are
  boxes.forEach((box, i) => {
    for (let k = i + 1; k < boxes.length && tops[k]! < box.bottom; k++) {
      const other = boxes[k]!;
      if (!width(box) || !width(other)) continue; // nothing is left of it
      const [upper, lower] = other.top < box.top ? [other, box] : [box, other];
      if (lower.top >= upper.bottom) continue;
      if (lower.left >= upper.right || upper.left >= lower.right) continue;
      if (lower.bottom <= upper.bottom) {
        // Within the other's height. Keep only what sticks out at a side.
        if (lower.right > upper.right) lower.left = Math.max(lower.left, upper.right);
        else if (lower.left < upper.left) lower.right = Math.min(lower.right, upper.left);
        else lower.right = lower.left;
      } else upper.bottom = lower.top = (lower.top + upper.bottom) / 2;
    }
  });
  return boxes.filter(box => width(box) > 0 && height(box) > 0);
}
