// Positions, quotes and layout of the PDF view, without a browser.
import { describe, expect, it } from "vitest";
import { findQuote } from "../src/anchor/index.ts";
import { layoutPage, whereIs, type Line, type Rect } from "../src/pdf/layout.ts";
import { MAX_CANVAS, MAX_TOTAL, Painter, type Target } from "../src/pdf/painter.ts";
import { meet } from "../src/pdf/textLayer.ts";
import { random } from "./fixtures/text.ts";
import { describe as describeText, fromPoint, joinLines, pageText, toPoint, type TextItem } from "../src/pdf/text.ts";

const item = (str: string, x: number, y: number, change: Partial<TextItem> = {}): TextItem => (
  { str, dir: "ltr", width: str.length * 5, height: 10, transform: [10, 0, 0, 10, x, y], fontName: "f", hasEOL: true, ...change });
/** A page of 600 by 800 points whose every character is half as wide as the font is high. */
const layout = (items: TextItem[], glyphs: number[] = []) => layoutPage({ items, styles: { f: { fontFamily: "serif" } } }, {
  transform: [1, 0, 0, -1, 0, 800], glyphs, printed: () => () => 0.5, shown: () => () => 0.5,
});

describe("positions", () => {
  it("count the items' text, with a line break where one ends", () => {
    expect(pageText([item("One", 0, 0), item("two", 0, 0, { hasEOL: false }), item("", 0, 0)])).toBe("One\ntwo\n");
  });
  it("are written as the design says", () => {
    expect(toPoint({ page: 12, char: 345 })).toBe("page=12&char=345");
    expect(fromPoint("page=12&char=345")).toEqual({ page: 12, char: 345 });
    for (const wrong of ["", "page=0&char=1", "page=1&char=-1", "page=1", "page=1&char=2&x", "epubcfi(/6/8)"]) expect(fromPoint(wrong)).toBeNull();
  });
});

describe("quotes", () => {
  it.each([
    ["a twenty-\nfive year", "a twenty-five year"],
    ["under-\n  standing", "under-standing"],
    ["a soft\u00ad\nened word", "a softened word"],
    ["one\ntwo", "one\ntwo"],
    ["a dash -\nand more", "a dash -\nand more"],
    ["1995 (3501-\n3520)", "1995 (3501-3520)"],
  ])("%j reads %j", (text, joined) => {
    expect(joinLines(text)).toBe(joined);
    expect(findQuote(text, joined)).toEqual({ start: 0, end: text.length });
  });
  it("come with their surroundings", () => {
    expect(describeText("before the har-\n", "bour\nlay", " still")).toEqual({ before: "before the har-", quote: "bour lay", after: "still" });
  });
});

describe("layout", () => {
  const inside = ({ left, top, right, bottom }: Rect, x: number, y: number) => x >= left && x < right && y >= top && y < bottom;

  it("gives every point of the page to exactly one line", () => {
    const lines = layout([
      ...Array.from({ length: 5 }, (_, i) => item("left column", 50, 700 - i * 12)),
      ...Array.from({ length: 9 }, (_, i) => item("right column", 320, 704 - i * 12)),
      item("a heading across both of the columns on this page of the book", 50, 740), item("12", 290, 40),
    ]);
    for (let x = -100; x < 700; x += 13) {
      for (let y = -100; y < 900; y += 7) expect(lines.filter(({ region }) => inside(region!, x, y))).toHaveLength(1);
    }
    // Below the short column is still that column.
    const at = (x: number, y: number) => lines.find(({ region }) => inside(region!, x, y))!.runs.map(({ text }) => text).join("");
    expect(at(80, 190)).toContain("left");
    expect(at(400, 190)).toContain("right");
  });

  it("puts letters where they were printed, however uneven the spaces are", () => {
    const starts = [0, 5, 14, 19, 40, 45]; // "ab cd ef" with spaces of 4 and 16 points
    const [line] = layout([item("ab cd ef", 100, 700, { width: 50 })], starts.flatMap(x => [100 + x, 100])) as [Line];
    const found: number[] = [];
    for (const { text, x, spacing } of line.runs) [...text].forEach((c, i) => { if (c.trim()) found.push(x + i * (5 + spacing)); });
    found.forEach((x, i) => expect(x).toBeCloseTo(starts[i]!, 0));
    expect(line.runs.map(({ text }) => text).join("")).toBe("ab cd ef");
  });

  it("joins what is on one line, and keeps the text's offsets", () => {
    const lines = layout([
      item("Words", 50, 700, { hasEOL: false }), item(" ", 75, 700, { width: 8, height: 0, hasEOL: false }), item("apart", 83, 700),
      item("", 50, 680), item("next", 50, 680),
    ]);
    expect(lines.map(({ runs }) => runs.map(({ start, text }) => [start, text]))).toEqual([[[0, "Words"], [5, " "], [6, "apart"]], [[13, "next"]]]);
  });

  it("copes with a page without text", () => {
    expect(layout([])).toEqual([]);
    expect(layout([item("", 0, 0), item("  ", 0, 0)])).toEqual([]);
  });
});

it("says where a character is, from the right in right-to-left text", () => {
  const at = (dir: string, char: number) =>
    whereIs({ items: [item("x".repeat(100), 50, 700, { dir, width: 500 })], styles: {} }, [1, 0, 0, -1, 0, 800], char);
  expect([0, 25, 100].map(char => at("ltr", char)!.x)).toEqual([50, 175, 550]);
  expect([0, 25, 100].map(char => at("rtl", char)!.x)).toEqual([550, 425, 50]);
});

it("separates tight lines in columns whose lines don't share a grid", () => {
  const box = (left: number, top: number, bottom: number) => ({ left, top, right: left + 100, bottom });
  // Moving the third box down puts it out of order. The fourth must still be separated from the second.
  const boxes = [box(0, 0, 14), box(200, 1, 12), box(0, 10, 24), box(200, 11, 23)];
  meet(boxes, "top", "bottom", "left", "right");
  expect(boxes).toEqual([box(0, 0, 12), box(200, 1, 11.5), box(0, 12, 24), box(200, 11.5, 23)]);
});

describe("drawing within the memory limit", () => {
  /** Canvases that only have a size. `most` is what all of them ever had together. */
  function setUp(count: number, width: number, height: number, screen = { density: 1 }) {
    const made: { width: number; height: number }[] = [];
    const memory = { most: 0 };
    const note = () => { memory.most = Math.max(memory.most, made.reduce((sum, canvas) => sum + canvas.width * canvas.height, 0)); };
    const doc = {
      createElement() {
        let [w, h] = [0, 0];
        const canvas = {
          get width() { return w; }, set width(value) { w = value; note(); },
          get height() { return h; }, set height(value) { h = value; note(); },
          style: { cssText: "" }, remove() {}, before() {}, addEventListener() {}, getContext: () => ({ drawImage() {}, fillText() {} }),
        };
        made.push(canvas);
        return canvas;
      },
    } as unknown as Document;
    let drawings = 0;
    const targets = Array.from({ length: count }, (_, i): Target => ({
      number: i + 1, element: { prepend() {} } as unknown as HTMLElement, width, height,
      proxy: {
        getViewport: ({ scale }: { scale: number }) => ({ width: 600 * scale, height: 600 * scale * height / width }),
        render: () => { drawings++; return { promise: Promise.resolve(), cancel() {} }; }, cleanup() {},
      },
      visible: { left: 0, top: 0, right: width, bottom: height }, distance: i, canvas: null, detail: null, glyphs: null, failed: 0,
    }));
    const errors: unknown[] = [];
    const painter = new Painter({ doc, density: () => screen.density, onDone: (_, error) => { if (error) errors.push(error); } });
    const settle = async (most = 50) => {
      painter.update(targets);
      const before = drawings;
      while (painter.busy) {
        await painter.idle;
        if (drawings - before > most) painter.destroy(); // or it would go on for ever
        expect(drawings - before).toBeLessThanOrEqual(most);
      }
      expect(errors).toEqual([]);
      expect(memory.most).toBeLessThanOrEqual(MAX_TOTAL);
    };
    return { targets, settle, painter };
  }
  const resize = (target: Target, width: number, height: number) =>
    Object.assign(target, { width, height, visible: target.visible && { left: 0, top: 0, right: width, bottom: height } });

  it("draws every page sharp again when the pages on screen fill it", async () => {
    const { targets, settle } = setUp(3, 3800, 2100);
    await settle();
    for (const target of targets) resize(target, 3790, 2094);
    await settle();
    for (const { canvas } of targets) expect([canvas!.canvas.width, canvas!.canvas.height]).toEqual([3790, 2094]);
  });

  it("draws everything again when the app comes back, also what had failed", async () => {
    const { targets, settle, painter } = setUp(3, 900, 1200);
    await settle();
    const before = targets.map(({ canvas }) => canvas!.canvas);
    targets[1]!.failed = 900;
    painter.redraw();
    await settle(3);
    targets.forEach(({ canvas, failed }, i) => {
      expect(canvas!.canvas).not.toBe(before[i]);
      expect(canvas!.canvas.width).toBe(900);
      expect(failed).toBe(0);
    });
  });

  it("shares it when more pages come on screen, and gives it back when they leave", async () => {
    const { targets, settle } = setUp(6, 3800, 2100);
    for (const target of targets.slice(3)) target.visible = null;
    await settle();
    for (const target of targets) target.visible = { left: 0, top: 0, right: 3800, bottom: 2100 };
    await settle();
    // None is left with next to nothing.
    for (const { canvas } of targets) expect(canvas!.canvas.width * canvas!.canvas.height).toBeGreaterThan(0.75 * MAX_TOTAL / 6);
    for (const target of targets.slice(2)) target.visible = null;
    await settle();
    for (const { canvas } of targets.slice(0, 2)) expect(canvas!.canvas.width).toBe(3800);
  });

  it("holds for pages too large for one canvas, at any size", async () => {
    const { targets, settle } = setUp(5, 1000, 800);
    for (const [width, shown] of [[1000, 5], [5000, 1], [5000, 3], [3100, 5], [6000, 2], [700, 5], [3100, 4]] as const) {
      targets.forEach((target, i) => {
        target.visible = i < shown ? { left: 0, top: 0, right: width, bottom: width * 0.8 } : null;
        resize(target, width, width * 0.8);
      });
      await settle();
      for (const { canvas, detail } of targets.slice(0, shown)) {
        const best = (detail ?? canvas)!.canvas;
        expect(best.width * best.height).toBeGreaterThan(Math.min(width * width * 0.8, MAX_CANVAS, MAX_TOTAL / shown * 0.7) * 0.75);
      }
    }
  });

  it.each([[3517, 1706], [2693, 2228]])("settles with four pages of %i by %i", async (width, height) => {
    const { targets, settle } = setUp(4, width, height);
    targets[2]!.visible = { left: 0, top: height / 2, right: width, bottom: height };
    targets[3]!.visible = { left: 0, top: 0, right: width, bottom: height / 3 };
    await settle(4);
    for (const { canvas } of targets) expect(canvas!.canvas.width * canvas!.canvas.height).toBeLessThanOrEqual(MAX_TOTAL / 4);
  });

  it("settles for any pages, densities and visible parts, and leaves none on screen blank", async () => {
    const next = random(23);
    const between = (from: number, to: number) => from + next() * (to - from);
    for (let round = 0; round < 400; round++) {
      const count = 1 + Math.floor(next() * 9);
      const screen = { density: 1 };
      const { targets, settle, painter } = setUp(count, 800, 1000, screen);
      const shapes = targets.map(() => (next() < 0.1 ? between(0.001, 30) : between(0.3, 2)));
      // Each step begins with what the one before has left.
      for (let step = 0; step < 6; step++) {
        screen.density = [1, 1.1, 1.5, 2, 2.625, 3][Math.floor(next() * 6)]!;
        // Often all of them on screen, each about as large as a canvas may be: that is when there is least room.
        const crowded = shapes[0]! > 0.3 && next() < 0.4;
        const alike = crowded || next() < 0.5;
        const width = Math.round(crowded ? Math.sqrt(between(3e6, MAX_CANVAS) / shapes[0]!) / screen.density
          : Math.exp(between(Math.log(60), Math.log(9000))));
        targets.forEach((target, i) => {
          const height = width * shapes[alike ? 0 : i]!;
          const part = (length: number) => {
            if (next() < 0.5) return [0, length] as const;
            const start = between(0, length * 0.9);
            return [start, between(start + length * 0.01, length)] as const;
          };
          const [[left, right], [top, bottom]] = [part(width), part(height)];
          Object.assign(target, { width, height, distance: between(0, 3000), visible: crowded || next() < 0.7 ? { left, top, right, bottom } : null });
        });
        // Sometimes the next step comes while a page is still being drawn.
        if (step < 5 && next() < 0.3) {
          painter.update(targets);
          continue;
        }
        // Each page once, and once more the part of it that is on screen. One may be left from before.
        await settle(2 * count + 1);
        const share = MAX_TOTAL / Math.max(1, targets.filter(({ visible }) => visible).length);
        for (const { visible, canvas, detail, width, height } of targets) {
          if (!visible) continue;
          expect(canvas!.width).toBe(width);
          const wanted = Math.floor(width * screen.density) * Math.max(1, Math.floor(height * screen.density));
          const got = (one: typeof canvas) => (one ? one.canvas.width * one.canvas.height : 0);
          if (width * height * screen.density ** 2 <= MAX_CANVAS) expect(got(canvas)).toBeGreaterThan(0.75 * Math.min(wanted, share));
          else {
            const { left, top, right, bottom } = detail!.area;
            expect(left <= visible.left + 1 && top <= visible.top + 1 && right >= visible.right - 1 && bottom >= visible.bottom - 1).toBe(true);
            expect(got(detail)).toBeGreaterThan(0);
          }
        }
      }
    }
  });
});
