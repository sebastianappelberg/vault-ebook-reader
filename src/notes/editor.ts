// Hides the lines with the plugin's JSON in Live Preview. docs/full-design.md describes it under "Notes".
import {
  EditorSelection, EditorState, RangeSet, RangeSetBuilder, StateField, type Extension, type RangeValue, type Text,
} from "@codemirror/state";
import { Decoration, EditorView, type DecorationSet } from "@codemirror/view";
import { editorLivePreviewField } from "obsidian";
import { findFences, isHighlightSchema, isPlaceSchema } from "./format";

interface HiddenSpan {
  decoFrom: number;
  decoTo: number;
  atomFrom: number;
  atomTo: number;
  clampEnd: boolean;
}

interface HiddenState {
  deco: DecorationSet;
  atoms: RangeSet<RangeValue>;
  ranges: HiddenSpan[];
}

const EMPTY: HiddenState = {
  deco: Decoration.none,
  atoms: RangeSet.empty,
  ranges: [],
};

const HIDE = Decoration.replace({});
const HIGHLIGHT_DATA = /^( {0,3})(%%[ \t]*(\{(?:(?!%%)[^])*\})[ \t]*%%)([^]*)$/;
const PLACE_DATA = /([ \t]*%%[ \t]*(\{(?:(?!%%)[^])*\})[ \t]*%%)[ \t]*$/;

function parseObject(json: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(json);
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

const isHighlightJson = (json: string): boolean => {
  const data = parseObject(json);
  return !!data && isHighlightSchema(data);
};

const isPlaceJson = (json: string): boolean => {
  const data = parseObject(json);
  return !!data && isPlaceSchema(data);
};

const isLivePreview = (state: EditorState) => state.field(editorLivePreviewField, false) === true;

/** Finds highlight JSON lines and reading-place JSON suffixes outside fenced code blocks. */
function findHidden(doc: Text): HiddenState {
  const ranges: HiddenSpan[] = [];
  const lines = Array.from({ length: doc.lines }, (_, i) => doc.line(i + 1).text);
  const { code } = findFences(lines);

  for (let n = 1; n <= doc.lines; n++) {
    if (code[n - 1]) continue;
    const line = doc.line(n);
    const text = lines[n - 1]!;

    const highlight = HIGHLIGHT_DATA.exec(text);
    if (highlight && isHighlightJson(highlight[3]!)) {
      const [, indent = "", match = "", , behind = ""] = highlight;
      if (indent === "" && behind === "") {
        const decoFrom = n > 1 ? line.from - 1 : line.from;
        const decoTo = n > 1 ? line.to : (line.to < doc.length ? line.to + 1 : line.to);
        const atomTo = n > 1 && line.to < doc.length ? line.to + 1 : decoTo;
        ranges.push({ decoFrom, decoTo, atomFrom: decoFrom, atomTo, clampEnd: line.to === doc.length && n > 1 });
      } else {
        const decoFrom = line.from + indent.length;
        const decoTo = decoFrom + match.length;
        ranges.push({ decoFrom, decoTo, atomFrom: decoFrom, atomTo: decoTo, clampEnd: false });
      }
      continue;
    }

    const place = PLACE_DATA.exec(text);
    if (place && place.index > 0 && text.slice(0, place.index).trim() && isPlaceJson(place[2]!)) {
      const decoFrom = line.from + place.index;
      const decoTo = line.to;
      const atomTo = line.to < doc.length ? line.to + 1 : line.to;
      ranges.push({ decoFrom, decoTo, atomFrom: decoFrom, atomTo, clampEnd: line.to === doc.length });
    }
  }

  if (!ranges.length) return EMPTY;

  const decoBuilder = new RangeSetBuilder<Decoration>();
  let lastDecoTo = -1;
  for (const span of ranges) {
    if (span.decoFrom < lastDecoTo) {
      if (span.decoTo <= lastDecoTo) continue;
      decoBuilder.add(lastDecoTo, span.decoTo, HIDE);
    } else if (span.decoFrom < span.decoTo) {
      decoBuilder.add(span.decoFrom, span.decoTo, HIDE);
    }
    lastDecoTo = Math.max(lastDecoTo, span.decoTo);
  }

  const atomBuilder = new RangeSetBuilder<RangeValue>();
  let mergedFrom = ranges[0]!.atomFrom;
  let mergedTo = ranges[0]!.atomTo;
  for (let i = 1; i < ranges.length; i++) {
    const span = ranges[i]!;
    if (span.atomFrom <= mergedTo) {
      mergedTo = Math.max(mergedTo, span.atomTo);
    } else {
      if (mergedFrom < mergedTo) atomBuilder.add(mergedFrom, mergedTo, HIDE);
      mergedFrom = span.atomFrom;
      mergedTo = span.atomTo;
    }
  }
  if (mergedFrom < mergedTo) atomBuilder.add(mergedFrom, mergedTo, HIDE);

  return { deco: decoBuilder.finish(), atoms: atomBuilder.finish(), ranges };
}

const hiddenField = StateField.define<HiddenState>({
  create: state => (isLivePreview(state) ? findHidden(state.doc) : EMPTY),
  update(value, tr) {
    if (!isLivePreview(tr.state)) return EMPTY;
    if (tr.docChanged || !isLivePreview(tr.startState)) return findHidden(tr.state.doc);
    return value;
  },
  provide: field => [
    EditorView.decorations.from(field, value => value.deco),
    EditorView.atomicRanges.of(view => view.state.field(field).atoms),
  ],
});

const stepOverHidden = EditorState.transactionFilter.of(tr => {
  if (!isLivePreview(tr.startState)) return tr;
  const { ranges } = tr.startState.field(hiddenField);
  if (!ranges.length) return tr;

  // Step over hidden JSON lines/suffixes on single-cursor Backspace/Delete without corrupting them.
  if (tr.docChanged && tr.startState.selection.main.empty
    && (tr.isUserEvent("delete.backward") || tr.isUserEvent("delete.forward"))) {
    const backward = tr.isUserEvent("delete.backward");
    let hit: HiddenSpan | null = null;
    tr.changes.iterChangedRanges((fromA, toA) => {
      if (hit || fromA === toA) return;
      for (const span of ranges) {
        if (fromA < span.decoTo && toA > span.decoFrom) {
          hit = span;
          return;
        }
        if (fromA < span.atomTo && toA > span.atomFrom && (toA === span.atomTo || fromA === span.atomFrom)) {
          // Deleting a line break adjacent to a standalone hidden line should step over it too.
          if (span.decoFrom === span.atomFrom && span.decoTo !== span.atomTo && fromA >= span.decoTo) {
            hit = span;
            return;
          }
        }
      }
    });
    if (hit) {
      const span = hit as HiddenSpan;
      const target = backward ? span.atomFrom : (span.clampEnd ? span.atomFrom : span.atomTo);
      return { selection: EditorSelection.cursor(target) };
    }
  }

  // Keep a collapsed cursor from landing after a trailing hidden JSON line/suffix.
  if (!tr.docChanged && tr.selection?.main.empty) {
    const head = tr.selection.main.head;
    const trailing = ranges.find(span => span.clampEnd && head === span.atomTo);
    if (trailing) {
      return [tr, { selection: EditorSelection.cursor(trailing.atomFrom) }];
    }
  }

  return tr;
});

/** For every Markdown editor. `@codemirror/state` and `@codemirror/view` are Obsidian's own at run time. */
export const hideData = (): Extension => [hiddenField, stepOverHidden];
