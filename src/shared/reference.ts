import type { Highlight } from "../contract";
import { fromAreaAnchor, fromPoint } from "./pdf-points";

/** Resolve saved anchors without a view or book file. Never estimate a page from progress. */
export function quoteReference({ at, area, chapter }: Pick<Highlight, "at" | "area" | "chapter">): string | null {
  if (area) {
    const box = fromAreaAnchor(at);
    if (box) return `Page ${box.page}`;
  } else if (at) {
    const start = fromPoint(at.start);
    const end = fromPoint(at.end);
    if (start && end) {
      if (start.page < end.page) return `Pages ${start.page}–${end.page}`;
      if (start.page === end.page && start.char < end.char) return `Page ${start.page}`;
    } else if (!start && !end && at.publisherPages) {
      return at.publisherPages;
    }
  }
  return chapter;
}
