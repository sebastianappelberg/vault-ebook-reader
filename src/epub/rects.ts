// Where highlights are drawn: on the text of a chapter as far as it can be seen.
import { lineRects, mergeLines, type Box } from "../ui";
import { pieceAt, rangeOf, type Content } from "./content";

/** The part of the page that a text can be seen in. The same object for all in the same boxes. */
type Clip = Box | null;

/** What cuts off what is in an element, such as the box that a wide table scrolls in. Measured once for all of a drawing. */
export function clipsIn(section: Element): (element: Element) => Clip {
  const known = new Map<Element, Clip>([[section, null]]);
  const { getComputedStyle } = section.ownerDocument.defaultView!;
  const clipOf = (element: Element): Clip => {
    let clip = known.get(element);
    if (clip !== undefined) return clip;
    clip = element.parentElement ? clipOf(element.parentElement) : null;
    const { overflowX, overflowY, display } = getComputedStyle(element);
    const [across, down] = [overflowX !== "visible", overflowY !== "visible"];
    // It has no effect on a part of a line, nor do we look at drawings and formulas.
    if ((across || down) && !/^(inline|contents|ruby.*)$/.test(display) && "offsetWidth" in element) {
      const { left, top } = element.getBoundingClientRect();
      const [x, y] = [left + element.clientLeft, top + element.clientTop];
      const all = clip ?? { left: -Infinity, top: -Infinity, right: Infinity, bottom: Infinity };
      clip = {
        left: across ? Math.max(all.left, x) : all.left, right: across ? Math.min(all.right, x + element.clientWidth) : all.right,
        top: down ? Math.max(all.top, y) : all.top, bottom: down ? Math.min(all.bottom, y + element.clientHeight) : all.bottom,
      };
    }
    known.set(element, clip);
    return clip;
  };
  return clipOf;
}

/** One rectangle for each line of a stretch of text, without what is scrolled out of sight. */
export function visibleRects(nodes: readonly Text[], content: Content, start: number, end: number, clipOf: (element: Element) => Clip): Box[] {
  const { starts } = content;
  const parts: { clip: Clip; from: number; to: number }[] = [];
  for (let i = pieceAt(starts, start); i < nodes.length && starts[i]! < end; i++) {
    const clip = clipOf(nodes[i]!.parentElement!);
    const to = Math.min(end, starts[i]! + nodes[i]!.length);
    const last = parts.at(-1);
    if (last?.clip === clip) last.to = to;
    else parts.push({ clip, from: Math.max(start, starts[i]!), to });
  }
  const boxes = parts.flatMap(({ clip, from, to }) => {
    const range = rangeOf(nodes, content, from, to);
    const lines = range ? lineRects(range) : [];
    if (!clip) return lines;
    return lines.map(({ left, top, right, bottom }) => ({
      left: Math.max(left, clip.left), top: Math.max(top, clip.top), right: Math.min(right, clip.right), bottom: Math.min(bottom, clip.bottom),
    })).filter(({ left, top, right, bottom }) => right > left && bottom > top);
  });
  return parts.length > 1 ? mergeLines(boxes) : boxes;
}
