// Positions as EPUB CFIs. They are against the chapter as it is in the file, never against our copy.
import { fromRange, joinIndir, parse, toElement, toRange } from "../../vendor/foliate-js/epubcfi.js";
import type { Point } from "../contract";
import { offsetOf, pieceAt, type Content } from "./content";

/** Escapes characters that have special meaning inside CFI assertions. */
export function escapeCfi(value: string): string {
  return value.replace(/[\^[\](),;=]/g, "^$&");
}

/** A chapter-level position, optionally pointing to an element id inside that chapter. */
export function chapterCfi(chapter: string, id?: string): Point {
  return joinIndir(chapter, id ? `/0[${escapeCfi(id)}]` : "/0");
}

/** A position pointing to a specific element inside a chapter (e.g. a tall illustration). */
export function elementCfi(chapter: string, element: Element): Point {
  if (element === element.ownerDocument.documentElement) return chapterCfi(chapter);
  const range = element.ownerDocument.createRange();
  range.setStart(element, 0);
  return joinIndir(chapter, fromRange(range));
}

/** Reads a chapter-level position created by `chapterCfi`, or null if it isn't one. */
export function chapterPoint(cfi: Point): { step: number; id: string | null } | null {
  if (!/^epubcfi\(.*\)$/s.test(cfi)) return null;
  try {
    const path = parse(cfi);
    if (!Array.isArray(path) || path.length !== 2 || path[1]!.length !== 1 || path[1]![0]!.index !== 0) return null;
    const step = path[0]?.at(-1)?.index ?? -1;
    if (step < 0) return null;
    return { step, id: path[1]![0]!.id ?? null };
  } catch {
    return null;
  }
}

/** The position of an offset in a chapter's text. An end belongs to the character before it, a start to the one after. */
export function toCfi(chapter: string, content: Content, offset: number, atEnd = false): Point {
  const { nodes, starts } = content;
  if (!nodes.length) return chapterCfi(chapter);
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

/** The kept element index targeted by an element CFI, or null if the CFI is not an element position. */
export function elementFromCfi(doc: Document, content: Content, cfi: Point): number | null {
  try {
    const path = parse(cfi);
    if (!Array.isArray(path) || path.length !== 2) return null;
    const local = path[1]!;
    if (!local.length || (local.length === 1 && local[0]!.index === 0)) return null;
    const last = local.at(-1)!;
    if (!(last.index > 0 && last.index % 2 === 0 && last.offset === undefined)) return null;
    const el = toElement(doc, local as never);
    if (!el || el.nodeType !== 1) return null;
    const index = content.elements.indexOf(el);
    return index >= 0 ? index : null;
  } catch {
    return null;
  }
}

/** The offset in the chapter's text, or null if the position doesn't fit the chapter. */
export function fromCfi(doc: Document, content: Content, cfi: Point, atEnd = false): number | null {
  try {
    const path = parse(cfi);
    if (!Array.isArray(path) || path.length !== 2) return null;
    const local = path[1]!;
    if (local.length === 1 && local[0]!.index === 0) {
      const id = local[0]!.id;
      return id ? content.ids.get(id) ?? 0 : 0;
    }
    const last = local.at(-1);
    if (last && last.index > 0 && last.index % 2 === 0 && last.offset === undefined) {
      const el = toElement(doc, local as never);
      return el?.nodeType === 1 ? offsetOf(content.nodes, content, el, 0, atEnd) : null;
    }
    const { startContainer, startOffset } = toRange(doc, path.slice(1));
    return offsetOf(content.nodes, content, startContainer, startOffset, atEnd);
  } catch {
    return null; // an edited position can point anywhere
  }
}
