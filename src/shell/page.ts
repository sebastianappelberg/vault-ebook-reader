// What the reader has to know of the page on screen and the contract doesn't tell: a view says only what is at the top.
// So this looks at what both views put there: the pages of a PDF, and the chapters of an EPUB in its frame.
import type { Place } from "../contract";

/** How far to the right the text goes, in the window. Null if there is none yet. */
export function rightOfText(container: HTMLElement): number | null {
  const frame = container.querySelector("iframe");
  const column = frame ? frame.contentDocument?.querySelector(".ver-chapter > ver-scope") : container.querySelector(".ver-pdf-page");
  return column ? column.getBoundingClientRect().right + (frame?.getBoundingClientRect().left ?? 0) : null;
}

/** What holds all chapters or pages. Its size changes when the text is laid out anew. Null if it isn't there yet. */
export function layoutOf(container: HTMLElement): Element | null {
  const frame = container.querySelector("iframe");
  return (frame ? frame.contentDocument?.querySelector("main") : container.querySelector(".ver-pdf-pages")) ?? null;
}

/**
 * Whether the book's last text ends on screen, above what covers this much of the bottom, or the book is scrolled to its very end.
 * Not so while the last page or chapter is missing or empty, or has only the message that it can't be shown.
 */
export function isEndInView(container: HTMLElement, covered: number, { pos, page }: Place): boolean {
  const frame = container.querySelector("iframe");
  if (!frame && !container.querySelector(".ver-pdf")) return pos >= 1; // a view that isn't one of ours
  if (!container.offsetHeight) return false;
  const last = frame
    ? frame.contentDocument?.querySelector(".ver-chapter:last-child")
    : container.querySelector(`[data-page="${page?.total}"] > .ver-pdf-page`);
  if (!last) return false;
  const limit = container.getBoundingClientRect().bottom - covered - (frame?.getBoundingClientRect().top ?? 0) + 1; // for rounding
  const { top, bottom } = last.getBoundingClientRect();
  if (pos < 1 && top >= limit) return false;
  if (!last.querySelector(":scope > ver-scope, :scope > .ver-pdf-text") || last.querySelector(":scope > .ver-pdf-failed")) return false;
  if (pos >= 1) return true;
  // From the end, as what is still below is mostly the last. All of it, as a PDF has its text in any order.
  const range = last.ownerDocument.createRange();
  const walker = last.ownerDocument.createTreeWalker(last, NodeFilter.SHOW_TEXT);
  while (walker.lastChild());
  let hasText = false;
  for (let node: Node | null = walker.currentNode; node; node = walker.previousNode()) {
    if (!node.nodeValue?.trim()) continue;
    range.selectNodeContents(node);
    for (const line of range.getClientRects()) {
      if (line.bottom > limit) return false;
      hasText = true;
    }
  }
  return hasText || bottom <= limit;
}
