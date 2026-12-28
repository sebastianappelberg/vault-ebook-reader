// Runs inside the page under test, as `window.testing`: in Obsidian and in the engines' harness page.
// Finds text and highlights in the page and in every frame it can reach, so a test doesn't need to know
// how a view is built. All coordinates are those of the window, ready for mouse and touch.
import { findQuote } from "../../src/anchor";

export interface Place { x: number; y: number }
export interface Rect { left: number; top: number; right: number; bottom: number }
export interface Found {
  /** Just inside the first and the last character: drag from one to the other to select exactly the text. */
  start: Place;
  end: Place;
}

interface Doc { doc: Document; x: number; y: number; clip: Rect }

/** The document and its frames, with where each is on screen. */
function docs(doc = document, x = 0, y = 0, clip: Rect = { left: 0, top: 0, right: innerWidth, bottom: innerHeight }): Doc[] {
  const found: Doc[] = [{ doc, x, y, clip }];
  for (const frame of doc.querySelectorAll("iframe")) {
    const inner = frame.contentDocument;
    if (!inner?.body) continue;
    const { left, top, right, bottom } = frame.getBoundingClientRect();
    found.push(...docs(inner, x + left + frame.clientLeft, y + top + frame.clientTop, {
      left: Math.max(clip.left, x + left), top: Math.max(clip.top, y + top),
      right: Math.min(clip.right, x + right), bottom: Math.min(clip.bottom, y + bottom),
    }));
  }
  return found;
}

/** Where a text is in the page, if it is loaded. Of several places, the one with this number (from 0). */
function rangeOf(quote: string, nth: number): (Doc & { range: Range }) | null {
  for (const place of docs()) {
    const nodes: { node: Text; from: number }[] = [];
    let text = "";
    const walker = place.doc.createTreeWalker(place.doc.querySelector(".ver-book") ?? place.doc.body, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const node = walker.currentNode as Text;
      if (node.parentElement!.closest("script, style") || !node.parentElement!.getClientRects().length) continue;
      nodes.push({ node, from: text.length });
      text += node.data;
    }
    for (let from = 0; ; nth--) {
      const match = findQuote(text.slice(from), quote);
      if (!match) break;
      if (nth === 0) {
        const at = (offset: number) => {
          const { node, from } = nodes.findLast(({ from }) => from <= offset)!;
          return [node, offset - from] as const;
        };
        const range = place.doc.createRange();
        range.setStart(...at(from + match.start));
        const [last, offset] = at(from + match.end - 1);
        range.setEnd(last, offset + 1);
        return { ...place, range };
      }
      from += match.end;
    }
  }
  return null;
}

/** Whether the text is in the page now. A view loads only what is near. */
export function has(quote: string): boolean {
  return rangeOf(quote, 0) !== null;
}

/** Scrolls the text to the middle of the screen. */
export function reveal(quote: string, nth = 0): boolean {
  const place = rangeOf(quote, nth);
  if (!place) return false;
  const start = place.range.startContainer.parentElement!;
  const middle = (place.clip.top + place.clip.bottom) / 2 - place.y;
  for (let box: Element | null = start; box; box = box.parentElement) {
    if (box.scrollHeight > box.clientHeight) box.scrollTop += place.range.getBoundingClientRect().top - middle;
  }
  // A frame that is as tall as its content is scrolled from outside.
  const frame = place.doc.defaultView!.frameElement;
  for (let box = frame?.parentElement ?? null; box; box = box.parentElement) {
    const now = rangeOf(quote, nth)!;
    if (box.scrollHeight > box.clientHeight) box.scrollTop += now.y + now.range.getBoundingClientRect().top - innerHeight / 2;
  }
  return true;
}

/** Where the first and last character of a text are. The text must be on screen already. */
export function locate(quote: string, nth = 0): Found | null {
  const place = rangeOf(quote, nth);
  if (!place) return null;
  const { range, doc, x, y } = place;
  const edge = (node: Node, offset: number, atEnd: boolean): Place => {
    const one = doc.createRange();
    one.setStart(node, offset);
    one.setEnd(node, offset + 1);
    const rect = one.getBoundingClientRect();
    // Which side of a character is its start depends on the character, not on the paragraph.
    const rtl = /[\u0590-\u08ff\ufb1d-\ufefc]/.test(one.toString());
    const inset = Math.min(1, rect.width / 4);
    return { x: x + (rtl === atEnd ? rect.left + inset : rect.right - inset), y: y + (rect.top + rect.bottom) / 2 };
  };
  return {
    start: edge(range.startContainer, range.startOffset, false),
    end: edge(range.endContainer, range.endOffset - 1, true),
  };
}

/** The rectangles of the text itself, one or more for each line, for comparing with highlights. */
export function textRects(quote: string, nth = 0): Rect[] {
  const place = rangeOf(quote, nth);
  if (!place) return [];
  return [...place.range.getClientRects()].map(r => (
    { left: r.left + place.x, top: r.top + place.y, right: r.right + place.x, bottom: r.bottom + place.y }));
}

/** Selects a text without any input, for what comes after a selection by touch. It says nothing about selecting. */
export function selectByScript(quote: string, nth = 0): boolean {
  const place = rangeOf(quote, nth);
  if (!place) return false;
  const selection = place.doc.getSelection()!;
  selection.removeAllRanges();
  selection.addRange(place.range);
  return true;
}

/** What is selected, in whichever document has a selection. */
export function selectedText(): string {
  for (const { doc } of docs()) {
    const text = doc.getSelection()?.toString();
    if (text) return text;
  }
  return "";
}

/** The drawn rectangles of each highlight, by its id. */
export function highlights(): Record<string, Rect[]> {
  const found: Record<string, Rect[]> = {};
  for (const { doc, x, y } of docs()) {
    for (const box of doc.querySelectorAll<HTMLElement>("[data-highlight]")) {
      const { left, top, right, bottom } = box.getBoundingClientRect();
      (found[box.dataset.highlight!] ??= []).push({ left: left + x, top: top + y, right: right + x, bottom: bottom + y });
    }
  }
  return found;
}
