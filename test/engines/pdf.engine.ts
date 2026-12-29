// The PDF view's own behaviour, in both engines. What holds for both views is in contract.engine.ts.
import { appendFileSync, mkdirSync } from "node:fs";
import { beforeEach, describe, expect, it } from "vitest";
import type { Highlight } from "../../src/contract.ts";
import { LARGE_PDF, PDF, REAL_PDF, REPEATED, UNIQUE } from "../fixtures/books.ts";
import { random } from "../fixtures/text.ts";
import { makePdf, scan, text } from "../pdf-files.ts";
import { ENGINES, openBook, openPage, type Harness } from "./harness.ts";

const PHONE = { viewport: { width: 390, height: 750 }, deviceScaleFactor: 3 };
const squeeze = (words: string) => words.replace(/\s+/g, "");
const report = (line: string) => {
  mkdirSync("test-results", { recursive: true });
  appendFileSync("test-results/pdf-numbers.txt", line + "\n");
};

let book: Harness;
const clean = () => {
  expect(book.errors).toEqual([]);
  expect(book.requests).toEqual([]);
};

const highlight = (id: string, change: Partial<Highlight>): Highlight => ({
  id, quote: "", comment: "", color: "yellow", at: null, pos: null, before: "", after: "", chapter: null,
  created: "2026-01-01T00:00:00Z", ...change,
});

/** Goes to a page and waits until it is drawn and has its text. */
async function show(page: number, char = 0) {
  await book.page.evaluate(([page, char]) =>
    window.harness.view!.goTo({ start: `page=${page}&char=${char}`, end: "" }), [page, char] as const);
  await book.page.waitForFunction(page =>
    document.querySelector(`[data-page="${page}"] canvas`) && document.querySelector(`[data-page="${page}"] .ver-pdf-text`), page);
}

async function openBytes(engine: (typeof ENGINES)[number], bytes: Uint8Array, options?: Parameters<typeof openPage>[1]) {
  book = await openPage(engine, options);
  return book.page.evaluate(async data => {
    const bytes = Uint8Array.from(atob(data), c => c.charCodeAt(0));
    return window.harness.create("pdf").open(bytes.buffer, window.harness.appearance).then(() => "", error => String(error.message));
  }, Buffer.from(bytes).toString("base64"));
}

/** The pages' texts as the design counts them, read without the view. A string, as a bundler would change the import. */
const pageTexts = (file: string) => book.page.evaluate<string[]>(`(async () => {
  const pdfjs = await import("/lib/pdfjs/build/pdf.mjs");
  const pdf = await pdfjs.getDocument({ data: await window.harness.read("${file}") }).promise;
  const texts = [];
  for (let page = 1; page <= pdf.numPages; page++) {
    const { items } = await (await pdf.getPage(page)).getTextContent();
    texts.push(items.map(item => item.str + (item.hasEOL ? "\\n" : "")).join(""));
  }
  return texts;
})()`);

/** Selects a text that may run in any direction, from the outer edge of its first character to that of its last. */
async function selectTurned(quote: string, direction: "right" | "down" | "left", backwards = false) {
  await book.locate(quote);
  const boxes = await book.textRects(quote);
  const [left, top] = [Math.min(...boxes.map(b => b.left)), Math.min(...boxes.map(b => b.top))];
  const [right, bottom] = [Math.max(...boxes.map(b => b.right)), Math.max(...boxes.map(b => b.bottom))];
  const [x, y] = [(left + right) / 2, (top + bottom) / 2];
  const ends = { right: [{ x: left, y }, { x: right, y }], down: [{ x, y: top }, { x, y: bottom }], left: [{ x: right, y }, { x: left, y }] }[direction];
  await book.page.evaluate(() => window.harness.view!.clearSelection());
  await book.drag(ends[backwards ? 1 : 0]!, ends[backwards ? 0 : 1]!);
}

/** Where a character is on screen. Null if its page isn't loaded, or it is a line break. */
const charBox = (page: number, char: number) => book.page.evaluate(([page, char]) => {
  const walker = document.createTreeWalker(document.querySelector(`[data-page="${page}"] .ver-pdf-text`)!, NodeFilter.SHOW_TEXT);
  // Counts what isn't whitespace, as line breaks aren't in the document.
  let left = char;
  while (walker.nextNode()) {
    const node = walker.currentNode as Text;
    for (let i = 0; i < node.length; i++) {
      if (!node.data[i]!.trim() || left--) continue;
      const range = document.createRange();
      range.setStart(node, i);
      range.setEnd(node, i + 1);
      const { left: x, top, right, bottom } = range.getBoundingClientRect();
      return { left: x, top, right, bottom, text: node.data[i]! };
    }
  }
  return null;
}, [page, char] as const);

const memory = () => book.page.evaluate(() => {
  const canvases = [...document.querySelectorAll("canvas")];
  return {
    pixels: canvases.reduce((sum, { width, height }) => sum + width * height, 0),
    largest: Math.max(0, ...canvases.map(({ width, height }) => width * height)),
    canvases: canvases.length, pages: document.querySelectorAll(".ver-pdf-slot").length,
    elements: document.querySelectorAll("#book *").length,
  };
});

describe.each(ENGINES)("%s", engine => {
  describe("the text lies on the print", () => {
    /** How far words are from their ink on both sides, in font sizes. */
    const ink = (page: number) => book.page.evaluate(page => {
      const slot = document.querySelector(`[data-page="${page}"]`)!;
      const canvas = slot.querySelector("canvas")!;
      const box = canvas.getBoundingClientRect();
      const density = canvas.width / box.width;
      const { data } = canvas.getContext("2d")!.getImageData(0, 0, canvas.width, canvas.height);
      /** Whether a column, or for text that runs down a row, has ink between two heights. */
      const dark = (along: number, from: number, to: number, down: boolean) => {
        for (let k = Math.round(from); k < to; k++) {
          const [x, y] = down ? [k, along] : [along, k];
          if (x >= 0 && y >= 0 && x < canvas.width && y < canvas.height && data[(y * canvas.width + x) * 4]! < 150) return true;
        }
        return false;
      };
      const words: { word: string; start: number; end: number }[] = [];
      for (const line of slot.querySelectorAll<HTMLElement>(".ver-pdf-line")) {
        const down = !!line.style.transform;
        const chars: { text: string; start: number; end: number; low: number; high: number }[] = [];
        const walker = document.createTreeWalker(line, NodeFilter.SHOW_TEXT);
        while (walker.nextNode()) {
          const node = walker.currentNode as Text;
          for (let i = 0; i < node.length; i++) {
            const range = document.createRange();
            range.setStart(node, i);
            range.setEnd(node, i + 1);
            const { left, top, right, bottom } = range.getBoundingClientRect();
            chars.push(down
              ? { text: node.data[i]!, start: top - box.top, end: bottom - box.top, low: left - box.left, high: right - box.left }
              : { text: node.data[i]!, start: left - box.left, end: right - box.left, low: top - box.top, high: bottom - box.top });
          }
        }
        const plain = chars.map(({ text }) => text).join("");
        for (const { index, 0: word } of plain.matchAll(/(?<=^|\s)[a-z]{2,}(?=\s|$)/gi)) {
          const [first, last] = [chars[index]!, chars[index + word.length - 1]!];
          const size = (first.high - first.low) / 1.15;
          const [low, high] = [first.low * density + 1, first.high * density - 1];
          const near = 0.24 * size * density;
          let start = Math.round(first.start * density - near / 2);
          while (start < first.end * density + near && !dark(start, low, high, down)) start++;
          let end = Math.round(last.end * density + near / 2);
          while (end > last.start * density - near && !dark(end, low, high, down)) end--;
          words.push({ word, start: (start / density - first.start) / size, end: (last.end - end / density) / size });
        }
      }
      return words;
    }, page);

    it.each([
      [PDF.file, [1, 2, 3, 4, 5, 6, 7, 8], 80],
      [REAL_PDF.file, [1, 2, 4, 7], 80],
    ] as const)("%s", async (file, pages, least) => {
      book = await openBook(engine, file, { deviceScaleFactor: 2 });
      for (const page of pages) {
        await show(page);
        // The register's last line on each page is there but isn't printed. Neither are colons a part of the word.
        const words = (await ink(page)).filter(({ word }) => !/^(VerDate|Jan|Jkt|PO|Frm|Fmt|Sfmt|khammond|on|PROD|with|RULES)$/.test(word));
        const off = words.filter(({ start, end }) => Math.max(Math.abs(start), Math.abs(end)) > 0.18);
        report(`${engine} ${file} page ${page}: ${words.length} words, furthest from its ink `
          + `${Math.max(...words.filter(word => !off.includes(word)).flatMap(({ start, end }) => [Math.abs(start), Math.abs(end)])).toFixed(3)} em, beyond 0.18 em: ${off.length} ${JSON.stringify(off.slice(0, 3))}`);
        expect(words.length).toBeGreaterThanOrEqual(page === 7 || page === 8 || page === 6 ? 40 : least);
        expect(off.length).toBeLessThanOrEqual(words.length * 0.01);
      }
      clean();
    });
  });

  it("puts pieces that are printed closely or apart where they are printed", async () => {
    const starts: number[] = [];
    let content = "";
    for (const [y, step] of [[700, 7.5], [650, 10]] as const) {
      for (let i = 0; i < 10; i++) {
        starts.push(72 + i * step);
        content += text("A", 72 + i * step, y, 12 + i % 2);
      }
    }
    expect(await openBytes(engine, makePdf([{ content }]))).toBe("");
    await show(1);
    const { left, scale, lines } = await book.page.evaluate(() => {
      const box = document.querySelector('[data-page="1"] .ver-pdf-page')!.getBoundingClientRect();
      return { left: box.left, scale: box.width / 612, lines: document.querySelectorAll(".ver-pdf-line").length };
    });
    expect(lines).toBe(2);
    for (const [i, start] of starts.entries()) {
      const box = (await charBox(1, i))!;
      expect(box.text).toBe("A");
      expect(Math.abs((box.left - left) / scale - start)).toBeLessThan(0.3);
    }
    // From the fourth letter to the ninth, by where they are printed.
    const y = await charBox(1, 3).then(box => (box!.top + box!.bottom) / 2);
    await book.drag({ x: left + (starts[3]! + 1) * scale, y }, { x: left + (starts[8]! + 6.5) * scale, y });
    expect(squeeze((await book.capture())!.quote)).toBe("AAAAAA");
    const { highlight: { id } } = await book.page.evaluate(() => window.harness.highlight());
    const [drawn] = (await book.highlights())[id]!;
    expect(Math.abs((drawn!.left - left) / scale - starts[3]!)).toBeLessThan(0.3);
    expect(Math.abs((drawn!.right - left) / scale - starts[8]! - 0.667 * 12)).toBeLessThan(0.5);
    clean();
  });

  describe("text that can't be read at first", () => {
    /** Reading the text of a page fails until `window.mended` is set. */
    const breakPage = (file: string, broken: number) => book.page.evaluate(`(async () => {
      const pdfjs = await import("/lib/pdfjs/build/pdf.mjs");
      const pdf = await pdfjs.getDocument({ data: await window.harness.read("${file}") }).promise;
      const page = Object.getPrototypeOf(await pdf.getPage(1));
      const read = page.getTextContent;
      page.getTextContent = function (...options) {
        if (this.pageNumber === ${broken} && !window.mended) return Promise.reject(new Error("broken"));
        return read.apply(this, options);
      };
      await window.harness.create("pdf").open(await window.harness.read("${file}"), window.harness.appearance);
    })()`);
    const mend = () => book.page.evaluate(() => { (window as any).mended = true; });

    it("is read later, and its highlights are placed when the shell asks again", async () => {
      book = await openPage(engine);
      await breakPage("large.pdf", 100);
      const quote = LARGE_PDF.line(100);
      const char = (await pageTexts("large.pdf").catch(() => null))?.[99]?.indexOf(quote);
      expect(char).toBeUndefined(); // it does fail
      const mark = highlight("late", { quote, pos: 99.1 / 320 });
      expect(await book.show([mark])).toEqual([{ id: "late", state: "unplaced" }]);
      await mend();
      await show(100);
      await book.page.waitForTimeout(300);
      expect((await book.highlights())["late"]).toBeUndefined(); // as the shell was told
      expect((await book.show([mark]))[0]).toMatchObject({ state: "moved" });
      await expect.poll(async () => (await book.highlights())["late"]?.length ?? 0).toBeGreaterThan(0);
      await book.select(quote);
      expect((await book.capture())!.quote).toBe(quote);
      clean();
    });

    it("never moves a highlight to the same words elsewhere", async () => {
      book = await openPage(engine);
      const texts = await pageTexts(PDF.file);
      const page = texts.findIndex(words => words.replace(/\s+/g, " ").includes(REPEATED)) + 1;
      const [first, second] = [texts[page - 1]!, texts.findIndex((words, i) => i >= page && words.trim())] as const;
      const word = /[a-z]{4,}/g;
      const shared = first.match(word)!.find(one => texts[second]!.includes(one))!;
      const start = first.indexOf(shared);
      const mark = highlight("here", {
        quote: shared, pos: (page - 1 + start / first.length) / texts.length,
        at: { start: `page=${page}&char=${start}`, end: `page=${page}&char=${start + shared.length}` },
      });
      await breakPage(PDF.file, page);
      expect(await book.show([mark, { ...mark, id: "lost", at: null }])).toEqual([{ id: "here", state: "unplaced" }, { id: "lost", state: "unplaced" }]);
      await mend();
      expect((await book.show([mark]))[0]!.state).toBe("exact");
      clean();
    });
  });

  describe("a page that can't be loaded", () => {
    /**
     * Opens a book whose page fails, in getPage or in getTextContent, so many times or until `mend`. The text of
     * the page `held` comes only once `release` was called.
     */
    const openBroken = async (specs: Parameters<typeof makePdf>[0], page: number, part: "page" | "text", times = Infinity, inShell: Highlight[] | null = null, held = 0) => {
      book = await openPage(engine);
      await book.page.evaluate(`(async () => {
        window.left = ${times};
        const pdfjs = await import("/lib/pdfjs/build/pdf.mjs");
        const data = Uint8Array.from(atob("${Buffer.from(makePdf(specs)).toString("base64")}"), c => c.charCodeAt(0));
        const pdf = await pdfjs.getDocument({ data: data.slice() }).promise;
        const patch = (object, name, numberOf) => {
          const proto = Object.getPrototypeOf(object);
          const real = proto[name];
          proto[name] = function (...all) {
            return numberOf(this, all) === ${page} && window.left-- > 0 ? Promise.reject(new Error("broken")) : real.apply(this, all);
          };
        };
        if ("${part}" === "page") patch(pdf, "getPage", (_, [number]) => number);
        else patch(await pdf.getPage(1), "getTextContent", page => page.pageNumber);
        if (${held}) {
          const proto = Object.getPrototypeOf(await pdf.getPage(1));
          const real = proto.getTextContent;
          const released = new Promise(resolve => { window.release = resolve; });
          proto.getTextContent = async function (...all) {
            if (this.pageNumber === ${held}) await released;
            return real.apply(this, all);
          };
        }
        const highlights = ${JSON.stringify(inShell)};
        if (highlights) window.reader = await window.harness.openReader(data.buffer, highlights, window.notices = []);
        else await window.harness.create("pdf").open(data.buffer, window.harness.appearance);
      })()`);
    };
    const mend = () => book.page.evaluate(() => { (window as any).left = 0; });
    const state = (page: number) => book.page.evaluate(page => {
      const slots = document.querySelectorAll(`[data-page="${page}"]`);
      const box = slots[0]?.querySelector(".ver-pdf-page")!.getBoundingClientRect();
      return { slots: slots.length, message: slots[0]?.querySelector(".ver-pdf-failed")?.textContent ?? "", ratio: box ? box.height / box.width : 0,
        text: !!slots[0]?.querySelector(".ver-pdf-text"), canvas: !!slots[0]?.querySelector("canvas") };
    }, page);
    const goTo = (page: number) => book.page.evaluate(page => window.harness.view!.goTo({ start: `page=${page}&char=0`, end: "" }), page);
    /** Selects words, and checks that they and their highlight are where they are printed: 72 points from the left. */
    const works = async (page: number, quote: string, down: number) => {
      await book.select(quote);
      expect((await book.capture())!.quote).toBe(quote);
      const { highlight: { id }, placements } = await book.page.evaluate(() => window.harness.highlight());
      expect(placements.at(-1)!.state).toBe("exact");
      const [drawn] = (await book.highlights())[id]!;
      const box = await book.page.evaluate(page => document.querySelector(`[data-page="${page}"] .ver-pdf-page`)!.getBoundingClientRect().toJSON(), page);
      const scale = box.width / 600;
      expect(Math.abs((drawn!.left - box.left) / scale - 72)).toBeLessThan(1);
      expect((drawn!.top - box.top) / scale).toBeLessThan(down);
      expect((drawn!.bottom - box.top) / scale).toBeGreaterThan(down);
    };

    it("is whole once its text is read, also while it is on screen", async () => {
      await openBroken([{ content: text("Only a few words.", 72, 700), size: [600, 800] }], 1, "text", 1);
      const quote = "Only a few words.";
      const at = { start: "page=1&char=0", end: `page=1&char=${quote.length}` };
      expect(await book.show([highlight("one", { quote, at, pos: 0 })])).toEqual([{ id: "one", state: "exact" }]);
      await expect.poll(async () => (await book.highlights())["one"]?.length ?? 0).toBe(1);
      expect(await state(1)).toMatchObject({ slots: 1, message: "", text: true, canvas: true });
      await works(1, quote, 98);
      clean();
    });

    it.each(["page", "text"] as const)("shows a message, and gets its true size, text and highlights later (%s)", async part => {
      const size: [number, number] = [600, 800];
      await openBroken([
        { content: text("The first page.", 72, 700), size }, { content: text("A low and wide page.", 72, 100), size: [600, 200] },
        ...[3, 4, 5, 6].map(page => ({ content: text(`Page number ${page}.`, 72, 700), size })),
      ], 2, part);
      const mark = highlight("low", { quote: "A low and wide page.", pos: 1 / 6, at: { start: "page=2&char=0", end: "page=2&char=20" } });
      expect(await book.show([mark])).toEqual([{ id: "low", state: "unplaced" }]);
      await goTo(2);
      await expect.poll(() => state(2)).toMatchObject({ slots: 1, message: "This page couldn't be loaded.", text: false, canvas: false });
      expect((await state(2)).ratio).toBeCloseTo(800 / 600, 2); // like the first, as nothing is known of it

      // The page above gets its true size, and what is being read stays where it is.
      await show(3);
      expect((await state(2)).slots).toBe(1);
      const top = () => book.page.evaluate(() => document.querySelector('[data-page="3"]')!.getBoundingClientRect().top);
      const before = await top();
      await mend();
      expect(await book.show([mark])).toEqual([{ id: "low", state: "exact" }]);
      await expect.poll(() => state(2)).toMatchObject({ slots: 1, message: "", text: true, canvas: true });
      expect((await state(2)).ratio).toBeCloseTo(200 / 600, 2);
      expect(Math.abs(await top() - before)).toBeLessThan(2);
      expect((await book.highlights())["low"]).toHaveLength(1);
      await works(2, "A low and wide page.", 98);
      clean();
    });

    it.each(["page", "text"] as const)("can be the first one, and the rest of the book is there (%s)", async part => {
      await openBroken([
        { content: text("A low and wide page.", 72, 100), size: [600, 200] },
        ...[2, 3, 4].map(page => ({ content: text(`Page number ${page}.`, 72, 700), size: [600, 800] as [number, number] })),
      ], 1, part);
      await expect.poll(() => state(1)).toMatchObject({ slots: 1, message: "This page couldn't be loaded.", text: false, canvas: false });
      const marks = [
        highlight("first", { quote: "A low and wide page.", pos: 0, at: { start: "page=1&char=0", end: "page=1&char=20" } }),
        highlight("third", { quote: "Page number 3.", pos: 0.5, at: { start: "page=3&char=0", end: "page=3&char=14" } }),
      ];
      expect((await book.show(marks)).map(({ state }) => state)).toEqual(["unplaced", "exact"]);
      expect((await state(1)).ratio).toBeCloseTo(800 / 600, 2); // like the first that was loaded
      await show(3);
      expect((await state(3)).ratio).toBeCloseTo(800 / 600, 2);
      await works(3, "Page number 3.", 98);
      await mend();
      await show(1);
      expect((await state(1)).ratio).toBeCloseTo(200 / 600, 2);
      await works(1, "A low and wide page.", 98);
      clean();
    });

    it("opens as usual if the first one fails only once", async () => {
      await openBroken([{ content: text("A low and wide page.", 72, 100), size: [600, 200] }, { content: text("Another.", 72, 700), size: [600, 800] }], 1, "page", 1);
      await expect.poll(() => state(1)).toMatchObject({ slots: 1, message: "", text: true, canvas: true });
      expect((await state(1)).ratio).toBeCloseTo(200 / 600, 2);
      await works(1, "A low and wide page.", 98);
      clean();
    });

    it("is loaded again when the reader comes back to it", async () => {
      const size: [number, number] = [600, 800];
      await openBroken([
        { content: text("The first page.", 72, 700), size }, { content: text("A low and wide page.", 72, 100), size: [600, 200] },
        ...[3, 4, 5, 6, 7].map(page => ({ content: text(`Page number ${page}.`, 72, 700), size })),
      ], 2, "page");
      await goTo(2);
      await expect.poll(async () => (await state(2)).message).not.toBe("");
      await show(7);
      await expect.poll(async () => (await state(2)).slots).toBe(0);
      await mend();
      await show(2);
      expect((await state(2)).ratio).toBeCloseTo(200 / 600, 2);
      await works(2, "A low and wide page.", 98);
      clean();
    });

    it("lets a link go to its highlight once it can be loaded", async () => {
      const quote = "A low and wide page.";
      const pages = [1, 2, 3, 4, 5].map(page => ({ content: text(`Page number ${page}.`, 72, 700), size: [600, 800] as [number, number] }));
      pages[1] = { content: text(quote, 72, 100), size: [600, 200] };
      await openBroken(pages, 2, "text", Infinity,
        [highlight("low", { quote, pos: 0.2, at: { start: "page=2&char=0", end: `page=2&char=${quote.length}` } })]);
      const message = () => book.page.evaluate(() => document.querySelector(".ver-message")!.textContent);
      const follow = () => book.page.evaluate(() => (window as any).reader.goToHighlight("low"));
      const notices = () => book.page.evaluate(() => (window as any).notices as string[]);
      expect(await message()).toBe("1 highlight couldn't be placed in the book.");
      await follow();
      expect(await notices()).toEqual(["This highlight couldn't be placed in the book."]);
      await mend();
      // The view loads the page when the reader comes back to it. The highlight stays as the shell was told.
      const scroll = (to: number) => book.page.evaluate(to => { const s = document.querySelector(".ver-pdf")!; s.scrollTop = to * s.scrollHeight; }, to);
      await scroll(1);
      await expect.poll(async () => (await state(2)).slots).toBe(0);
      await scroll(0);
      await expect.poll(() => state(2)).toMatchObject({ message: "", text: true });
      await book.page.waitForTimeout(300);
      expect((await book.highlights())["low"]).toBeUndefined();
      expect(await message()).toBe("1 highlight couldn't be placed in the book.");
      await scroll(1);
      await follow();
      expect(await notices()).toHaveLength(1);
      expect(await message()).toBe("");
      await expect.poll(async () => {
        const [box] = (await book.highlights())["low"] ?? [];
        return !!box && box.top > 0 && box.bottom < 800;
      }).toBe(true);
      clean();
    });

    it("never moves a highlight that was placed without it, until the shell asks again", async () => {
      const pages = ["other quote", "right quote", "Page 3.", "Page 4.", "Page 5."].map(words => ({ content: text(words, 72, 700), size: [600, 800] as [number, number] }));
      await openBroken(pages, 2, "text", Infinity, [highlight("one", { quote: "quote", before: "right" })]);
      const follow = () => book.page.evaluate(() => (window as any).reader.goToHighlight("one"));
      /** The pages on which the highlight is drawn. */
      const drawnOn = () => book.page.evaluate(() => [...document.querySelectorAll<HTMLElement>(".ver-pdf-slot")]
        .filter(slot => slot.querySelector('[data-highlight="one"]')).map(slot => Number(slot.dataset.page)));
      /** Whether the link has brought the drawn highlight to the middle of the screen. */
      const agrees = async (page: number) => {
        await follow();
        await expect.poll(drawnOn).toEqual([page]);
        const off = () => book.page.evaluate(() => {
          const box = document.querySelector('[data-highlight="one"]')!.getBoundingClientRect();
          const book = document.querySelector(".ver-pdf")!.getBoundingClientRect();
          const scroller = document.querySelector(".ver-pdf")!;
          return scroller.scrollTop ? Math.abs((box.top + box.bottom - book.top - book.bottom) / 2) : box.top > book.top && box.bottom < book.bottom ? 0 : 1000;
        });
        await expect.poll(off).toBeLessThan(40);
      };
      await agrees(1);
      await mend();
      const scroll = (to: number) => book.page.evaluate(to => { const s = document.querySelector(".ver-pdf")!; s.scrollTop = to * s.scrollHeight; }, to);
      await scroll(1);
      await expect.poll(async () => (await state(2)).slots).toBe(0);
      await scroll(0);
      await expect.poll(() => state(2)).toMatchObject({ message: "", text: true });
      await book.page.waitForTimeout(300);
      expect(await drawnOn()).toEqual([1]);
      await agrees(1);
      // Asked again, both move together.
      await book.page.evaluate(() => (window as any).reader.reload());
      await agrees(2);
      clean();
    });

    it("shows what was placed on it again when it comes back after failing", async () => {
      const pages = [1, 2, 3, 4, 5].map(page => ({ content: text(`Page number ${page}.`, 72, 700), size: [600, 800] as [number, number] }));
      await openBroken(pages, 2, "text", 0);
      expect((await book.show([highlight("two", { quote: "Page number 2.", pos: 0.2, at: { start: "page=2&char=0", end: "page=2&char=14" } })]))[0]!.state).toBe("exact");
      await show(5);
      await expect.poll(async () => (await state(2)).slots).toBe(0);
      await book.page.evaluate(() => { (window as any).left = Infinity; });
      await goTo(2);
      await expect.poll(async () => (await state(2)).message).not.toBe("");
      await mend();
      await show(5);
      await expect.poll(async () => (await state(2)).slots).toBe(0);
      await show(2);
      await expect.poll(async () => (await book.highlights())["two"]?.length ?? 0).toBe(1);
      clean();
    });

    it("still places a highlight over two pages if the first fails while the second is read", async () => {
      const pages = ["starts here", "ends there", "Page 3.", "Page 4.", "Page 5.", "Page 6."].map(words => ({ content: text(words, 72, 700), size: [600, 800] as [number, number] }));
      await openBroken(pages, 1, "text", 0, null, 2);
      const marks = [
        highlight("both", { quote: "here ends", pos: 0, at: { start: "page=1&char=7", end: "page=2&char=4" } }),
        highlight("other", { quote: "Page 5.", pos: 0.7, at: { start: "page=5&char=0", end: "page=5&char=7" } }),
      ];
      await book.page.evaluate(marks => { (window as any).placing = window.harness.view!.setHighlights(marks).catch(error => String(error)); }, marks);
      await show(6);
      await expect.poll(async () => (await state(1)).slots).toBe(0);
      await book.page.evaluate(() => { (window as any).left = Infinity; });
      await goTo(1);
      await expect.poll(async () => (await state(1)).message).not.toBe("");
      await book.page.evaluate(() => (window as any).release());
      expect(await book.page.evaluate(() => (window as any).placing)).toEqual([{ id: "both", state: "exact" }, { id: "other", state: "exact" }]);
      await mend();
      await show(6);
      await expect.poll(async () => (await state(1)).slots).toBe(0);
      await show(1);
      await expect.poll(async () => (await book.highlights())["both"]?.length ?? 0).toBe(2);
      clean();
    });

    it("never leads a link to another place of its page, and reads the page once", async () => {
      const pages = [1, 2, 3, 4, 5, 6, 7].map(page => ({ content: text(`Page number ${page}.`, 72, 700), size: [600, 800] as [number, number] }));
      pages[3]!.content += text("far down", 72, 60);
      await openBroken(pages, 4, "text", 0);
      const at = { start: "page=4&char=15", end: "page=4&char=23" };
      const marks = [highlight("far", { quote: "far down", pos: 0.5, at })];
      expect((await book.show(marks))[0]!.state).toBe("exact");
      await book.page.evaluate(() => window.harness.resize(4));
      const set = (left: number) => book.page.evaluate(left => { (window as any).left = left; }, left);
      const follow = () => book.page.evaluate(at => window.harness.view!.goTo(at), at);
      const inView = (selector: string) => book.page.evaluate(selector => {
        const view = document.querySelector(".ver-pdf")!.getBoundingClientRect();
        const box = document.querySelector(selector)?.getBoundingClientRect();
        return !!box && box.top >= view.top && box.bottom <= view.bottom;
      }, selector);
      const away = async () => {
        await show(7);
        await expect.poll(async () => (await state(4)).slots).toBe(0);
      };
      await away();
      await set(0);
      await follow();
      await expect.poll(() => inView('[data-highlight="far"]')).toBe(true);
      expect(await book.page.evaluate(() => (window as any).left)).toBe(-1); // each reading counts down from 0

      // It fails once. The message is there to see, not the wrong part of the page.
      await away();
      await set(1);
      await follow();
      await expect.poll(() => inView('[data-page="4"] .ver-pdf-failed')).toBe(true);
      // Read later while it is still on screen, it shows what the link leads to.
      await book.show(marks);
      await expect.poll(() => inView('[data-highlight="far"]')).toBe(true);

      // But a reader who has scrolled on since is left alone.
      await away();
      await set(1);
      await follow();
      await expect.poll(() => inView('[data-page="4"] .ver-pdf-failed')).toBe(true);
      const top = () => book.page.evaluate(() => document.querySelector(".ver-pdf")!.scrollTop);
      await book.page.evaluate(() => { document.querySelector(".ver-pdf")!.scrollTop -= 100; });
      const before = await top();
      await book.show(marks);
      await expect.poll(() => state(4)).toMatchObject({ message: "", text: true });
      expect(Math.abs(await top() - before)).toBeLessThan(2);
      clean();
    });

    it("reads the first page only once to show it", async () => {
      await openBroken([{ content: text("Only a few words.", 72, 700) }], 1, "text", 0);
      await expect.poll(() => state(1)).toMatchObject({ slots: 1, text: true, canvas: true });
      // Each call counts down from 0.
      expect(await book.page.evaluate(() => (window as any).left)).toBe(-1);
      clean();
    });

    it("separates the text before it from the text after it", async () => {
      await openBroken([{ content: text("hello", 72, 700) }, { content: text("missing", 72, 700) }, { content: text("world", 72, 700) }], 2, "text");
      const marks = [
        highlight("across", { quote: "hello world" }), highlight("hinted", { quote: "hello world", pos: 0 }),
        highlight("into", { quote: "hello missing", pos: 0 }), highlight("after", { quote: "world", pos: 2 / 3 }),
      ];
      const states = async () => (await book.show(marks)).map(({ state }) => state);
      expect(await states()).toEqual(["unplaced", "unplaced", "unplaced", "moved"]);
      await mend();
      expect(await states()).toEqual(["unplaced", "unplaced", "moved", "moved"]);
      clean();
    });
  });

  describe("selecting", () => {
    const pointAt = async (page: number, texts: string[], from: number) => (await charBox(page, squeeze(texts[page - 1]!.slice(0, from)).length))!;

    it("gives exactly the characters between two places, forwards and backwards", async () => {
      book = await openBook(engine, REAL_PDF.file, { viewport: { width: 1400, height: 900 } });
      const texts = await pageTexts(REAL_PDF.file);
      const next = random(7);
      const words = texts[1]!;
      await show(2, 2500);
      for (let i = 0; i < 40; i++) {
        // Ends that are on screen, up to ten lines apart, any letter of a word.
        const pick = async () => {
          for (;;) {
            const char = Math.floor(next() * words.length);
            if (!words[char]!.trim()) continue;
            const box = await pointAt(2, texts, char);
            expect(box.text).toBe(words[char]);
            if (box.top > 0 && box.bottom < 830) return { char, box };
          }
        };
        const [a, b] = [await pick(), await pick()].sort((a, b) => a.char - b.char) as [Awaited<ReturnType<typeof pick>>, Awaited<ReturnType<typeof pick>>];
        if (b.char - a.char < 2) continue;
        // WebKit takes whole pixels only.
        const [from, to] = [
          { x: Math.ceil(a.box.left), y: Math.round((a.box.top + a.box.bottom) / 2) },
          { x: Math.floor(b.box.right), y: Math.round((b.box.top + b.box.bottom) / 2) },
        ];
        await book.page.evaluate(() => window.harness.view!.clearSelection());
        await book.drag(...(i % 2 ? [to, from] : [from, to]) as [typeof from, typeof to]);
        const capture = (await book.capture())!;
        expect(capture.at).toEqual({ start: `page=2&char=${a.char}`, end: `page=2&char=${b.char + 1}` });
        expect(squeeze(capture.quote)).toBe(squeeze(words.slice(a.char, b.char + 1)));
      }
      clean();
    });

    it.each([
      [PDF.rotated.text, "right"], [PDF.sideways.text, "down"], [PDF.ligatures.text, "right"], ["These words were each placed on their own.", "right"],
    ] as const)("%s", async (quote, direction) => {
      book = await openBook(engine, PDF.file);
      for (const backwards of [false, true]) {
        await selectTurned(quote, direction, backwards);
        expect((await book.capture())!.quote).toBe(quote);
      }
      clean();
    });

    it("crosses columns and pages", async () => {
      book = await openBook(engine, PDF.file, { viewport: { width: 800, height: 1700 } });
      const { leftEnd, rightStart } = PDF.columns;
      await book.locate(leftEnd);
      const measure = async (quote: string, edge: "start" | "end") => {
        const boxes = await book.textRects(quote);
        const box = edge === "start" ? boxes[0]! : boxes.at(-1)!;
        return { x: edge === "start" ? box.left + 1 : box.right - 1, y: (box.top + box.bottom) / 2 };
      };
      const across = [await measure(leftEnd, "start"), await measure(rightStart, "end")] as const;
      for (const [from, to] of [across, [across[1], across[0]] as const]) {
        await book.page.evaluate(() => window.harness.view!.clearSelection());
        await book.drag(from, to);
        expect((await book.capture())!.quote).toBe(`${leftEnd} ${rightStart}`);
      }

      const { from, to } = PDF.acrossPages;
      await book.locate(to);
      await expect.poll(async () => (await book.textRects(from)).length).toBeGreaterThan(0); // the page before comes on its own
      const pages = [await measure(from, "start"), await measure(to, "end")] as const;
      for (const [a, b] of [pages, [pages[1], pages[0]] as const]) {
        await book.page.evaluate(() => window.harness.view!.clearSelection());
        await book.drag(a, b);
        const capture = (await book.capture())!;
        expect(capture.quote).toBe(`${from} Page 1 ${to}`);
        expect(capture.at.start).toMatch(/^page=1&/);
        expect(capture.at.end).toMatch(/^page=2&/);
      }
      const made = await book.page.evaluate(() => window.harness.highlight());
      expect(made.placements[0]!.state).toBe("exact");
      const drawn = await book.highlights();
      expect(drawn[made.highlight.id]).toHaveLength(3); // the end of one page, its number, and the start of the next
      clean();
    });

    it("never jumps, wherever the pointer goes", async () => {
      book = await openBook(engine, PDF.file, { viewport: { width: 800, height: 1500 } });
      const { start } = await book.locate(PDF.gap.above);
      const [above] = await book.textRects(PDF.gap.above);
      const [below] = await book.textRects(PDF.gap.below);
      const { mouse } = book.page;
      await mouse.move(start.x, start.y);
      await mouse.down();
      // Down through the empty space, to and fro, in the margins too.
      const lengths: number[] = [];
      for (let y = above!.bottom + 2; y < below!.top; y += 7) {
        for (const x of [above!.left + 40, above!.right + 60, 2, 795, above!.left + 90]) {
          await mouse.move(x, y);
          const selected = squeeze(await book.selectedText());
          expect(squeeze(PDF.gap.above + PDF.gap.below)).toContain(selected);
          lengths.push(selected.length);
        }
      }
      expect(Math.max(...lengths)).toBeLessThanOrEqual(squeeze(PDF.gap.above + PDF.gap.below).length);
      // Beside a line, its end is the nearest.
      await mouse.move(780, (above!.top + above!.bottom) / 2);
      expect((await book.selectedText()).trim()).toBe(PDF.gap.above);
      await mouse.up();

      // Past the end of the page, into the space between pages: the last words of one or the first of the next.
      await book.locate("Page 1");
      const [last] = await book.textRects(PDF.acrossPages.from);
      await mouse.move(last!.left + 1, (last!.top + last!.bottom) / 2);
      await mouse.down();
      const bottom = await book.page.evaluate(() => document.querySelector('[data-page="1"]')!.getBoundingClientRect().bottom);
      for (let y = last!.bottom; y < bottom + 40; y += 3) {
        await mouse.move(500, y);
        expect(squeeze(`${PDF.acrossPages.from}Page1${PDF.acrossPages.to}`)).toContain(squeeze(await book.selectedText()));
      }
      await mouse.up();
      clean();
    });

    it("changes nothing in the document while selecting", async () => {
      book = await openBook(engine, PDF.file);
      const { start, end } = await book.locate(UNIQUE);
      await book.page.waitForTimeout(500);
      await book.page.evaluate(() => {
        (window as any).changes = 0;
        new MutationObserver(all => { (window as any).changes += all.length; }).observe(document.querySelector("#book")!, { subtree: true, childList: true, attributes: true });
      });
      await book.drag(start, end);
      expect(await book.page.evaluate(() => (window as any).changes)).toBe(0);
    });

    it("keeps the pages of a selection while it exists, and keeps the selection when the size changes", async () => {
      book = await openBook(engine, "large.pdf");
      const line = LARGE_PDF.line(3);
      await book.select(line);
      await book.page.evaluate(() => window.harness.resize(2));
      expect((await book.capture())!.quote).toBe(line);
      await show(200);
      expect((await book.capture())!.quote).toBe(line);
      expect(await book.page.evaluate(() => !!document.querySelector('[data-page="3"] .ver-pdf-text') && !document.querySelector('[data-page="3"] canvas'))).toBe(true);
      await book.page.evaluate(() => window.harness.view!.clearSelection());
      await expect.poll(() => book.page.evaluate(() => !!document.querySelector('[data-page="3"]'))).toBe(false);
      clean();
    });
  });

  it("finds random places again, at any zoom and with the page loaded or not", async () => {
    book = await openBook(engine, REAL_PDF.file);
    const texts = await pageTexts(REAL_PDF.file);
    const next = random(11);
    const made = Array.from({ length: 60 }, (_, i) => {
      const page = 1 + Math.floor(next() * texts.length);
      const all = texts[page - 1]!;
      let start = Math.floor(next() * (all.length - 400));
      while (!all[start]!.trim()) start++;
      let end = start + 20 + Math.floor(next() * 300);
      while (!all[end - 1]!.trim()) end++;
      return highlight("r" + i, {
        pos: (page - 1 + start / all.length) / texts.length,
        quote: all.slice(start, end).replace(/\s+/g, " "), at: { start: `page=${page}&char=${start}`, end: `page=${page}&char=${end}` },
        before: all.slice(Math.max(0, start - 40), start).replace(/\s+/g, " ").trim(), after: all.slice(end, end + 40).replace(/\s+/g, " ").trim(),
      });
    });
    for (const scale of [1, 2.5]) {
      await book.page.evaluate(scale => window.harness.resize(scale), scale);
      expect((await book.show(made)).filter(({ state }) => state !== "exact")).toEqual([]);
    }
    const lost = await book.show(made.map(one => ({ ...one, at: null })));
    lost.forEach((placement, i) => expect(placement).toMatchObject({ state: "moved", at: made[i]!.at }));
    clean();
  });

  it("keeps highlights on the text at every size and width, also after the page was freed", async () => {
    book = await openBook(engine, PDF.file);
    const made: string[] = [];
    const quotes = [PDF.acrossPages.from, PDF.rotated.text, PDF.sideways.text, PDF.ligatures.text];
    for (const quote of quotes) {
      await selectTurned(quote, quote === PDF.sideways.text ? "down" : "right");
      made.push(await book.page.evaluate(async () => (await window.harness.highlight()).highlight.id));
    }
    let furthest = 0;
    const compare = async () => {
      for (const [i, quote] of quotes.entries()) {
        await show([1, 4, 5, 6][i]!);
        await book.locate(quote);
        const text = await book.textRects(quote);
        const drawn = (await book.highlights())[made[i]!]!;
        const edges = (boxes: typeof text) => [Math.min(...boxes.map(b => b.left)), Math.min(...boxes.map(b => b.top)),
          Math.max(...boxes.map(b => b.right)), Math.max(...boxes.map(b => b.bottom))];
        const [a, b] = [edges(text), edges(drawn)];
        const off = Math.max(...a.map((edge, k) => Math.abs(edge - b[k]!)));
        furthest = Math.max(furthest, off);
        expect(off).toBeLessThan(1);
        // One even colour: no two rectangles on top of each other.
        for (const [k, one] of drawn.entries()) for (const other of drawn.slice(k + 1)) {
          expect(Math.min(one.right, other.right) - Math.max(one.left, other.left) > 0.1
            && Math.min(one.bottom, other.bottom) - Math.max(one.top, other.top) > 0.1).toBe(false);
        }
      }
    };
    for (const scale of [1, 0.5, 1.75, 4]) {
      await book.page.evaluate(scale => window.harness.resize(scale), scale);
      await compare();
    }
    await book.page.evaluate(() => window.harness.resize(1));
    for (const width of [390, 1200]) {
      await book.page.setViewportSize({ width, height: 800 });
      await compare();
    }
    report(`${engine} highlights: at most ${furthest.toFixed(2)} CSS pixels from their text`);
    clean();
  });

  it("colours each line of several columns from its first to its last letter", async () => {
    book = await openBook(engine, REAL_PDF.file);
    await show(2, 1500);
    await book.show([highlight("long", { at: { start: "page=2&char=0", end: "page=2&char=4000" }, quote: (await pageTexts(REAL_PDF.file))[1]!.slice(0, 4000) })]);
    const lines = await book.page.evaluate(() => [...document.querySelectorAll('[data-page="2"] .ver-pdf-line')].map(line => {
      const boxes = [...line.querySelectorAll("span")].filter(span => span.textContent!.trim()).map(span => span.getBoundingClientRect());
      return { left: Math.min(...boxes.map(b => b.left)), right: Math.max(...boxes.map(b => b.right)), middle: (boxes[0]!.top + boxes[0]!.bottom) / 2 };
    }));
    const drawn = (await book.highlights())["long"]!;
    expect(drawn.length).toBeGreaterThan(80);
    const strays = drawn.slice(0, -1).filter(({ left, right, top, bottom }) => !lines.some(line =>
      line.middle > top && line.middle < bottom && Math.abs(line.left - left) < 1 && Math.abs(line.right - right) < 1));
    expect(strays.length).toBeLessThanOrEqual(1); // the last line, which ends in the middle
    clean();
  });

  it("keeps the reading place when the size or the width changes, and is sharp", async () => {
    book = await openBook(engine, PDF.file, { deviceScaleFactor: 2 });
    const place = () => book.page.evaluate(quote => window.testing.textRects(quote)[0]!, UNIQUE);
    await book.page.evaluate(() => window.harness.resize(1));
    await book.locate(UNIQUE);
    const before = await place();
    await book.page.evaluate(() => window.harness.resize(3));
    const after = await place();
    // Enlarged from the middle of the screen.
    expect(Math.abs(after.top - 418 - 3 * (before.top - 418))).toBeLessThan(20);
    expect(after.bottom - after.top).toBeCloseTo(3 * (before.bottom - before.top), 0);
    expect(await book.page.evaluate(() => { const s = document.querySelector(".ver-pdf")!; return s.scrollWidth > s.clientWidth * 2; })).toBe(true);
    const sharp = () => book.page.evaluate(() => {
      const middle = [...document.querySelectorAll("canvas")].filter(canvas => {
        const box = canvas.getBoundingClientRect();
        return box.left <= 100 && box.right >= 700 && box.top <= 100 && box.bottom >= 700;
      });
      return Math.max(0, ...middle.map(canvas => canvas.width / canvas.getBoundingClientRect().width));
    });
    for (const scale of [3, 4]) {
      await book.page.evaluate(scale => window.harness.resize(scale), scale);
      await expect.poll(sharp).toBeGreaterThan(1.95);
      const { pixels, largest } = await memory();
      expect(largest).toBeLessThanOrEqual(8_000_000);
      expect(pixels).toBeLessThanOrEqual(24_000_000);
    }
    for (const scale of [2, 0.5, 1]) await book.page.evaluate(scale => window.harness.resize(scale), scale);
    expect(Math.abs((await place()).top - before.top)).toBeLessThan(3);
    clean();
  });

  it("keeps the selected text on screen when a phone is turned", async () => {
    book = await openBook(engine, PDF.file, PHONE);
    const quote = PDF.acrossPages.to;
    await book.locate(quote);
    // Near the end of the screen, where turning pushes it off.
    await book.page.evaluate(() => { document.querySelector(".ver-pdf")!.scrollTop -= 250; });
    await book.page.evaluate(quote => window.testing.selectByScript(quote), quote);
    await expect.poll(() => book.capture().then(capture => capture?.quote)).toBe(quote);
    for (const [width, height] of [[750, 390], [390, 750]] as const) {
      await book.page.setViewportSize({ width, height });
      await expect.poll(async () => {
        const [box] = await book.textRects(quote);
        return !!box && box.top > 0 && box.bottom < height - 64;
      }).toBe(true);
      expect((await book.capture())!.quote).toBe(quote);
    }
    clean();
  });

  it("draws the pages again when the app comes back with its canvases emptied", async () => {
    book = await openBook(engine, PDF.file, PHONE);
    await show(1);
    /** The darkest pixel of the first page: white or nothing if it is empty. */
    const isPrinted = () => book.page.evaluate(() => {
      const canvas = document.querySelector<HTMLCanvasElement>('[data-page="1"] canvas')!;
      const { data } = canvas.getContext("2d")!.getImageData(0, 0, canvas.width, canvas.height);
      return data.some((value, i) => i % 4 === 0 && value < 100) && data.some((value, i) => i % 4 === 0 && value > 200);
    });
    await expect.poll(isPrinted).toBe(true);
    await book.page.evaluate(() => {
      for (const canvas of document.querySelectorAll("canvas")) canvas.getContext("2d")!.fillRect(0, 0, canvas.width, canvas.height);
      for (const canvas of document.querySelectorAll("canvas")) canvas.width += 0;
    });
    expect(await isPrinted()).toBe(false);
    await book.page.evaluate(() => { document.dispatchEvent(new Event("visibilitychange")); });
    await expect.poll(isPrinted).toBe(true);
    clean();
  });

  it("goes to the start of right-to-left text when zoomed", async () => {
    // Letters that stand for Hebrew ones, as a file has them: from left to right as they are printed.
    const words = "abcde fghij klmno pqrst uvwxy ".repeat(3).trim();
    expect(await openBytes(engine, makePdf([{ content: text(words, 50, 700) }], { hebrew: true }))).toBe("");
    await show(1);
    await book.page.evaluate(() => window.harness.resize(4));
    const quote = await book.page.evaluate(() => document.querySelector(".ver-pdf-text")!.textContent!.slice(0, 5));
    expect(quote).toMatch(/^[\u05d0-\u05ea]{5}$/);
    const at = { start: "page=1&char=0", end: "page=1&char=5" };
    expect((await book.show([highlight("first", { quote, at, pos: 0 })]))[0]!.state).toBe("exact");
    await book.page.evaluate(at => window.harness.view!.goTo(at), at);
    await expect.poll(async () => {
      const [box] = (await book.highlights())["first"] ?? [];
      const view = await book.page.evaluate(() => document.querySelector(".ver-pdf")!.getBoundingClientRect().toJSON());
      return !!box && box.left > view.left && box.right < view.right;
    }).toBe(true);
    clean();
  });

  it("stays in the middle when scrolled while the page is narrower than the screen", async () => {
    book = await openBook(engine, PDF.file, { viewport: { width: 816, height: 900 } });
    await book.page.evaluate(() => window.harness.resize(0.5));
    await book.page.evaluate(() => { document.querySelector(".ver-pdf")!.scrollTop = 300; });
    await book.page.waitForTimeout(100);
    await book.page.evaluate(() => window.harness.resize(3));
    const off = await book.page.evaluate(() => {
      const { scrollLeft, scrollWidth, clientWidth } = document.querySelector(".ver-pdf")!;
      return scrollLeft - (scrollWidth - clientWidth) / 2;
    });
    expect(Math.abs(off)).toBeLessThan(4);
    clean();
  });

  it("scrolls through the large book within fixed limits, slowly and quickly", async () => {
    book = await openBook(engine, "large.pdf", PHONE);
    const most = { pixels: 0, largest: 0, canvases: 0, pages: 0, elements: 0 };
    const note = async () => {
      const now = await memory();
      for (const key of Object.keys(most) as (keyof typeof most)[]) most[key] = Math.max(most[key], now[key]);
    };
    // Every canvas that is ever made, also those that are being drawn, must be empty once it is no longer shown.
    await book.page.evaluate(() => {
      const made: HTMLCanvasElement[] = (window as any).made = [];
      const create = document.createElement.bind(document);
      document.createElement = ((tag: string, options?: ElementCreationOptions) => {
        const element = create(tag, options);
        if (tag === "canvas") made.push(element as HTMLCanvasElement);
        return element;
      }) as typeof document.createElement;
    });
    const all = () => book.page.evaluate(() => ((window as any).made as HTMLCanvasElement[]).reduce((sum, { width, height }) => sum + width * height, 0));
    let total = 0;
    const scroll = (by: number) => book.page.evaluate(by => {
      const scroller = document.querySelector(".ver-pdf")!;
      const before = scroller.scrollTop;
      scroller.scrollTop += by;
      return scroller.scrollTop > before;
    }, by);
    for (let i = 0; i < 40; i++) { // slowly: every page is drawn
      await scroll(250);
      await book.page.waitForTimeout(60);
      await note();
      total = Math.max(total, await all());
    }
    for (let i = 0; await scroll(2500); i++) {
      await book.page.waitForTimeout(16);
      if (i % 4 === 0) {
        await note();
        total = Math.max(total, await all());
      }
    }
    await book.page.waitForFunction(() => document.querySelector('[data-page="320"] canvas') && window.testing.has("Marker sentence for page 320 of the large book."));
    await note();
    report(`${engine} large book on a phone's screen (3x), at most: ${JSON.stringify(most)}, with canvases in work ${total} pixels`);
    expect(total).toBeLessThanOrEqual(24_000_000 + 100_000);
    expect(most.largest).toBeLessThanOrEqual(8_000_000);
    expect(most.pages).toBeLessThanOrEqual(8);
    expect(most.elements).toBeLessThanOrEqual(5000);
    clean();
  });

  it("shows the large book at once, and places hundreds of highlights", async () => {
    book = await openPage(engine, PHONE);
    const marks = Array.from({ length: 400 }, (_, i) => highlight("m" + i, {
      quote: LARGE_PDF.line(1 + (i * 7) % 320), pos: ((i * 7) % 320) / 320, at: i % 2 ? { start: "page=1&char=0", end: "page=1&char=5" } : null,
    }));
    const times = await book.page.evaluate(async marks => {
      const data = await window.harness.read("large.pdf");
      const start = performance.now();
      const since = () => Math.round(performance.now() - start);
      const view = window.harness.create("pdf");
      await view.open(data, window.harness.appearance);
      const opened = since();
      const left = data.byteLength;
      let slowest = 0;
      let last = performance.now();
      const timer = setInterval(() => { slowest = Math.max(slowest, performance.now() - last); last = performance.now(); }, 5);
      const placing = view.setHighlights(marks);
      while (!document.querySelector(".ver-pdf-slot canvas")) await new Promise(resolve => setTimeout(resolve, 5));
      const drawn = since();
      const placements = await placing;
      clearInterval(timer);
      const placed = since();
      const at = performance.now();
      const again = await view.setHighlights(marks.map((mark, i) => ({ ...mark, at: placements[i]!.state === "moved" ? (placements[i] as any).at : null })));
      return { opened, drawn, placed, again: Math.round(performance.now() - at), slowest: Math.round(slowest), left,
        moved: placements.filter(({ state }) => state === "moved").length, exact: again.filter(({ state }) => state === "exact").length };
    }, marks);
    report(`${engine} large book, milliseconds: ${JSON.stringify(times)}`);
    expect(times).toMatchObject({ left: 0, moved: 400, exact: 400 });
    expect(times.drawn).toBeLessThan(5000);
    expect(times.drawn).toBeLessThan(times.placed);
    clean();
  });

  describe("other files", () => {
    it("pages of different sizes, turned pages, slanted text and scans", async () => {
      expect(await openBytes(engine, makePdf([
        { content: text("A page of the usual size.", 72, 700) },
        { content: text("A wide page.", 72, 300, 30), size: [1200, 400] },
        { content: scan(612, 792) },
        { content: text("Upside down and right again.", 72, 700), rotate: 180 },
        { content: text("Turned to the left.", 72, 700, 12, "0 1 -1 0"), rotate: 270 },
        { content: text("Rising slowly to the right.", 72, 300, 20, "0.966 0.259 -0.259 0.966") },
        { content: text("Set wide.", 72, 700, 12, "2 0 0 1") + text("Small", 72, 500, 1, "10 0 0 10") },
      ]))).toBe("");
      const ratio = (page: number) => book.page.evaluate(page => {
        const box = document.querySelector(`[data-page="${page}"] .ver-pdf-page`)!.getBoundingClientRect();
        return box.height / box.width;
      }, page);
      await show(2);
      expect(await ratio(2)).toBeCloseTo(1 / 3, 1);
      for (const [quote, direction] of [
        ["A page of the usual size.", "right"], ["A wide page.", "right"], ["Upside down and right again.", "left"],
        ["Turned to the left.", "right"], ["Rising slowly to the right.", null], ["Set wide.", "right"], ["Small", "right"],
      ] as const) {
        if (direction) await selectTurned(quote, direction);
        else await book.select(quote);
        expect((await book.capture())!.quote).toBe(quote);
        const { highlight: { id }, placements } = await book.page.evaluate(() => window.harness.highlight());
        expect(placements.at(-1)!.state).toBe("exact");
        expect((await book.highlights())[id]!.length).toBeGreaterThan(0);
      }
      await show(3);
      const { top } = await book.page.evaluate(() => document.querySelector('[data-page="3"] canvas')!.getBoundingClientRect().toJSON());
      await book.drag({ x: 100, y: top + 50 }, { x: 500, y: top + 300 });
      expect(await book.capture()).toBeNull();
      const colour = await book.page.evaluate(() => {
        const canvas = document.querySelector<HTMLCanvasElement>('[data-page="3"] canvas')!;
        return canvas.getContext("2d")!.getImageData(20, 20, 1, 1).data[0]!;
      });
      expect(colour).toBeLessThan(200); // the scan is shown
      clean();
    });

    it("says why a file can't be opened", async () => {
      const good = makePdf([{ content: text("Secret", 72, 700) }], { password: "open sesame" });
      expect(await openBytes(engine, good)).toMatch(/password/);
      expect(await openBytes(engine, new TextEncoder().encode("not a book"))).toMatch(/damaged/);
      expect(await openBytes(engine, new Uint8Array(0))).toMatch(/damaged|can't be read/);
      expect(await book.page.evaluate(() => document.querySelector("#book")!.childElementCount)).toBe(0);
    });

    it("joins words over lines without losing them", async () => {
      expect(await openBytes(engine, makePdf([{
        content: text("The well-", 72, 700) + text("known har-", 72, 686) + text("bour lay still.", 72, 672),
      }]))).toBe("");
      await book.locate("bour lay still.");
      const [from] = await book.textRects("The well-");
      const to = (await book.textRects("bour lay still.")).at(-1);
      await book.drag({ x: from!.left + 1, y: (from!.top + from!.bottom) / 2 }, { x: to!.right - 1, y: (to!.top + to!.bottom) / 2 });
      const { highlight, placements } = await book.page.evaluate(() => window.harness.highlight());
      expect(highlight.quote).toBe("The well-known har-bour lay still.");
      expect(placements[0]!.state).toBe("exact");
      expect((await book.show([{ ...highlight, at: null }]))[0]).toMatchObject({ state: "moved", at: highlight.at });
    });
  });

  it("holds its layout after being hidden", async () => {
    book = await openBook(engine, PDF.file);
    await show(5);
    const top = () => book.page.evaluate(() => document.querySelector('[data-page="5"]')!.getBoundingClientRect().top);
    const before = await top();
    await book.page.evaluate(() => { document.querySelector<HTMLElement>("#book")!.style.display = "none"; });
    await expect.poll(async () => (await memory()).canvases).toBe(0);
    await book.page.evaluate(() => { document.querySelector<HTMLElement>("#book")!.style.display = ""; });
    await expect.poll(() => book.page.evaluate(quote => !!document.querySelector('[data-page="5"] canvas') && window.testing.has(quote), PDF.sideways.text)).toBe(true);
    expect(Math.abs(await top() - before)).toBeLessThan(2);
    clean();
  });
});

it("a pinch doesn't break the layout (Chromium, emulated)", async () => {
  book = await openBook("chromium", PDF.file, { ...PHONE, hasTouch: true, isMobile: true });
  await book.page.evaluate(() => {
    document.head.insertAdjacentHTML("beforeend", '<meta name="viewport" content="width=device-width, initial-scale=1">');
  });
  await book.locate(REPEATED);
  const layout = () => book.page.evaluate(() => ({
    scale: visualViewport!.scale, box: document.querySelector(".ver-pdf-page")!.getBoundingClientRect().toJSON(),
  }));
  const before = await layout();
  const cdp = await book.page.context().newCDPSession(book.page);
  await cdp.send("Input.synthesizePinchGesture", { x: 190, y: 300, scaleFactor: 2, gestureSourceType: "touch" });
  const after = await layout();
  expect(after.scale).toBe(before.scale);
  expect(after.box.width).toBe(before.box.width);
  clean();
});

beforeEach(() => { book = undefined as unknown as Harness; });
