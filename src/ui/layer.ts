import type { Color } from "../contract";
import type { Box } from "./rects";

/** Solid, because the layer as a whole is see-through. */
export const COLORS: Record<Color, string> = {
  yellow: "#ffd000",
  green: "#3ecf5e",
  blue: "#3da5ff",
  red: "#ff5c5c",
  purple: "#b073ff",
};

export interface HighlightLayer {
  readonly element: HTMLElement;
  /** Draws a highlight in place of what this id had before. The rectangles are as lineRects gives them now. */
  draw(id: string, color: Color, boxes: readonly Box[]): void;
  remove(id: string): void;
  clear(): void;
  destroy(): void;
}

export interface LayerOptions {
  /** "multiply" keeps black text black, for pages that are always white. Default "normal". */
  blend?: "normal" | "multiply";
}

/**
 * A layer over the text of `parent`, which must be positioned (relative, say) and scroll with its text.
 * It never takes a touch or a click. Highlights that overlap don't get darker. The styles are inline, so
 * that it works inside a frame too. Each rectangle has its highlight's id in `data-highlight`.
 *
 * Draw again when the text has moved within `parent`: after a change of scale or width, and once late
 * fonts and images are there. Scrolling needs nothing.
 */
export function createHighlightLayer(parent: HTMLElement, { blend = "normal" }: LayerOptions = {}): HighlightLayer {
  const doc = parent.ownerDocument;
  const element = doc.createElement("div");
  element.className = "ver-highlights";
  element.setAttribute("aria-hidden", "true");
  Object.assign(element.style, {
    position: "absolute", inset: "0", margin: "0", padding: "0", border: "0", overflow: "hidden", zIndex: "1",
    pointerEvents: "none", userSelect: "none", webkitUserSelect: "none", opacity: "0.4", mixBlendMode: blend,
  });
  parent.append(element);
  const drawn = new Map<string, HTMLElement[]>();

  const remove = (id: string) => {
    for (const box of drawn.get(id) ?? []) box.remove();
    drawn.delete(id);
  };

  return {
    element,
    draw(id, color, boxes) {
      remove(id);
      const origin = element.getBoundingClientRect();
      // Differs from 1 if a parent is zoomed with a CSS transform.
      const scaleX = origin.width / element.offsetWidth || 1;
      const scaleY = origin.height / element.offsetHeight || 1;
      const added = boxes.map(({ left, top, right, bottom }) => {
        const box = doc.createElement("div");
        box.dataset.highlight = id;
        Object.assign(box.style, {
          position: "absolute", backgroundColor: COLORS[color], borderRadius: "2px",
          left: (left - origin.left) / scaleX + "px", top: (top - origin.top) / scaleY + "px",
          width: (right - left) / scaleX + "px", height: (bottom - top) / scaleY + "px",
        });
        return box;
      });
      element.append(...added);
      drawn.set(id, added);
    },
    remove,
    clear() { for (const id of [...drawn.keys()]) remove(id); },
    destroy() {
      drawn.clear();
      element.remove();
    },
  };
}
