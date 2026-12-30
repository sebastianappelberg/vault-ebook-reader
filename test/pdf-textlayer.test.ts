// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Line } from "../src/pdf/layout.ts";
import { createTextLayer } from "../src/pdf/textLayer.ts";

const ALPHA = "\ud835\udefc"; // 𝛼 (U+1D6FC, surrogate pair)
const isWellFormed = (value: string) =>
  !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(value);

const makeRect = (left: number, top: number, right: number, bottom: number) => ({
  left, top, right, bottom,
  x: left, y: top, width: right - left, height: bottom - top,
  toJSON() { return this; },
});

const singleLine = (text: string, rtl = false): Line[] => [{
  x: 0,
  y: 10,
  angle: 0,
  width: text.length * 10,
  size: 10,
  runs: [{ start: 0, text, family: "serif", size: 10, x: 0, end: text.length * 10, drop: 0, spacing: 0 }],
  ...(rtl ? { whole: { rtl: true, stretch: 1 } } : {}),
  region: { left: 0, top: 0, right: 200, bottom: 30 },
}];

const originalGetClientRects = Range.prototype.getClientRects;
const mockRangeRects = (fn: (this: Range) => DOMRectList) => {
  Object.defineProperty(Range.prototype, "getClientRects", { configurable: true, writable: true, value: fn });
};

afterEach(() => {
  if (originalGetClientRects) {
    Object.defineProperty(Range.prototype, "getClientRects", { configurable: true, writable: true, value: originalGetClientRects });
  } else {
    delete (Range.prototype as { getClientRects?: unknown }).getClientRects;
  }
  vi.restoreAllMocks();
});

describe("createTextLayer.charAtPoint surrogate pair handling (F17)", () => {
  it("never splits a standalone supplementary character when dropping on its trailing half", () => {
    const layer = createTextLayer(document, singleLine(ALPHA));
    layer.element.getBoundingClientRect = () => makeRect(0, 0, 10, 20) as DOMRect;
    mockRangeRects(function (this: Range) {
      expect(this.endOffset - this.startOffset).toBe(2);
      const rect = makeRect(0, 0, 10, 10) as DOMRect;
      return { 0: rect, length: 1, item: (i: number) => (i === 0 ? rect : null), [Symbol.iterator]: function* () { yield rect; } } as DOMRectList;
    });

    expect(layer.charAtPoint(1, 5)).toBe(0);
    expect(layer.charAtPoint(9, 5)).toBe(2);
    expect(isWellFormed(ALPHA.slice(0, layer.charAtPoint(9, 5)!))).toBe(true);
  });

  it("keeps all offsets on code point boundaries for mixed BMP and supplementary text", () => {
    const text = `x${ALPHA}y`; // UTF-16 length 4: x(0), 𝛼(1..3), y(3)
    const layer = createTextLayer(document, singleLine(text));
    layer.element.getBoundingClientRect = () => makeRect(0, 0, 30, 20) as DOMRect;
    mockRangeRects(function (this: Range) {
      const start = this.startOffset;
      const end = this.endOffset;
      const map: Record<string, [number, number]> = { "0:1": [0, 10], "1:3": [10, 20], "3:4": [20, 30] };
      const bounds = map[`${start}:${end}`];
      if (!bounds) return { length: 0, item: () => null, [Symbol.iterator]: function* () {} } as DOMRectList;
      const rect = makeRect(bounds[0], 0, bounds[1], 10) as DOMRect;
      return { 0: rect, length: 1, item: (i: number) => (i === 0 ? rect : null), [Symbol.iterator]: function* () { yield rect; } } as DOMRectList;
    });

    for (let x = 0; x <= 30; x++) {
      const offset = layer.charAtPoint(x, 5)!;
      expect([0, 1, 3, 4]).toContain(offset);
      expect(isWellFormed(text.slice(0, offset))).toBe(true);
      expect(isWellFormed(text.slice(offset))).toBe(true);
    }
    expect(layer.charAtPoint(11, 5)).toBe(1);
    expect(layer.charAtPoint(19, 5)).toBe(3);
  });

  it("never splits a supplementary character in RTL text", () => {
    const text = `a${ALPHA}b`;
    const layer = createTextLayer(document, singleLine(text, true));
    layer.element.getBoundingClientRect = () => makeRect(0, 0, 30, 20) as DOMRect;
    mockRangeRects(function (this: Range) {
      const map: Record<string, [number, number]> = { "0:1": [20, 30], "1:3": [10, 20], "3:4": [0, 10] };
      const bounds = map[`${this.startOffset}:${this.endOffset}`];
      if (!bounds) return { length: 0, item: () => null, [Symbol.iterator]: function* () {} } as DOMRectList;
      const rect = makeRect(bounds[0], 0, bounds[1], 10) as DOMRect;
      return { 0: rect, length: 1, item: (i: number) => (i === 0 ? rect : null), [Symbol.iterator]: function* () { yield rect; } } as DOMRectList;
    });

    for (let x = 0; x <= 30; x++) {
      const offset = layer.charAtPoint(x, 5)!;
      expect([0, 1, 3, 4]).toContain(offset);
      expect(isWellFormed(text.slice(0, offset))).toBe(true);
      expect(isWellFormed(text.slice(offset))).toBe(true);
    }
    expect(layer.charAtPoint(19, 5)).toBe(1);
    expect(layer.charAtPoint(11, 5)).toBe(3);
  });
});

describe("createTextLayer orientation and box order (F22)", () => {
  it("reports orientationAt and charAtPoint for bottom-to-top vertical and upside-down horizontal text", () => {
    const vertLine: Line[] = [{
      x: 10, y: 100, angle: -Math.PI / 2, width: 20, size: 10,
      runs: [{ start: 0, text: "ab", family: "serif", size: 10, x: 0, end: 20, drop: 0, spacing: 0 }],
      region: { left: 0, top: 0, right: 40, bottom: 120 },
    }];
    const vertLayer = createTextLayer(document, vertLine);
    vertLayer.element.getBoundingClientRect = () => makeRect(0, 0, 40, 120) as DOMRect;
    mockRangeRects(function (this: Range) {
      const map: Record<string, [number, number, number, number]> = {
        "0:1": [0, 20, 10, 40],
        "1:2": [0, 0, 10, 20],
      };
      const b = map[`${this.startOffset}:${this.endOffset}`];
      if (!b) return { length: 0, item: () => null, [Symbol.iterator]: function* () {} } as DOMRectList;
      const rect = makeRect(b[0], b[1], b[2], b[3]) as DOMRect;
      return { 0: rect, length: 1, item: (i: number) => (i === 0 ? rect : null), [Symbol.iterator]: function* () { yield rect; } } as DOMRectList;
    });
    expect(vertLayer.orientationAt(0, "start")).toEqual({ vertical: true, reverse: true });
    expect(vertLayer.orientationAt(2, "end")).toEqual({ vertical: true, reverse: true });
    expect(vertLayer.charAtPoint(5, 38)).toBe(0);
    expect(vertLayer.charAtPoint(5, 22)).toBe(1);
    expect(vertLayer.charAtPoint(5, 18)).toBe(1);
    expect(vertLayer.charAtPoint(5, 2)).toBe(2);

    const flippedLine: Line[] = [{
      x: 40, y: 10, angle: Math.PI, width: 20, size: 10,
      runs: [{ start: 0, text: "ab", family: "serif", size: 10, x: 0, end: 20, drop: 0, spacing: 0 }],
      region: { left: 0, top: 0, right: 50, bottom: 30 },
    }];
    const flippedLayer = createTextLayer(document, flippedLine);
    flippedLayer.element.getBoundingClientRect = () => makeRect(0, 0, 50, 30) as DOMRect;
    mockRangeRects(function (this: Range) {
      const map: Record<string, [number, number, number, number]> = {
        "0:1": [20, 0, 40, 10],
        "1:2": [0, 0, 20, 10],
      };
      const b = map[`${this.startOffset}:${this.endOffset}`];
      if (!b) return { length: 0, item: () => null, [Symbol.iterator]: function* () {} } as DOMRectList;
      const rect = makeRect(b[0], b[1], b[2], b[3]) as DOMRect;
      return { 0: rect, length: 1, item: (i: number) => (i === 0 ? rect : null), [Symbol.iterator]: function* () { yield rect; } } as DOMRectList;
    });
    expect(flippedLayer.orientationAt(0, "start")).toEqual({ vertical: false, reverse: true });
    expect(flippedLayer.orientationAt(2, "end")).toEqual({ vertical: false, reverse: true });
    expect(flippedLayer.charAtPoint(38, 5)).toBe(0);
    expect(flippedLayer.charAtPoint(22, 5)).toBe(1);
    expect(flippedLayer.charAtPoint(18, 5)).toBe(1);
    expect(flippedLayer.charAtPoint(2, 5)).toBe(2);
  });

  it("preserves logical reading order in boxes() across two columns", () => {
    const colLines: Line[] = [
      {
        x: 20, y: 600, angle: 0, width: 100, size: 10,
        runs: [{ start: 0, text: "left", family: "serif", size: 10, x: 0, end: 100, drop: 0, spacing: 0 }],
      },
      {
        x: 300, y: 100, angle: 0, width: 100, size: 10,
        runs: [{ start: 5, text: "right", family: "serif", size: 10, x: 0, end: 100, drop: 0, spacing: 0 }],
      },
    ];
    const layer = createTextLayer(document, colLines);
    mockRangeRects(function (this: Range) {
      const text = this.toString();
      const rect = text === "left"
        ? makeRect(20, 590, 120, 602) as DOMRect
        : makeRect(300, 90, 400, 102) as DOMRect;
      return { 0: rect, length: 1, item: (i: number) => (i === 0 ? rect : null), [Symbol.iterator]: function* () { yield rect; } } as DOMRectList;
    });

    const boxes = layer.boxes(0, 10);
    expect(boxes).toHaveLength(2);
    expect(boxes[0]).toMatchObject({ left: 20, top: 590, right: 120, bottom: 602 });
    expect(boxes[1]).toMatchObject({ left: 300, top: 90, right: 400, bottom: 102 });
  });
});
