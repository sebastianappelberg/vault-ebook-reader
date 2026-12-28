// PLACEHOLDER for both views. Delete it once neither src/epub/index.ts nor src/pdf/index.ts imports it.
import { describeQuote, findQuote, sameText } from "./anchor";
import type { Anchor, BookView, Capture, Highlight, Placement, Point } from "./contract";
import { createHighlightLayer, lineRects } from "./ui";

type LoadText = (data: ArrayBuffer) => Promise<{ title: string; parts: string[] }>;

/** A book as one plain text. A position is an offset in it. */
export function createPlainView(container: HTMLElement, load: LoadText): BookView {
  const doc = container.ownerDocument;
  const scroller = doc.createElement("div");
  scroller.style.cssText = "position:absolute; inset:0; overflow-y:auto; user-select:text; -webkit-user-select:text";
  const page = doc.createElement("div");
  page.style.cssText = "position:relative; padding:1em; white-space:pre-wrap; overflow-wrap:break-word; line-height:1.6";
  const node = doc.createTextNode("");
  page.append(node);
  scroller.append(page);
  container.append(scroller);

  const layer = createHighlightLayer(page);
  const listeners = new Set<(capture: Capture | null) => void>();
  let shown: { highlight: Highlight; at: Anchor }[] = [];
  let text = "";
  let settling: ReturnType<typeof setTimeout> | undefined;

  const rangeOf = (at: Anchor) => {
    const range = doc.createRange();
    range.setStart(node, Math.min(Number(at.start), text.length));
    range.setEnd(node, Math.min(Number(at.end), text.length));
    return range;
  };
  const draw = () => {
    layer.clear();
    for (const { highlight, at } of shown) layer.draw(highlight.id, highlight.color, lineRects(rangeOf(at)));
  };
  const capture = (): Capture | null => {
    const selection = doc.getSelection();
    const range = selection?.rangeCount ? selection.getRangeAt(0) : null;
    if (!range || range.startContainer !== node || range.endContainer !== node) return null;
    const quoted = describeQuote(text, range.startOffset, range.endOffset);
    if (!quoted.quote) return null;
    const point = (offset: number): Point => String(offset);
    return {
      ...quoted, chapter: null, pos: range.startOffset / text.length,
      at: { start: point(range.startOffset), end: point(range.endOffset) },
    };
  };
  const selectionChanged = () => {
    clearTimeout(settling);
    settling = setTimeout(() => {
      const captured = capture();
      for (const listener of listeners) listener(captured);
    }, 100);
  };
  doc.addEventListener("selectionchange", selectionChanged);
  const resized = new ResizeObserver(draw);
  resized.observe(page);

  return {
    async open(data) {
      const { title, parts } = await load(data);
      node.data = text = parts.join("\n\n");
      return { title };
    },
    async setHighlights(highlights) {
      shown = [];
      const placements = highlights.map((highlight): Placement => {
        const { id, at, quote, before, after, pos } = highlight;
        if (at && sameText(text.slice(Number(at.start), Number(at.end)), quote)) {
          shown.push({ highlight, at });
          return { id, state: "exact" };
        }
        const found = findQuote(text, quote, { before, after, hint: pos });
        if (!found) return { id, state: "unplaced" };
        const moved = { start: String(found.start), end: String(found.end) };
        shown.push({ highlight, at: moved });
        return { id, state: "moved", at: moved, pos: found.start / text.length };
      });
      draw();
      return placements;
    },
    capture,
    clearSelection() { doc.getSelection()?.removeAllRanges(); },
    onSelection(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    async setScale(scale) {
      page.style.fontSize = scale + "em";
      draw();
    },
    async goTo(at) {
      const { top } = rangeOf(at).getBoundingClientRect();
      scroller.scrollTop += top - scroller.getBoundingClientRect().top - scroller.clientHeight / 3;
    },
    destroy() {
      clearTimeout(settling);
      resized.disconnect();
      doc.removeEventListener("selectionchange", selectionChanged);
      listeners.clear();
      scroller.remove();
    },
  };
}
