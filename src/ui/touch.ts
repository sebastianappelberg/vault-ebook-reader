/**
 * Keeps Obsidian's swipes (sidebars, tabs, pulling down) from starting on this element, where a touch
 * scrolls or selects. Obsidian skips anything inside `data-ignore-swipe`. That isn't a documented
 * interface, so touches also don't reach the listeners of its parents. Returns a function that undoes it.
 *
 * The shell does this for the element given to a view's factory. Touches inside a frame never leave it.
 */
export function isolateTouch(element: HTMLElement): () => void {
  const stop = (event: Event) => event.stopPropagation();
  const types = ["touchstart", "touchmove", "touchend", "touchcancel"] as const;
  element.dataset.ignoreSwipe = "true";
  for (const type of types) element.addEventListener(type, stop, { passive: true });
  return () => {
    delete element.dataset.ignoreSwipe;
    for (const type of types) element.removeEventListener(type, stop);
  };
}
