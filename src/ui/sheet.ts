// What slides over the book or the library: from below on a phone, in the middle or at the side elsewhere.
import { iconButton } from "./controls";
import { logError } from "./log";
import { isolateTouch } from "./touch";

export interface SheetOptions {
  /** Shown at the top, and read out. */
  title: string;
  /** Where it is on a wide screen: in the middle, or along the whole right side. On a narrow one it comes from below. */
  wide?: "center" | "side";
  /** On a narrow screen, almost as tall as the screen, whatever is in it. */
  tall?: boolean;
  /** What is behind isn't darkened, as when the effect of a setting is to be seen. It still can't be touched. */
  clear?: boolean;
  /**
   * Fills the sheet, and may return what gets the focus. That happens within the tap that opened the sheet, as an
   * iPhone shows its keyboard only then.
   */
  content(body: HTMLElement, sheet: Sheet): HTMLElement | void;
  /** Asked before the owner closes it, to save what was typed, say. The sheet stays if it says false or fails. */
  beforeClose?(): boolean | Promise<boolean>;
  /** Once it is gone, however that came. */
  onClose?(): void;
}

export interface Sheet {
  readonly element: HTMLElement;
  readonly body: HTMLElement;
  /** As the owner would: asks `beforeClose`. False if it stays open. */
  close(): Promise<boolean>;
  /** Takes it away without asking, as when the book is closed. */
  destroy(): void;
}

/** Narrower than this, a sheet comes from below. */
const NARROW = 600;
/** This far, or this fast (pixels per millisecond), a swipe closes it. */
const FAR = 90;
const FAST = 0.5;
/** Before this far, a touch may still become a scroll or a tap. */
const DECIDED = 8;

const FOCUSABLE = "button, input, select, textarea, a[href], [tabindex]:not([tabindex='-1']), [contenteditable='true']";
/** What needs a finger's movement itself. */
const OWN_TOUCH = "input, textarea, select, [contenteditable='true']";

/** What Obsidian can show on top of a sheet and closes with Escape itself, without marking the key as used. */
const ABOVE = ".menu, .modal-container, .suggestion-container";

/** The open ones, the last on top. */
const open: Sheet[] = [];

/**
 * Opens a sheet over the window that `near` is in. It closes by its button, by Escape, by a tap beside it and by a
 * swipe back to where it came from, and then gives the focus back. It keeps clear of the keyboard and of the screen's
 * edges that a phone needs.
 */
export function openSheet(near: HTMLElement, options: SheetOptions): Sheet {
  const { title, wide = "center", tall = false, clear = false, content, beforeClose, onClose } = options;
  const doc = near.ownerDocument;
  const win = doc.defaultView! as Window & typeof globalThis;
  const focused = doc.activeElement;
  const undo: (() => void)[] = [];
  const on = (target: EventTarget, type: string, listener: (event: any) => void, options?: AddEventListenerOptions) => {
    target.addEventListener(type, listener, options);
    undo.push(() => target.removeEventListener(type, listener, options));
  };
  const make = (parent: HTMLElement, tag: string, className: string) => {
    const element = doc.createElement(tag);
    element.className = className;
    parent.append(element);
    return element;
  };

  const layer = doc.createElement("div");
  layer.className = `ver-sheet-layer is-${wide}`;
  layer.classList.toggle("is-tall", tall);
  layer.classList.toggle("is-clear", clear);
  const beside = make(layer, "div", "ver-sheet-beside");
  const panel = make(layer, "div", "ver-sheet");
  panel.setAttribute("role", "dialog");
  panel.setAttribute("aria-modal", "true");
  panel.setAttribute("aria-label", title);
  panel.tabIndex = -1;
  const header = make(panel, "div", "ver-sheet-header");
  make(header, "div", "ver-sheet-title").textContent = title;
  iconButton(header, { icon: "x", label: "Close", onClick: () => void sheet.close() });
  const body = make(panel, "div", "ver-sheet-body");

  let gone = false;
  let closing: Promise<boolean> | null = null;
  const mayClose = async () => {
    try {
      return gone || !beforeClose || await beforeClose();
    } catch (error) {
      logError("a sheet can't be closed", error);
      return false;
    }
  };
  const sheet: Sheet = {
    element: panel,
    body,
    close: () => closing ??= mayClose().then(may => {
      closing = null;
      if (may) sheet.destroy();
      return may;
    }),
    destroy() {
      if (gone) return;
      gone = true;
      for (const step of undo.splice(0)) step();
      open.splice(open.indexOf(sheet), 1);
      const hadFocus = layer.contains(doc.activeElement) || doc.activeElement === doc.body;
      layer.remove();
      if (hadFocus && focused?.isConnected && focused !== doc.body) (focused as HTMLElement).focus?.({ preventScroll: true });
      onClose?.();
    },
  };

  // Only a tap that began there: a selection can be dragged out of the sheet, and a tap can have opened it just now.
  let pressed = false;
  on(layer, "pointerdown", event => { pressed = event.target === beside; });
  on(beside, "click", () => { if (pressed) void sheet.close(); });

  let uncovered = -1;
  const above = new win.MutationObserver(changes => {
    if (changes.some(({ removedNodes }) => [...removedNodes].some(node => node instanceof win.Element && node.matches(ABOVE)))) uncovered = win.performance.now();
  });
  above.observe(doc.body, { childList: true });
  undo.push(() => above.disconnect());
  /** Whether something is on top of the sheet, or was until this key. */
  const isCovered = ({ timeStamp }: Event) => uncovered >= timeStamp || !!doc.querySelector(ABOVE);

  // Not while capturing: then it would come before what is on top.
  on(doc, "keydown", (event: KeyboardEvent) => {
    if (open.at(-1) !== sheet || event.defaultPrevented || event.isComposing || isCovered(event)) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      void sheet.close();
    } else if (event.key === "Tab") {
      event.preventDefault();
      nextStop(panel, doc.activeElement, event.shiftKey)?.focus();
    }
  });

  const isNarrow = () => layer.classList.contains("is-narrow");
  /** The width, and how much of the bottom the keyboard covers, unless Obsidian has made the window smaller for it. */
  const fit = () => {
    layer.classList.toggle("is-narrow", layer.clientWidth < NARROW);
    const { visualViewport: visible, innerHeight } = win;
    const told = parseFloat(win.getComputedStyle(doc.documentElement).getPropertyValue("--keyboard-height")) || 0;
    // Zoomed in, the visible part says nothing about a keyboard.
    const seen = visible && Math.abs(visible.scale - 1) < 0.01 ? visible.offsetTop + visible.height : innerHeight;
    const covered = Math.max(0, layer.getBoundingClientRect().bottom - Math.min(seen, innerHeight - told));
    // The bars of a browser come and go by a few pixels.
    layer.classList.toggle("has-keyboard", covered > 60);
    layer.style.setProperty("--ver-keyboard", `${covered > 60 ? Math.round(covered) : 0}px`);
  };
  on(win, "resize", fit);
  // Obsidian's app sends these. When it sets its variable isn't said, so look again a moment later.
  for (const type of ["keyboardWillShow", "keyboardDidShow", "keyboardWillHide", "keyboardDidHide"]) {
    on(win, type, () => {
      fit();
      win.setTimeout(() => { if (!gone) fit(); }, 50);
    });
  }
  if (win.visualViewport) for (const type of ["resize", "scroll"]) on(win.visualViewport, type, fit);

  undo.push(isolateTouch(layer), swipeAway(panel, header, () => (isNarrow() || wide === "center" ? "down" : "right"), () => void sheet.close()));

  open.push(sheet);
  // Over a part of the page that fills the screen, only what is in that part is shown.
  (doc.fullscreenElement ?? doc.body).append(layer);
  fit();
  ((content(body, sheet) as HTMLElement | undefined) ?? panel).focus({ preventScroll: true });
  return sheet;
}

/**
 * Where Tab goes from here, round and round within the panel. Not left to the browser, as each has its own idea of what
 * the last stop is: Safari passes over buttons. As everywhere, radio buttons of a group are one stop, at the chosen one.
 */
function nextStop(panel: HTMLElement, from: Element | null, back: boolean): HTMLElement | undefined {
  const groupOf = (element: Element | null) => (element?.matches("input[type='radio'][name]") ? (element as HTMLInputElement).name : null);
  const all = [...panel.querySelectorAll<HTMLElement>(FOCUSABLE)]
    .filter(element => !element.matches(":disabled, [tabindex^='-']") && element.getClientRects().length > 0);
  const chosen = new Set(all.filter(element => element.matches(":checked")).map(groupOf));
  const stops = all.filter(element => groupOf(element) === null || !chosen.has(groupOf(element)) || element.matches(":checked"));
  if (back) stops.reverse();
  const isBeyond = (stop: HTMLElement) => !!from && (groupOf(stop) === null || groupOf(stop) !== groupOf(from))
    && !!(from.compareDocumentPosition(stop) & (back ? 2 : 4)) && !stop.contains(from); // DOCUMENT_POSITION_PRECEDING and _FOLLOWING
  return stops.find(isBeyond) ?? stops[0];
}

/** Has the panel follow a finger towards the edge it came from, and closes it if that was far or fast enough. */
function swipeAway(panel: HTMLElement, header: HTMLElement, direction: () => "down" | "right", close: () => void): () => void {
  let start: { x: number; y: number; time: number; free: boolean } | null = null;
  /** Once the touch is a swipe. */
  let moved: number | null = null;

  const begin = (event: TouchEvent) => {
    end(false);
    const [touch, second] = event.touches;
    const target = event.target as Element;
    if (!touch || second || target.closest(OWN_TOUCH)) return;
    // What can still be scrolled back is scrolled back first.
    let free = true;
    for (let box: Element | null = target; box && box !== panel; box = box.parentElement) {
      if (direction() === "down" ? box.scrollTop > 0 : box.scrollLeft > 0) free = false;
    }
    start = { x: touch.clientX, y: touch.clientY, time: event.timeStamp, free: free || header.contains(target) };
  };
  const move = (event: TouchEvent) => {
    const touch = event.touches[0];
    if (!start || !touch) return;
    if (event.touches.length > 1) return end(false);
    const down = direction() === "down";
    const [x, y] = [touch.clientX - start.x, touch.clientY - start.y];
    const [along, across] = down ? [y, x] : [x, y];
    if (moved === null) {
      if (Math.hypot(x, y) < DECIDED) return;
      if (!start.free || along < 1.5 * Math.abs(across)) {
        start = null; // a scroll, or nothing of ours
        return;
      }
      panel.classList.add("is-swiped");
    }
    if (event.cancelable) event.preventDefault();
    moved = Math.max(0, along);
    panel.style.transform = down ? `translateY(${moved}px)` : `translateX(${moved}px)`;
  };
  const end = (done: boolean, time = 0) => {
    const closes = done && start && moved !== null && (moved > FAR || moved > 3 * DECIDED && moved / Math.max(1, time - start.time) > FAST);
    start = moved = null;
    panel.classList.remove("is-swiped");
    panel.style.transform = "";
    if (closes) close();
  };
  const listeners: [string, (event: any) => void][] = [
    ["touchstart", begin], ["touchmove", move],
    ["touchend", (event: TouchEvent) => end(true, event.timeStamp)], ["touchcancel", () => end(false)],
  ];
  for (const [type, listener] of listeners) panel.addEventListener(type, listener, { passive: type !== "touchmove" });
  return () => { for (const [type, listener] of listeners) panel.removeEventListener(type, listener); };
}
