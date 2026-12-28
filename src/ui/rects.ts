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
  return mergeLines(textRects(range), options);
}

/** One rectangle per piece of text. Range.getClientRects alone would add the boxes of whole paragraphs. */
function textRects(range: Range): Box[] {
  const root = range.commonAncestorContainer;
  const doc = root.ownerDocument ?? (root as Document);
  const walker = doc.createTreeWalker(root, 4 /* NodeFilter.SHOW_TEXT */);
  const boxes: Box[] = [];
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
    if (!text.slice(from, to).trim()) continue; // the line breaks between paragraphs
    part.setStart(node, from);
    part.setEnd(node, to);
    for (const { left, top, right, bottom } of part.getClientRects()) boxes.push({ left, top, right, bottom });
  }
  return boxes;
}

/** Joins the pieces of each line. The result has no overlaps, so it can be drawn see-through. */
export function mergeLines(boxes: readonly Box[], { gap = 0.25, vertical = false }: LineOptions = {}): Box[] {
  if (vertical) return mergeLines(boxes.map(flip), { gap }).map(flip);

  // Which line a piece belongs to can't depend on its order: right-to-left text comes in another one.
  const lines: { main: Box; boxes: Box[] }[] = [];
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

  const merged: Box[] = [];
  for (const { main, boxes: parts } of lines) {
    parts.sort((a, b) => a.left - b.left);
    let current: Box | undefined;
    for (const part of parts) {
      if (current && part.left - current.right <= gap * height(main)) {
        current.top = Math.min(current.top, part.top);
        current.right = Math.max(current.right, part.right);
        current.bottom = Math.max(current.bottom, part.bottom);
      } else merged.push(current = { ...part });
    }
  }
  return separate(merged);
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
