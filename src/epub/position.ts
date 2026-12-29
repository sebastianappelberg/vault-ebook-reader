// Positions as EPUB CFIs. They are against the chapter as it is in the file, never against our copy.
import { fromRange, joinIndir, parse, toRange } from "../../vendor/foliate-js/epubcfi.js";
import type { Point } from "../contract";
import { offsetOf, pieceAt, type Content } from "./content";

/** The position of an offset in a chapter's text. An end belongs to the character before it, a start to the one after. */
export function toCfi(chapter: string, content: Content, offset: number, atEnd = false): Point {
  const { nodes, starts } = content;
  const piece = pieceAt(starts, atEnd ? Math.max(0, offset - 1) : offset);
  const node = nodes[piece]!;
  const range = node.ownerDocument.createRange();
  range.setStart(node, Math.min(offset - starts[piece]!, node.length));
  return joinIndir(chapter, fromRange(range));
}

/** The chapter's place in the package: it says which chapter a position is in. Null for what isn't a position. */
export function chapterStep(cfi: Point): number | null {
  if (!/^epubcfi\(.*\)$/s.test(cfi)) return null;
  try {
    const path = parse(cfi);
    return Array.isArray(path) ? path[0]?.at(-1)?.index ?? null : null;
  } catch {
    return null;
  }
}

/** The offset in the chapter's text, or null if the position doesn't fit the chapter. */
export function fromCfi(doc: Document, content: Content, cfi: Point, atEnd = false): number | null {
  try {
    const path = parse(cfi);
    if (!Array.isArray(path) || path.length !== 2) return null;
    const { startContainer, startOffset } = toRange(doc, path.slice(1));
    return offsetOf(content.nodes, content, startContainer, startOffset, atEnd);
  } catch {
    return null; // an edited position can point anywhere
  }
}
