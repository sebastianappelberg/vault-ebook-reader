// Positions, quotes and layout of the PDF view, without a browser.
import { describe, expect, it } from "vitest";
import { findQuote, sameText } from "../src/anchor/index.ts";
import type { Highlight } from "../src/contract.ts";
import { CROP_PROBE_PIXELS, cropFromPixels, findFirstCharBelow, layoutPage, probeCanvasSize, textBounds, whereIs, type Line, type Rect } from "../src/pdf/layout.ts";
import { MAX_CANVAS, MAX_TOTAL, Painter, type Target } from "../src/pdf/painter.ts";
import { buildBookIndex, chapterForPage, destToPagePoint, flattenToc, placeHighlights, resolveDest } from "../src/pdf/place.ts";
import { meet } from "../src/pdf/textLayer.ts";
import { random } from "./fixtures/text.ts";
import {
  describe as describeText, fromAreaAnchor, fromAreaPoint, fromPoint, joinLines,
  normalizeForSearch, normalizeQuery, pageText, toAreaPoint, toPoint, type TextItem,
} from "../src/pdf/text.ts";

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
  it("come with their surroundings and preserve line breaks", () => {
    expect(describeText("before the har-\n", "bour\nlay", " still")).toEqual({ before: "before the har-", quote: "bour\nlay", after: "still" });
    expect(describeText("intro ", "first   line\n\n  second\tline\nword-\nend", " outro")).toEqual({
      before: "intro", quote: "first line\nsecond line\nword-end", after: "outro",
    });
    expect(sameText("first line\nsecond line", "first line second line")).toBe(true);
    expect(findQuote("first line\nsecond line", "first line\nsecond line")).toEqual({ start: 0, end: 22 });
    expect(findQuote("first line\nsecond line", "first line second line")).toEqual({ start: 0, end: 22 });
  });
});

describe("area anchors", () => {
  it("formats, parses, clamps, and normalizes area points and anchors", () => {
    expect(toAreaPoint({ page: 3, x: 0.123456, y: 0.9 })).toBe("page=3&area=0.1235,0.9");
    expect(toAreaPoint({ page: 1, x: -0.5, y: 2 })).toBe("page=1&area=0,1");
    expect(fromAreaPoint("page=3&area=0.1235,0.9")).toEqual({ page: 3, x: 0.1235, y: 0.9 });
    expect(fromAreaPoint("page=3&area=0,1")).toEqual({ page: 3, x: 0, y: 1 });
    // Disjoint from text points.
    expect(fromPoint("page=3&area=0.1,0.2")).toBeNull();
    expect(fromAreaPoint("page=3&char=12")).toBeNull();
    for (const bad of ["", "page=0&area=0.1,0.2", "page=1&area=-0.1,0.2", "page=1&area=1.1,0.2", "page=1&area=0.1", "page=1&area=0.1,0.2,0.3"]) {
      expect(fromAreaPoint(bad)).toBeNull();
    }
    expect(fromAreaAnchor({ start: "page=2&area=0.8,0.6", end: "page=2&area=0.2,0.1" })).toEqual({
      page: 2, x1: 0.2, y1: 0.1, x2: 0.8, y2: 0.6,
    });
    expect(fromAreaAnchor({ start: "page=2&area=0.1,0.1", end: "page=3&area=0.5,0.5" })).toBeNull();
    expect(fromAreaAnchor({ start: "page=2&area=0.5,0.1", end: "page=2&area=0.5,0.5" })).toBeNull();
    expect(fromAreaAnchor(null)).toBeNull();
  });
});

describe("search normalization", () => {
  it("ignores case, accents, soft hyphens, hyphenated line breaks, and whitespace while keeping offsets", () => {
    expect(normalizeQuery("  Café\u00ad   RÉSUMÉ\n  ")).toBe("cafe resume");
    const sample = "The  Cafe\u0301\nand   twenty-\nfive   re\u00ad\nsumés.";
    const { plain, starts, ends } = normalizeForSearch(sample);
    const hit = (query: string) => {
      const q = normalizeQuery(query);
      const idx = plain.indexOf(q);
      expect(idx).toBeGreaterThanOrEqual(0);
      return sample.slice(starts[idx]!, ends[idx + q.length - 1]!);
    };
    expect(hit("cafe")).toBe("Cafe\u0301");
    expect(hit("cafe and")).toBe("Cafe\u0301\nand");
    expect(hit("twenty-five")).toBe("twenty-\nfive");
    expect(hit("resumes")).toBe("re\u00ad\nsumés");
  });

  it("folds Greek uppercase, medial sigma, and final sigma identically in queries and page text (F6)", () => {
    for (const sample of ["ΟΣ", "ος", "οσ"]) {
      const { plain, starts, ends } = normalizeForSearch(sample);
      for (const query of ["ΟΣ", "ος", "οσ"]) {
        const q = normalizeQuery(query);
        expect(q).toBe(plain);
        const idx = plain.indexOf(q);
        expect(idx).toBe(0);
        expect(sample.slice(starts[idx]!, ends[idx + q.length - 1]!)).toBe(sample);
      }
    }
    const logos = "ΛΌΓΟΣ";
    const { plain: logosPlain, starts: logosStarts, ends: logosEnds } = normalizeForSearch(logos);
    for (const query of ["ΛΌΓΟΣ", "λόγος", "λογοσ"]) {
      const q = normalizeQuery(query);
      expect(q).toBe(logosPlain);
      expect(logos.slice(logosStarts[0]!, logosEnds[q.length - 1]!)).toBe(logos);
    }
    // Query and page normalization match on hyphenated and soft-hyphenated wraps.
    expect(normalizeQuery("twenty-\nfive re\u00ad\nsumés")).toBe(normalizeForSearch("twenty-\nfive re\u00ad\nsumés").plain);
  });
});

describe("crop and place helpers", () => {
  it("computes textBounds and findFirstCharBelow on upright coordinates", () => {
    const content = {
      items: [item("Top", 100, 700), item("Middle", 100, 400), item("Bottom", 100, 100)],
      styles: { f: { fontFamily: "serif" } },
    };
    const transform = [1, 0, 0, -1, 0, 800];
    const bounds = textBounds(content, transform, 600, 800)!;
    expect(bounds.left).toBeCloseTo(100, 0);
    expect(bounds.top).toBeLessThan(100);
    expect(bounds.bottom).toBeGreaterThan(700);
    expect(findFirstCharBelow(content, transform, 50)).toBe(0);
    expect(findFirstCharBelow(content, transform, 350)).toBe(4);
    expect(findFirstCharBelow(content, transform, 650)).toBe(11);
    expect(findFirstCharBelow(content, transform, 790)).toBeNull();
  });

  it("filters findFirstCharBelow by horizontal and bottom viewport bounds (F3)", () => {
    const content = {
      items: [
        item("LeftColumn", 30, 700, { width: 120, hasEOL: true }),
        item("RightColumn", 600, 700, { width: 120, hasEOL: true }),
        item("WideLineAcrossTheViewport", 100, 500, { width: 500, hasEOL: true }),
      ],
      styles: { f: { fontFamily: "serif" } },
    };
    const transform = [1, 0, 0, -1, 0, 800];
    // Scrolled horizontally to the right column (x=550..950).
    expect(findFirstCharBelow(content, transform, 0, { left: 550, right: 950, bottom: 200 })).toBe(11);
    // Scrolled horizontally into the middle of a wide line.
    const wideStart = 11 + 12; // after "LeftColumn\nRightColumn\n"
    const mid = findFirstCharBelow(content, transform, 200, { left: 300, right: 650, bottom: 400 });
    expect(mid).not.toBeNull();
    expect(mid!).toBeGreaterThan(wideStart);
    expect(mid!).toBeLessThan(wideStart + "WideLineAcrossTheViewport".length);
    // Scrolled into an empty horizontal margin returns null.
    expect(findFirstCharBelow(content, transform, 0, { left: 800, right: 950, bottom: 200 })).toBeNull();
    // Respects vertical bottom bound.
    expect(findFirstCharBelow(content, transform, 0, { left: 30, right: 200, bottom: 50 })).toBeNull();
  });

  it("clips rotated and vertical text items to the visible region in findFirstCharBelow (F30)", () => {
    // 90-degree rotated page: text runs downward along +Y starting at Y=50, length 520pt.
    const longStr = "A".repeat(50) + " " + "B".repeat(49); // 100 chars
    const rot90 = {
      items: [item(longStr, 50, 200, { width: 520, height: 12, transform: [12, 0, 0, 12, 50, 200], hasEOL: true })],
      styles: { f: { fontFamily: "serif" } },
    };
    const t90 = [0, 1, 1, 0, 0, 0];
    const c90 = findFirstCharBelow(rot90, t90, 350, { left: 0, right: 600, bottom: 500 });
    expect(c90).not.toBeNull();
    expect(c90!).toBeGreaterThan(0);
    const p90 = whereIs(rot90, t90, c90!)!;
    expect(p90.y).toBeGreaterThanOrEqual(350);
    expect(p90.y).toBeLessThanOrEqual(500);

    // 270-degree (-90) rotated page: text runs upward along -Y from Y=550 to Y=30.
    const t270 = [0, -1, -1, 0, 800, 600];
    const c270 = findFirstCharBelow(rot90, t270, 350, { left: 0, right: 800, bottom: 500 });
    expect(c270).not.toBeNull();
    expect(c270!).toBeGreaterThan(0);
    const p270 = whereIs(rot90, t270, c270!)!;
    expect(p270.y).toBeGreaterThanOrEqual(350);
    expect(p270.y).toBeLessThanOrEqual(500);

    // Vertical font (style.vertical = true): runs downward along +Y from Y=50 to Y=570.
    const vertContent = {
      items: [item(longStr, 100, 750, { width: 12, height: 520, transform: [12, 0, 0, 12, 100, 750], hasEOL: true })],
      styles: { f: { fontFamily: "serif", vertical: true } },
    };
    const tUp = [1, 0, 0, -1, 0, 800];
    const cVert = findFirstCharBelow(vertContent, tUp, 350, { left: 0, right: 600, bottom: 500 });
    expect(cVert).not.toBeNull();
    expect(cVert!).toBeGreaterThan(0);
    const pVert = whereIs(vertContent, tUp, cVert!)!;
    expect(pVert.y).toBeGreaterThanOrEqual(350);
    expect(pVert.y).toBeLessThanOrEqual(500);

    // 180-degree horizontal flip: text runs left from X=500 to X=0.
    const t180 = [-1, 0, 0, 1, 600, 0];
    const flipContent = {
      items: [item(longStr, 100, 200, { width: 500, height: 12, transform: [12, 0, 0, 12, 100, 200], hasEOL: true })],
      styles: { f: { fontFamily: "serif" } },
    };
    const c180 = findFirstCharBelow(flipContent, t180, 150, { left: 100, right: 300, bottom: 250 });
    expect(c180).not.toBeNull();
    expect(c180!).toBeGreaterThan(0);
    const p180 = whereIs(flipContent, t180, c180!)!;
    expect(p180.x).toBeGreaterThanOrEqual(100);
    expect(p180.x).toBeLessThanOrEqual(300);

    // Item whose visible slice contains only spaces skips to the next item.
    const spaced = "X".repeat(20) + " ".repeat(60) + "Y".repeat(20);
    const skipContent = {
      items: [
        item(spaced, 50, 200, { width: 500, height: 12, transform: [12, 0, 0, 12, 50, 200], hasEOL: true }),
        item("NextVisible", 300, 200, { width: 100, height: 12, transform: [12, 0, 0, 12, 300, 200], hasEOL: true }),
      ],
      styles: { f: { fontFamily: "serif" } },
    };
    const cSkip = findFirstCharBelow(skipContent, t90, 300, { left: 0, right: 600, bottom: 350 });
    expect(cSkip).toBe(spaced.length + 1);
  });

  it("crops wide margins while leaving blank pages full and respecting minimum size", () => {
    const w = 100, h = 100;
    const blank = new Uint8ClampedArray(w * h * 4).fill(255);
    expect(cropFromPixels(blank, w, h, 600, 800, null)).toEqual({ left: 0, top: 0, right: 600, bottom: 800 });

    const data = new Uint8ClampedArray(w * h * 4).fill(255);
    for (let y = 30; y < 70; y++) {
      for (let x = 25; x < 75; x++) {
        const i = (y * w + x) * 4;
        data[i] = data[i + 1] = data[i + 2] = 0;
      }
    }
    const cropped = cropFromPixels(data, w, h, 600, 800, null);
    expect(cropped.left).toBeGreaterThan(100);
    expect(cropped.right).toBeLessThan(500);
    expect(cropped.top).toBeGreaterThan(200);
    expect(cropped.bottom).toBeLessThan(600);

    // Sparse single-dot content respects 20% minimum crop size.
    const dot = new Uint8ClampedArray(w * h * 4).fill(255);
    dot[(50 * w + 50) * 4] = 0;
    const sparse = cropFromPixels(dot, w, h, 600, 800, null);
    expect(sparse.right - sparse.left).toBeGreaterThanOrEqual(600 * 0.2 - 1);
    expect(sparse.bottom - sparse.top).toBeGreaterThanOrEqual(800 * 0.2 - 1);
  });
});

describe("placeHighlights and toc helpers", () => {
  const makeHighlight = (id: string, change: Partial<Highlight>): Highlight => ({
    id, quote: "", comment: "", color: "yellow", at: null, pos: null, before: "", after: "", chapter: null,
    created: "2026-01-01T00:00:00Z", ...change,
  });

  it("never matches area highlights against PDF text (F8)", async () => {
    const texts = ["Area on page 1 is literal text here."];
    const { placements, shown } = await placeHighlights({
      count: 1,
      highlights: [
        makeHighlight("valid-area", { area: true, quote: "Area on page 1", at: { start: "page=1&area=0.1,0.2", end: "page=1&area=0.5,0.6" } }),
        makeHighlight("null-area", { area: true, quote: "Area on page 1", at: null, pos: 0 }),
        makeHighlight("bad-area", { area: true, quote: "Area on page 1", at: { start: "page=9&area=0.1,0.2", end: "page=9&area=0.5,0.6" } }),
        makeHighlight("text-at-point", { area: true, quote: "Area on page 1", at: { start: "page=1&char=0", end: "page=1&char=14" } }),
        makeHighlight("real-text", { quote: "Area on page 1", at: null, pos: 0 }),
      ],
      textOf: page => texts[page - 1],
      loadPage: async () => {},
      readAll: async () => buildBookIndex(texts),
    });
    expect(placements.map(({ id, state }) => [id, state])).toEqual([
      ["valid-area", "exact"],
      ["null-area", "unplaced"],
      ["bad-area", "unplaced"],
      ["text-at-point", "unplaced"],
      ["real-text", "moved"],
    ]);
    expect(shown.filter(entry => entry.kind === "area").map(e => e.highlight.id)).toEqual(["valid-area"]);
  });

  it("flattens nested TOC and resolves chapter per page", () => {
    const flat = flattenToc([
      { label: "Part 1", at: "page=1&char=0", children: [{ label: "Ch 1", at: "page=2&char=0", children: [] }] },
      { label: "No dest", at: null, children: [{ label: "Ch 2", at: "page=5&char=0", children: [] }] },
    ]);
    expect(chapterForPage(flat, 1)).toBe("Part 1");
    expect(chapterForPage(flat, 3)).toBe("Ch 1");
    expect(chapterForPage(flat, 6)).toBe("Ch 2");
  });

  it("maps partial PDF destinations onto the rotated viewport axes and resolves FitV/FitBV (F32)", async () => {
    const makeViewport = (width: number, height: number, transform: readonly number[]) => ({
      width,
      height,
      transform,
      convertToViewportPoint: (x: number, y: number) => [
        transform[0]! * x + transform[2]! * y + transform[4]!,
        transform[1]! * x + transform[3]! * y + transform[5]!,
      ],
    });
    const vp0 = makeViewport(600, 800, [1, 0, 0, -1, 0, 800]);
    const vp90 = makeViewport(800, 600, [0, 1, 1, 0, 0, 0]);
    const vp180 = makeViewport(600, 800, [-1, 0, 0, 1, 600, 0]);
    const vp270 = makeViewport(800, 600, [0, -1, -1, 0, 800, 600]);

    // destY only
    expect(destToPagePoint(vp0, undefined, 100)).toEqual({ x: 0.5, y: 700 / 800 });
    expect(destToPagePoint(vp90, undefined, 100)).toEqual({ x: 100 / 800, y: 0 });
    expect(destToPagePoint(vp180, undefined, 100)).toEqual({ x: 0.5, y: 100 / 800 });
    expect(destToPagePoint(vp270, undefined, 100)).toEqual({ x: 700 / 800, y: 0 });

    // destX only
    expect(destToPagePoint(vp0, 200, undefined)).toEqual({ x: 200 / 600, y: 0 });
    expect(destToPagePoint(vp90, 200, undefined)).toEqual({ x: 0.5, y: 200 / 600 });
    expect(destToPagePoint(vp180, 200, undefined)).toEqual({ x: 400 / 600, y: 0 });
    expect(destToPagePoint(vp270, 200, undefined)).toEqual({ x: 0.5, y: 400 / 600 });

    // Both and neither
    expect(destToPagePoint(vp90, 200, 100)).toEqual({ x: 100 / 800, y: 200 / 600 });
    expect(destToPagePoint(vp90)).toEqual({ x: 0.5, y: 0 });

    // FitV / FitBV
    const fakePdf = { getPageIndex: async () => 0 };
    expect(await resolveDest(fakePdf, [0, { name: "FitV" }, 180], 2)).toEqual({ page: 1, x: 180 });
    expect(await resolveDest(fakePdf, [1, { name: "FitBV" }, 240], 2)).toEqual({ page: 2, x: 240 });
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
      visible: { left: 0, top: 0, right: width, bottom: height }, distance: i, canvas: null, detail: null, glyphs: null, failed: null,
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
    targets[1]!.failed = { width: 900, crop: null };
    painter.redraw();
    await settle(3);
    targets.forEach(({ canvas, failed }, i) => {
      expect(canvas!.canvas).not.toBe(before[i]);
      expect(canvas!.canvas.width).toBe(900);
      expect(failed).toBeNull();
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

  it("redraws when crop changes and stays within MAX_TOTAL", async () => {
    const { targets, settle } = setUp(2, 800, 1000);
    await settle();
    const first = targets[0]!.canvas!.canvas;
    targets[0]!.crop = { left: 100, top: 100, right: 500, bottom: 700 };
    await settle();
    expect(targets[0]!.canvas!.canvas).not.toBe(first);
    expect(targets[0]!.canvas!.crop).toEqual({ left: 100, top: 100, right: 500, bottom: 700 });
  });

  it("clears stale canvas when crop replacement render fails and retries on crop change (F20)", async () => {
    const made: { width: number; height: number; style: { cssText: string; zIndex: string } }[] = [];
    const doc = {
      createElement() {
        let [w, h] = [0, 0];
        const canvas = {
          get width() { return w; }, set width(value) { w = value; },
          get height() { return h; }, set height(value) { h = value; },
          style: { cssText: "", zIndex: "" }, remove() {}, before() {}, addEventListener() {}, getContext: () => ({ drawImage() {}, fillText() {} }),
        };
        made.push(canvas);
        return canvas;
      },
    } as unknown as Document;
    let calls = 0;
    let fail = false;
    const errors: unknown[] = [];
    const target: Target = {
      number: 1, element: { prepend() {} } as unknown as HTMLElement, width: 400, height: 800,
      proxy: {
        getViewport: ({ scale }: { scale: number }) => ({ width: 400 * scale, height: 800 * scale }),
        render: () => {
          calls++;
          return { promise: fail ? Promise.reject(new Error("boom")) : Promise.resolve(), cancel() {} };
        },
        cleanup() {},
      },
      visible: { left: 0, top: 0, right: 400, bottom: 800 }, distance: 0, canvas: null, detail: null, glyphs: null, failed: null,
    };
    const painter = new Painter({ doc, density: () => 1, onDone: (_, error) => { if (error) errors.push(error); } });

    painter.update([target]);
    await painter.idle;
    expect(calls).toBe(1);
    const uncropped = target.canvas!.canvas;
    expect(uncropped.width).toBe(400);

    // Change crop and fail the replacement render.
    fail = true;
    target.crop = { left: 80, top: 100, right: 320, bottom: 580 };
    painter.update([target]);
    await painter.idle;
    expect(calls).toBe(2);
    expect(errors).toHaveLength(1);
    expect(target.canvas).toBeNull();
    expect(uncropped.width).toBe(0);
    expect(uncropped.height).toBe(0);

    // Repeated updates at the same (width, crop) do not retry.
    painter.update([target]);
    await painter.idle;
    painter.update([target]);
    await painter.idle;
    expect(calls).toBe(2);

    // Changing crop at the same width clears failure gating and succeeds.
    fail = false;
    target.crop = undefined;
    painter.update([target]);
    await painter.idle;
    expect(calls).toBe(3);
    expect(target.canvas).not.toBeNull();
    expect(target.canvas!.crop).toBeNull();
    expect(target.failed).toBeNull();
  });

  it("redraws base canvas before detail on zoomed crop change and clears stale canvas on failure (F20)", async () => {
    const made: { width: number; height: number; style: { cssText: string; zIndex: string } }[] = [];
    const doc = {
      createElement() {
        let [w, h] = [0, 0];
        const canvas = {
          get width() { return w; }, set width(value) { w = value; },
          get height() { return h; }, set height(value) { h = value; },
          style: { cssText: "", zIndex: "" }, remove() {}, before() {}, addEventListener() {}, getContext: () => ({ drawImage() {}, fillText() {} }),
        };
        made.push(canvas);
        return canvas;
      },
    } as unknown as Document;
    let calls = 0;
    let fail = false;
    const errors: unknown[] = [];
    const target: Target = {
      number: 1, element: { prepend() {} } as unknown as HTMLElement, width: 3000, height: 4000,
      proxy: {
        getViewport: ({ scale }: { scale: number }) => ({ width: 3000 * scale, height: 4000 * scale }),
        render: () => {
          calls++;
          return { promise: fail ? Promise.reject(new Error("boom")) : Promise.resolve(), cancel() {} };
        },
        cleanup() {},
      },
      visible: { left: 0, top: 0, right: 800, bottom: 800 }, distance: 0, canvas: null, detail: null, glyphs: null, failed: null,
    };
    const painter = new Painter({ doc, density: () => 1, onDone: (_, error) => { if (error) errors.push(error); } });

    painter.update([target]);
    while (painter.busy) await painter.idle;
    // Zoomed page draws both coarse base canvas and sharp detail tile.
    expect(calls).toBe(2);
    const uncropped = target.canvas!.canvas;
    const uncroppedDetail = target.detail!.canvas;
    expect(target.canvas!.crop).toBeNull();
    expect(target.detail!.crop).toBeNull();

    // Change crop and fail the replacement base canvas render: must attempt canvas (not detail) and clear stale canvases.
    fail = true;
    target.crop = { left: 300, top: 400, right: 2700, bottom: 3600 };
    painter.update([target]);
    while (painter.busy) await painter.idle;
    expect(calls).toBe(3);
    expect(made[2]!.style.zIndex).toBe("0");
    expect(errors).toHaveLength(1);
    expect(target.canvas).toBeNull();
    expect(target.detail).toBeNull();
    expect(uncropped.width).toBe(0);
    expect(uncropped.height).toBe(0);
    expect(uncroppedDetail.width).toBe(0);
    expect(uncroppedDetail.height).toBe(0);
    expect(target.failed).toEqual({ width: 3000, crop: target.crop });
  });

  it("drops stale-crop canvas and detail immediately while replacement render is pending (F28)", async () => {
    const made: { width: number; height: number; style: { cssText: string; zIndex: string } }[] = [];
    const doc = {
      createElement() {
        let [w, h] = [0, 0];
        const canvas = {
          get width() { return w; }, set width(value) { w = value; },
          get height() { return h; }, set height(value) { h = value; },
          style: { cssText: "", zIndex: "" }, remove() {}, before() {}, addEventListener() {}, getContext: () => ({ drawImage() {}, fillText() {} }),
        };
        made.push(canvas);
        return canvas;
      },
    } as unknown as Document;
    const resolvers: (() => void)[] = [];
    let hold = false;
    const target: Target = {
      number: 1, element: { prepend() {} } as unknown as HTMLElement, width: 3000, height: 4000,
      proxy: {
        getViewport: ({ scale }: { scale: number }) => ({ width: 3000 * scale, height: 4000 * scale }),
        render: () => {
          if (!hold) return { promise: Promise.resolve(), cancel() {} };
          return { promise: new Promise<void>(resolve => { resolvers.push(resolve); }), cancel() {} };
        },
        cleanup() {},
      },
      visible: { left: 0, top: 0, right: 800, bottom: 800 }, distance: 0, canvas: null, detail: null, glyphs: null, failed: null,
    };
    const painter = new Painter({ doc, density: () => 1, onDone: () => {} });

    painter.update([target]);
    while (painter.busy) await painter.idle;
    const oldCanvas = target.canvas!.canvas;
    const oldDetail = target.detail!.canvas;
    expect(oldCanvas.width).toBeGreaterThan(0);
    expect(oldDetail.width).toBeGreaterThan(0);

    // Change crop while replacement render stays pending: stale canvases must be freed at once.
    hold = true;
    const nextCrop = { left: 300, top: 400, right: 2700, bottom: 3600 };
    target.crop = nextCrop;
    painter.update([target]);
    expect(target.canvas).toBeNull();
    expect(target.detail).toBeNull();
    expect(oldCanvas.width).toBe(0);
    expect(oldCanvas.height).toBe(0);
    expect(oldDetail.width).toBe(0);
    expect(oldDetail.height).toBe(0);

    // Change crop again before the in-flight render resolves: its canvas must be zeroed and discarded.
    const newerCrop = { left: 600, top: 800, right: 2400, bottom: 3200 };
    target.crop = newerCrop;
    const staleResolver = resolvers.shift()!;
    staleResolver();
    await painter.idle;
    expect(target.canvas).toBeNull();
    expect(made[2]!.width).toBe(0);
    expect(made[2]!.height).toBe(0);

    // Release subsequent renders until idle: final attached canvas matches newerCrop.
    hold = false;
    painter.update([target]);
    while (resolvers.length) resolvers.shift()!();
    while (painter.busy) await painter.idle;
    expect(target.canvas).not.toBeNull();
    expect(target.canvas!.crop).toEqual(newerCrop);
  });

  it("bounds crop probe canvas pixel area across extreme aspect ratios (F23)", () => {
    for (const [w, h] of [[100, 40_000], [36, 14_400], [40_000, 100], [1, 100_000], [600, 800]] as const) {
      const size = probeCanvasSize(w, h);
      expect(size.width).toBeGreaterThanOrEqual(1);
      expect(size.height).toBeGreaterThanOrEqual(1);
      expect(size.width * size.height).toBeLessThanOrEqual(CROP_PROBE_PIXELS);
    }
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
