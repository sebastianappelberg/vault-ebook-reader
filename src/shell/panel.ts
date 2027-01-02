// Side panel (full bottom sheet on narrow screens) with Contents, Highlights and Search tabs.

import { quoteReference } from "../shared/reference";
import type { Anchor, Highlight, Placement, Point, SearchHit, TocItem } from "../contract";
import { iconButton, logError, openSheet, segmented, type Sheet } from "../ui";

export type PanelTab = "contents" | "highlights" | "search";

export interface PanelOptions {
  title: string;
  initialTab: PanelTab;
  toc: readonly TocItem[];
  currentChapter(): string | null;
  getHighlights(): {
    highlights: readonly Highlight[];
    placements: ReadonlyMap<string, Placement>;
    problems: readonly string[];
  };
  onGoToToc(at: Point): void;
  onGoToHighlight(highlight: Highlight, at: Anchor): void;
  search(query: string, signal: AbortSignal): AsyncIterable<SearchHit>;
  /** Whether a panel whose left edge is here lies over the book's text. */
  coversText(left: number): boolean;
  /** `hits` is one list for the whole search, and grows. A new search has a new one. */
  onSelectHit(hits: readonly SearchHit[], index: number, handoff: { abort(): void; searching: boolean } | null): void;
  /** Once the panel is closed for a match, so that it can be seen. With an `error`, the search has ended before the end of the book. */
  onSearchUpdate?(hits: readonly SearchHit[], done: boolean, error?: unknown): void;
  onClearMark(): void;
  onClose?(): void;
}

export interface PanelHandle {
  sheet: Sheet;
  refreshHighlights(): void;
  setTab(tab: PanelTab): void;
}

const reason = (error: unknown) => (error instanceof Error ? error.message : String(error)) || "unknown error";
const SEARCH_DEBOUNCE = 150;

export function openPanelSheet(near: HTMLElement, options: PanelOptions): PanelHandle {
  const {
    toc, currentChapter, getHighlights, onGoToToc, onGoToHighlight, search, coversText, onSelectHit, onSearchUpdate,
    onClearMark, onClose,
  } = options;

  let activeTab: PanelTab = options.initialTab;
  let tabs!: ReturnType<typeof segmented<PanelTab>>;
  let contentHost!: HTMLElement;
  let searchInput: HTMLInputElement | null = null;
  let searchController: AbortController | null = null;
  let searchTimer: ReturnType<typeof setTimeout> | undefined;
  let searchQuery = "";
  let executedQuery: string | null = null;
  let searchDone = false;
  let searchedInPanel = false;
  let panelClosed = false;
  let hits: SearchHit[] = [];
  let activeHit = -1;
  let handedOffSearch = false;
  let sheet!: Sheet;

  const stopSearch = () => {
    clearTimeout(searchTimer);
    searchTimer = undefined;
    searchController?.abort();
    searchController = null;
  };

  const make = <K extends keyof HTMLElementTagNameMap>(parent: HTMLElement, tag: K, className: string) => {
    const el = parent.ownerDocument.createElement(tag);
    el.className = className;
    parent.append(el);
    return el;
  };

  const renderContents = () => {
    contentHost.replaceChildren();
    const list = make(contentHost, "div", "ver-toc-list");
    const chapter = currentChapter();
    if (!toc.length) {
      make(list, "div", "ver-panel-empty").textContent = "No table of contents.";
      return;
    }
    const appendItems = (items: readonly TocItem[], depth: number) => {
      for (const item of items) {
        const isCurrent = !!chapter && item.label.trim() === chapter.trim();
        if (item.at !== null) {
          const btn = make(list, "button", "ver-toc-item");
          btn.type = "button";
          btn.style.setProperty("--ver-depth", String(depth));
          btn.textContent = item.label;
          if (isCurrent) {
            btn.classList.add("is-current");
            btn.setAttribute("aria-current", "location");
          }
          const target = item.at;
          btn.addEventListener("click", () => {
            onGoToToc(target);
            void sheet.close();
          });
        } else {
          const label = make(list, "div", "ver-toc-item is-label");
          label.style.setProperty("--ver-depth", String(depth));
          label.textContent = item.label;
          if (isCurrent) {
            label.classList.add("is-current");
            label.setAttribute("aria-current", "location");
          }
        }
        if (item.children.length) appendItems(item.children, depth + 1);
      }
    };
    appendItems(toc, 0);
    // In a long book the current chapter can be far down.
    const current = list.querySelector(".is-current");
    const scroller = list.closest(".ver-sheet-body");
    if (current && scroller) scroller.scrollTop += current.getBoundingClientRect().top - scroller.getBoundingClientRect().top - scroller.clientHeight / 2;
  };

  const renderHighlights = () => {
    contentHost.replaceChildren();
    const list = make(contentHost, "div", "ver-highlights-list");
    const { highlights, placements, problems } = getHighlights();

    if (!highlights.length && !problems.length) {
      make(list, "div", "ver-panel-empty").textContent = "No highlights yet.";
      return;
    }

    const placed: { highlight: Highlight; at: Anchor; pos: number }[] = [];
    const unplaced: { highlight: Highlight; why: string }[] = [];

    for (const highlight of highlights) {
      const placement = placements.get(highlight.id);
      if (placement?.state === "moved") {
        placed.push({ highlight, at: placement.at, pos: placement.pos });
      } else if (placement?.state === "exact" && highlight.at) {
        placed.push({ highlight, at: highlight.at, pos: highlight.pos ?? 0 });
      } else {
        const why = highlight.area
          ? "This area couldn't be placed."
          : highlight.at === null
            ? "Not placed yet."
            : "Couldn't be found in the book.";
        unplaced.push({ highlight, why });
      }
    }

    placed.sort((a, b) => a.pos - b.pos);

    const drawItem = (parent: HTMLElement, highlight: Highlight, at: Anchor | null, why?: string) => {
      const el = at ? make(parent, "button", "ver-highlight-item") : make(parent, "div", "ver-highlight-item is-unplaced");
      if (el instanceof parent.ownerDocument.defaultView!.HTMLButtonElement) el.type = "button";
      el.style.setProperty("--ver-item-color", `var(--ver-${highlight.color})`);

      const swatch = make(el, "span", "ver-highlight-dot");
      swatch.setAttribute("aria-hidden", "true");

      const body = make(el, "div", "ver-highlight-content");
      make(body, "div", "ver-highlight-quote").textContent = highlight.quote;
      if (highlight.comment) make(body, "div", "ver-highlight-comment").textContent = highlight.comment;
      const reference = quoteReference({ ...highlight, at });
      const meta = [...new Set([reference, highlight.chapter].filter(Boolean))].join(" · ");
      if (meta) make(body, "div", "ver-highlight-meta").textContent = meta;
      if (why) make(body, "div", "ver-highlight-reason").textContent = why;

      if (at) {
        el.addEventListener("click", () => {
          onGoToHighlight(highlight, at);
          void sheet.close();
        });
      }
    };

    for (const { highlight, at } of placed) drawItem(list, highlight, at);

    if (unplaced.length) {
      make(list, "div", "ver-panel-heading").textContent = "Not placed in the book";
      for (const { highlight, why } of unplaced) drawItem(list, highlight, null, why);
    }

    if (problems.length) {
      make(list, "div", "ver-panel-heading").textContent = "Couldn't be read";
      for (const problem of problems) make(list, "div", "ver-panel-problem").textContent = problem;
    }
  };

  const renderSearch = (): HTMLInputElement => {
    contentHost.replaceChildren();
    const wrap = make(contentHost, "div", "ver-search-panel");

    const input = make(wrap, "input", "ver-search-input");
    input.type = "search";
    input.setAttribute("aria-label", "Search in book");
    input.placeholder = "Search in book…";
    input.value = searchQuery;
    searchInput = input;

    const bar = make(wrap, "div", "ver-search-controls");
    const status = make(bar, "div", "ver-search-status");
    status.setAttribute("role", "status");
    const prev = iconButton(bar, {
      icon: "chevron-up",
      label: "Previous match",
      onClick: () => selectPrevious(),
    });
    const next = iconButton(bar, {
      icon: "chevron-down",
      label: "Next match",
      onClick: () => selectHit(activeHit + 1),
    });

    const list = make(wrap, "div", "ver-search-results");
    const hitButtons: HTMLButtonElement[] = [];

    const updateNav = () => {
      prev.element.disabled = hits.length === 0;
      next.element.disabled = hits.length === 0;
    };

    const countText = (n: number) => (n === 0 ? "No results" : n === 1 ? "1 result" : `${n} results`);

    const selectHit = (index: number) => {
      if (!hits.length) return;
      hitButtons[activeHit]?.classList.remove("is-active");
      activeHit = ((index % hits.length) + hits.length) % hits.length;
      hitButtons[activeHit]?.classList.add("is-active");
      // A match can be anywhere on its line. Not by where the panel is now, as it may still be sliding in.
      const layer = sheet.element.parentElement!;
      const isInTheWay = layer.classList.contains("is-narrow") || coversText(layer.clientWidth - sheet.element.offsetWidth);
      const controller = searchController;
      const handoff = isInTheWay ? { abort: () => controller?.abort(), searching: !searchDone && !!controller } : null;
      handedOffSearch = isInTheWay;
      onSelectHit(hits, activeHit, handoff);
      if (isInTheWay) void sheet.close();
      else hitButtons[activeHit]?.scrollIntoView({ block: "nearest" });
    };

    /** From none, to the last. */
    const selectPrevious = () => selectHit(Math.max(activeHit, 0) - 1);

    const appendHit = (hit: SearchHit, index: number) => {
      const btn = make(list, "button", "ver-search-hit");
      btn.type = "button";
      const snippet = make(btn, "div", "ver-search-snippet");
      if (hit.before) make(snippet, "span", "ver-search-context").textContent = hit.before;
      make(snippet, "mark", "ver-search-match").textContent = hit.match;
      if (hit.after) make(snippet, "span", "ver-search-context").textContent = hit.after;
      if (hit.chapter) make(btn, "div", "ver-highlight-meta").textContent = hit.chapter;
      btn.addEventListener("click", () => selectHit(index));
      hitButtons.push(btn);
    };

    const runSearch = async (query: string) => {
      stopSearch();
      searchedInPanel = true;
      executedQuery = query;
      searchDone = false;
      hits = [];
      activeHit = -1;
      hitButtons.length = 0;
      list.replaceChildren();
      onClearMark();
      updateNav();

      const trimmed = query.trim();
      if (!trimmed) {
        searchDone = true;
        status.textContent = "";
        return;
      }

      const controller = new AbortController();
      searchController = controller;
      status.textContent = "Searching…";
      try {
        for await (const hit of search(trimmed, controller.signal)) {
          if (controller.signal.aborted) return;
          const index = hits.length;
          hits.push(hit);
          if (!panelClosed) {
            appendHit(hit, index);
            status.textContent = countText(hits.length);
            updateNav();
          }
          if (handedOffSearch) onSearchUpdate?.(hits, false);
        }
        if (!controller.signal.aborted) {
          searchDone = true;
          if (!panelClosed) status.textContent = countText(hits.length);
          if (handedOffSearch) onSearchUpdate?.(hits, true);
        }
      } catch (error) {
        if (!controller.signal.aborted) {
          logError("searching the book failed", error);
          searchDone = true;
          if (!panelClosed) status.textContent = `Search failed: ${reason(error)}`;
          if (handedOffSearch) onSearchUpdate?.(hits, true, error);
        }
      } finally {
        if (searchController === controller) searchController = null;
      }
    };

    input.addEventListener("input", () => {
      searchQuery = input.value;
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => {
        searchTimer = undefined;
        void runSearch(searchQuery);
      }, SEARCH_DEBOUNCE);
    });
    input.addEventListener("keydown", event => {
      if (event.key === "Enter") {
        event.preventDefault();
        const pending = searchTimer !== undefined;
        clearTimeout(searchTimer);
        searchTimer = undefined;
        searchQuery = input.value;
        if (pending || executedQuery !== searchQuery) {
          void runSearch(searchQuery);
        } else if (hits.length) {
          if (event.shiftKey) selectPrevious();
          else selectHit(activeHit + 1);
        } else {
          void runSearch(searchQuery);
        }
      }
    });

    executedQuery = null;
    updateNav();
    if (searchQuery.trim()) void runSearch(searchQuery);
    return input;
  };

  const renderTab = (tab: PanelTab): HTMLElement | undefined => {
    activeTab = tab;
    if (tab !== "search") {
      stopSearch();
      searchInput = null;
    }
    if (tab === "contents") {
      renderContents();
      return undefined;
    }
    if (tab === "highlights") {
      renderHighlights();
      return undefined;
    }
    return renderSearch();
  };

  sheet = openSheet(near, {
    title: options.title,
    wide: "side",
    tall: true,
    clear: true, // the match or highlight in the book is to be seen beside it
    content(body) {
      body.classList.add("ver-panel-body");
      tabs = segmented<PanelTab>(body, {
        label: "Panel",
        choices: [
          { value: "contents", label: "Contents" },
          { value: "highlights", label: "Highlights" },
          { value: "search", label: "Search" },
        ],
        value: activeTab,
        onChange: tab => {
          const focus = renderTab(tab);
          focus?.focus({ preventScroll: true });
        },
      });
      contentHost = make(body, "div", "ver-panel-content");
      return renderTab(activeTab);
    },
    onClose() {
      panelClosed = true;
      clearTimeout(searchTimer);
      searchTimer = undefined;
      if (!handedOffSearch) {
        stopSearch();
        if (searchedInPanel) onClearMark();
      }
      onClose?.();
    },
  });

  return {
    sheet,
    refreshHighlights() {
      if (activeTab === "highlights") renderHighlights();
    },
    setTab(tab: PanelTab) {
      tabs.set(tab);
      const focus = renderTab(tab);
      if (tab === "search") (searchInput ?? focus)?.focus({ preventScroll: true });
    },
  };
}
