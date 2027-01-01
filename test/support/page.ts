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

/** The part of a document that holds the book: of several tabs, the one that is on screen. */
const bookIn = (doc: Document) => {
  const books = [...doc.querySelectorAll<HTMLElement>(".ver-book")];
  return books.find(book => book.offsetParent) ?? books[0] ?? doc.body;
};

/** Where a text is in the page, if it is loaded. Of several loaded places, the one with this number (from 0). */
function rangeOf(quote: string, nth: number): (Doc & { range: Range }) | null {
  for (const place of docs()) {
    const nodes: { node: Text; from: number }[] = [];
    let text = "";
    const walker = place.doc.createTreeWalker(bookIn(place.doc), NodeFilter.SHOW_TEXT);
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

/** Scrolls the text to the middle of the screen, if it is loaded. */
function reveal(quote: string, nth: number): boolean {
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

/** Where the first and last character of a text are now, if it is loaded. */
function measure(quote: string, nth: number): Found | null {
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

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** What scrolls the book, inside a frame or around it: whatever has the most to scroll. */
function scroller(): Element | null {
  let best: Element | null = null;
  let most = 1; // rounding can leave a pixel
  for (const { doc } of docs()) {
    const view = doc.defaultView!;
    const boxes = [...bookIn(doc).querySelectorAll("*")].filter(box => /auto|scroll/.test(view.getComputedStyle(box).overflowY));
    if (view.frameElement && doc.scrollingElement) boxes.push(doc.scrollingElement);
    for (const box of boxes) {
      const hidden = box.scrollHeight - box.clientHeight;
      if (box.clientHeight && hidden > most) {
        best = box;
        most = hidden;
      }
    }
  }
  return best;
}

/** Whether any of the book's text is on screen. Not so where a part of it is still loading. */
function textOnScreen(): boolean {
  return docs().some(({ doc, x, y, clip }) => {
    const book = bookIn(doc);
    const range = doc.createRange();
    const walker = doc.createTreeWalker(book, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      if (!(walker.currentNode as Text).data.trim()) continue;
      range.selectNodeContents(walker.currentNode);
      const { left, top, right, bottom } = range.getBoundingClientRect();
      if (right > left && y + bottom > clip.top && y + top < clip.bottom && x + right > clip.left && x + left < clip.right) return true;
    }
    return false;
  });
}

/** Whether a page of a PDF is on screen and still empty, also while the one beside it has its text already. */
function pageOnItsWay(): boolean {
  return [...document.querySelectorAll(".ver-book [data-page]")].some(page => {
    const { top, bottom } = page.getBoundingClientRect();
    return bottom > 0 && top < innerHeight && !page.querySelector(".ver-pdf-text") && !page.textContent; // or why it can't be shown
  });
}

/** Reveals a text, scrolling on through the book until it is loaded, and from the top again after the end. */
async function seek(quote: string, nth: number): Promise<boolean> {
  for (let ends = 0; ; ) {
    // What was scrolled to may take a moment to load. Some places have no text, only a picture, say.
    for (let i = 0; i < 20 && !rangeOf(quote, nth) && (!textOnScreen() || pageOnItsWay()); i++) await sleep(50);
    if (reveal(quote, nth)) return true;
    const box = scroller();
    if (!box) return false;
    const before = box.scrollTop;
    box.scrollTop += box.clientHeight * 0.8;
    if (box.scrollTop <= before) {
      if (++ends === 2) return false;
      box.scrollTop = 0;
    }
    await sleep(30); // for the view to hear of it
  }
}

/**
 * Brings a text to the middle of the screen and says where it is once it no longer moves. The text needn't be
 * loaded: like a reader, this scrolls through the book to find it. `nth` counts only the places that are loaded
 * together, so in a view that frees what is far it can't tell places in different chapters apart.
 */
export async function locate(quote: string, nth = 0): Promise<Found> {
  let last = "";
  for (const end = Date.now() + 15000; Date.now() < end; await sleep(100)) {
    if (!last && !await seek(quote, nth)) continue;
    const found = measure(quote, nth);
    if (found && JSON.stringify(found) === last) return found;
    last = found ? JSON.stringify(found) : "";
  }
  throw new Error(`"${quote}" isn't in the book, or doesn't stay in place`);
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

/**
 * The middle of a button, choice, slider or link of the plugin or of Obsidian, by its label or its whole text. Null
 * while it isn't there, or something covers it. Of several, the last, which is the one on top.
 */
export function control(label: string): Place | null {
  const all = document.querySelectorAll<HTMLElement>("button, label, a, input, textarea, .menu-item, [role=button], [aria-label]");
  for (const element of [...all].reverse()) {
    if ((element.getAttribute("aria-label") ?? element.textContent.trim()) !== label) continue;
    const { left, top, width, height } = element.getBoundingClientRect();
    const place = { x: left + width / 2, y: top + height / 2 };
    if (width && height && element.contains(document.elementFromPoint(place.x, place.y))) return place;
  }
  return null;
}

export interface SheetSeen extends Rect { title: string; text: string; narrow: boolean }

/** The sheet on top, once it no longer moves in. Null if there is none. */
export function sheet(): SheetSeen | null {
  const panel = [...document.querySelectorAll<HTMLElement>(".ver-sheet")].at(-1);
  if (!panel || panel.getAnimations().length) return null;
  const { left, top, right, bottom } = panel.getBoundingClientRect();
  return {
    left, top, right, bottom, title: panel.getAttribute("aria-label")!, text: panel.querySelector<HTMLElement>(".ver-sheet-body")!.innerText,
    narrow: panel.parentElement!.classList.contains("is-narrow"),
  };
}

let touched: { target: EventTarget; view: Window; x: number; y: number } | null = null;

/**
 * Made-up touch events, for WebKit, which Playwright gives only taps. They reach our listeners as real ones do, but the
 * browser itself does nothing with them: it neither scrolls nor clicks.
 */
export function touch(type: "touchstart" | "touchmove" | "touchend", places: Place[]) {
  if (type === "touchstart" || !touched) {
    const [{ x, y }] = places as [Place];
    const under = docs().findLast(({ doc, clip }) => clip.left <= x && x < clip.right && clip.top <= y && y < clip.bottom
      && (doc === document || document.elementFromPoint(x, y)?.tagName === "IFRAME"))!;
    const target = under.doc.elementFromPoint(x - under.x, y - under.y) ?? under.doc.documentElement;
    touched = { target, view: under.doc.defaultView!, x: under.x, y: under.y };
  }
  const { target, view, x: left, y: top } = touched;
  const touches = places.map(({ x, y }, identifier) => ({ identifier, target, clientX: x - left, clientY: y - top }));
  const event = new (view as Window & typeof globalThis).Event(type, { bubbles: true, cancelable: true, composed: true });
  Object.defineProperties(event, { touches: { value: touches }, targetTouches: { value: touches }, changedTouches: { value: touches } });
  target.dispatchEvent(event);
  if (type === "touchend" && !places.length) touched = null;
}
