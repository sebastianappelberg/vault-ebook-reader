// What an editor shows and how the cursor behaves on a book's note and a reading-places note.
import { EditorSelection, EditorState, StateEffect, StateField } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { JSDOM } from "jsdom";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const setLivePreview = StateEffect.define<boolean>();
const mockLivePreviewField = StateField.define<boolean>({
  create: () => true,
  update(value, tr) {
    for (const effect of tr.effects) if (effect.is(setLivePreview)) return effect.value;
    return value;
  },
});

vi.mock("obsidian", () => ({ editorLivePreviewField: mockLivePreviewField }));
const { hideData } = await import("../src/notes/editor");
import { findFences } from "../src/notes/format";

const SHA = "ab".repeat(32);
const HIGHLIGHT_JSON = `%% {"id":"h7k2m9x0qa","at":["s","e"],"pos":0.4,"before":"","after":"","created":"2026-12-28T20:00:00Z","sum":"1","self":"2"} %%`;
const PLACE_JSON = `%% {"sha256":"${SHA}","title":"Example","at":"1","pos":0.42,"time":"2026-12-28T20:00:00Z"} %%`;

let dom: JSDOM;
const saved = new Map<string, PropertyDescriptor | undefined>();
const DOM_GLOBALS = ["window", "document", "Node", "Element", "HTMLElement", "Range", "Selection", "MutationObserver", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame"] as const;

beforeAll(() => {
  dom = new JSDOM("<!doctype html><html><body></body></html>");
  const w = dom.window as unknown as Record<string, unknown>;
  w["requestAnimationFrame"] ??= (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0);
  w["cancelAnimationFrame"] ??= (id: number) => clearTimeout(id);
  for (const key of DOM_GLOBALS) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    const value = key === "window" ? dom.window : w[key];
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
});

afterAll(() => {
  dom.window.close();
  for (const [key, desc] of saved) {
    if (desc) Object.defineProperty(globalThis, key, desc);
    else delete (globalThis as Record<string, unknown>)[key];
  }
});

function makeView(doc: string, livePreview = true, anchor = 0) {
  const parent = document.createElement("div");
  document.body.append(parent);
  const state = EditorState.create({
    doc,
    selection: EditorSelection.cursor(anchor),
    extensions: [
      mockLivePreviewField.init(() => livePreview),
      hideData(),
    ],
  });
  const view = new EditorView({ state, parent });
  return {
    view,
    cleanup: () => { view.destroy(); parent.remove(); },
  };
}

function decoratedRanges(state: EditorState): [number, number][] {
  const set = state.facet(EditorView.decorations)[0];
  const deco = typeof set === "function" ? null : set;
  if (!deco) return [];
  const out: [number, number][] = [];
  deco.between(0, state.doc.length, (from, to) => { out.push([from, to]); });
  return out;
}

describe("hideData", () => {
  it("never mutates the underlying document text", () => {
    const doc = `Mine\n${HIGHLIGHT_JSON}\nAfter\n`;
    const state = EditorState.create({ doc, extensions: [mockLivePreviewField.init(() => true), hideData()] });
    expect(state.doc.toString()).toBe(doc);
  });

  it("hides highlight JSON lines and reading-place JSON suffixes in Live Preview, even near the cursor", () => {
    const codeJson = HIGHLIGHT_JSON.replace('"sum":"1"', '"sum":"code"');
    const doc = [
      "> [!quote|yellow] Hello.",
      "",
      `[Open in book](obsidian://vault-ebook-reader?book=${SHA}&highlight=h7k2m9x0qa)`,
      HIGHLIGHT_JSON,
      "Owner paragraph",
      "%% owner comment %%",
      "```md",
      codeJson,
      "```",
      `- Example — 42 % ${PLACE_JSON}`,
      "End",
    ].join("\n");

    const cursorNear = doc.indexOf(HIGHLIGHT_JSON) - 1;
    const { view, cleanup } = makeView(doc, true, cursorNear);
    try {
      const rendered = view.contentDOM.textContent ?? "";
      expect(rendered).toContain("Hello.");
      expect(rendered).toContain("Owner paragraph");
      expect(rendered).toContain("%% owner comment %%");
      expect(rendered).toContain("Example — 42 %");
      expect(rendered).toContain("End");
      expect(rendered).not.toContain('"sum":"1"');
      expect(rendered).not.toContain('"time":"2026-12-28T20:00:00Z"');
      const codeLines = [...view.contentDOM.querySelectorAll(".cm-line")].map(el => el.textContent ?? "");
      expect(codeLines.some(line => line.includes(codeJson))).toBe(true);
      expect(view.state.doc.toString()).toBe(doc);
      expect(decoratedRanges(view.state)).toHaveLength(2);
    } finally {
      cleanup();
    }
  });

  it("shows only owner text on a highlight JSON line that has text before or after it", () => {
    const doc = `Before\n  ${HIGHLIGHT_JSON} trailing\nAfter\n`;
    const { view, cleanup } = makeView(doc, true);
    try {
      const rendered = view.contentDOM.textContent ?? "";
      expect(rendered).not.toContain('"id":"h7k2m9x0qa"');
      expect(rendered).toContain("trailing");
      const ranges = decoratedRanges(view.state);
      expect(ranges).toHaveLength(1);
      const [from, to] = ranges[0]!;
      expect(doc.slice(from, to)).toBe(HIGHLIGHT_JSON);
    } finally {
      cleanup();
    }
  });

  it("shows everything in Source mode and updates when toggling modes", () => {
    const doc = `Above\n${HIGHLIGHT_JSON}\n- Book — 10 % ${PLACE_JSON}\nBelow`;
    const { view, cleanup } = makeView(doc, false);
    try {
      expect(decoratedRanges(view.state)).toEqual([]);
      expect(view.contentDOM.textContent).toContain('"id":"h7k2m9x0qa"');
      expect(view.contentDOM.textContent).toContain('"pos":0.42');

      view.dispatch({ effects: setLivePreview.of(true) });
      expect(decoratedRanges(view.state)).toHaveLength(2);
      expect(view.contentDOM.textContent).not.toContain('"id":"h7k2m9x0qa"');
      expect(view.contentDOM.textContent).not.toContain('"pos":0.42');

      view.dispatch({ effects: setLivePreview.of(false) });
      expect(decoratedRanges(view.state)).toEqual([]);
      expect(view.contentDOM.textContent).toContain('"id":"h7k2m9x0qa"');
    } finally {
      cleanup();
    }
  });

  it("steps over hidden highlight lines and trailing reading-place JSON with arrow navigation", () => {
    const doc = `Above\n${HIGHLIGHT_JSON}\nBelow`;
    const { view, cleanup } = makeView(doc, true, doc.indexOf("\nBelow") - 1);
    try {
      view.dispatch({ selection: EditorSelection.cursor(5) });
      const next = view.moveByChar(view.state.selection.main, true);
      expect(next.head).toBeGreaterThanOrEqual(doc.indexOf("Below"));

      view.dispatch({ selection: EditorSelection.cursor(doc.indexOf("Below")) });
      const prev = view.moveByChar(view.state.selection.main, false);
      expect(prev.head).toBeLessThanOrEqual(5);
    } finally {
      cleanup();
    }
  });

  it("steps over consecutive hidden JSON lines cleanly", () => {
    const second = HIGHLIGHT_JSON.replace("h7k2m9x0qa", "zzzzzzzzzz");
    const doc = `Above\n${HIGHLIGHT_JSON}\n${second}\nBelow`;
    const { view, cleanup } = makeView(doc, true, 5);
    try {
      const next = view.moveByChar(view.state.selection.main, true);
      expect(next.head).toBe(doc.indexOf("Below"));
      const prev = view.moveByChar(EditorSelection.cursor(doc.indexOf("Below")), false);
      expect(prev.head).toBe(5);
    } finally {
      cleanup();
    }
  });

  it("steps over hidden JSON on Backspace/Delete with collapsed cursor without corrupting it", () => {
    const doc = `Above\n${HIGHLIGHT_JSON}\nBelow`;
    const belowStart = doc.indexOf("Below");
    const { view, cleanup } = makeView(doc, true, belowStart);
    try {
      view.dispatch({
        changes: { from: belowStart - 1, to: belowStart },
        selection: EditorSelection.cursor(belowStart - 1),
        userEvent: "delete.backward",
      });
      expect(view.state.doc.toString()).toBe(doc);
      expect(view.state.selection.main.head).toBe(5);

      view.dispatch({ selection: EditorSelection.cursor(5) });
      view.dispatch({
        changes: { from: 5, to: 6 },
        selection: EditorSelection.cursor(5),
        userEvent: "delete.forward",
      });
      expect(view.state.doc.toString()).toBe(doc);
      expect(view.state.selection.main.head).toBe(belowStart);

      view.dispatch({ selection: EditorSelection.range(0, doc.length) });
      view.dispatch({
        changes: { from: 0, to: doc.length },
        selection: EditorSelection.cursor(0),
        userEvent: "delete.backward",
      });
      expect(view.state.doc.toString()).toBe("");
    } finally {
      cleanup();
    }
  });

  it("clamps a collapsed cursor away from the end of a trailing hidden JSON line or reading-place suffix", () => {
    const placeLine = `- Book — 42 % ${PLACE_JSON}`;
    const doc = `Intro\n\n${placeLine}`;
    const suffixStart = doc.indexOf(` ${PLACE_JSON}`);
    const { view, cleanup } = makeView(doc, true, doc.length);
    try {
      view.dispatch({ selection: EditorSelection.cursor(doc.length) });
      expect(view.state.selection.main.head).toBe(suffixStart);
    } finally {
      cleanup();
    }

    const trailingHighlight = `Above\n${HIGHLIGHT_JSON}`;
    const h = makeView(trailingHighlight, true, 0);
    try {
      h.view.dispatch({ selection: EditorSelection.cursor(trailingHighlight.length) });
      expect(h.view.state.selection.main.head).toBe(5);
    } finally {
      h.cleanup();
    }
  });

  it("allows editing and deleting hidden JSON freely in Source mode", () => {
    const doc = `Above\n${HIGHLIGHT_JSON}\nBelow`;
    const belowStart = doc.indexOf("Below");
    const { view, cleanup } = makeView(doc, false, belowStart);
    try {
      view.dispatch({
        changes: { from: belowStart - 1, to: belowStart },
        selection: EditorSelection.cursor(belowStart - 1),
        userEvent: "delete.backward",
      });
      expect(view.state.doc.toString()).toBe(`Above\n${HIGHLIGHT_JSON}Below`);
    } finally {
      cleanup();
    }
  });

  it("ignores unrelated owner JSON comments and out-of-range place records while hiding unplaced highlights (F5)", () => {
    const grocery = `%% {"id":"grocery","items":["milk"]} %%`;
    const task = `%% {"id":"task-1","at":"home","pos":1} %%`;
    const badPlace = `- Book — 4200 % %% {"sha256":"${SHA}","title":"Example","at":"1","pos":42,"time":"2026-12-28T20:00:00Z"} %%`;
    const unplaced = `%% {"id":"u123456789","at":null,"pos":null,"before":"","after":"","created":"2026-12-28T20:00:00Z","sum":"1","self":"2"} %%`;
    const doc = [grocery, task, badPlace, unplaced, "End"].join("\n");
    const { view, cleanup } = makeView(doc, true);
    try {
      const rendered = view.contentDOM.textContent ?? "";
      expect(rendered).toContain(grocery);
      expect(rendered).toContain(task);
      expect(rendered).toContain('"pos":42');
      expect(rendered).not.toContain("u123456789");
      const ranges = decoratedRanges(view.state);
      expect(ranges).toHaveLength(1);
      expect(doc.slice(ranges[0]![0], ranges[0]![1])).toBe(`\n${unplaced}`);

      // Owner comment can be deleted normally without stepping over it.
      view.dispatch({
        changes: { from: grocery.length - 1, to: grocery.length },
        selection: EditorSelection.cursor(grocery.length - 1),
        userEvent: "delete.backward",
      });
      expect(view.state.doc.toString().startsWith(grocery.slice(0, -1))).toBe(true);
    } finally {
      cleanup();
    }
  });

  it("does not hide a highlight JSON line inside a 1-space 4-backtick fence after a 4-space inner fence (F10)", () => {
    const doc = [
      " ````markdown",
      "    ````",
      HIGHLIGHT_JSON,
      " ````",
      "After",
    ].join("\n");
    const { view, cleanup } = makeView(doc, true);
    try {
      expect(decoratedRanges(view.state)).toEqual([]);
      expect(view.contentDOM.textContent).toContain("h7k2m9x0qa");
    } finally {
      cleanup();
    }
  });

  it("does not hide JSON comments with non-object source metadata (F21)", () => {
    const ownerJson = `%% {"id":"ref123","at":null,"pos":null,"before":"","after":"","created":"2026-12-28T20:00:00Z","source":"owner"} %%`;
    const { view, cleanup } = makeView(`${ownerJson}\nAfter`, true);
    try {
      expect(decoratedRanges(view.state)).toEqual([]);
      expect(view.contentDOM.textContent).toContain("ref123");
    } finally {
      cleanup();
    }
  });

  it("does not hide reading-place records with non-UTC-ISO timestamps (F27)", () => {
    const valid = `- Valid — 30 % %% {"sha256":"${SHA}","title":"Book","at":"1","pos":0.3,"time":"2026-12-28T20:00:00Z"} %%`;
    const shortYear = `- Bad — 99 % %% {"sha256":"${SHA}","title":"Book","at":"2","pos":0.99,"time":"9999"} %%`;
    const invalidCal = `- BadCal — 50 % %% {"sha256":"${SHA}","title":"Book","at":"3","pos":0.5,"time":"2026-02-31T10:00:00Z"} %%`;
    const doc = [valid, shortYear, invalidCal, "After"].join("\n");
    const { view, cleanup } = makeView(doc, true);
    try {
      const rendered = view.contentDOM.textContent ?? "";
      expect(rendered).not.toContain('"sha256":"' + SHA + '","title":"Book","at":"1"');
      expect(rendered).toContain('"time":"9999"');
      expect(rendered).toContain('"time":"2026-02-31T10:00:00Z"');
      expect(decoratedRanges(view.state)).toHaveLength(1);
    } finally {
      cleanup();
    }
  });

  it("matches findFences from format.ts across fence cases (F22 parity)", () => {
    const docs = [
      ["```", HIGHLIGHT_JSON, "```", "after"],
      [" ````markdown", "    ````", HIGHLIGHT_JSON, " ````", "after"],
      ["````", "> ````", HIGHLIGHT_JSON, "````", "after"],
      ["- item", "  ```", HIGHLIGHT_JSON, "  ```", "after"],
      ["~~~", HIGHLIGHT_JSON, "~~~", "after"],
      ["```", HIGHLIGHT_JSON, "still inside"],
    ];
    for (const lines of docs) {
      const { code } = findFences(lines);
      const doc = lines.join("\n");
      const { view, cleanup } = makeView(doc, true);
      try {
        const jsonIdx = lines.indexOf(HIGHLIGHT_JSON);
        const hidden = decoratedRanges(view.state).length > 0;
        expect(hidden, doc).toBe(!code[jsonIdx]);
      } finally {
        cleanup();
      }
    }
  });
});
