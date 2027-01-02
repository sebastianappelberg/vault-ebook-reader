// Outside-press dismissal guard for plugin-created native DOM menus.
// Obsidian's DOM menus dismiss on press, allowing the release/click to hit what is underneath.
// OS-native menus handle outside dismissal themselves and mount no new `.menu` element.

export interface DismissibleMenu {
  hide(): unknown;
  onHide(callback: () => void): unknown;
}

export interface MenuGuard {
  /** Removes the open-menu outside-press listeners immediately (e.g. on item activation or close). */
  disarm(): void;
}

type ListenTarget = Window | Document;

const stop = (event: Event) => {
  if (event.cancelable) event.preventDefault();
  event.stopImmediatePropagation();
};

/** Collects `doc`'s window and every accessible same-origin iframe window (recursively). */
function accessibleDocs(doc: Document): Document[] {
  const seen = new Set<Document>();
  const visit = (current: Document) => {
    if (seen.has(current)) return;
    seen.add(current);
    const frames = current.querySelectorAll("iframe");
    for (const frame of frames) {
      try {
        const inner = frame.contentDocument;
        if (inner) visit(inner);
      } catch {
        // Cross-origin or detached iframe.
      }
    }
  };
  visit(doc);
  return [...seen];
}

function accessibleWindows(docs: readonly Document[]): Window[] {
  const seen = new Set<Window>();
  for (const current of docs) {
    try {
      const view = current.defaultView;
      if (view) seen.add(view);
    } catch {
      // Detached document.
    }
  }
  return [...seen];
}

function listenAll(
  setup: (on: (target: ListenTarget, type: string, listener: EventListener, options?: AddEventListenerOptions) => void) => void,
): () => void {
  const removals: (() => void)[] = [];
  const on = (target: ListenTarget, type: string, listener: EventListener, options?: AddEventListenerOptions) => {
    try {
      target.addEventListener(type, listener, options);
      removals.push(() => {
        try {
          target.removeEventListener(type, listener, options);
        } catch {
          // Window or document may already be torn down.
        }
      });
    } catch {
      // Target may already be torn down.
    }
  };
  setup(on);
  let done = false;
  return () => {
    if (done) return;
    done = true;
    for (const remove of removals.splice(0)) remove();
  };
}

function isWindowTarget(target: ListenTarget): target is Window {
  return "document" in target && !("defaultView" in target);
}

/**
 * Shows a menu and, if it mounts a new DOM `.menu` element in `doc`, guards outside presses so the
 * first outside press (including its release/click) only dismisses the menu with no click-through.
 * A second press or keyboard activation proceeds normally. OS-native menus (no new `.menu`) are
 * left untouched.
 */
export function showGuardedMenu(
  doc: Document,
  menu: DismissibleMenu,
  show: () => void,
  options?: { onHide?: () => void },
): MenuGuard {
  const existing = new Set(doc.querySelectorAll(".menu"));
  const initialDocs = accessibleDocs(doc);
  const initialWindows = accessibleWindows(initialDocs);
  const win = doc.defaultView;
  const capture: AddEventListenerOptions = { capture: true, passive: false };
  const pressTargets = new Set<ListenTarget>();
  const trackedDocs = new Set<Document>();
  const observedDocs = new Set<Document>();
  const cleanupWatchers: (() => void)[] = [];
  let element: Element | null = null;
  let disarmed = false;

  const isInside = (event: Event): boolean => {
    if (!element) return false;
    if (typeof event.composedPath === "function" && event.composedPath().includes(element)) return true;
    const target = event.target as Node | null;
    return !!target && typeof target.nodeType === "number" && element.contains(target);
  };

  const disarm = () => {
    if (disarmed) return;
    disarmed = true;
    element = null;
    for (const target of pressTargets) {
      for (const type of ["pointerdown", "touchstart", "mousedown"]) {
        try {
          target.removeEventListener(type, outside, capture);
        } catch {
          // Window or document may already be torn down.
        }
      }
    }
    pressTargets.clear();
    observedDocs.clear();
    for (const cleanup of cleanupWatchers.splice(0)) {
      try {
        cleanup();
      } catch {
        // Window or document may already be torn down.
      }
    }
  };

  const installRelease = (triggerType: string, pressWin: Window | null) => {
    const releaseDocs = [...new Set([...trackedDocs, ...accessibleDocs(doc)])];
    const releaseWindows = [...new Set([...(pressWin ? [pressWin] : []), ...accessibleWindows(releaseDocs)])];
    const fromTouch = triggerType === "touchstart";
    let sawPointerDown = triggerType === "pointerdown";
    let lifted = false;
    let cleared = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let cleanupRelease = () => {};

    const clear = () => {
      if (cleared) return;
      cleared = true;
      if (timer !== undefined) {
        (win ?? globalThis).clearTimeout(timer);
        timer = undefined;
      }
      cleanupRelease();
    };

    const scheduleClear = () => {
      lifted = true;
      if (timer !== undefined) (win ?? globalThis).clearTimeout(timer);
      timer = (win ?? globalThis).setTimeout(clear, 500);
    };

    const onPointerDown: EventListener = e => {
      if (!lifted && fromTouch && !sawPointerDown) {
        sawPointerDown = true;
        stop(e);
        return;
      }
      clear();
    };
    const onTouchStart: EventListener = e => {
      if (lifted) {
        clear();
        return;
      }
      stop(e);
    };
    const onTouchMove: EventListener = e => {
      if (!lifted) stop(e);
    };
    const onMouseDown: EventListener = e => stop(e);
    const onLift: EventListener = e => {
      stop(e);
      scheduleClear();
    };
    const onMouseUp: EventListener = e => stop(e);
    const onCancel: EventListener = e => {
      stop(e);
      clear();
    };
    const onContextMenu: EventListener = e => stop(e);
    const onClick: EventListener = e => {
      if (!(e as MouseEvent).detail) return;
      stop(e);
      clear();
    };

    const capture: AddEventListenerOptions = { capture: true, passive: false };
    cleanupRelease = listenAll(on => {
      const targets: ListenTarget[] = [...releaseWindows];
      for (const d of releaseDocs) targets.push(d);
      for (const target of targets) {
        on(target, "pointerdown", onPointerDown, capture);
        on(target, "touchstart", onTouchStart, capture);
        on(target, "touchmove", onTouchMove, capture);
        on(target, "mousedown", onMouseDown, capture);
        on(target, "pointerup", onLift, capture);
        on(target, "touchend", onLift, capture);
        on(target, "mouseup", onMouseUp, capture);
        on(target, "pointercancel", onCancel, capture);
        on(target, "touchcancel", onCancel, capture);
        on(target, "contextmenu", onContextMenu, capture);
        on(target, "auxclick", onCancel, capture);
        on(target, "click", onClick, capture);
        // Attach blur only to the window that received the outside press so shifting focus
        // into or out of an EPUB iframe cannot clear the release guard early.
        if (pressWin && target === pressWin && isWindowTarget(target)) {
          on(target, "blur", clear);
        }
      }
    });
  };

  const outside: EventListener = event => {
    if (!element || isInside(event)) return;
    const current = event.currentTarget as ListenTarget | null;
    const pressWin = current
      ? (isWindowTarget(current) ? current : (current.defaultView ?? win))
      : win;
    disarm(); // onHide can wait for a phone sheet to finish sliding out
    stop(event);
    menu.hide();
    installRelease(event.type, pressWin);
  };

  const attachPress = (target: ListenTarget) => {
    try {
      target.addEventListener("pointerdown", outside, capture);
      target.addEventListener("touchstart", outside, capture);
      target.addEventListener("mousedown", outside, capture);
      pressTargets.add(target);
    } catch {
      // Target may already be torn down.
    }
  };

  const watchFrame = (frame: HTMLIFrameElement, visiting: Set<Document>) => {
    try {
      const inner = frame.contentDocument;
      if (inner) watchDoc(inner, visiting);
    } catch {
      // Cross-origin or detached iframe.
    }
  };

  const watchDoc = (current: Document, visiting = new Set<Document>()) => {
    if (disarmed || visiting.has(current)) return;
    visiting.add(current);
    trackedDocs.add(current);
    try {
      const view = current.defaultView;
      if (view) attachPress(view);
    } catch {
      // Detached document.
    }
    attachPress(current);
    if (!observedDocs.has(current)) {
      observedDocs.add(current);
      const onLoad: EventListener = event => {
        if (disarmed) return;
        const target = event.target as Element | null;
        if (target && target.nodeType === 1 && target.localName === "iframe") {
          watchFrame(target as HTMLIFrameElement, new Set());
        }
      };
      try {
        current.addEventListener("load", onLoad, { capture: true, passive: true });
        cleanupWatchers.push(() => {
          try {
            current.removeEventListener("load", onLoad, { capture: true });
          } catch {
            // Document may already be torn down.
          }
        });
      } catch {
        // Document may already be torn down.
      }
      const Observer = (() => {
        try {
          return current.defaultView?.MutationObserver ?? globalThis.MutationObserver;
        } catch {
          return globalThis.MutationObserver;
        }
      })();
      if (Observer) {
        try {
          const observer = new Observer(records => {
            if (disarmed) return;
            const seen = new Set<Document>();
            for (const record of records) {
              for (const node of record.addedNodes) {
                if (node.nodeType !== 1) continue;
                const el = node as Element;
                if (el.localName === "iframe") {
                  watchFrame(el as HTMLIFrameElement, seen);
                } else if (typeof el.querySelectorAll === "function") {
                  for (const frame of el.querySelectorAll("iframe")) {
                    watchFrame(frame, seen);
                  }
                }
              }
            }
          });
          observer.observe(current, { childList: true, subtree: true });
          cleanupWatchers.push(() => observer.disconnect());
        } catch {
          // Document may already be torn down.
        }
      }
    }
    try {
      for (const frame of current.querySelectorAll("iframe")) {
        watchFrame(frame, visiting);
      }
    } catch {
      // Detached document.
    }
  };

  // Register before show() so our capture listeners run ahead of Obsidian's own window listeners.
  for (const target of initialWindows) attachPress(target);
  // Also listen on documents for non-bubbling synthetic events dispatched directly on document.
  for (const target of initialDocs) {
    trackedDocs.add(target);
    attachPress(target);
  }

  try {
    show();
  } catch (error) {
    disarm();
    throw error;
  }

  // OS-native menus consume outside presses themselves. Only guard a newly mounted DOM menu.
  const mounted = [...doc.querySelectorAll(".menu")].find(el => !existing.has(el)) ?? null;
  if (!mounted || !win) {
    disarm();
    if (options?.onHide) menu.onHide(options.onHide);
    return { disarm() {} };
  }

  element = mounted;
  watchDoc(doc);
  menu.onHide(() => {
    disarm();
    options?.onHide?.();
  });
  return { disarm };
}
