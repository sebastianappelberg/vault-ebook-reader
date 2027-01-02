// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { showGuardedMenu } from "../src/ui/menu";

interface FakeMenu {
  element: HTMLElement | null;
  hide: ReturnType<typeof vi.fn<() => void>>;
  onHide(cb: () => void): void;
  triggerHide(): void;
}

function makeMenu(doc: Document, { mount = true, delayHide = false } = {}): { menu: FakeMenu; show: () => void } {
  let onHideCb: (() => void) | null = null;
  const menu: FakeMenu = {
    element: null,
    hide: vi.fn(() => {
      if (!delayHide) menu.triggerHide();
    }),
    onHide(cb: () => void) {
      onHideCb = cb;
    },
    triggerHide() {
      menu.element?.remove();
      menu.element = null;
      const cb = onHideCb;
      onHideCb = null;
      cb?.();
    },
  };
  const show = () => {
    if (!mount) return;
    const el = doc.createElement("div");
    el.className = "menu";
    const item = doc.createElement("button");
    item.className = "menu-item";
    item.textContent = "Action";
    el.append(item);
    doc.body.append(el);
    menu.element = el;
  };
  return { menu, show };
}

function mouse(target: EventTarget, type: string, detail = 1): boolean {
  const win = (target as Node).ownerDocument?.defaultView ?? window;
  if (type.startsWith("pointer")) {
    return target.dispatchEvent(new win.PointerEvent(type, { bubbles: true, cancelable: true, pointerType: "mouse", button: 0 }));
  }
  return target.dispatchEvent(new win.MouseEvent(type, { bubbles: true, cancelable: true, button: 0, detail }));
}

function touch(target: EventTarget, type: string): boolean {
  const win = (target as Node).ownerDocument?.defaultView ?? window;
  return target.dispatchEvent(new win.Event(type, { bubbles: true, cancelable: true }));
}

function pointerTouch(target: EventTarget, type: string): boolean {
  const win = (target as Node).ownerDocument?.defaultView ?? window;
  return target.dispatchEvent(new win.PointerEvent(type, { bubbles: true, cancelable: true, pointerType: "touch" }));
}

afterEach(() => {
  document.body.replaceChildren();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("showGuardedMenu", () => {
  it("consumes a desktop mouse outside press through its click and lets the second press pass", () => {
    const outside = document.body.appendChild(document.createElement("button"));
    const clicks: number[] = [];
    const downs: string[] = [];
    outside.addEventListener("pointerdown", () => downs.push("pointerdown"));
    outside.addEventListener("mousedown", () => downs.push("mousedown"));
    outside.addEventListener("pointerup", () => downs.push("pointerup"));
    outside.addEventListener("mouseup", () => downs.push("mouseup"));
    outside.addEventListener("click", e => clicks.push(e.detail));

    const { menu, show } = makeMenu(document, { delayHide: true });
    showGuardedMenu(document, menu, show);

    expect([
      mouse(outside, "pointerdown"),
      mouse(outside, "mousedown"),
      mouse(outside, "pointerup"),
      mouse(outside, "mouseup"),
      mouse(outside, "click", 1),
    ]).toEqual([false, false, false, false, false]);
    expect(menu.hide).toHaveBeenCalledOnce();
    expect(downs).toEqual([]);
    expect(clicks).toEqual([]);

    // Second press passes straight through immediately.
    expect([
      mouse(outside, "pointerdown"),
      mouse(outside, "mousedown"),
      mouse(outside, "pointerup"),
      mouse(outside, "mouseup"),
      mouse(outside, "click", 1),
    ]).toEqual([true, true, true, true, true]);
    expect(downs).toEqual(["pointerdown", "mousedown", "pointerup", "mouseup"]);
    expect(clicks).toEqual([1]);
  });

  it("guards an outside press inside a same-origin iframe even when parent window blurs", () => {
    const frame = document.body.appendChild(document.createElement("iframe"));
    const frameDoc = frame.contentDocument!;
    const frameTarget = frameDoc.body.appendChild(frameDoc.createElement("p"));
    frameTarget.textContent = "Chapter text";
    const clicks: string[] = [];
    const downs: string[] = [];
    frameTarget.addEventListener("pointerdown", () => downs.push("pd"));
    frameTarget.addEventListener("mousedown", () => downs.push("md"));
    frameTarget.addEventListener("click", () => clicks.push("click"));

    const { menu, show } = makeMenu(document, { delayHide: true });
    showGuardedMenu(document, menu, show);

    // First press inside the iframe; parent window blurs as focus shifts to iframe.
    expect(mouse(frameTarget, "pointerdown")).toBe(false);
    expect(menu.hide).toHaveBeenCalledOnce();
    window.dispatchEvent(new window.FocusEvent("blur"));
    expect(mouse(frameTarget, "mousedown")).toBe(false);
    expect(mouse(frameTarget, "pointerup")).toBe(false);
    expect(mouse(frameTarget, "mouseup")).toBe(false);
    expect(mouse(frameTarget, "click", 1)).toBe(false);
    expect(downs).toEqual([]);
    expect(clicks).toEqual([]);

    // Second press inside the iframe passes through immediately.
    expect(mouse(frameTarget, "pointerdown")).toBe(true);
    expect(mouse(frameTarget, "mousedown")).toBe(true);
    expect(mouse(frameTarget, "pointerup")).toBe(true);
    expect(mouse(frameTarget, "mouseup")).toBe(true);
    expect(mouse(frameTarget, "click", 1)).toBe(true);
    expect(downs).toEqual(["pd", "md"]);
    expect(clicks).toEqual(["click"]);
  });

  it("ignores cross-origin iframes whose contentDocument throws", () => {
    const frame = document.body.appendChild(document.createElement("iframe"));
    Object.defineProperty(frame, "contentDocument", {
      get() { throw new DOMException("blocked", "SecurityError"); },
    });
    const { menu, show } = makeMenu(document);
    expect(() => showGuardedMenu(document, menu, show)).not.toThrow();
    const outside = document.body.appendChild(document.createElement("div"));
    expect(mouse(outside, "pointerdown")).toBe(false);
    expect(menu.hide).toHaveBeenCalledOnce();
  });

  it("handles Chromium touch order (pointerdown before touchstart) and releases immediately on press 2", () => {
    vi.useFakeTimers();
    const outside = document.body.appendChild(document.createElement("button"));
    const clicks: number[] = [];
    outside.addEventListener("click", () => clicks.push(1));

    const { menu, show } = makeMenu(document, { delayHide: true });
    showGuardedMenu(document, menu, show);

    expect([
      pointerTouch(outside, "pointerdown"),
      touch(outside, "touchstart"),
      touch(outside, "touchmove"),
      pointerTouch(outside, "pointerup"),
      touch(outside, "touchend"),
    ]).toEqual([false, false, false, false, false]);
    expect(menu.hide).toHaveBeenCalledOnce();

    // Press 2 within 500 ms passes immediately.
    expect(pointerTouch(outside, "pointerdown")).toBe(true);
    expect(touch(outside, "touchstart")).toBe(true);
    expect(mouse(outside, "click", 1)).toBe(true);
    expect(clicks).toEqual([1]);
  });

  it("handles WebKit/iOS touch order (touchstart before pointerdown) and releases immediately on press 2", () => {
    vi.useFakeTimers();
    const outside = document.body.appendChild(document.createElement("button"));
    const downs: string[] = [];
    outside.addEventListener("pointerdown", () => downs.push("pd"));
    outside.addEventListener("touchstart", () => downs.push("ts"));

    const { menu, show } = makeMenu(document, { delayHide: true });
    showGuardedMenu(document, menu, show);

    expect([
      touch(outside, "touchstart"),
      pointerTouch(outside, "pointerdown"), // companion pointerdown of press 1
      touch(outside, "touchmove"),
      touch(outside, "touchend"),
      pointerTouch(outside, "pointerup"),
    ]).toEqual([false, false, false, false, false]);
    expect(menu.hide).toHaveBeenCalledOnce();
    expect(downs).toEqual([]);

    // Press 2 within 500 ms (touchstart first) passes immediately.
    expect(touch(outside, "touchstart")).toBe(true);
    expect(pointerTouch(outside, "pointerdown")).toBe(true);
    expect(downs).toEqual(["ts", "pd"]);
  });

  it("clears release guard after 500 ms if no click follows lift", () => {
    vi.useFakeTimers();
    const outside = document.body.appendChild(document.createElement("button"));
    const { menu, show } = makeMenu(document);
    showGuardedMenu(document, menu, show);
    expect(mouse(outside, "pointerdown")).toBe(false);
    expect(mouse(outside, "pointerup")).toBe(false);
    vi.advanceTimersByTime(500);
    expect(mouse(outside, "click", 1)).toBe(true);
  });

  it("ignores presses inside the menu and disarms immediately on item activation despite delayed onHide", () => {
    const outside = document.body.appendChild(document.createElement("button"));
    const { menu, show } = makeMenu(document, { delayHide: true });
    const guard = showGuardedMenu(document, menu, show);
    const item = menu.element!.querySelector(".menu-item")!;

    expect(mouse(item, "pointerdown")).toBe(true);
    expect(menu.hide).not.toHaveBeenCalled();

    guard.disarm();
    expect(mouse(outside, "pointerdown")).toBe(true);
    expect(menu.hide).not.toHaveBeenCalled();
  });

  it("disarms when onHide runs and forwards caller onHide", () => {
    const outside = document.body.appendChild(document.createElement("button"));
    const onHide = vi.fn();
    const { menu, show } = makeMenu(document);
    showGuardedMenu(document, menu, show, { onHide });

    menu.triggerHide();
    expect(onHide).toHaveBeenCalledOnce();
    expect(mouse(outside, "pointerdown")).toBe(true);
    expect(menu.hide).not.toHaveBeenCalled();
  });

  it("preserves keyboard activation (detail === 0) during release window", () => {
    const outside = document.body.appendChild(document.createElement("button"));
    const clicks: number[] = [];
    outside.addEventListener("click", e => clicks.push(e.detail));

    const { menu, show } = makeMenu(document);
    showGuardedMenu(document, menu, show);
    expect(mouse(outside, "pointerdown")).toBe(false);
    expect(mouse(outside, "pointerup")).toBe(false);
    expect(mouse(outside, "click", 0)).toBe(true);
    expect(clicks).toEqual([0]);
    expect(mouse(outside, "click", 1)).toBe(false);
    expect(clicks).toEqual([0]);
  });

  it("suppresses contextmenu and auxclick on outside right-click", () => {
    const outside = document.body.appendChild(document.createElement("div"));
    const { menu, show } = makeMenu(document);
    showGuardedMenu(document, menu, show);

    expect(mouse(outside, "pointerdown")).toBe(false);
    expect(outside.dispatchEvent(new window.MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 }))).toBe(false);
    expect(outside.dispatchEvent(new window.MouseEvent("auxclick", { bubbles: true, cancelable: true, button: 2 }))).toBe(false);
    expect(menu.hide).toHaveBeenCalledOnce();
    // auxclick cleared the release guard, so the next press passes.
    expect(mouse(outside, "pointerdown")).toBe(true);
  });

  it("leaves OS-native menus (no new .menu) alone even with an older closing .menu in DOM", () => {
    const closing = document.body.appendChild(document.createElement("div"));
    closing.className = "menu";
    const outside = document.body.appendChild(document.createElement("button"));
    const onHide = vi.fn();
    const { menu, show } = makeMenu(document, { mount: false });
    showGuardedMenu(document, menu, show, { onHide });

    expect(mouse(outside, "pointerdown")).toBe(true);
    expect(menu.hide).not.toHaveBeenCalled();
    menu.triggerHide();
    expect(onHide).toHaveBeenCalledOnce();
  });

  it("cleans up listeners if show() throws", () => {
    const outside = document.body.appendChild(document.createElement("button"));
    const { menu } = makeMenu(document);
    expect(() => showGuardedMenu(document, menu, () => { throw new Error("boom"); })).toThrow("boom");
    expect(mouse(outside, "pointerdown")).toBe(true);
    expect(menu.hide).not.toHaveBeenCalled();
  });

  it("handles synthetic non-bubbling pointerdown dispatched directly on document", () => {
    const { menu, show } = makeMenu(document);
    showGuardedMenu(document, menu, show);
    expect(document.dispatchEvent(new window.Event("pointerdown", { cancelable: true }))).toBe(false);
    expect(menu.hide).toHaveBeenCalledOnce();
  });

  it("guards a same-origin iframe appended after the menu opens", () => {
    const { menu, show } = makeMenu(document, { delayHide: true });
    showGuardedMenu(document, menu, show);

    const frame = document.body.appendChild(document.createElement("iframe"));
    const frameDoc = frame.contentDocument!;
    const frameTarget = frameDoc.body.appendChild(frameDoc.createElement("p"));
    frameTarget.textContent = "Loaded chapter";
    const clicks: number[] = [];
    frameTarget.addEventListener("click", e => clicks.push(e.detail));

    expect([
      mouse(frameTarget, "pointerdown"),
      mouse(frameTarget, "mousedown"),
      mouse(frameTarget, "pointerup"),
      mouse(frameTarget, "mouseup"),
      mouse(frameTarget, "click", 1),
    ]).toEqual([false, false, false, false, false]);
    expect(menu.hide).toHaveBeenCalledOnce();
    expect(clicks).toEqual([]);

    // Second press passes through to the loaded iframe.
    expect([
      mouse(frameTarget, "pointerdown"),
      mouse(frameTarget, "mousedown"),
      mouse(frameTarget, "pointerup"),
      mouse(frameTarget, "mouseup"),
      mouse(frameTarget, "click", 1),
    ]).toEqual([true, true, true, true, true]);
    expect(clicks).toEqual([1]);
  });

  it("guards an iframe appended inside a wrapper element and handles subsequent iframe load events", async () => {
    const { menu, show } = makeMenu(document, { delayHide: true });
    showGuardedMenu(document, menu, show);

    const wrapper = document.createElement("div");
    const frame = document.createElement("iframe");
    wrapper.append(frame);
    document.body.append(wrapper);
    await Promise.resolve(); // allow MutationObserver callback to run

    // Simulate srcdoc reload firing a load event on the iframe.
    frame.dispatchEvent(new window.Event("load"));

    const frameDoc = frame.contentDocument!;
    const frameTarget = frameDoc.body.appendChild(frameDoc.createElement("p"));
    const clicks: number[] = [];
    frameTarget.addEventListener("click", e => clicks.push(e.detail));

    expect(mouse(frameTarget, "pointerdown")).toBe(false);
    expect(mouse(frameTarget, "mousedown")).toBe(false);
    expect(mouse(frameTarget, "pointerup")).toBe(false);
    expect(mouse(frameTarget, "mouseup")).toBe(false);
    expect(mouse(frameTarget, "click", 1)).toBe(false);
    expect(menu.hide).toHaveBeenCalledOnce();
    expect(clicks).toEqual([]);

    expect(mouse(frameTarget, "pointerdown")).toBe(true);
    expect(mouse(frameTarget, "click", 1)).toBe(true);
    expect(clicks).toEqual([1]);
  });

  it("guards a nested late-created iframe inside an existing same-origin iframe", () => {
    const outer = document.body.appendChild(document.createElement("iframe"));
    const outerDoc = outer.contentDocument!;

    const { menu, show } = makeMenu(document, { delayHide: true });
    showGuardedMenu(document, menu, show);

    const inner = outerDoc.body.appendChild(outerDoc.createElement("iframe"));
    const innerDoc = inner.contentDocument!;
    const innerTarget = innerDoc.body.appendChild(innerDoc.createElement("p"));
    const clicks: number[] = [];
    innerTarget.addEventListener("click", e => clicks.push(e.detail));

    expect(mouse(innerTarget, "pointerdown")).toBe(false);
    expect(mouse(innerTarget, "mousedown")).toBe(false);
    expect(mouse(innerTarget, "pointerup")).toBe(false);
    expect(mouse(innerTarget, "mouseup")).toBe(false);
    expect(mouse(innerTarget, "click", 1)).toBe(false);
    expect(menu.hide).toHaveBeenCalledOnce();
    expect(clicks).toEqual([]);

    expect(mouse(innerTarget, "pointerdown")).toBe(true);
    expect(mouse(innerTarget, "click", 1)).toBe(true);
    expect(clicks).toEqual([1]);
  });

  it("ignores a late-created cross-origin iframe whose contentDocument throws", () => {
    const { menu, show } = makeMenu(document);
    showGuardedMenu(document, menu, show);

    const frame = document.createElement("iframe");
    Object.defineProperty(frame, "contentDocument", {
      get() { throw new DOMException("blocked", "SecurityError"); },
    });
    expect(() => {
      document.body.append(frame);
      frame.dispatchEvent(new window.Event("load"));
    }).not.toThrow();

    const outside = document.body.appendChild(document.createElement("div"));
    expect(mouse(outside, "pointerdown")).toBe(false);
    expect(menu.hide).toHaveBeenCalledOnce();
  });

  it("does not guard an iframe appended after the menu closes", () => {
    const { menu, show } = makeMenu(document);
    showGuardedMenu(document, menu, show);
    menu.triggerHide();

    const frame = document.body.appendChild(document.createElement("iframe"));
    const frameDoc = frame.contentDocument!;
    const frameTarget = frameDoc.body.appendChild(frameDoc.createElement("p"));
    const clicks: number[] = [];
    frameTarget.addEventListener("click", e => clicks.push(e.detail));

    expect(mouse(frameTarget, "pointerdown")).toBe(true);
    expect(mouse(frameTarget, "click", 1)).toBe(true);
    expect(menu.hide).not.toHaveBeenCalled();
    expect(clicks).toEqual([1]);
  });
});
