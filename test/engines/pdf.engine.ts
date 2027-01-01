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
      /** Whether the link has brought the drawn highlight to the upper third of the screen. */
      const agrees = async (page: number) => {
        await follow();
        await expect.poll(drawnOn).toEqual([page]);
        const off = () => book.page.evaluate(() => {
          const box = document.querySelector('[data-highlight="one"]')!.getBoundingClientRect();
          const book = document.querySelector(".ver-pdf")!.getBoundingClientRect();
          const scroller = document.querySelector(".ver-pdf")!;
          if (!scroller.scrollTop) return box.top > book.top && box.bottom < book.bottom ? 0 : 1000;
          const upper = book.top + (book.bottom - book.top) / 3;
          return box.top >= book.top && box.top <= upper + 40 ? 0 : Math.abs(box.top - book.top - (book.bottom - book.top) * 0.25);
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
        expect((await book.capture())!.quote).toBe(`${leftEnd}\n${rightStart}`);
      }

      const { from, to } = PDF.acrossPages;
      await book.locate(to);
      await expect.poll(async () => (await book.textRects(from)).length).toBeGreaterThan(0); // the page before comes on its own
      const pages = [await measure(from, "start"), await measure(to, "end")] as const;
      for (const [a, b] of [pages, [pages[1], pages[0]] as const]) {
        await book.page.evaluate(() => window.harness.view!.clearSelection());
        await book.drag(a, b);
        const capture = (await book.capture())!;
        expect(capture.quote).toBe(`${from}\nPage 1\n${to}`);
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

  describe("full PDF reader features", () => {
    const openCustom = async (specs: Parameters<typeof makePdf>[0], opts?: Parameters<typeof makePdf>[1], ctxOpts?: Parameters<typeof openPage>[1]) => {
      book = await openPage(engine, ctxOpts);
      const bytes = makePdf(specs, opts);
      book.info = await book.page.evaluate(async data => {
        const raw = Uint8Array.from(atob(data), c => c.charCodeAt(0));
        return window.harness.create("pdf").open(raw.buffer, window.harness.appearance);
      }, Buffer.from(bytes).toString("base64"));
      return bytes;
    };

    it("extracts nested TOC and reports chapters in place(), capture(), and search()", async () => {
      await openCustom(
        [
          { content: text("Opening page words.", 72, 700) },
          { content: text("Section alpha text.", 72, 700) },
          { content: text("Closing page words.", 72, 700) },
        ],
        {
          title: "Outline Book",
          author: "Test Author",
          language: "en",
          namedDests: { closing: { page: 3, y: 700 } },
          outline: [
            { title: "Part One", page: 1, children: [{ title: "Alpha", page: 2 }] },
            { title: "No Target" },
            { title: "Ending", dest: "closing" },
          ],
        },
      );
      expect(book.info).toEqual({
        title: "Outline Book",
        author: "Test Author",
        language: "en",
        toc: [
          { label: "Part One", at: "page=1&char=0", children: [{ label: "Alpha", at: "page=2&char=0", children: [] }] },
          { label: "No Target", at: null, children: [] },
          { label: "Ending", at: "page=3&char=0", children: [] },
        ],
      });
      await show(2);
      expect(await book.page.evaluate(() => window.harness.view!.place()?.chapter)).toBe("Alpha");
      await book.select("Section alpha text.");
      expect((await book.capture())!.chapter).toBe("Alpha");
      const hits = await book.page.evaluate(async () => {
        const found = [];
        for await (const hit of window.harness.view!.search("closing", new AbortController().signal)) found.push(hit);
        return found;
      });
      expect(hits).toHaveLength(1);
      expect(hits[0]!.chapter).toBe("Ending");
      clean();
    });

    it("applies sepia, console, obsidian dark theme, originalColors, and crop while keeping alignment", async () => {
      const marginText = "Cropped sentence inside wide margins.";
      await openCustom([{ content: text(marginText, 180, 420, 14) }, { content: text("Second page text.", 180, 420, 14) }]);
      await show(1);
      const pageBg = () => book.page.evaluate(() => getComputedStyle(document.querySelector(".ver-pdf-page")!).backgroundColor);
      const canvasFilter = () => book.page.evaluate(() => getComputedStyle(document.querySelector(".ver-pdf-page canvas")!).filter);

      // Sepia & console themes.
      await book.page.evaluate(() => window.harness.view!.setAppearance({ ...window.harness.appearance, theme: "sepia", originalColors: false }));
      expect(await pageBg()).toBe("rgb(244, 236, 216)");
      expect(await canvasFilter()).not.toBe("none");

      await book.page.evaluate(() => window.harness.view!.setAppearance({ ...window.harness.appearance, theme: "console", originalColors: false }));
      expect(await pageBg()).toBe("rgb(12, 15, 12)");
      expect(await canvasFilter()).not.toBe("none");

      // originalColors keeps page white in any theme (including console & obsidian dark).
      await book.page.evaluate(() => window.harness.view!.setAppearance({ ...window.harness.appearance, theme: "console", originalColors: true }));
      expect(await pageBg()).toBe("rgb(255, 255, 255)");
      expect(await canvasFilter()).toBe("none");

      await book.page.evaluate(() => {
        document.body.classList.add("theme-dark");
        document.body.style.setProperty("--background-primary", "#1e1e1e");
        return window.harness.view!.setAppearance({ ...window.harness.appearance, theme: "obsidian", originalColors: false });
      });
      expect(await pageBg()).not.toBe("rgb(255, 255, 255)");
      await book.page.evaluate(() => window.harness.view!.setAppearance({ ...window.harness.appearance, theme: "obsidian", originalColors: true }));
      expect(await pageBg()).toBe("rgb(255, 255, 255)");
      await book.page.evaluate(() => {
        document.body.classList.remove("theme-dark");
        document.body.style.removeProperty("--background-primary");
      });

      // Text highlight + area highlight stay aligned when crop toggles on and off.
      await book.page.evaluate(() => window.harness.view!.setAppearance({ ...window.harness.appearance, theme: "obsidian", crop: false }));
      await show(1);
      const { highlight: textHl } = await book.highlight(marginText);
      const areaHl = highlight("area1", { area: true, quote: "Area on page 1", at: { start: "page=1&area=0.35,0.4", end: "page=1&area=0.65,0.6" } });
      await book.show([textHl, areaHl]);
      const uncroppedWidth = (await book.textRects(marginText))[0]!.right - (await book.textRects(marginText))[0]!.left;

      await book.page.evaluate(() => window.harness.view!.setAppearance({ ...window.harness.appearance, crop: true }));
      await expect.poll(async () => {
        const rects = await book.textRects(marginText);
        return rects.length ? rects[0]!.right - rects[0]!.left : 0;
      }).toBeGreaterThan(uncroppedWidth * 1.15);

      const alignmentOffset = async () => {
        const textRects = await book.textRects(marginText);
        const drawn = (await book.highlights())[textHl.id] ?? [];
        if (!textRects.length || !drawn.length) return Infinity;
        return Math.max(Math.abs(textRects[0]!.left - drawn[0]!.left), Math.abs(textRects[0]!.top - drawn[0]!.top));
      };
      await expect.poll(alignmentOffset).toBeLessThan(1.5);
      await expect.poll(async () => ((await book.highlights())["area1"]?.length ?? 0)).toBe(1);
      expect((await memory()).pixels).toBeLessThanOrEqual(24_000_000);

      // Toggle crop back off.
      await book.page.evaluate(() => window.harness.view!.setAppearance({ ...window.harness.appearance, crop: false }));
      await expect.poll(async () => {
        const rects = await book.textRects(marginText);
        return rects.length ? Math.abs(rects[0]!.right - rects[0]!.left - uncroppedWidth) : Infinity;
      }).toBeLessThan(2);
      clean();
    });

    it("respects bar room, place(), goTo(number|point|anchor), onScroll/onPlace, and pinch onZoom", async () => {
      book = await openPage(engine, { ...PHONE, hasTouch: true });
      await book.page.evaluate(() => {
        window.harness.ui.setRoom(document.querySelector("#book")!, { top: 56, bottom: 64 });
      });
      book.info = await book.page.evaluate(async file =>
        window.harness.create("pdf").open(await window.harness.read(file), window.harness.appearance), PDF.file);
      await show(1);
      await book.page.waitForTimeout(220); // let show(1)'s goTo place timer settle
      const page1Top = await book.page.evaluate(() => document.querySelector('[data-page="1"] .ver-pdf-page')!.getBoundingClientRect().top);
      expect(page1Top).toBeGreaterThanOrEqual(56);

      await book.page.evaluate(() => {
        (window as any).events = [];
        window.harness.view!.onScroll(() => (window as any).events.push("scroll"));
        window.harness.view!.onPlace(place => (window as any).events.push(["place", place.page!.number]));
      });
      const startPlace = await book.page.evaluate(() => window.harness.view!.place());
      expect(startPlace?.page).toEqual({ number: 1, total: PDF.pages });
      expect(startPlace?.at).toMatch(/^page=1&char=/);

      await book.page.evaluate(() => window.harness.view!.goTo(0.5));
      await expect.poll(() => book.page.evaluate(() => (window as any).events.some((e: any) => Array.isArray(e) && e[0] === "place"))).toBe(true);
      const events = await book.page.evaluate(() => (window as any).events as any[]);
      expect(events.indexOf("scroll")).toBeLessThan(events.findIndex(e => Array.isArray(e) && e[0] === "place"));
      const midPlace = await book.page.evaluate(() => window.harness.view!.place());
      expect(midPlace!.page!.number).toBeGreaterThanOrEqual(4);
      expect(midPlace!.page!.number).toBeLessThanOrEqual(6);

      // goTo(1) reaches end; goTo(0) returns to page 1 clear of top room.
      await book.page.evaluate(() => window.harness.view!.goTo(1));
      expect((await book.page.evaluate(() => window.harness.view!.place()!.page!.number))).toBeGreaterThanOrEqual(PDF.pages - 1);
      await book.page.evaluate(() => window.harness.view!.goTo(0));
      expect((await book.page.evaluate(() => window.harness.view!.place()!.page!.number))).toBe(1);
      await expect.poll(() => book.page.evaluate(() => document.querySelector('[data-page="1"] .ver-pdf-page')?.getBoundingClientRect().top ?? -1)).toBeGreaterThanOrEqual(56);

      // Scrolling back to start still fires onPlace.
      await book.page.evaluate(() => { (window as any).events = []; });
      await book.page.evaluate(() => {
        const s = document.querySelector(".ver-pdf")!;
        s.scrollTop = 200;
        setTimeout(() => { s.scrollTop = 0; }, 20);
      });
      await expect.poll(() => book.page.evaluate(() => (window as any).events.filter((e: any) => Array.isArray(e)).length)).toBeGreaterThan(0);

      // Pinch triggers onZoom and enlarges page.
      await book.page.evaluate(() => {
        (window as any).zooms = [];
        window.harness.view!.onZoom!(zoom => (window as any).zooms.push(zoom));
      });
      const widthBefore = await book.page.evaluate(() => document.querySelector('[data-page="1"] .ver-pdf-page')!.getBoundingClientRect().width);
      await book.pinch({ x: 195, y: 350 }, 80, 180);
      await expect.poll(() => book.page.evaluate(() => (window as any).zooms.length)).toBeGreaterThan(0);
      expect(await book.page.evaluate(() => document.querySelector('[data-page="1"] .ver-pdf-page')!.getBoundingClientRect().width)).toBeGreaterThan(widthBefore * 1.1);
      clean();
    });

    it("supports onTap (shortest wins on overlap, area, empty) and onJump (internal links only)", async () => {
      await openCustom([
        {
          content: text("Jump to page two", 72, 700, 14) + text("External link", 72, 650, 14) + text("The quick brown fox jumps over.", 72, 500, 14),
          links: [
            { rect: [70, 695, 220, 720], dest: 2 },
            { rect: [70, 645, 220, 670], url: "https://example.invalid/outside" },
          ],
        },
        { content: text("Arrived on page two.", 72, 700, 14) },
      ]);
      await show(1);
      await book.page.evaluate(() => {
        (window as any).taps = [];
        (window as any).jumps = [];
        window.harness.view!.onTap(tap => (window as any).taps.push(tap));
        window.harness.view!.onJump(from => (window as any).jumps.push(from));
      });

      // Wait for link annotations to load.
      await book.page.waitForTimeout(150);

      // Tap empty space.
      await book.page.mouse.click(500, 300);
      await expect.poll(() => book.page.evaluate(() => (window as any).taps.length)).toBe(1);
      expect(await book.page.evaluate(() => (window as any).taps[0])).toMatchObject({ highlight: null, box: null });

      // Overlapping text highlights: shortest wins.
      const fullQuote = "The quick brown fox jumps over.";
      const shortQuote = "brown fox";
      await book.show([
        highlight("long", { quote: fullQuote, at: { start: "page=1&char=31", end: `page=1&char=${31 + fullQuote.length}` }, pos: 0 }),
        highlight("short", { quote: shortQuote, at: { start: "page=1&char=41", end: `page=1&char=${41 + shortQuote.length}` }, pos: 0 }),
        highlight("area", { area: true, quote: "Area on page 1", at: { start: "page=1&area=0.1,0.55", end: "page=1&area=0.4,0.68" }, pos: 0.5 }),
      ]);
      await expect.poll(async () => Object.keys(await book.highlights()).length).toBe(3);

      const shortBox = (await book.highlights())["short"]![0]!;
      await book.page.mouse.click((shortBox.left + shortBox.right) / 2, (shortBox.top + shortBox.bottom) / 2);
      await expect.poll(() => book.page.evaluate(() => (window as any).taps.length)).toBe(2);
      expect(await book.page.evaluate(() => (window as any).taps[1].highlight)).toBe("short");
      expect(await book.page.evaluate(() => (window as any).taps[1].box)).not.toBeNull();

      // Tap area highlight.
      const areaBox = (await book.highlights())["area"]![0]!;
      await book.page.mouse.click((areaBox.left + areaBox.right) / 2, (areaBox.top + areaBox.bottom) / 2);
      await expect.poll(() => book.page.evaluate(() => (window as any).taps.length)).toBe(3);
      expect(await book.page.evaluate(() => (window as any).taps[2].highlight)).toBe("area");

      // Dragging a selection does not fire onTap.
      const tapCountBeforeDrag = await book.page.evaluate(() => (window as any).taps.length);
      await book.select("brown fox");
      await book.page.waitForTimeout(100);
      expect(await book.page.evaluate(() => (window as any).taps.length)).toBe(tapCountBeforeDrag);
      await book.page.evaluate(() => window.harness.view!.clearSelection());

      // External link does NOT navigate or make network requests.
      const [extBox] = await book.textRects("External link");
      await book.page.mouse.click((extBox!.left + extBox!.right) / 2, (extBox!.top + extBox!.bottom) / 2);
      await book.page.waitForTimeout(100);
      expect(await book.page.evaluate(() => (window as any).jumps.length)).toBe(0);

      // Internal link jumps to page 2 and fires onJump(from), NOT onTap.
      const tapsBeforeJump = await book.page.evaluate(() => (window as any).taps.length);
      const [linkBox] = await book.textRects("Jump to page two");
      await book.page.mouse.click((linkBox!.left + linkBox!.right) / 2, (linkBox!.top + linkBox!.bottom) / 2);
      await expect.poll(() => book.page.evaluate(() => (window as any).jumps.length)).toBe(1);
      expect(await book.page.evaluate(() => (window as any).jumps[0].page.number)).toBe(1);
      expect(await book.page.evaluate(() => (window as any).taps.length)).toBe(tapsBeforeJump);
      await expect.poll(() => book.page.evaluate(() => window.harness.view!.place()?.page?.number)).toBe(2);
      clean();
    });

    it("searches ignoring case, accents, and whitespace, honours abort, and marks without data-highlight", async () => {
      await openCustom([
        { content: text("Visit the cafe\u0301 at noon.", 72, 700, 14) + text("Split across", 72, 100, 14) },
        { content: text("two pages here.", 72, 700, 14) + text("Another CAFÉ visit.", 72, 650, 14) },
      ]);
      const hits = await book.page.evaluate(async () => {
        const res = [];
        for await (const h of window.harness.view!.search("cafe", new AbortController().signal)) res.push(h);
        return res;
      });
      expect(hits).toHaveLength(2);
      expect(hits[0]!.pos).toBeLessThan(hits[1]!.pos);
      // An ellipsis only where text was left out, and 31 to 40 characters are no sign of it.
      expect(hits.map(({ before, after }) => [before, after])).toEqual([
        ["Visit the ", " at noon. Split across"], ["\u2026" + "at noon. Split across two pages here. Another ".slice(-40), " visit."],
      ]);

      const crossHits = await book.page.evaluate(async () => {
        const res = [];
        for await (const h of window.harness.view!.search("across   two", new AbortController().signal)) res.push(h);
        return res;
      });
      expect(crossHits).toHaveLength(1);
      expect(crossHits[0]!.at.start).toMatch(/^page=1&/);
      expect(crossHits[0]!.at.end).toMatch(/^page=2&/);

      // mark() draws .ver-pdf-mark without data-highlight.
      await show(1);
      await book.page.evaluate(at => window.harness.view!.mark(at), hits[0]!.at);
      await expect.poll(() => book.page.evaluate(() => document.querySelectorAll(".ver-pdf-mark").length)).toBeGreaterThan(0);
      expect(await book.page.evaluate(() => [...document.querySelectorAll(".ver-pdf-mark")].every(el => !el.hasAttribute("data-highlight")))).toBe(true);
      await book.page.evaluate(() => window.harness.view!.mark(null));
      expect(await book.page.evaluate(() => document.querySelectorAll(".ver-pdf-mark").length)).toBe(0);

      // AbortSignal stops search immediately.
      const aborted = await book.page.evaluate(async () => {
        const ac = new AbortController();
        const res = [];
        for await (const h of window.harness.view!.search("a", ac.signal)) {
          res.push(h);
          ac.abort();
        }
        return res.length;
      });
      expect(aborted).toBe(1);
      clean();
    });

    it("adjusts text and area highlights with 44px+ handles and picks areas (including F8)", async () => {
      await openCustom([
        { content: text("Area on page 1 is literal text here.", 72, 700, 14) + text("Alpha beta gamma delta epsilon.", 72, 620, 14) },
        { content: text("Rotated page content.", 72, 700, 14), rotate: 90 },
      ]);
      await show(1);

      // F8: area highlight with null/invalid at never matches literal "Area on page 1" text!
      const f8Placements = await book.show([
        highlight("f8-null", { area: true, quote: "Area on page 1", at: null, pos: 0 }),
        highlight("f8-bad", { area: true, quote: "Area on page 1", at: { start: "page=1&char=0", end: "page=1&char=14" }, pos: 0 }),
      ]);
      expect(f8Placements).toEqual([
        { id: "f8-null", state: "unplaced" },
        { id: "f8-bad", state: "unplaced" },
      ]);

      // pickArea cancelled via AbortSignal returns null.
      const cancelled = await book.page.evaluate(async () => {
        const ac = new AbortController();
        const picking = window.harness.view!.pickArea!(ac.signal);
        ac.abort();
        return picking;
      });
      expect(cancelled).toBeNull();
      expect(await book.page.evaluate(() => document.querySelector(".ver-pdf-pick"))).toBeNull();

      // pickArea drag returns Capture with area: true.
      const pageRect = await book.page.evaluate(() => document.querySelector('[data-page="1"] .ver-pdf-page')!.getBoundingClientRect().toJSON());
      await book.page.evaluate(() => {
        const ac = new AbortController();
        (window as any).picked = window.harness.view!.pickArea!(ac.signal);
      });
      await book.drag(
        { x: pageRect.left + pageRect.width * 0.2, y: pageRect.top + pageRect.height * 0.3 },
        { x: pageRect.left + pageRect.width * 0.6, y: pageRect.top + pageRect.height * 0.5 },
      );
      const picked = await book.page.evaluate(() => (window as any).picked);
      expect(picked).toMatchObject({ area: true, quote: "Area on page 1", before: "", after: "" });

      // Adjust area highlight with 44px+ handles.
      await book.show([highlight("a1", picked)]);
      await expect.poll(async () => (await book.highlights())["a1"]?.length ?? 0).toBe(1);
      await book.page.evaluate(() => {
        (window as any).adjusted = [];
        (window as any).session = window.harness.view!.adjust("a1", cap => (window as any).adjusted.push(cap));
      });
      const handleSizes = await book.page.evaluate(() => [...document.querySelectorAll(".ver-pdf-handle")].map(el => {
        const r = el.getBoundingClientRect();
        return { w: r.width, h: r.height };
      }));
      expect(handleSizes).toHaveLength(2);
      for (const { w, h } of handleSizes) {
        expect(w).toBeGreaterThanOrEqual(44);
        expect(h).toBeGreaterThanOrEqual(44);
      }
      const endHandle = await book.page.evaluate(() => document.querySelector('[data-handle="end"]')!.getBoundingClientRect().toJSON());
      await book.drag(
        { x: endHandle.left + endHandle.width / 2, y: endHandle.top + endHandle.height / 2 },
        { x: endHandle.left + endHandle.width / 2 + 40, y: endHandle.top + endHandle.height / 2 + 30 },
      );
      await expect.poll(() => book.page.evaluate(() => (window as any).adjusted.length)).toBe(1);
      expect(await book.page.evaluate(() => (window as any).adjusted[0].at.end)).not.toBe(picked.at.end);
      await book.page.evaluate(() => (window as any).session.stop());
      expect(await book.page.evaluate(() => document.querySelectorAll(".ver-pdf-handle").length)).toBe(0);

      // Adjust text highlight.
      await book.select("Alpha beta");
      const textCap = (await book.capture())!;
      await book.page.evaluate(() => window.harness.view!.clearSelection());
      await book.show([highlight("t1", textCap)]);
      await expect.poll(async () => (await book.highlights())["t1"]?.length ?? 0).toBe(1);
      await book.page.evaluate(() => {
        (window as any).textAdjusted = [];
        (window as any).session = window.harness.view!.adjust("t1", cap => (window as any).textAdjusted.push(cap));
      });
      const textEnd = await book.page.evaluate(() => document.querySelector('[data-handle="end"]')!.getBoundingClientRect().toJSON());
      await book.drag(
        { x: textEnd.left + textEnd.width / 2, y: textEnd.top + textEnd.height / 2 },
        { x: textEnd.left + textEnd.width / 2 + 80, y: textEnd.top + textEnd.height / 2 },
      );
      await expect.poll(() => book.page.evaluate(() => (window as any).textAdjusted.length)).toBe(1);
      expect(await book.page.evaluate(() => (window as any).textAdjusted[0].quote.length)).toBeGreaterThan(textCap.quote.length);
      await book.page.evaluate(() => (window as any).session.stop());

      // Area highlight survives rotated page + zoom.
      await show(2);
      await book.show([highlight("rot", { area: true, quote: "Area on page 2", at: { start: "page=2&area=0.1,0.1", end: "page=2&area=0.5,0.4" }, pos: 0.55 })]);
      await expect.poll(async () => (await book.highlights())["rot"]?.length ?? 0).toBe(1);
      await book.page.evaluate(() => window.harness.resize(1.5));
      await expect.poll(async () => (await book.highlights())["rot"]?.length ?? 0).toBe(1);
      clean();
    });

    it("openPdfFile reads info, renders cover within width, places text & areas (with F8), and computes pointAt", async () => {
      book = await openPage(engine);
      const bytes = makePdf(
        [
          { content: text("Area on page 1 literal text.", 72, 700, 14) },
          { content: text("Second page marker sentence.", 72, 700, 14) },
        ],
        { title: "File API Book", author: "File Author", language: "en" },
      );
      const result = await book.page.evaluate(async data => {
        const raw = Uint8Array.from(atob(data), c => c.charCodeAt(0));
        const file = await window.harness.openFile("pdf", raw.buffer);
        const info = await file.info();
        const cover = await file.cover(200);
        let coverInfo: { type: string; width: number; height: number } | null = null;
        if (cover) {
          const url = URL.createObjectURL(cover);
          try {
            const img = new Image();
            await new Promise<void>((res, rej) => { img.onload = () => res(); img.onerror = () => rej(new Error("img")); img.src = url; });
            coverInfo = { type: cover.type, width: img.naturalWidth, height: img.naturalHeight };
          } finally {
            URL.revokeObjectURL(url);
          }
        }
        const placements = await file.place([
          { id: "t", quote: "Second page marker sentence.", comment: "", color: "yellow", at: null, pos: 0.5, before: "", after: "", chapter: null, created: "2026-01-01T00:00:00Z" },
          { id: "a-ok", area: true, quote: "Area on page 1", comment: "", color: "green", at: { start: "page=1&area=0.1,0.1", end: "page=1&area=0.4,0.4" }, pos: 0.1, before: "", after: "", chapter: null, created: "2026-01-01T00:00:00Z" },
          { id: "a-f8", area: true, quote: "Area on page 1", comment: "", color: "red", at: null, pos: 0, before: "", after: "", chapter: null, created: "2026-01-01T00:00:00Z" },
        ]);
        const p0 = await file.pointAt(0);
        const pMid = await file.pointAt(0.5);
        const p1 = await file.pointAt(1);
        file.destroy();
        file.destroy();
        const liveCanvases = [...document.querySelectorAll("canvas")].filter(c => c.width > 0 || c.height > 0).length;
        return { info, coverInfo, placements, p0, pMid, p1, liveCanvases };
      }, Buffer.from(bytes).toString("base64"));

      expect(result.info).toEqual({ title: "File API Book", author: "File Author", language: "en" });
      expect(result.coverInfo).not.toBeNull();
      expect(["image/jpeg", "image/png"]).toContain(result.coverInfo!.type);
      expect(result.coverInfo!.width).toBeLessThanOrEqual(200);
      expect(result.coverInfo!.width).toBeGreaterThan(0);
      expect(result.placements.map(p => [p.id, p.state])).toEqual([
        ["t", "moved"],
        ["a-ok", "exact"],
        ["a-f8", "unplaced"],
      ]);
      expect(result.p0).toBe("page=1&char=0");
      expect(result.pMid).toMatch(/^page=2&char=/);
      expect(result.p1).toMatch(/^page=2&char=\d+$/);
      expect(result.liveCanvases).toBe(0);
      clean();
    });

    it("maps search offsets past blank pages to the non-empty page (F1)", async () => {
      await openCustom(
        [{ content: "" }, { content: text("Alpha beta", 72, 700, 14) }],
        { outline: [{ title: "BlankStart", page: 1 }, { title: "AlphaCh", page: 2 }] },
      );
      const hits = await book.page.evaluate(async () => {
        const res = [];
        for await (const h of window.harness.view!.search("Alpha", new AbortController().signal)) res.push(h);
        return res;
      });
      expect(hits).toHaveLength(1);
      expect(hits[0]).toMatchObject({
        at: { start: "page=2&char=0", end: "page=2&char=5" },
        pos: 0.5,
        chapter: "AlphaCh",
      });

      // Intermediate blank page.
      await openCustom(
        [
          { content: text("Foo", 72, 700, 14) },
          { content: "" },
          { content: text("Bar baz", 72, 700, 14) },
        ],
        { outline: [{ title: "Ch1", page: 1 }, { title: "Ch2", page: 2 }, { title: "Ch3", page: 3 }] },
      );
      const midHits = await book.page.evaluate(async () => {
        const res = [];
        for await (const h of window.harness.view!.search("Bar", new AbortController().signal)) res.push(h);
        return res;
      });
      expect(midHits).toHaveLength(1);
      expect(midHits[0]).toMatchObject({
        at: { start: "page=3&char=0", end: "page=3&char=3" },
        chapter: "Ch3",
      });
      expect(midHits[0]!.pos).toBeCloseTo(2 / 3, 2);
      clean();
    });

    it("retries openPdfFile placement after a transient page failure and caches once complete (F2)", async () => {
      book = await openPage(engine);
      const bytes = makePdf([
        { content: text("First page.", 72, 700, 14) },
        { content: text("Recovered quote on page two.", 72, 700, 14) },
      ]);
      const result = await book.page.evaluate<any>(`(async () => {
        const pdfjs = await import("/lib/pdfjs/build/pdf.mjs");
        const raw = Uint8Array.from(atob("${Buffer.from(bytes).toString("base64")}"), c => c.charCodeAt(0));
        const probe = await pdfjs.getDocument({ data: raw.slice() }).promise;
        const proto = Object.getPrototypeOf(probe);
        const realGetPage = proto.getPage;
        let page2Calls = 0;
        let failOnce = true;
        proto.getPage = function (num, ...rest) {
          if (num === 2) {
            page2Calls++;
            if (failOnce) {
              failOnce = false;
              return Promise.reject(new Error("transient"));
            }
          }
          return realGetPage.call(this, num, ...rest);
        };
        try {
          const file = await window.harness.openFile("pdf", raw.buffer);
          const hl = {
            id: "q2", quote: "Recovered quote on page two.", comment: "", color: "yellow",
            at: null, pos: null, before: "", after: "", chapter: null, created: "2026-01-01T00:00:00Z",
          };
          const first = await file.place([hl]);
          const callsAfterFirst = page2Calls;
          const second = await file.place([hl]);
          const callsAfterSecond = page2Calls;
          const third = await file.place([hl]);
          const callsAfterThird = page2Calls;
          file.destroy();
          return { first, second, third, callsAfterFirst, callsAfterSecond, callsAfterThird };
        } finally {
          proto.getPage = realGetPage;
          await probe.destroy();
        }
      })()`);

      expect(result.first).toEqual([{ id: "q2", state: "unplaced" }]);
      expect(result.callsAfterFirst).toBe(1);
      expect(result.second[0]).toMatchObject({ id: "q2", state: "moved" });
      expect((result.second[0] as any).at.start).toMatch(/^page=2&char=/);
      expect(result.callsAfterSecond).toBe(2);
      expect(result.third[0]).toMatchObject({ id: "q2", state: "moved" });
      expect(result.callsAfterThird).toBe(2);
      clean();
    });

    it("reports reading place from the horizontally visible column when zoomed (F3)", async () => {
      await openCustom(
        [{
          content: text("LeftColAlpha", 30, 700, 12) + text("RightColBeta", 420, 700, 12),
          size: [612, 792],
        }],
        undefined,
        { viewport: { width: 500, height: 600 } },
      );
      await show(1);
      await book.page.evaluate(() => window.harness.resize(4));
      await expect.poll(async () => (await book.textRects("RightColBeta")).length).toBeGreaterThan(0);
      await book.page.evaluate(() => {
        const scroller = document.querySelector(".ver-pdf")!;
        const [right] = window.testing.textRects("RightColBeta");
        const page = document.querySelector('[data-page="1"] .ver-pdf-page')!.getBoundingClientRect();
        scroller.scrollLeft = Math.max(0, right!.left - page.left - 20);
        scroller.scrollTop = Math.max(0, right!.top - page.top - 10);
      });
      await expect.poll(() => book.page.evaluate(() => window.harness.view!.place()?.at)).toMatch(/^page=1&char=(?:1[2-9]|2\d)$/);
      clean();
    });

    it("keeps the stationary corner on area crossover (F4) and reverts on pointercancel (F5)", async () => {
      await openCustom([{ content: text("Alpha beta gamma delta epsilon.", 72, 700, 14) }]);
      await show(1);
      const areaHl = highlight("a-cross", {
        area: true, quote: "Area on page 1",
        at: { start: "page=1&area=0.2,0.2", end: "page=1&area=0.6,0.5" }, pos: 0.2,
      });
      await book.show([areaHl]);
      await expect.poll(async () => (await book.highlights())["a-cross"]?.length ?? 0).toBe(1);

      // F4: drag start handle (x=0.2) across opposite edge (x=0.6) through 0.7 to 0.8.
      const res = await book.page.evaluate(() => {
        const adjusted: any[] = [];
        const session = window.harness.view!.adjust("a-cross", cap => adjusted.push(cap));
        const rect = document.querySelector('[data-page="1"] .ver-pdf-page')!.getBoundingClientRect();
        const startHandle = document.querySelector('[data-handle="start"]')!;
        const fire = (target: EventTarget, type: string, xFrac: number, yFrac: number, pointerId = 7) => {
          target.dispatchEvent(new PointerEvent(type, {
            bubbles: true, cancelable: true, button: 0, pointerId,
            clientX: rect.left + rect.width * xFrac,
            clientY: rect.top + rect.height * yFrac,
          }));
        };
        fire(startHandle, "pointerdown", 0.2, 0.2);
        fire(document, "pointermove", 0.7, 0.3);
        fire(document, "pointermove", 0.8, 0.4);
        fire(document, "pointerup", 0.8, 0.4);
        session.stop();
        return adjusted;
      });
      expect(res).toHaveLength(1);
      const [, startX] = /^page=1&area=([\d.]+),/.exec(res[0].at.start)!.map(Number);
      const [, endX] = /^page=1&area=([\d.]+),/.exec(res[0].at.end)!.map(Number);
      expect(startX).toBeCloseTo(0.6, 2);
      expect(endX).toBeCloseTo(0.8, 2);

      // F5 (area): pointercancel does not invoke listener and reverts rendered box.
      const areaBefore = (await book.highlights())["a-cross"]![0]!;
      const areaCancelCount = await book.page.evaluate(() => {
        const adjusted: any[] = [];
        const session = window.harness.view!.adjust("a-cross", cap => adjusted.push(cap));
        const rect = document.querySelector('[data-page="1"] .ver-pdf-page')!.getBoundingClientRect();
        const startHandle = document.querySelector('[data-handle="start"]')!;
        const fire = (target: EventTarget, type: string, xFrac: number, yFrac: number) => {
          target.dispatchEvent(new PointerEvent(type, {
            bubbles: true, cancelable: true, button: 0, pointerId: 8,
            clientX: rect.left + rect.width * xFrac,
            clientY: rect.top + rect.height * yFrac,
          }));
        };
        fire(startHandle, "pointerdown", 0.2, 0.2);
        fire(document, "pointermove", 0.9, 0.8);
        fire(document, "pointercancel", 0.9, 0.8);
        const afterCancel = window.testing.highlights()["a-cross"]![0]!;
        session.stop();
        return { count: adjusted.length, afterCancel };
      });
      expect(areaCancelCount.count).toBe(0);
      expect(areaCancelCount.afterCancel.left).toBeCloseTo(areaBefore.left, 1);
      expect(areaCancelCount.afterCancel.right).toBeCloseTo(areaBefore.right, 1);

      // F5 (text): pointercancel does not invoke listener and reverts rendered box.
      await book.select("Alpha beta");
      const textCap = (await book.capture())!;
      await book.page.evaluate(() => window.harness.view!.clearSelection());
      await book.show([highlight("t-cancel", textCap)]);
      await expect.poll(async () => (await book.highlights())["t-cancel"]?.length ?? 0).toBe(1);
      const textBefore = (await book.highlights())["t-cancel"]![0]!;
      const textCancelCount = await book.page.evaluate(() => {
        const adjusted: any[] = [];
        const session = window.harness.view!.adjust("t-cancel", cap => adjusted.push(cap));
        const endHandle = document.querySelector('[data-handle="end"]')!;
        const endRect = endHandle.getBoundingClientRect();
        const cx = endRect.left + endRect.width / 2;
        const cy = endRect.top + endRect.height / 2;
        endHandle.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true, button: 0, pointerId: 9, clientX: cx, clientY: cy }));
        document.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, cancelable: true, button: 0, pointerId: 9, clientX: cx + 100, clientY: cy }));
        document.dispatchEvent(new PointerEvent("pointercancel", { bubbles: true, cancelable: true, button: 0, pointerId: 9, clientX: cx + 100, clientY: cy }));
        const afterCancel = window.testing.highlights()["t-cancel"]![0]!;
        session.stop();
        return { count: adjusted.length, afterCancel };
      });
      expect(textCancelCount.count).toBe(0);
      expect(textCancelCount.afterCancel.right).toBeCloseTo(textBefore.right, 1);
      clean();
    });

    it("matches Greek uppercase, medial sigma, and final sigma in search (F6)", async () => {
      await openCustom([{ content: text("OS", 72, 700, 14) }], { greek: true });
      const results = await book.page.evaluate(async () => {
        const out: Record<string, any[]> = {};
        for (const query of ["\u039f\u03a3", "\u03bf\u03c2", "\u03bf\u03c3"]) {
          const hits = [];
          for await (const h of window.harness.view!.search(query, new AbortController().signal)) hits.push(h);
          out[query] = hits;
        }
        return out;
      });
      for (const query of ["\u039f\u03a3", "\u03bf\u03c2", "\u03bf\u03c3"]) {
        expect(results[query]).toHaveLength(1);
        expect(results[query]![0].at).toEqual({ start: "page=1&char=0", end: "page=1&char=2" });
      }
      clean();
    });

    it("lands text and area targets near the bottom of the final page in the upper third clear of bars (F7)", async () => {
      book = await openPage(engine, { viewport: { width: 600, height: 700 } });
      await book.page.evaluate(() => {
        window.harness.ui.setRoom(document.querySelector("#book")!, { top: 56, bottom: 64 });
      });
      const bytes = makePdf([
        { content: text("Page one.", 72, 700, 14) },
        { content: text("Bottom target line on final page.", 72, 60, 14) },
      ]);
      book.info = await book.page.evaluate(async data => {
        const raw = Uint8Array.from(atob(data), c => c.charCodeAt(0));
        return window.harness.create("pdf").open(raw.buffer, window.harness.appearance);
      }, Buffer.from(bytes).toString("base64"));

      const textQuote = "Bottom target line on final page.";
      const textHl = highlight("end-text", {
        quote: textQuote,
        at: { start: "page=2&char=0", end: `page=2&char=${textQuote.length}` },
        pos: 0.95,
      });
      const areaHl = highlight("end-area", {
        area: true,
        quote: "Area on page 2",
        at: { start: "page=2&area=0.2,0.88", end: "page=2&area=0.6,0.96" },
        pos: 0.94,
      });
      expect((await book.show([textHl, areaHl])).map(p => p.state)).toEqual(["exact", "exact"]);

      const upperThird = 56 + (700 - 56 - 64) / 3;
      await book.page.evaluate(at => window.harness.view!.goTo(at), textHl.at!);
      await expect.poll(async () => (await book.highlights())["end-text"]?.[0]?.top ?? -1).toBeGreaterThanOrEqual(56);
      const textTop = (await book.highlights())["end-text"]![0]!.top;
      expect(textTop).toBeLessThanOrEqual(upperThird);

      await book.page.evaluate(at => window.harness.view!.goTo(at), areaHl.at!);
      await expect.poll(async () => (await book.highlights())["end-area"]?.[0]?.top ?? -1).toBeGreaterThanOrEqual(56);
      const areaTop = (await book.highlights())["end-area"]![0]!.top;
      expect(areaTop).toBeLessThanOrEqual(upperThird);
      clean();
    });

    it("keeps end-of-book place and progress after goTo(1) below final text (F9)", async () => {
      const oneLine = "Only page text ending high.";
      await openCustom(
        [{ content: text(oneLine, 72, 250, 14), size: [612, 800] }],
        undefined,
        { viewport: { width: 500, height: 464 } },
      );
      await show(1);
      await book.page.evaluate(() => window.harness.view!.goTo(1));
      await expect.poll(() => book.page.evaluate(() => window.harness.view!.place()?.pos)).toBe(1);
      const oneResult = await book.page.evaluate(async () => {
        const s = document.querySelector(".ver-pdf")!;
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
        const place = window.harness.view!.place()!;
        const beforeTop = s.scrollTop;
        await window.harness.view!.goTo(place.at);
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
        return { place, beforeTop, afterTop: s.scrollTop, afterPlace: window.harness.view!.place()! };
      });
      expect(oneResult.place.at).toMatch(/^page=1&area=/);
      expect(oneResult.place).toMatchObject({ pos: 1, page: { number: 1, total: 1 } });
      expect(Math.abs(oneResult.afterTop - oneResult.beforeTop)).toBeLessThanOrEqual(2);
      expect(oneResult.afterPlace.pos).toBe(1);

      const lastLine = "Final page ending high.";
      await openCustom(
        [
          { content: text("First page.", 72, 700, 14), size: [612, 800] },
          { content: text(lastLine, 72, 250, 14), size: [612, 800] },
        ],
        undefined,
        { viewport: { width: 500, height: 464 } },
      );
      await show(1);
      await book.page.evaluate(() => window.harness.view!.goTo(1));
      await expect.poll(() => book.page.evaluate(() => window.harness.view!.place()?.pos)).toBe(1);
      const twoResult = await book.page.evaluate(async () => {
        const s = document.querySelector(".ver-pdf")!;
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
        const place = window.harness.view!.place()!;
        const beforeTop = s.scrollTop;
        await window.harness.view!.goTo(place.at);
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
        return { place, beforeTop, afterTop: s.scrollTop, afterPlace: window.harness.view!.place()! };
      });
      expect(twoResult.place.at).toMatch(/^page=2&area=/);
      expect(twoResult.place).toMatchObject({ pos: 1, page: { number: 2, total: 2 } });
      expect(Math.abs(twoResult.afterTop - twoResult.beforeTop)).toBeLessThanOrEqual(2);
      expect(twoResult.afterPlace.pos).toBe(1);
      clean();
    });

    it("does not render offscreen pages during search or readAll when crop is enabled (F10)", async () => {
      book = await openPage(engine, { viewport: { width: 500, height: 564 } });
      const target = "Deep target phrase on page six.";
      const fullPage = (label: string) =>
        text(label, 60, 730, 14) + text("Left edge", 60, 400, 14) + text("Right", 500, 400, 14) + text("Bottom line.", 60, 70, 14);
      const bytes = makePdf([
        { content: fullPage("Page one content."), size: [600, 800] },
        { content: fullPage("Page two content."), size: [600, 800] },
        { content: fullPage("Page three content."), size: [600, 800] },
        { content: fullPage("Page four content."), size: [600, 800] },
        { content: fullPage("Page five content."), size: [600, 800] },
        { content: fullPage(target), size: [600, 800] },
      ]);
      const result = await book.page.evaluate<any>(`(async () => {
        const pdfjs = await import("/lib/pdfjs/build/pdf.mjs");
        const raw = Uint8Array.from(atob("${Buffer.from(bytes).toString("base64")}"), c => c.charCodeAt(0));
        const probe = await pdfjs.getDocument({ data: raw.slice() }).promise;
        const proto = Object.getPrototypeOf(probe);
        const realGetPage = proto.getPage;
        const renderCounts = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0, 6: 0 };
        const wrapped = new WeakSet();
        proto.getPage = async function (num, ...rest) {
          const page = await realGetPage.call(this, num, ...rest);
          if (!wrapped.has(page)) {
            wrapped.add(page);
            const realRender = page.render;
            page.render = function (...args) {
              if (num in renderCounts) renderCounts[num]++;
              return realRender.apply(this, args);
            };
          }
          return page;
        };
        try {
          const view = window.harness.create("pdf");
          await view.open(raw.buffer, { ...window.harness.appearance, crop: true });
          const deadline = performance.now() + 5000;
          while (!document.querySelector('[data-page="1"] canvas') && performance.now() < deadline) {
            await new Promise(r => setTimeout(r, 20));
          }
          const hits = [];
          for await (const h of view.search("${target}", new AbortController().signal)) hits.push(h);
          const placements = await view.setHighlights([{
            id: "u6", quote: "${target}", comment: "", color: "yellow",
            at: null, pos: 0.9, before: "", after: "", chapter: null, created: "2026-01-01T00:00:00Z",
          }]);
          await new Promise(r => setTimeout(r, 150));
          return { hits, placements, renderCounts };
        } finally {
          proto.getPage = realGetPage;
          await probe.destroy();
        }
      })()`);

      expect(result.hits).toHaveLength(1);
      expect(result.hits[0].at.start).toMatch(/^page=6&/);
      expect(result.placements).toEqual([expect.objectContaining({ id: "u6", state: "moved" })]);
      expect(result.renderCounts[1]).toBeGreaterThan(0);
      expect(result.renderCounts[4]).toBe(0);
      expect(result.renderCounts[5]).toBe(0);
      expect(result.renderCounts[6]).toBe(0);
      clean();
    });

    it("preserves off-center horizontal pinch focal point on commit (F11)", async () => {
      book = await openPage(engine, { viewport: { width: 416, height: 664 }, hasTouch: true });
      const bytes = makePdf([{ content: text("Off center pinch test page.", 72, 600, 14), size: [600, 800] }]);
      book.info = await book.page.evaluate(async data => {
        const raw = Uint8Array.from(atob(data), c => c.charCodeAt(0));
        return window.harness.create("pdf").open(raw.buffer, window.harness.appearance);
      }, Buffer.from(bytes).toString("base64"));
      await show(1);
      const before = await book.page.evaluate(() => {
        (window as any).zooms = [];
        window.harness.view!.onZoom!(z => (window as any).zooms.push(z));
        const r = document.querySelector('[data-page="1"] .ver-pdf-page')!.getBoundingClientRect();
        return { width: r.width, fracX: (300 - r.left) / r.width };
      });
      await book.pinch({ x: 300, y: 300 }, 60, 120);
      await expect.poll(() => book.page.evaluate(() => (window as any).zooms.length)).toBeGreaterThan(0);
      await expect.poll(() => book.page.evaluate(() => document.querySelector('[data-page="1"] .ver-pdf-page')!.getBoundingClientRect().width)).toBeGreaterThan(before.width * 1.5);
      const screenXAfter = await book.page.evaluate(fracX => {
        const r = document.querySelector('[data-page="1"] .ver-pdf-page')!.getBoundingClientRect();
        return r.left + fracX * r.width;
      }, before.fracX);
      expect(Math.abs(screenXAfter - 300)).toBeLessThan(3);
      clean();
    });

    it("keeps margin area highlights visible, navigable, and adjustable when crop is enabled (F12)", async () => {
      book = await openPage(engine, { viewport: { width: 500, height: 664 } });
      await book.page.evaluate(() => {
        window.harness.ui.setRoom(document.querySelector("#book")!, { top: 56, bottom: 64 });
      });
      const centerText = "Centered text.";
      const bytes = makePdf([{ content: text(centerText, 140, 400, 14), size: [400, 800] }]);
      book.info = await book.page.evaluate(async data => {
        const raw = Uint8Array.from(atob(data), c => c.charCodeAt(0));
        return window.harness.create("pdf").open(raw.buffer, { ...window.harness.appearance, crop: true });
      }, Buffer.from(bytes).toString("base64"));
      await show(1);

      const textHl = highlight("center-t", {
        quote: centerText,
        at: { start: "page=1&char=0", end: `page=1&char=${centerText.length}` },
        pos: 0.5,
      });
      const areaHl = highlight("margin-area", {
        area: true,
        quote: "Area on page 1",
        at: { start: "page=1&area=0.08,0.08", end: "page=1&area=0.18,0.16" },
        pos: 0.1,
      });
      expect((await book.show([textHl, areaHl])).map(p => p.state)).toEqual(["exact", "exact"]);
      await expect.poll(async () => (await book.highlights())["margin-area"]?.length ?? 0).toBe(1);

      const upperThird = 56 + (600 - 56 - 64) / 3;
      await book.page.evaluate(at => window.harness.view!.goTo(at), areaHl.at!);
      await expect.poll(async () => (await book.highlights())["margin-area"]?.[0]?.top ?? -1).toBeGreaterThanOrEqual(56 - 1);

      const geometry = await book.page.evaluate(() => {
        const pageRect = document.querySelector('[data-page="1"] .ver-pdf-page')!.getBoundingClientRect();
        const areaBox = window.testing.highlights()["margin-area"]![0]!;
        const session = window.harness.view!.adjust("margin-area", () => {});
        const handles = [...document.querySelectorAll(".ver-pdf-handle")].map(el => {
          const r = el.getBoundingClientRect();
          return { cx: (r.left + r.right) / 2, cy: (r.top + r.bottom) / 2 };
        });
        session.stop();
        const textRects = window.testing.textRects("Centered text.");
        const textBox = window.testing.highlights()["center-t"]?.[0] ?? null;
        return { pageRect: pageRect.toJSON(), areaBox, handles, textRect: textRects[0] ?? null, textBox };
      });

      expect(geometry.areaBox.left).toBeGreaterThanOrEqual(geometry.pageRect.left - 1);
      expect(geometry.areaBox.right).toBeLessThanOrEqual(geometry.pageRect.right + 1);
      expect(geometry.areaBox.top).toBeGreaterThanOrEqual(geometry.pageRect.top - 1);
      expect(geometry.areaBox.bottom).toBeLessThanOrEqual(geometry.pageRect.bottom + 1);
      expect(geometry.areaBox.left).toBeGreaterThanOrEqual(0);
      expect(geometry.areaBox.right).toBeLessThanOrEqual(500);
      expect(geometry.areaBox.top).toBeLessThanOrEqual(upperThird);
      expect(geometry.areaBox.bottom).toBeLessThanOrEqual(600);

      expect(geometry.handles).toHaveLength(2);
      for (const h of geometry.handles) {
        expect(h.cx).toBeGreaterThanOrEqual(geometry.pageRect.left - 1);
        expect(h.cx).toBeLessThanOrEqual(geometry.pageRect.right + 1);
        expect(h.cy).toBeGreaterThanOrEqual(geometry.pageRect.top - 1);
        expect(h.cy).toBeLessThanOrEqual(geometry.pageRect.bottom + 1);
        expect(h.cx).toBeGreaterThanOrEqual(0);
        expect(h.cx).toBeLessThanOrEqual(500);
        expect(h.cy).toBeGreaterThanOrEqual(0);
        expect(h.cy).toBeLessThanOrEqual(600);
      }

      expect(geometry.textRect).not.toBeNull();
      expect(geometry.textBox).not.toBeNull();
      expect(Math.abs(geometry.textRect!.left - geometry.textBox!.left)).toBeLessThan(1.5);
      expect(Math.abs(geometry.textRect!.top - geometry.textBox!.top)).toBeLessThan(1.5);
      clean();
    });

    it("drops stale delayed text adjustment callbacks when a newer drop completes first (F13)", async () => {
      book = await openPage(engine, { viewport: { width: 700, height: 864 } });
      const bytes = makePdf([
        { content: text("Page one context.", 72, 100, 14), size: [612, 200] },
        { content: text("Page two start text.", 72, 100, 14), size: [612, 200] },
        { content: text("Page three middle text.", 72, 100, 14), size: [612, 200] },
        { content: text("Page four end text.", 72, 100, 14), size: [612, 200] },
        { content: text("Page five after text.", 72, 100, 14), size: [612, 200] },
      ]);
      const result = await book.page.evaluate<any>(`(async () => {
        const pdfjs = await import("/lib/pdfjs/build/pdf.mjs");
        const raw = Uint8Array.from(atob("${Buffer.from(bytes).toString("base64")}"), c => c.charCodeAt(0));
        const probe = await pdfjs.getDocument({ data: raw.slice() }).promise;
        const proto = Object.getPrototypeOf(probe);
        const realGetPage = proto.getPage;
        let page1Mode = "fail";
        let resolvePage1 = null;
        let deferredStarted = false;
        proto.getPage = function (num, ...rest) {
          if (num === 1) {
            if (page1Mode === "fail") return Promise.reject(new Error("initial fail"));
            if (page1Mode === "defer") {
              deferredStarted = true;
              const doc = this;
              return new Promise(resolve => {
                resolvePage1 = () => resolve(realGetPage.call(doc, num, ...rest));
              });
            }
          }
          return realGetPage.call(this, num, ...rest);
        };
        try {
          const view = window.harness.create("pdf");
          await view.open(raw.buffer, window.harness.appearance);
          await view.goTo({ start: "page=3&char=0", end: "page=3&char=5" });
          const deadline = performance.now() + 5000;
          while ([2, 3, 4].some(p => !document.querySelector('[data-page="' + p + '"] .ver-pdf-text')) && performance.now() < deadline) {
            await new Promise(r => setTimeout(r, 20));
          }
          const hl = {
            id: "span24", quote: "Page two start text.\\nPage three middle text.\\nPage four",
            comment: "", color: "yellow",
            at: { start: "page=2&char=0", end: "page=4&char=9" },
            pos: 0.2, before: "", after: "", chapter: null, created: "2026-01-01T00:00:00Z",
          };
          const placements = await view.setHighlights([hl]);
          // Ensure pages 2, 3, 4, 5 are cached while page 1 remains failed (null).
          await new Promise(r => setTimeout(r, 150));

          page1Mode = "defer";
          const adjusted = [];
          const session = view.adjust("span24", cap => adjusted.push(cap));
          const startHandle = document.querySelector('[data-handle="start"]');
          const sr = startHandle.getBoundingClientRect();
          const sx = (sr.left + sr.right) / 2;
          const sy = (sr.top + sr.bottom) / 2;

          // Drop #1: start stays on page 2, triggering deferred load(1).
          startHandle.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true, button: 0, pointerId: 11, clientX: sx, clientY: sy }));
          document.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, cancelable: true, button: 0, pointerId: 11, clientX: sx, clientY: sy }));
          const startedAfterDrop1 = deferredStarted;

          // Drop #2: move start handle to page 3 (pages 2-5 already loaded, emits immediately).
          const p3Rect = window.testing.textRects("Page three middle text.")[0];
          const p3x = p3Rect.left + 4;
          const p3y = (p3Rect.top + p3Rect.bottom) / 2;
          startHandle.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true, button: 0, pointerId: 12, clientX: sx, clientY: sy }));
          document.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, cancelable: true, button: 0, pointerId: 12, clientX: p3x, clientY: p3y }));
          document.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, cancelable: true, button: 0, pointerId: 12, clientX: p3x, clientY: p3y }));
          const countAfterDrop2 = adjusted.length;
          const startAfterDrop2 = adjusted[0]?.at?.start ?? null;

          // Resolve the stale page-1 load from drop #1.
          if (resolvePage1) resolvePage1();
          await new Promise(r => setTimeout(r, 100));
          session.stop();
          return {
            placements, startedAfterDrop1, countAfterDrop2, startAfterDrop2,
            finalCount: adjusted.length, finalStart: adjusted.at(-1)?.at?.start ?? null,
          };
        } finally {
          proto.getPage = realGetPage;
          await probe.destroy();
        }
      })()`);

      expect(result.placements).toEqual([{ id: "span24", state: "exact" }]);
      expect(result.startedAfterDrop1).toBe(true);
      expect(result.countAfterDrop2).toBe(1);
      expect(result.startAfterDrop2).toMatch(/^page=3&/);
      expect(result.finalCount).toBe(1);
      expect(result.finalStart).toMatch(/^page=3&/);
      clean();
    });

    it("never matches across a failed page in search (F14)", async () => {
      book = await openPage(engine);
      const bytes = makePdf([
        { content: text("Alpha bridge", 72, 700, 14) },
        { content: text("Hidden middle", 72, 700, 14) },
        { content: text("gap omega. Alpha tail.", 72, 700, 14) },
      ]);
      const result = await book.page.evaluate<any>(`(async () => {
        const pdfjs = await import("/lib/pdfjs/build/pdf.mjs");
        const raw = Uint8Array.from(atob("${Buffer.from(bytes).toString("base64")}"), c => c.charCodeAt(0));
        const probe = await pdfjs.getDocument({ data: raw.slice() }).promise;
        const proto = Object.getPrototypeOf(probe);
        const realGetPage = proto.getPage;
        proto.getPage = function (num, ...rest) {
          if (num === 2) return Promise.reject(new Error("page 2 failed"));
          return realGetPage.call(this, num, ...rest);
        };
        try {
          const view = window.harness.create("pdf");
          await view.open(raw.buffer, window.harness.appearance);
          const across = [];
          for await (const h of view.search("bridge gap", new AbortController().signal)) across.push(h);
          const alpha = [];
          for await (const h of view.search("Alpha", new AbortController().signal)) alpha.push(h);
          return { across, alpha };
        } finally {
          proto.getPage = realGetPage;
          await probe.destroy();
        }
      })()`);

      expect(result.across).toHaveLength(0);
      expect(result.alpha).toHaveLength(2);
      expect(result.alpha[0].at.start).toMatch(/^page=1&/);
      expect(result.alpha[1].at.start).toMatch(/^page=3&/);
      clean();
    });

    it("opens a cropped book with a sparse title page at the top of page 1 (F15)", async () => {
      book = await openPage(engine, { viewport: { width: 416, height: 664 } });
      const bytes = makePdf([
        { content: text("Title", 110, 740, 14), size: [400, 800] },
        { content: text("Second page text.", 72, 700, 14), size: [400, 800] },
        { content: text("Third page text.", 72, 700, 14), size: [400, 800] },
      ]);
      book.info = await book.page.evaluate(async data => {
        const raw = Uint8Array.from(atob(data), c => c.charCodeAt(0));
        return window.harness.create("pdf").open(raw.buffer, { ...window.harness.appearance, crop: true });
      }, Buffer.from(bytes).toString("base64"));

      await expect.poll(async () => (await book.textRects("Title")).length).toBeGreaterThan(0);
      const state = await book.page.evaluate(() => ({
        scrollTop: document.querySelector(".ver-pdf")!.scrollTop,
        place: window.harness.view!.place(),
        rect: window.testing.textRects("Title")[0] ?? null,
      }));
      expect(state.scrollTop).toBeLessThan(10);
      expect(state.place?.page).toEqual({ number: 1, total: 3 });
      expect(state.rect).not.toBeNull();
      expect(state.rect!.top).toBeGreaterThanOrEqual(0);
      expect(state.rect!.bottom).toBeLessThanOrEqual(600);
      clean();
    });

    it("navigates to the cropped page with goTo(number) when content starts below the original top (F16)", async () => {
      book = await openPage(engine, { viewport: { width: 416, height: 664 } });
      const bytes = makePdf([
        { content: text("Page one.", 110, 700, 14), size: [400, 800] },
        { content: text("Middle page two.", 110, 400, 14), size: [400, 800] },
        { content: text("Page three.", 110, 120, 14), size: [400, 800] },
      ]);
      book.info = await book.page.evaluate(async data => {
        const raw = Uint8Array.from(atob(data), c => c.charCodeAt(0));
        return window.harness.create("pdf").open(raw.buffer, { ...window.harness.appearance, crop: true });
      }, Buffer.from(bytes).toString("base64"));

      // First jump before page 2 has been loaded/cropped.
      await book.page.evaluate(() => window.harness.view!.goTo(1 / 3));
      await expect.poll(async () => (await book.textRects("Middle page two.")).length).toBeGreaterThan(0);
      const firstJump = await book.page.evaluate(() => ({
        scrollTop: document.querySelector(".ver-pdf")!.scrollTop,
        place: window.harness.view!.place(),
        rect: window.testing.textRects("Middle page two.")[0] ?? null,
      }));
      expect(firstJump.scrollTop).toBeGreaterThan(0);
      expect(firstJump.place?.page).toEqual({ number: 2, total: 3 });
      expect(firstJump.rect!.top).toBeGreaterThanOrEqual(0);
      expect(firstJump.rect!.bottom).toBeLessThanOrEqual(600);

      // Jump back to page 1, then jump again with page 2 already cropped.
      await book.page.evaluate(() => window.harness.view!.goTo(0));
      await expect.poll(() => book.page.evaluate(() => window.harness.view!.place()?.page?.number)).toBe(1);
      await book.page.evaluate(() => window.harness.view!.goTo(1 / 3));
      await expect.poll(() => book.page.evaluate(() => window.harness.view!.place()?.page?.number)).toBe(2);
      const secondJump = await book.page.evaluate(() => ({
        scrollTop: document.querySelector(".ver-pdf")!.scrollTop,
        place: window.harness.view!.place(),
        rect: window.testing.textRects("Middle page two.")[0] ?? null,
      }));
      expect(secondJump.scrollTop).toBeGreaterThan(0);
      expect(secondJump.place?.page).toEqual({ number: 2, total: 3 });
      expect(secondJump.rect).not.toBeNull();
      expect(secondJump.rect!.top).toBeGreaterThanOrEqual(0);
      expect(secondJump.rect!.bottom).toBeLessThanOrEqual(600);
      clean();
    });

    it("does not cache a text-only crop after a probe failure and recovers illustrations (F18)", async () => {
      const content = "0.2 0.2 0.2 rg 80 420 240 280 re f\n" + text("Caption.", 160, 100, 12);
      const bytes = makePdf([{ content, size: [400, 800] }]);
      const b64 = Buffer.from(bytes).toString("base64");

      // Sub-check A: transient probe render failure should not cache a text-only crop; retry succeeds after draw.
      book = await openPage(engine, { viewport: { width: 500, height: 900 } });
      const transient = await book.page.evaluate<any>(`(async () => {
        const pdfjs = await import("/lib/pdfjs/build/pdf.mjs");
        const raw = Uint8Array.from(atob("${b64}"), c => c.charCodeAt(0));
        const probe = await pdfjs.getDocument({ data: raw.slice() }).promise;
        const proto = Object.getPrototypeOf(probe);
        const realGetPage = proto.getPage;
        let failFirstRender = true;
        const wrapped = new WeakSet();
        proto.getPage = async function (num, ...rest) {
          const page = await realGetPage.call(this, num, ...rest);
          if (!wrapped.has(page)) {
            wrapped.add(page);
            const realRender = page.render;
            page.render = function (...args) {
              if (failFirstRender) {
                failFirstRender = false;
                return { promise: Promise.reject(new Error("transient probe failure")), cancel() {} };
              }
              return realRender.apply(this, args);
            };
          }
          return page;
        };
        try {
          const view = window.harness.create("pdf");
          await view.open(raw.buffer, { ...window.harness.appearance, crop: true });
          const deadline = performance.now() + 8000;
          let ratio = 0;
          while (performance.now() < deadline) {
            const pageEl = document.querySelector('[data-page="1"] .ver-pdf-page');
            const canvas = document.querySelector('[data-page="1"] canvas');
            if (pageEl && canvas) {
              const r = pageEl.getBoundingClientRect();
              ratio = r.height / Math.max(1, r.width);
              if (ratio > 2.15 && window.testing.textRects("Caption.").length > 0) break;
            }
            await new Promise(r => setTimeout(r, 40));
          }
          // Let cropped canvas finish drawing if rearrange just occurred.
          await new Promise(r => setTimeout(r, 200));
          const canvas = document.querySelector('[data-page="1"] canvas');
          let hasDark = false;
          if (canvas && canvas.width > 0 && canvas.height > 0) {
            const ctx = canvas.getContext("2d");
            const data = ctx.getImageData(0, 0, canvas.width, Math.floor(canvas.height * 0.6)).data;
            for (let i = 0; i < data.length; i += 4) {
              if (data[i] < 120) { hasDark = true; break; }
            }
          }
          const pageEl = document.querySelector('[data-page="1"] .ver-pdf-page');
          const finalRect = pageEl.getBoundingClientRect();
          return {
            ratio: finalRect.height / Math.max(1, finalRect.width),
            hasDark,
            hasCaption: window.testing.textRects("Caption.").length > 0,
            failedProbeRan: !failFirstRender,
          };
        } finally {
          proto.getPage = realGetPage;
          await probe.destroy();
        }
      })()`);
      expect(transient.failedProbeRan).toBe(true);
      expect(transient.ratio).toBeGreaterThan(2.15);
      expect(transient.hasDark).toBe(true);
      expect(transient.hasCaption).toBe(true);
      clean();

      // Sub-check B: missing 2d context on tiny probe canvas leaves page uncropped with illustration visible.
      book = await openPage(engine, { viewport: { width: 500, height: 900 } });
      const noCtx = await book.page.evaluate<any>(`(async () => {
        const raw = Uint8Array.from(atob("${b64}"), c => c.charCodeAt(0));
        const realGetContext = HTMLCanvasElement.prototype.getContext;
        HTMLCanvasElement.prototype.getContext = function (type, ...args) {
          if (type === "2d" && this.width > 0 && this.width <= 160) return null;
          return realGetContext.call(this, type, ...args);
        };
        try {
          const view = window.harness.create("pdf");
          await view.open(raw.buffer, { ...window.harness.appearance, crop: true });
          const deadline = performance.now() + 8000;
          while (performance.now() < deadline) {
            if (document.querySelector('[data-page="1"] canvas') && window.testing.textRects("Caption.").length > 0) break;
            await new Promise(r => setTimeout(r, 40));
          }
          const canvas = document.querySelector('[data-page="1"] canvas');
          let hasDark = false;
          if (canvas && canvas.width > 0 && canvas.height > 0) {
            const ctx = realGetContext.call(canvas, "2d");
            const data = ctx.getImageData(0, 0, canvas.width, Math.floor(canvas.height * 0.6)).data;
            for (let i = 0; i < data.length; i += 4) {
              if (data[i] < 120) { hasDark = true; break; }
            }
          }
          const pageEl = document.querySelector('[data-page="1"] .ver-pdf-page');
          const r = pageEl.getBoundingClientRect();
          return { ratio: r.height / Math.max(1, r.width), hasDark, hasCaption: window.testing.textRects("Caption.").length > 0 };
        } finally {
          HTMLCanvasElement.prototype.getContext = realGetContext;
        }
      })()`);
      expect(noCtx.ratio).toBeCloseTo(2, 1);
      expect(noCtx.hasDark).toBe(true);
      expect(noCtx.hasCaption).toBe(true);
      clean();
    });

    it("re-layouts mounted canvas, text layer, and highlights on aspect-preserving crop retry (F19)", async () => {
      const bytes = makePdf([{ content: text("Top", 95, 740, 14), size: [400, 800] }]);
      const b64 = Buffer.from(bytes).toString("base64");

      // Measure uncropped width of "Top" first.
      book = await openPage(engine, { viewport: { width: 416, height: 664 } });
      await book.page.evaluate(async data => {
        const raw = Uint8Array.from(atob(data), c => c.charCodeAt(0));
        await window.harness.create("pdf").open(raw.buffer, { ...window.harness.appearance, crop: false });
      }, b64);
      await expect.poll(async () => (await book.textRects("Top")).length).toBeGreaterThan(0);
      const uncroppedWidth = await book.page.evaluate(() => {
        const r = window.testing.textRects("Top")[0]!;
        return r.right - r.left;
      });
      clean();

      // Open with crop enabled and fail the first render so initial probeCrop fails, then onDrawn retries.
      book = await openPage(engine, { viewport: { width: 416, height: 664 } });
      const result = await book.page.evaluate<any>(`(async () => {
        const pdfjs = await import("/lib/pdfjs/build/pdf.mjs");
        const raw = Uint8Array.from(atob("${b64}"), c => c.charCodeAt(0));
        const probe = await pdfjs.getDocument({ data: raw.slice() }).promise;
        const proto = Object.getPrototypeOf(probe);
        const realGetPage = proto.getPage;
        let failFirst = true;
        const wrapped = new WeakSet();
        proto.getPage = async function (num, ...rest) {
          const page = await realGetPage.call(this, num, ...rest);
          if (!wrapped.has(page)) {
            wrapped.add(page);
            const realRender = page.render;
            page.render = function (...args) {
              if (failFirst) {
                failFirst = false;
                return { promise: Promise.reject(new Error("transient probe failure")), cancel() {} };
              }
              return realRender.apply(this, args);
            };
          }
          return page;
        };
        try {
          const view = window.harness.create("pdf");
          await view.open(raw.buffer, { ...window.harness.appearance, crop: true });
          const deadline = performance.now() + 8000;
          let croppedWidth = 0;
          while (performance.now() < deadline) {
            const rects = window.testing.textRects("Top");
            if (rects.length && document.querySelector('[data-page="1"] canvas')) {
              croppedWidth = rects[0].right - rects[0].left;
              if (croppedWidth > ${uncroppedWidth} * 2) break;
            }
            await new Promise(r => setTimeout(r, 40));
          }
          const hl = {
            id: "top-hl", quote: "Top", comment: "", color: "yellow",
            at: { start: "page=1&char=0", end: "page=1&char=3" },
            pos: 0, before: "", after: "", chapter: null, created: "2026-01-01T00:00:00Z",
          };
          const placements = await view.setHighlights([hl]);
          // Wait for cropped canvas redraw to settle.
          await new Promise(r => setTimeout(r, 250));
          const textRect = window.testing.textRects("Top")[0] ?? null;
          const hlRect = window.testing.highlights()["top-hl"]?.[0] ?? null;
          const canvas = document.querySelector('[data-page="1"] canvas');
          let darkNearText = false;
          if (canvas && textRect && canvas.width > 0 && canvas.height > 0) {
            const cr = canvas.getBoundingClientRect();
            const sx = canvas.width / cr.width;
            const sy = canvas.height / cr.height;
            const x = Math.max(0, Math.floor((textRect.left - cr.left) * sx) - 2);
            const y = Math.max(0, Math.floor((textRect.top - cr.top) * sy) - 2);
            const w = Math.min(canvas.width - x, Math.ceil((textRect.right - textRect.left) * sx) + 4);
            const h = Math.min(canvas.height - y, Math.ceil((textRect.bottom - textRect.top) * sy) + 4);
            if (w > 0 && h > 0) {
              const data = canvas.getContext("2d").getImageData(x, y, w, h).data;
              for (let i = 0; i < data.length; i += 4) {
                if (data[i] < 160) { darkNearText = true; break; }
              }
            }
          }
          return { failedFirst: !failFirst, croppedWidth, placements, textRect, hlRect, darkNearText };
        } finally {
          proto.getPage = realGetPage;
          await probe.destroy();
        }
      })()`);

      expect(result.failedFirst).toBe(true);
      expect(result.croppedWidth).toBeGreaterThan(uncroppedWidth * 2);
      expect(result.placements).toEqual([{ id: "top-hl", state: "exact" }]);
      expect(result.textRect).not.toBeNull();
      expect(result.hlRect).not.toBeNull();
      expect(Math.abs(result.textRect.left - result.hlRect.left)).toBeLessThan(1.5);
      expect(Math.abs(result.textRect.top - result.hlRect.top)).toBeLessThan(1.5);
      expect(result.darkNearText).toBe(true);
      clean();
    });

    it("clears stale uncropped canvas when crop replacement render fails and recovers on crop change (F20)", async () => {
      book = await openPage(engine, { viewport: { width: 416, height: 664 } });
      const bytes = makePdf([{ content: text("Cropped target.", 140, 400, 14), size: [400, 800] }]);
      const b64 = Buffer.from(bytes).toString("base64");

      const result = await book.page.evaluate<any>(`(async () => {
        const pdfjs = await import("/lib/pdfjs/build/pdf.mjs");
        const raw = Uint8Array.from(atob("${b64}"), c => c.charCodeAt(0));
        const probe = await pdfjs.getDocument({ data: raw.slice() }).promise;
        const proto = Object.getPrototypeOf(probe);
        const realGetPage = proto.getPage;
        let failCroppedPainter = false;
        const wrapped = new WeakSet();
        proto.getPage = async function (num, ...rest) {
          const page = await realGetPage.call(this, num, ...rest);
          if (!wrapped.has(page)) {
            wrapped.add(page);
            const realRender = page.render;
            page.render = function (...args) {
              const cw = args[0]?.canvasContext?.canvas?.width ?? 0;
              if (failCroppedPainter && cw > 160) {
                return { promise: Promise.reject(new Error("crop render failed")), cancel() {} };
              }
              return realRender.apply(this, args);
            };
          }
          return page;
        };
        try {
          const view = window.harness.create("pdf");
          await view.open(raw.buffer, { ...window.harness.appearance, crop: false });
          const deadline = performance.now() + 8000;
          while (performance.now() < deadline) {
            if (document.querySelector('[data-page="1"] canvas') && window.testing.textRects("Cropped target.").length > 0) break;
            await new Promise(r => setTimeout(r, 30));
          }
          const hadInitialCanvas = !!document.querySelector('[data-page="1"] canvas');

          // Switch crop on and fail the replacement Painter render (while probeCrop succeeds).
          failCroppedPainter = true;
          await view.setAppearance({ ...window.harness.appearance, crop: true });
          const failDeadline = performance.now() + 5000;
          while (performance.now() < failDeadline) {
            if (document.querySelector('[data-page="1"] .ver-pdf-failed')) break;
            await new Promise(r => setTimeout(r, 30));
          }
          await new Promise(r => setTimeout(r, 100));
          const canvasAfterFail = document.querySelector('[data-page="1"] canvas');
          const failedMsgShown = !!document.querySelector('[data-page="1"] .ver-pdf-failed');

          // Toggle crop back off (same width) with rendering restored: recovers cleanly.
          failCroppedPainter = false;
          await view.setAppearance({ ...window.harness.appearance, crop: false });
          const recoverDeadline = performance.now() + 5000;
          while (performance.now() < recoverDeadline) {
            if (document.querySelector('[data-page="1"] canvas') && !document.querySelector('[data-page="1"] .ver-pdf-failed')) break;
            await new Promise(r => setTimeout(r, 30));
          }
          return {
            hadInitialCanvas,
            canvasRemovedOnFail: !canvasAfterFail,
            failedMsgShown,
            recoveredCanvas: !!document.querySelector('[data-page="1"] canvas'),
            failedCleared: !document.querySelector('[data-page="1"] .ver-pdf-failed'),
          };
        } finally {
          proto.getPage = realGetPage;
          await probe.destroy();
        }
      })()`);

      expect(result).toEqual({
        hadInitialCanvas: true,
        canvasRemovedOnFail: true,
        failedMsgShown: true,
        recoveredCanvas: true,
        failedCleared: true,
      });
      clean();
    });

    it("keeps sparse title page visible when enabling crop through setAppearance (F21)", async () => {
      book = await openPage(engine, { viewport: { width: 416, height: 664 } });
      const bytes = makePdf([
        { content: text("Title", 110, 740, 14), size: [400, 800] },
        { content: text("Second page text.", 72, 700, 14), size: [400, 800] },
      ]);
      book.info = await book.page.evaluate(async data => {
        const raw = Uint8Array.from(atob(data), c => c.charCodeAt(0));
        return window.harness.create("pdf").open(raw.buffer, { ...window.harness.appearance, crop: false });
      }, Buffer.from(bytes).toString("base64"));

      await show(1);
      await book.page.evaluate(() => window.harness.view!.setAppearance({ ...window.harness.appearance, crop: true }));
      await expect.poll(async () => (await book.textRects("Title")).length).toBeGreaterThan(0);
      const state = await book.page.evaluate(() => ({
        scrollTop: document.querySelector(".ver-pdf")!.scrollTop,
        place: window.harness.view!.place(),
        rect: window.testing.textRects("Title")[0] ?? null,
      }));
      expect(state.scrollTop).toBeLessThan(10);
      expect(state.place?.page).toEqual({ number: 1, total: 2 });
      expect(state.rect).not.toBeNull();
      expect(state.rect!.top).toBeGreaterThanOrEqual(0);
      expect(state.rect!.bottom).toBeLessThanOrEqual(600);
      clean();
    });

    it("places text adjust handles on logical endpoints for RTL and vertical text (F22)", async () => {
      // RTL Hebrew passage: start handle on right, end handle on left.
      expect(await openBytes(engine, makePdf([{ content: text("abcde fghij klmno", 72, 700, 14) }], { hebrew: true }))).toBe("");
      await show(1);
      const rtlText = await book.page.evaluate(() => document.querySelector(".ver-pdf-text")!.textContent!);
      const rtlQuote = rtlText.slice(6, 11);
      await book.show([highlight("rtl-hl", { quote: rtlQuote, at: { start: "page=1&char=6", end: "page=1&char=11" }, pos: 0.2 })]);
      await expect.poll(async () => (await book.highlights())["rtl-hl"]?.length ?? 0).toBe(1);
      const rtlInfo = await book.page.evaluate(() => {
        const adjusted: any[] = [];
        const session = window.harness.view!.adjust("rtl-hl", cap => adjusted.push(cap));
        const hlBox = window.testing.highlights()["rtl-hl"]![0]!;
        const sRect = document.querySelector('[data-handle="start"]')!.getBoundingClientRect();
        const eRect = document.querySelector('[data-handle="end"]')!.getBoundingClientRect();
        const startX = (sRect.left + sRect.right) / 2;
        const startY = (sRect.top + sRect.bottom) / 2;
        const endX = (eRect.left + eRect.right) / 2;
        const endY = (eRect.top + eRect.bottom) / 2;
        const endHandle = document.querySelector('[data-handle="end"]')!;
        endHandle.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true, button: 0, pointerId: 21, clientX: endX, clientY: endY }));
        document.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, cancelable: true, button: 0, pointerId: 21, clientX: endX - 45, clientY: endY }));
        document.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, cancelable: true, button: 0, pointerId: 21, clientX: endX - 45, clientY: endY }));
        session.stop();
        return { hlBox, startX, startY, endX, endY, adjusted };
      });
      expect(rtlInfo.startX).toBeGreaterThan(rtlInfo.endX);
      expect(Math.abs(rtlInfo.startX - rtlInfo.hlBox.right)).toBeLessThan(3);
      expect(Math.abs(rtlInfo.endX - rtlInfo.hlBox.left)).toBeLessThan(3);
      expect(rtlInfo.adjusted).toHaveLength(1);
      expect(rtlInfo.adjusted[0].quote.length).toBeGreaterThan(rtlQuote.length);
      clean();

      // Vertical text on sample.pdf page 5: start handle on top, end handle on bottom.
      book = await openBook(engine, PDF.file);
      await show(PDF.sideways.page);
      const vertText = await book.page.evaluate(page => document.querySelector(`[data-page="${page}"] .ver-pdf-text`)!.textContent!, PDF.sideways.page);
      const vertQuote = "runs down";
      const vertStart = vertText.indexOf(vertQuote);
      expect(vertStart).toBeGreaterThanOrEqual(0);
      await book.show([highlight("vert-hl", {
        quote: vertQuote,
        at: { start: `page=${PDF.sideways.page}&char=${vertStart}`, end: `page=${PDF.sideways.page}&char=${vertStart + vertQuote.length}` },
        pos: 0.5,
      })]);
      await expect.poll(async () => (await book.highlights())["vert-hl"]?.length ?? 0).toBe(1);
      const vertInfo = await book.page.evaluate(() => {
        const adjusted: any[] = [];
        const session = window.harness.view!.adjust("vert-hl", cap => adjusted.push(cap));
        const hlBox = window.testing.highlights()["vert-hl"]![0]!;
        const sRect = document.querySelector('[data-handle="start"]')!.getBoundingClientRect();
        const eRect = document.querySelector('[data-handle="end"]')!.getBoundingClientRect();
        const startX = (sRect.left + sRect.right) / 2;
        const startY = (sRect.top + sRect.bottom) / 2;
        const endX = (eRect.left + eRect.right) / 2;
        const endY = (eRect.top + eRect.bottom) / 2;
        const endHandle = document.querySelector('[data-handle="end"]')!;
        endHandle.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true, button: 0, pointerId: 22, clientX: endX, clientY: endY }));
        document.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, cancelable: true, button: 0, pointerId: 22, clientX: endX, clientY: endY + 45 }));
        document.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, cancelable: true, button: 0, pointerId: 22, clientX: endX, clientY: endY + 45 }));
        session.stop();
        return { hlBox, startX, startY, endX, endY, adjusted };
      });
      const midX = (vertInfo.hlBox.left + vertInfo.hlBox.right) / 2;
      expect(vertInfo.startY).toBeLessThan(vertInfo.endY);
      expect(Math.abs(vertInfo.startX - midX)).toBeLessThan(3);
      expect(Math.abs(vertInfo.endX - midX)).toBeLessThan(3);
      expect(Math.abs(vertInfo.startY - vertInfo.hlBox.top)).toBeLessThan(3);
      expect(Math.abs(vertInfo.endY - vertInfo.hlBox.bottom)).toBeLessThan(3);
      expect(vertInfo.adjusted).toHaveLength(1);
      expect(vertInfo.adjusted[0].quote.length).toBeGreaterThan(vertQuote.length);
      clean();
    });

    it("bounds crop probe canvas pixels on 1:400 pages and serializes probes (F23)", async () => {
      book = await openPage(engine, { viewport: { width: 500, height: 964 } });
      const bytes = makePdf([
        { content: text("First page.", 72, 250, 14), size: [600, 500] },
        { content: text("Second short page.", 72, 100, 14), size: [600, 200] },
        { content: text("Tall", 4, 14000, 10), size: [36, 14400] },
      ]);
      const b64 = Buffer.from(bytes).toString("base64");

      const result = await book.page.evaluate<any>(`(async () => {
        const pdfjs = await import("/lib/pdfjs/build/pdf.mjs");
        const raw = Uint8Array.from(atob("${b64}"), c => c.charCodeAt(0));
        const probe = await pdfjs.getDocument({ data: raw.slice() }).promise;
        const proto = Object.getPrototypeOf(probe);
        const realGetPage = proto.getPage;
        let measureProbes = false;
        let active = 0;
        let maxActive = 0;
        let probeCount = 0;
        let maxPixels = 0;
        const probedPages = [];
        const probeCanvases = [];
        const wrapped = new WeakSet();
        proto.getPage = async function (num, ...rest) {
          const page = await realGetPage.call(this, num, ...rest);
          if (!wrapped.has(page)) {
            wrapped.add(page);
            const realRender = page.render;
            page.render = function (...args) {
              const canvas = args[0]?.canvasContext?.canvas;
              const isProbe = args[0]?.background === "#fff";
              const task = realRender.apply(this, args);
              if (measureProbes && isProbe && canvas) {
                active++;
                maxActive = Math.max(maxActive, active);
                probeCount++;
                probedPages.push({ num, w: canvas.width, h: canvas.height });
                maxPixels = Math.max(maxPixels, canvas.width * canvas.height);
                probeCanvases.push(canvas);
                const delayed = new Promise(resolve => setTimeout(resolve, 25)).then(() => task.promise);
                delayed.finally(() => { active--; });
                return { promise: delayed, cancel: () => task.cancel?.() };
              }
              return task;
            };
          }
          return page;
        };
        try {
          const view = window.harness.create("pdf");
          await view.open(raw.buffer, { ...window.harness.appearance, crop: false });
          const deadline = performance.now() + 8000;
          while (performance.now() < deadline) {
            if ([1, 2, 3].every(p => document.querySelector('[data-page="' + p + '"] canvas'))) break;
            await new Promise(r => setTimeout(r, 40));
          }
          const mountedBefore = [1, 2, 3].filter(p => document.querySelector('[data-page="' + p + '"] canvas'));
          measureProbes = true;
          await view.setAppearance({ ...window.harness.appearance, crop: true });
          const liveDetachedCanvases = probeCanvases.filter(c => c.width > 0 || c.height > 0).length;
          return { mountedBefore, probedPages, probeCount, maxActive, maxPixels, liveDetachedCanvases };
        } finally {
          proto.getPage = realGetPage;
          await probe.destroy();
        }
      })()`);

      expect(result.mountedBefore, JSON.stringify(result)).toEqual([1, 2, 3]);
      expect(result.probeCount, JSON.stringify(result)).toBe(3);
      expect(result.maxActive).toBe(1);
      expect(result.maxPixels).toBeLessThanOrEqual(65_536);
      expect(result.liveDetachedCanvases).toBe(0);
      clean();
    });

    it("keeps zoomed horizontal position on page 1 when page 2 crop completes (F24)", async () => {
      book = await openPage(engine, { viewport: { width: 416, height: 664 } });
      const bytes = makePdf([
        { content: text("Top", 120, 360, 14), size: [400, 400] },
        { content: text("Second page center.", 140, 200, 14), size: [400, 400] },
      ]);
      const b64 = Buffer.from(bytes).toString("base64");

      const result = await book.page.evaluate<any>(`(async () => {
        const pdfjs = await import("/lib/pdfjs/build/pdf.mjs");
        const raw = Uint8Array.from(atob("${b64}"), c => c.charCodeAt(0));
        const probe = await pdfjs.getDocument({ data: raw.slice() }).promise;
        const proto = Object.getPrototypeOf(probe);
        const realGetPage = proto.getPage;
        let releasePage2 = () => {};
        const page2Gate = new Promise(resolve => { releasePage2 = resolve; });
        let page2ProbeStarted = false;
        let page2ProbeDone = false;
        const wrapped = new WeakSet();
        proto.getPage = async function (num, ...rest) {
          const page = await realGetPage.call(this, num, ...rest);
          if (!wrapped.has(page)) {
            wrapped.add(page);
            const realRender = page.render;
            page.render = function (...args) {
              const isProbe = args[0]?.background === "#fff";
              const task = realRender.apply(this, args);
              if (num === 2 && isProbe) {
                page2ProbeStarted = true;
                const gated = page2Gate.then(() => task.promise).finally(() => { page2ProbeDone = true; });
                return { promise: gated, cancel: () => task.cancel?.() };
              }
              return task;
            };
          }
          return page;
        };
        try {
          const view = window.harness.create("pdf");
          await view.open(raw.buffer, { ...window.harness.appearance, crop: true, zoom: 2 });
          const areaHl = {
            id: "p1-area", area: true, quote: "Area on page 1", comment: "", color: "yellow",
            at: { start: "page=1&area=0.05,0.05", end: "page=1&area=0.15,0.15" },
            pos: 0.05, before: "", after: "", chapter: null, created: "2026-01-01T00:00:00Z",
          };
          await view.setHighlights([areaHl]);
          await view.goTo(areaHl.at);
          const waitStart = performance.now();
          while (!page2ProbeStarted && performance.now() - waitStart < 5000) {
            await new Promise(r => setTimeout(r, 20));
          }
          const scroller = document.querySelector(".ver-pdf");
          const beforeScrollLeft = scroller.scrollLeft;
          const beforeScrollTop = scroller.scrollTop;
          const beforeBox = window.testing.highlights()["p1-area"]?.[0] ?? null;

          releasePage2();
          const doneStart = performance.now();
          while (!page2ProbeDone && performance.now() - doneStart < 5000) {
            await new Promise(r => setTimeout(r, 20));
          }
          await new Promise(r => setTimeout(r, 150));
          const afterScrollLeft = scroller.scrollLeft;
          const afterBox = window.testing.highlights()["p1-area"]?.[0] ?? null;
          return { page2ProbeStarted, page2ProbeDone, beforeScrollTop, beforeScrollLeft, afterScrollLeft, beforeBox, afterBox };
        } finally {
          releasePage2();
          proto.getPage = realGetPage;
          await probe.destroy();
        }
      })()`);

      expect(result.page2ProbeStarted).toBe(true);
      expect(result.page2ProbeDone).toBe(true);
      expect(result.beforeScrollTop).toBeLessThanOrEqual(1);
      expect(result.beforeScrollLeft).toBe(0);
      expect(result.afterScrollLeft).toBe(0);
      expect(result.beforeBox).not.toBeNull();
      expect(result.afterBox).not.toBeNull();
      expect(result.afterBox.left).toBeGreaterThanOrEqual(0);
      expect(result.afterBox.right).toBeLessThanOrEqual(416);
      clean();
    });

    it("keeps displayed coordinates consistent while setAppearance crop probes are in flight (F25)", async () => {
      book = await openPage(engine, { viewport: { width: 416, height: 964 } });
      const bytes = makePdf([
        { content: text("Center", 150, 250, 14), size: [400, 500] },
        { content: text("Center", 150, 250, 14), size: [400, 500] },
      ]);
      const b64 = Buffer.from(bytes).toString("base64");

      const result = await book.page.evaluate<any>(`(async () => {
        const pdfjs = await import("/lib/pdfjs/build/pdf.mjs");
        const raw = Uint8Array.from(atob("${b64}"), c => c.charCodeAt(0));
        const probe = await pdfjs.getDocument({ data: raw.slice() }).promise;
        const proto = Object.getPrototypeOf(probe);
        const realGetPage = proto.getPage;
        let releasePage2 = () => {};
        const page2Gate = new Promise(resolve => { releasePage2 = resolve; });
        let page1ProbeDone = false;
        let page2ProbeStarted = false;
        const wrapped = new WeakSet();
        proto.getPage = async function (num, ...rest) {
          const page = await realGetPage.call(this, num, ...rest);
          if (!wrapped.has(page)) {
            wrapped.add(page);
            const realRender = page.render;
            page.render = function (...args) {
              const isProbe = args[0]?.background === "#fff";
              const task = realRender.apply(this, args);
              if (num === 1 && isProbe) {
                const p = task.promise.then(res => { page1ProbeDone = true; return res; });
                return { promise: p, cancel: () => task.cancel?.() };
              }
              if (num === 2 && isProbe) {
                page2ProbeStarted = true;
                const gated = page2Gate.then(() => task.promise);
                return { promise: gated, cancel: () => task.cancel?.() };
              }
              return task;
            };
          }
          return page;
        };
        const parseArea = (cap) => {
          const [, sx, sy] = /^page=1&area=([\\d.]+),([\\d.]+)$/.exec(cap.at.start);
          const [, ex, ey] = /^page=1&area=([\\d.]+),([\\d.]+)$/.exec(cap.at.end);
          return { x1: Number(sx), y1: Number(sy), x2: Number(ex), y2: Number(ey) };
        };
        const dragOnPage1 = async (view, fx1, fy1, fx2, fy2) => {
          const ac = new AbortController();
          const picked = view.pickArea(ac.signal);
          const overlay = document.querySelector(".ver-pdf-pick");
          const rect = document.querySelector('[data-page="1"] .ver-pdf-page').getBoundingClientRect();
          const x1 = rect.left + rect.width * fx1;
          const y1 = rect.top + rect.height * fy1;
          const x2 = rect.left + rect.width * fx2;
          const y2 = rect.top + rect.height * fy2;
          overlay.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true, button: 0, pointerId: 31, clientX: x1, clientY: y1 }));
          overlay.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, cancelable: true, button: 0, pointerId: 31, clientX: x2, clientY: y2 }));
          overlay.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, cancelable: true, button: 0, pointerId: 31, clientX: x2, clientY: y2 }));
          return parseArea(await picked);
        };
        try {
          const view = window.harness.create("pdf");
          await view.open(raw.buffer, { ...window.harness.appearance, crop: false });
          const readyDeadline = performance.now() + 8000;
          while (performance.now() < readyDeadline) {
            if ([1, 2].every(p => document.querySelector('[data-page="' + p + '"] canvas'))) break;
            await new Promise(r => setTimeout(r, 30));
          }
          const pending = view.setAppearance({ ...window.harness.appearance, crop: true });
          const probeDeadline = performance.now() + 5000;
          while (!(page1ProbeDone && page2ProbeStarted) && performance.now() < probeDeadline) {
            await new Promise(r => setTimeout(r, 20));
          }
          const duringArea = await dragOnPage1(view, 0.25, 0.25, 0.5, 0.5);
          releasePage2();
          await pending;
          await new Promise(r => setTimeout(r, 50));
          const afterArea = await dragOnPage1(view, 0.25, 0.25, 0.5, 0.5);
          return { page1ProbeDone, page2ProbeStarted, duringArea, afterArea };
        } finally {
          releasePage2();
          proto.getPage = realGetPage;
          await probe.destroy();
        }
      })()`);

      expect(result.page1ProbeDone).toBe(true);
      expect(result.page2ProbeStarted).toBe(true);
      expect(result.duringArea.x1).toBeCloseTo(0.25, 2);
      expect(result.duringArea.y1).toBeCloseTo(0.25, 2);
      expect(result.duringArea.x2).toBeCloseTo(0.5, 2);
      expect(result.duringArea.y2).toBeCloseTo(0.5, 2);
      // After commit, page 1 is cropped onto the centered content so the same screen fractions map inside the crop.
      expect(result.afterArea.x1).toBeGreaterThan(0.3);
      expect(result.afterArea.y1).toBeGreaterThan(0.35);
      clean();
    });

    it("emits a corrected onPlace after a delayed page mounts following goTo(number) (F26)", async () => {
      book = await openPage(engine, { viewport: { width: 416, height: 664 } });
      const lines = Array.from({ length: 10 }, (_, i) => text(`Line ${i + 1} on page two.`, 72, 720 - i * 65, 14)).join("");
      const bytes = makePdf([
        { content: text("First page.", 72, 700, 14), size: [612, 792] },
        { content: lines, size: [612, 792] },
      ]);
      const b64 = Buffer.from(bytes).toString("base64");

      const result = await book.page.evaluate<any>(`(async () => {
        const pdfjs = await import("/lib/pdfjs/build/pdf.mjs");
        const raw = Uint8Array.from(atob("${b64}"), c => c.charCodeAt(0));
        const probe = await pdfjs.getDocument({ data: raw.slice() }).promise;
        const proto = Object.getPrototypeOf(probe);
        const realGetPage = proto.getPage;
        let releasePage2 = () => {};
        const page2Gate = new Promise(resolve => { releasePage2 = resolve; });
        let page2Requested = false;
        proto.getPage = async function (num, ...rest) {
          if (num === 2) {
            page2Requested = true;
            await page2Gate;
          }
          return realGetPage.call(this, num, ...rest);
        };
        try {
          const view = window.harness.create("pdf");
          await view.open(raw.buffer, window.harness.appearance);
          const readyDeadline = performance.now() + 5000;
          while (!document.querySelector('[data-page="1"] canvas') && performance.now() < readyDeadline) {
            await new Promise(r => setTimeout(r, 20));
          }
          const places = [];
          view.onPlace(p => places.push(p));
          const goPromise = view.goTo(0.85);
          // Wait for the provisional onPlace (150 ms settle timer) while page 2 is still blocked.
          const provDeadline = performance.now() + 5000;
          while (places.length < 1 && performance.now() < provDeadline) {
            await new Promise(r => setTimeout(r, 20));
          }
          releasePage2();
          await goPromise;
          const settleDeadline = performance.now() + 5000;
          while (performance.now() < settleDeadline) {
            if (places.length >= 2 && document.querySelector('[data-page="2"] .ver-pdf-page')) break;
            await new Promise(r => setTimeout(r, 30));
          }
          await new Promise(r => setTimeout(r, 50));
          return { page2Requested, places, finalPlace: view.place() };
        } finally {
          releasePage2();
          proto.getPage = realGetPage;
          await probe.destroy();
        }
      })()`);

      expect(result.places.length).toBeGreaterThanOrEqual(2);
      expect(result.places[0].at).toBe("page=2&char=0");
      expect(result.finalPlace.page.number).toBe(2);
      const finalChar = Number(/^page=2&char=(\d+)$/.exec(result.finalPlace.at)![1]);
      expect(finalChar).toBeGreaterThan(0);
      expect(result.places.at(-1)).toEqual(result.finalPlace);
      clean();
    });

    it("drags the start handle cleanly on narrow highlights when handle hit boxes overlap (F27)", async () => {
      await openCustom(
        [{ content: text("Alpha Hi Omega", 72, 700, 12), size: [612, 792] }],
        undefined,
        { viewport: { width: 390, height: 664 } },
      );
      await show(1);
      await book.show([highlight("short-text", { quote: "Hi", at: { start: "page=1&char=6", end: "page=1&char=8" }, pos: 0.2 })]);
      await expect.poll(async () => (await book.highlights())["short-text"]?.length ?? 0).toBe(1);

      const textHandles = await book.page.evaluate(() => {
        (window as any).adjustedText = [];
        (window as any).textSession = window.harness.view!.adjust("short-text", cap => (window as any).adjustedText.push(cap));
        const sr = document.querySelector('[data-handle="start"]')!.getBoundingClientRect();
        const er = document.querySelector('[data-handle="end"]')!.getBoundingClientRect();
        return {
          start: { x: (sr.left + sr.right) / 2, y: (sr.top + sr.bottom) / 2 },
          end: { x: (er.left + er.right) / 2, y: (er.top + er.bottom) / 2 },
        };
      });
      // Confirm the end handle's 44px box overlaps the start pin center.
      expect(textHandles.end.x - textHandles.start.x).toBeLessThan(22);

      await book.drag(textHandles.start, { x: textHandles.start.x - 45, y: textHandles.start.y });
      await expect.poll(() => book.page.evaluate(() => (window as any).adjustedText.length)).toBe(1);
      const textCap = await book.page.evaluate(() => {
        (window as any).textSession.stop();
        return (window as any).adjustedText[0];
      });
      const startChar = Number(/^page=1&char=(\d+)$/.exec(textCap.at.start)![1]);
      const endChar = Number(/^page=1&char=(\d+)$/.exec(textCap.at.end)![1]);
      expect(startChar).toBeLessThan(6);
      expect(endChar).toBe(8);

      // Small area highlight whose corners are < 22px apart.
      await book.show([highlight("short-area", {
        area: true, quote: "Area on page 1",
        at: { start: "page=1&area=0.40,0.40", end: "page=1&area=0.43,0.43" }, pos: 0.4,
      })]);
      await expect.poll(async () => (await book.highlights())["short-area"]?.length ?? 0).toBe(1);

      const areaHandles = await book.page.evaluate(() => {
        (window as any).adjustedArea = [];
        (window as any).areaSession = window.harness.view!.adjust("short-area", cap => (window as any).adjustedArea.push(cap));
        const sr = document.querySelector('[data-handle="start"]')!.getBoundingClientRect();
        const er = document.querySelector('[data-handle="end"]')!.getBoundingClientRect();
        return {
          start: { x: (sr.left + sr.right) / 2, y: (sr.top + sr.bottom) / 2 },
          end: { x: (er.left + er.right) / 2, y: (er.top + er.bottom) / 2 },
        };
      });
      expect(Math.hypot(areaHandles.end.x - areaHandles.start.x, areaHandles.end.y - areaHandles.start.y)).toBeLessThan(22);

      await book.drag(areaHandles.start, { x: areaHandles.start.x - 40, y: areaHandles.start.y - 40 });
      await expect.poll(() => book.page.evaluate(() => (window as any).adjustedArea.length)).toBe(1);
      const areaCap = await book.page.evaluate(() => {
        (window as any).areaSession.stop();
        return (window as any).adjustedArea[0];
      });
      const [, ax1, ay1] = /^page=1&area=([\d.]+),([\d.]+)$/.exec(areaCap.at.start)!.map(Number);
      const [, ax2, ay2] = /^page=1&area=([\d.]+),([\d.]+)$/.exec(areaCap.at.end)!.map(Number);
      expect(ax1).toBeLessThan(0.40);
      expect(ay1).toBeLessThan(0.40);
      expect(ax2).toBeCloseTo(0.43, 2);
      expect(ay2).toBeCloseTo(0.43, 2);
      clean();
    });

    it("moves an end by as much as the finger, wherever its handle is grabbed", async () => {
      await openCustom([{
        content: ["Alpha beta gamma delta epsilon", "Zulu yankee xray whiskey victor", "Uniform tango sierra romeo quebec"]
          .map((line, i) => text(line, 72, 700 - 18 * i, 14)).join(""),
      }]);
      await show(1);
      const adjust = (id: string) => book.page.evaluate(id => {
        (window as any).drops = [];
        (window as any).session = window.harness.view!.adjust(id, cap => (window as any).drops.push(cap));
      }, id);
      const pin = (end: "start" | "end") => book.page.evaluate(end => {
        const { left, right, top, bottom } = document.querySelector(`[data-handle="${end}"]`)!.getBoundingClientRect();
        return { x: (left + right) / 2, y: (top + bottom) / 2 };
      }, end);
      /** Drags the handle by this much, held this far from its centre, and gives what was dropped. */
      const pull = async (end: "start" | "end", by: { x: number; y: number }, held: { x: number; y: number }) => {
        const at = await pin(end);
        const from = { x: at.x + held.x, y: at.y + held.y };
        const count = await book.page.evaluate(() => (window as any).drops.length);
        await book.drag(from, { x: from.x + by.x, y: from.y + by.y });
        await expect.poll(() => book.page.evaluate(() => (window as any).drops.length)).toBe(count + 1);
        return book.page.evaluate(() => (window as any).drops.at(-1));
      };
      const stop = () => book.page.evaluate(() => (window as any).session.stop());

      // Text. Held so far off that the finger is over another line, and other letters.
      await book.select("yankee xray");
      const words = (await book.capture())!;
      await book.page.evaluate(() => window.harness.view!.clearSelection());
      await book.show([highlight("words", words)]);
      await adjust("words");
      const edge = async (word: string) => { // WebKit may give a word in parts
        const parts = await book.textRects(word);
        return { left: Math.min(...parts.map(r => r.left)), right: Math.max(...parts.map(r => r.right)) };
      };
      const [xray, whiskey, yankee, zulu] = [await edge("xray"), await edge("whiskey"), await edge("yankee"), await edge("Zulu")];
      const further = await pull("end", { x: whiskey.right - xray.right, y: 0 }, { x: 18, y: 18 });
      expect(further.quote).toBe("yankee xray whiskey");
      const earlier = await pull("start", { x: zulu.left - yankee.left, y: 0 }, { x: -18, y: -18 });
      expect(earlier.quote).toBe("Zulu yankee xray whiskey");
      await stop();

      // An area. Each corner moves by exactly as much, and the other stays.
      const page = await book.page.evaluate(() => document.querySelector('[data-page="1"] .ver-pdf-page')!.getBoundingClientRect().toJSON());
      const corner = (at: string) => {
        const [, x, y] = /^page=1&area=([\d.]+),([\d.]+)$/.exec(at)!.map(Number);
        return { x: x! * page.width, y: y! * page.height };
      };
      const near = (at: string, x: number, y: number) => {
        expect(Math.abs(corner(at).x - x)).toBeLessThan(1);
        expect(Math.abs(corner(at).y - y)).toBeLessThan(1);
      };
      const area = (id: string, start: string, end: string) =>
        highlight(id, { area: true, quote: "Area on page 1", at: { start: `page=1&area=${start}`, end: `page=1&area=${end}` }, pos: 0.2 });
      await book.show([area("box", "0.2,0.2", "0.6,0.4")]);
      await adjust("box");
      const [left, top, right, bottom] = [0.2 * page.width, 0.2 * page.height, 0.6 * page.width, 0.4 * page.height];
      const grown = await pull("end", { x: 30, y: 25 }, { x: -17, y: 15 });
      near(grown.at.start, left, top);
      near(grown.at.end, right + 30, bottom + 25);
      const shrunk = await pull("start", { x: 20, y: 35 }, { x: 16, y: -18 });
      near(shrunk.at.start, left + 20, top + 35);
      near(shrunk.at.end, right + 30, bottom + 25);
      await stop();

      // The handle of the end lies over that of the start, but the finger is nearer to the start.
      const small = 12 / page.width, low = 12 / page.height;
      await book.show([area("small", "0.4,0.3", `${(0.4 + small).toFixed(4)},${(0.3 + low).toFixed(4)}`)]);
      await adjust("small");
      const moved = await pull("start", { x: -40, y: -30 }, { x: -5, y: -4 });
      near(moved.at.start, 0.4 * page.width - 40, 0.3 * page.height - 30);
      near(moved.at.end, 0.4 * page.width + 12, 0.3 * page.height + 12);
      await stop();
      clean();
    });

    it("removes stale uncropped canvas while cropped replacement render is pending (F28)", async () => {
      book = await openPage(engine, { viewport: { width: 416, height: 664 } });
      const bytes = makePdf([{ content: text("Center", 150, 400, 14), size: [400, 800] }]);
      const b64 = Buffer.from(bytes).toString("base64");

      const result = await book.page.evaluate<any>(`(async () => {
        const pdfjs = await import("/lib/pdfjs/build/pdf.mjs");
        const raw = Uint8Array.from(atob("${b64}"), c => c.charCodeAt(0));
        const probe = await pdfjs.getDocument({ data: raw.slice() }).promise;
        const proto = Object.getPrototypeOf(probe);
        const realGetPage = proto.getPage;
        let holdPainter = false;
        let releasePainter = () => {};
        const painterGate = new Promise(resolve => { releasePainter = resolve; });
        let painterHeld = false;
        const wrapped = new WeakSet();
        proto.getPage = async function (num, ...rest) {
          const page = await realGetPage.call(this, num, ...rest);
          if (!wrapped.has(page)) {
            wrapped.add(page);
            const realRender = page.render;
            page.render = function (...args) {
              const isProbe = args[0]?.background === "#fff";
              if (holdPainter && !isProbe) {
                painterHeld = true;
                let cancelled = false;
                let inner = null;
                const p = painterGate.then(() => {
                  if (cancelled) return;
                  inner = realRender.apply(page, args);
                  return inner.promise;
                });
                return { promise: p, cancel: () => { cancelled = true; inner?.cancel?.(); } };
              }
              return realRender.apply(this, args);
            };
          }
          return page;
        };
        try {
          const view = window.harness.create("pdf");
          await view.open(raw.buffer, { ...window.harness.appearance, crop: false });
          const deadline = performance.now() + 8000;
          while (performance.now() < deadline) {
            if (document.querySelector('[data-page="1"] canvas') && window.testing.textRects("Center").length > 0) break;
            await new Promise(r => setTimeout(r, 30));
          }
          const oldCanvas = document.querySelector('[data-page="1"] canvas');
          const hadInitialCanvas = !!oldCanvas && oldCanvas.width > 0;

          holdPainter = true;
          await view.setAppearance({ ...window.harness.appearance, crop: true });
          const canvasDuringHold = document.querySelector('[data-page="1"] canvas');
          const oldCanvasSize = { w: oldCanvas.width, h: oldCanvas.height, connected: oldCanvas.isConnected };

          holdPainter = false;
          releasePainter();
          const redrawDeadline = performance.now() + 5000;
          while (performance.now() < redrawDeadline) {
            const c = document.querySelector('[data-page="1"] canvas');
            if (c && c !== oldCanvas && c.width > 0) break;
            await new Promise(r => setTimeout(r, 30));
          }
          const newCanvas = document.querySelector('[data-page="1"] canvas');
          const tr = window.testing.textRects("Center")[0] ?? null;
          let darkNearText = false;
          if (newCanvas && tr && newCanvas.width > 0 && newCanvas.height > 0) {
            const cr = newCanvas.getBoundingClientRect();
            const sx = newCanvas.width / cr.width;
            const sy = newCanvas.height / cr.height;
            const x = Math.max(0, Math.floor((tr.left - cr.left) * sx) - 2);
            const y = Math.max(0, Math.floor((tr.top - cr.top) * sy) - 2);
            const w = Math.min(newCanvas.width - x, Math.ceil((tr.right - tr.left) * sx) + 4);
            const h = Math.min(newCanvas.height - y, Math.ceil((tr.bottom - tr.top) * sy) + 4);
            if (w > 0 && h > 0) {
              const data = newCanvas.getContext("2d").getImageData(x, y, w, h).data;
              for (let i = 0; i < data.length; i += 4) {
                if (data[i] < 160) { darkNearText = true; break; }
              }
            }
          }
          return {
            hadInitialCanvas,
            painterHeld,
            canvasRemovedDuringHold: !canvasDuringHold,
            oldCanvasSize,
            newCanvasMounted: !!newCanvas && newCanvas !== oldCanvas && newCanvas.width > 0,
            darkNearText,
          };
        } finally {
          releasePainter();
          proto.getPage = realGetPage;
          await probe.destroy();
        }
      })()`);

      expect(result).toEqual({
        hadInitialCanvas: true,
        painterHeld: true,
        canvasRemovedDuringHold: true,
        oldCanvasSize: { w: 0, h: 0, connected: false },
        newCanvasMounted: true,
        darkNearText: true,
      });
      clean();
    });

    it("emits onScroll and settled onPlace when pinch zoom changes reading position (F29)", async () => {
      book = await openPage(engine, { viewport: { width: 416, height: 664 }, hasTouch: true });
      const lines = Array.from({ length: 14 }, (_, i) => text(`Line ${i + 1} pinch reading progress check.`, 60, 740 - i * 50, 14)).join("");
      const bytes = makePdf([{ content: lines, size: [400, 800] }]);
      book.info = await book.page.evaluate(async data => {
        const raw = Uint8Array.from(atob(data), c => c.charCodeAt(0));
        return window.harness.create("pdf").open(raw.buffer, window.harness.appearance);
      }, Buffer.from(bytes).toString("base64"));
      await show(1);

      const before = await book.page.evaluate(() => {
        const log: any[] = [];
        (window as any).pinchLog = log;
        (window as any).pinchZooms = [];
        window.harness.view!.onScroll(() => log.push({ type: "scroll" }));
        window.harness.view!.onPlace(place => log.push({ type: "place", place }));
        window.harness.view!.onZoom!(z => (window as any).pinchZooms.push(z));
        return {
          place: window.harness.view!.place(),
          scrollTop: document.querySelector(".ver-pdf")!.scrollTop,
          scrollLeft: document.querySelector(".ver-pdf")!.scrollLeft,
        };
      });
      expect(before.scrollTop).toBe(0);
      expect(before.scrollLeft).toBe(0);

      await book.pinch({ x: 300, y: 450 }, 60, 120);
      await expect.poll(() => book.page.evaluate(() => (window as any).pinchZooms.length)).toBeGreaterThan(0);
      await expect.poll(() => book.page.evaluate(() => {
        const log = (window as any).pinchLog as { type: string }[];
        const lastScroll = log.map(e => e.type).lastIndexOf("scroll");
        return lastScroll >= 0 && log.slice(lastScroll + 1).some(e => e.type === "place");
      })).toBe(true);

      const after = await book.page.evaluate(() => {
        const log = (window as any).pinchLog;
        const firstScroll = log.findIndex((e: any) => e.type === "scroll");
        const lastPlaceIdx = log.map((e: any) => e.type).lastIndexOf("place");
        const s = document.querySelector(".ver-pdf")!;
        return {
          types: log.map((e: any) => e.type),
          firstScroll,
          lastPlaceIdx,
          scrollCount: log.filter((e: any) => e.type === "scroll").length,
          lastPlace: log[lastPlaceIdx]?.place ?? null,
          currentPlace: window.harness.view!.place(),
          scrollTop: s.scrollTop,
          scrollLeft: s.scrollLeft,
        };
      });

      expect(after.scrollTop).toBeGreaterThan(0);
      expect(after.scrollLeft).toBeGreaterThan(0);
      expect(after.scrollCount).toBeGreaterThanOrEqual(1);
      expect(after.firstScroll).toBeGreaterThanOrEqual(0);
      expect(after.firstScroll).toBeLessThan(after.lastPlaceIdx);
      expect(after.lastPlace.pos).toBeGreaterThan(before.place!.pos);
      expect(after.lastPlace).toEqual(after.currentPlace);
      clean();
    });

    it("saves and restores a reading place mid-line on a rotated page (F30)", async () => {
      book = await openPage(engine, { viewport: { width: 416, height: 664 } });
      const longLine = "RotatedAlpha ".repeat(8).trim();
      const bytes = makePdf([{ content: text(longLine, 50, 200, 14), size: [800, 400], rotate: 90 }]);
      book.info = await book.page.evaluate(async data => {
        const raw = Uint8Array.from(atob(data), c => c.charCodeAt(0));
        return window.harness.create("pdf").open(raw.buffer, { ...window.harness.appearance, zoom: 2 });
      }, Buffer.from(bytes).toString("base64"));
      await show(1);

      const saved = await book.page.evaluate(async () => {
        const s = document.querySelector(".ver-pdf")!;
        s.scrollTop = Math.max(0, s.scrollHeight * 0.45);
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
        return { scrollTop: s.scrollTop, place: window.harness.view!.place() };
      });
      expect(saved.scrollTop).toBeGreaterThan(200);
      expect(saved.place?.page).toEqual({ number: 1, total: 1 });
      const savedChar = Number(/^page=1&char=(\d+)$/.exec(saved.place!.at)![1]);
      expect(savedChar).toBeGreaterThan(0);
      expect(saved.place!.pos).toBeGreaterThan(0.2);

      await book.page.evaluate(() => window.harness.view!.goTo(0));
      await expect.poll(() => book.page.evaluate(() => document.querySelector(".ver-pdf")!.scrollTop)).toBeLessThan(10);

      await book.page.evaluate(at => window.harness.view!.goTo(at), saved.place!.at);
      await expect.poll(() => book.page.evaluate(() => document.querySelector(".ver-pdf")!.scrollTop)).toBeGreaterThan(150);
      const restored = await book.page.evaluate(() => ({
        scrollTop: document.querySelector(".ver-pdf")!.scrollTop,
        place: window.harness.view!.place(),
      }));
      expect(restored.place?.page).toEqual({ number: 1, total: 1 });
      expect(Math.abs(restored.scrollTop - saved.scrollTop)).toBeLessThan(200);
      clean();
    });

    it("preserves reading position on zoomed scanned (textless) pages and pointAt (F31)", async () => {
      book = await openPage(engine, { viewport: { width: 416, height: 464 } });
      const bytes = makePdf([{ content: scan(400, 400), size: [400, 400] }]);
      const b64 = Buffer.from(bytes).toString("base64");
      book.info = await book.page.evaluate(async data => {
        const raw = Uint8Array.from(atob(data), c => c.charCodeAt(0));
        return window.harness.create("pdf").open(raw.buffer, { ...window.harness.appearance, zoom: 4 });
      }, b64);
      await expect.poll(() => book.page.evaluate(() => !!document.querySelector('[data-page="1"] canvas'))).toBe(true);

      const saved = await book.page.evaluate(async () => {
        const s = document.querySelector(".ver-pdf")!;
        s.scrollTop = 408;
        s.scrollLeft = 900;
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
        return { scrollTop: s.scrollTop, scrollLeft: s.scrollLeft, place: window.harness.view!.place() };
      });
      expect(saved.scrollTop).toBeGreaterThan(300);
      expect(saved.scrollLeft).toBeGreaterThan(700);
      expect(saved.place?.at).toMatch(/^page=1&area=/);
      expect(saved.place?.pos).toBeGreaterThan(0.2);

      await book.page.evaluate(() => window.harness.view!.goTo(0));
      await expect.poll(() => book.page.evaluate(() => document.querySelector(".ver-pdf")!.scrollTop)).toBeLessThan(10);

      await book.page.evaluate(at => window.harness.view!.goTo(at), saved.place!.at);
      await expect.poll(() => book.page.evaluate(() => document.querySelector(".ver-pdf")!.scrollTop)).toBeGreaterThan(150);
      const restored = await book.page.evaluate(() => {
        const s = document.querySelector(".ver-pdf")!;
        return { scrollTop: s.scrollTop, scrollLeft: s.scrollLeft };
      });
      expect(restored.scrollTop).toBeGreaterThan(150);
      expect(Math.abs(restored.scrollLeft - saved.scrollLeft)).toBeLessThan(5);

      const filePoint = await book.page.evaluate(async data => {
        const raw = Uint8Array.from(atob(data), c => c.charCodeAt(0));
        const file = await window.harness.openFile("pdf", raw.buffer);
        try { return await file.pointAt(0.5); } finally { file.destroy(); }
      }, b64);
      expect(filePoint).toBe("page=1&area=0.5,0.5");
      clean();
    });

    it("lands partial XYZ links on the right viewport axes of a rotated page (F32)", async () => {
      book = await openPage(engine, { viewport: { width: 416, height: 664 } });
      const bytes = makePdf([
        {
          content: text("Link Y only", 80, 690, 14) + text("Link X only", 80, 590, 14),
          size: [600, 800],
          links: [
            { rect: [72, 680, 260, 720], dest: { page: 2, x: null, y: 100 } },
            { rect: [72, 580, 260, 620], dest: { page: 2, x: 420, y: null } },
          ],
        },
        {
          content: text("Rotated target page.", 100, 100, 14),
          size: [600, 800],
          rotate: 90,
        },
      ]);
      const b64 = Buffer.from(bytes).toString("base64");
      const result = await book.page.evaluate<any>(`(async () => {
        const pdfjs = await import("/lib/pdfjs/build/pdf.mjs");
        const raw = Uint8Array.from(atob("${b64}"), c => c.charCodeAt(0));
        const doc = await pdfjs.getDocument({ data: raw.slice() }).promise;
        const p2 = await doc.getPage(2);
        const vp = p2.getViewport({ scale: 1 });
        const ptY = vp.convertToViewportPoint(0, 100);
        const ptX = vp.convertToViewportPoint(420, 0);
        const fxA = ptY[0] / vp.width;
        const fyB = ptX[1] / vp.height;
        await doc.destroy();

        const view = window.harness.create("pdf");
        await view.open(raw.buffer, { ...window.harness.appearance, zoom: 4 });
        const jumps = [];
        view.onJump(from => jumps.push(from));

        const waitFor = async (fn, ms = 5000) => {
          const end = performance.now() + ms;
          while (performance.now() < end) {
            if (fn()) return true;
            await new Promise(r => setTimeout(r, 25));
          }
          return false;
        };

        const clickText = (label) => {
          const r = window.testing.textRects(label)[0];
          const x = (r.left + r.right) / 2;
          const y = (r.top + r.bottom) / 2;
          const target = document.elementFromPoint(x, y) || document.querySelector(".ver-pdf");
          target.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true, button: 0, pointerId: 41, clientX: x, clientY: y }));
          target.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, cancelable: true, button: 0, pointerId: 41, clientX: x, clientY: y }));
        };

        await waitFor(() => !!document.querySelector('[data-page="1"] canvas') && window.testing.textRects("Link Y only").length > 0);
        // Let annotations finish loading.
        await new Promise(r => setTimeout(r, 100));

        // Link A: PDF Y=100 only -> viewport X on Rotate 90.
        clickText("Link Y only");
        await waitFor(() => jumps.length >= 1 && !!document.querySelector('[data-page="2"] .ver-pdf-page'));
        await new Promise(r => setTimeout(r, 100));
        const rA = document.querySelector('[data-page="2"] .ver-pdf-page').getBoundingClientRect();
        const targetScreenXA = rA.left + fxA * rA.width;

        // Return to page 1 and tap Link B: PDF X=420 only -> viewport Y on Rotate 90.
        await view.goTo(0);
        await waitFor(() => window.testing.textRects("Link X only").length > 0);
        await new Promise(r => setTimeout(r, 50));
        const linkBRect = window.testing.textRects("Link X only")[0];
        if (linkBRect.left < 0 || linkBRect.right > 416) {
          document.querySelector(".ver-pdf").scrollLeft += linkBRect.left - 80;
          await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
        }
        clickText("Link X only");
        await waitFor(() => jumps.length >= 2 && !!document.querySelector('[data-page="2"] .ver-pdf-page'));
        await new Promise(r => setTimeout(r, 100));
        const rB = document.querySelector('[data-page="2"] .ver-pdf-page').getBoundingClientRect();
        const targetScreenYB = rB.top + fyB * rB.height;

        return { fxA, fyB, targetScreenXA, targetScreenYB, jumps: jumps.length, page2Width: rA.width, page2Height: rB.height };
      })()`);

      expect(result.jumps).toBe(2);
      expect(result.targetScreenXA).toBeGreaterThanOrEqual(0);
      expect(result.targetScreenXA).toBeLessThanOrEqual(416);
      expect(result.targetScreenYB).toBeGreaterThanOrEqual(0);
      expect(result.targetScreenYB).toBeLessThanOrEqual(600 / 3);
      clean();
    });

    it("keeps scanned page scrollTop stable on repeated goTo(place().at) and reports pos 1 at end (F33)", async () => {
      book = await openPage(engine, { viewport: { width: 416, height: 464 } });
      const bytes = makePdf([{ content: scan(400, 400), size: [400, 400] }]);
      book.info = await book.page.evaluate(async data => {
        const raw = Uint8Array.from(atob(data), c => c.charCodeAt(0));
        return window.harness.create("pdf").open(raw.buffer, { ...window.harness.appearance, zoom: 4 });
      }, Buffer.from(bytes).toString("base64"));
      await expect.poll(() => book.page.evaluate(() => !!document.querySelector('[data-page="1"] canvas'))).toBe(true);

      const history = await book.page.evaluate(async () => {
        const s = document.querySelector(".ver-pdf")!;
        s.scrollTop = 408;
        s.scrollLeft = 900;
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
        const steps: { scrollTop: number; scrollLeft: number; at: string; pos: number }[] = [];
        for (let i = 0; i < 4; i++) {
          const p = window.harness.view!.place()!;
          await window.harness.view!.goTo(p.at);
          await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
          steps.push({ scrollTop: s.scrollTop, scrollLeft: s.scrollLeft, at: p.at, pos: p.pos });
        }
        return steps;
      });
      for (const step of history) {
        expect(Math.abs(step.scrollTop - 408)).toBeLessThanOrEqual(1);
        expect(Math.abs(step.scrollLeft - 900)).toBeLessThanOrEqual(1);
      }

      const endCheck = await book.page.evaluate(async () => {
        const s = document.querySelector(".ver-pdf")!;
        await window.harness.view!.goTo(1);
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
        const endPlace = window.harness.view!.place()!;
        const beforeTop = s.scrollTop;
        await window.harness.view!.goTo(endPlace.at);
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
        const afterPlace = window.harness.view!.place()!;
        return { endPlace, beforeTop, afterTop: s.scrollTop, afterPlace };
      });
      expect(endCheck.endPlace).toMatchObject({ pos: 1, page: { number: 1, total: 1 } });
      expect(Math.abs(endCheck.afterTop - endCheck.beforeTop)).toBeLessThanOrEqual(1);
      expect(endCheck.afterPlace.pos).toBe(1);
      clean();
    });

    it("keeps cropped scanned page scroll position and crop height stable on repeated goTo(place().at) (F33)", async () => {
      book = await openPage(engine, { viewport: { width: 416, height: 464 } });
      const bytes = makePdf([{ content: "0.2 g 100 100 412 592 re f", size: [612, 792] }]);
      book.info = await book.page.evaluate(async data => {
        const raw = Uint8Array.from(atob(data), c => c.charCodeAt(0));
        return window.harness.create("pdf").open(raw.buffer, { ...window.harness.appearance, zoom: 3, crop: true });
      }, Buffer.from(bytes).toString("base64"));
      await expect.poll(() => book.page.evaluate(() => !!document.querySelector('[data-page="1"] canvas'))).toBe(true);

      const topCheck = await book.page.evaluate(async () => {
        const s = document.querySelector(".ver-pdf")!;
        const pageEl = document.querySelector('[data-page="1"] .ver-pdf-page')!;
        s.scrollTop = 0;
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
        const initialHeight = pageEl.getBoundingClientRect().height;
        const steps: { scrollTop: number; height: number; at: string }[] = [];
        for (let i = 0; i < 2; i++) {
          const p = window.harness.view!.place()!;
          await window.harness.view!.goTo(p.at);
          await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
          steps.push({ scrollTop: s.scrollTop, height: pageEl.getBoundingClientRect().height, at: p.at });
        }
        return { initialHeight, steps };
      });
      for (const step of topCheck.steps) {
        expect(step.scrollTop).toBeLessThanOrEqual(1);
        expect(Math.abs(step.height - topCheck.initialHeight)).toBeLessThanOrEqual(1);
      }

      const midCheck = await book.page.evaluate(async () => {
        const s = document.querySelector(".ver-pdf")!;
        const pageEl = document.querySelector('[data-page="1"] .ver-pdf-page')!;
        s.scrollTop = 200;
        s.scrollLeft = 400;
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
        const steps: { scrollTop: number; scrollLeft: number; height: number; at: string }[] = [];
        for (let i = 0; i < 3; i++) {
          const p = window.harness.view!.place()!;
          await window.harness.view!.goTo(p.at);
          await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
          steps.push({
            scrollTop: s.scrollTop,
            scrollLeft: s.scrollLeft,
            height: pageEl.getBoundingClientRect().height,
            at: p.at,
          });
        }
        return steps;
      });
      for (const step of midCheck) {
        expect(Math.abs(step.scrollTop - 200)).toBeLessThanOrEqual(2);
        expect(Math.abs(step.scrollLeft - 400)).toBeLessThanOrEqual(2);
        expect(Math.abs(step.height - topCheck.initialHeight)).toBeLessThanOrEqual(1);
      }
      clean();
    });

    it("reports final page and pos 1 after goTo(1) on a short textless final page (F33)", async () => {
      book = await openPage(engine, { viewport: { width: 416, height: 1000 } });
      const bytes = makePdf([
        { content: scan(400, 400), size: [400, 400] },
        { content: scan(400, 400), size: [400, 400] },
      ]);
      book.info = await book.page.evaluate(async data => {
        const raw = Uint8Array.from(atob(data), c => c.charCodeAt(0));
        return window.harness.create("pdf").open(raw.buffer, { ...window.harness.appearance, zoom: 0.5 });
      }, Buffer.from(bytes).toString("base64"));
      await expect.poll(() => book.page.evaluate(() =>
        !!document.querySelector('[data-page="1"] canvas') && !!document.querySelector('[data-page="2"] canvas'),
      )).toBe(true);

      const res = await book.page.evaluate(async () => {
        const s = document.querySelector(".ver-pdf")!;
        await window.harness.view!.goTo(1);
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
        const endPlace = window.harness.view!.place()!;
        await window.harness.view!.goTo(endPlace.at);
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
        const firstTop = s.scrollTop;
        const firstPlace = window.harness.view!.place()!;
        await window.harness.view!.goTo(endPlace.at);
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
        const secondTop = s.scrollTop;
        const secondPlace = window.harness.view!.place()!;
        return { endPlace, firstTop, firstPlace, secondTop, secondPlace };
      });
      expect(res.endPlace.at).toMatch(/^page=2&area=/);
      expect(res.endPlace).toMatchObject({ page: { number: 2, total: 2 }, pos: 1 });
      expect(res.firstPlace).toMatchObject({ page: { number: 2, total: 2 }, pos: 1 });
      expect(res.secondPlace).toMatchObject({ page: { number: 2, total: 2 }, pos: 1 });
      expect(Math.abs(res.secondTop - res.firstTop)).toBeLessThanOrEqual(1);
      clean();
    });

    it("reports final page and pos 1 after goTo(1) on textless documents shorter than the viewport (F33)", async () => {
      const checkShortDoc = async (pages: { content: string; size: [number, number] }[]) => {
        book = await openPage(engine, { viewport: { width: 416, height: 1064 } }); // 416×1000 book area above the 64px harness bar
        const bytes = makePdf(pages);
        book.info = await book.page.evaluate(async data => {
          const raw = Uint8Array.from(atob(data), c => c.charCodeAt(0));
          return window.harness.create("pdf").open(raw.buffer, { ...window.harness.appearance, zoom: 0.5 });
        }, Buffer.from(bytes).toString("base64"));
        await expect.poll(() => book.page.evaluate(n =>
          document.querySelectorAll(".ver-pdf-page canvas").length >= n, pages.length,
        )).toBe(true);

        const res = await book.page.evaluate(async () => {
          const s = document.querySelector(".ver-pdf")!;
          await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
          const initial = {
            clientHeight: s.clientHeight,
            scrollHeight: s.scrollHeight,
            scrollTop: s.scrollTop,
            place: window.harness.view!.place()!,
          };
          await window.harness.view!.goTo(1);
          await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
          const afterEnd = { scrollTop: s.scrollTop, place: window.harness.view!.place()! };
          await window.harness.view!.goTo(afterEnd.place.at);
          await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
          const afterRestore = { scrollTop: s.scrollTop, place: window.harness.view!.place()! };
          await window.harness.view!.goTo(0);
          await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
          const afterStart = { scrollTop: s.scrollTop, place: window.harness.view!.place()! };
          return { initial, afterEnd, afterRestore, afterStart };
        });

        const total = pages.length;
        expect(res.initial.clientHeight).toBe(1000);
        expect(res.initial.scrollHeight - res.initial.clientHeight).toBe(0);
        expect(res.initial.place.at).toMatch(/^page=1&area=/);
        expect(res.initial.place).toMatchObject({ page: { number: 1, total }, pos: 0 });
        expect(res.afterEnd.scrollTop).toBe(0);
        expect(res.afterEnd.place.at).toMatch(new RegExp(`^page=${total}&area=`));
        expect(res.afterEnd.place).toMatchObject({ page: { number: total, total }, pos: 1 });
        expect(res.afterRestore.place).toMatchObject({ page: { number: total, total }, pos: 1 });
        expect(res.afterStart.place).toMatchObject({ page: { number: 1, total }, pos: 0 });
        clean();
      };

      await checkShortDoc([
        { content: scan(400, 218), size: [400, 218] },
        { content: scan(400, 218), size: [400, 218] },
      ]);
      await checkShortDoc([
        { content: scan(400, 400), size: [400, 400] },
      ]);
    });

    it("saves visible viewport instead of off-screen footer text on image-heavy pages (F34)", async () => {
      book = await openPage(engine, { viewport: { width: 416, height: 464 } });
      const bytes = makePdf([{ content: text("1", 200, 20, 12), size: [400, 400] }]);
      book.info = await book.page.evaluate(async data => {
        const raw = Uint8Array.from(atob(data), c => c.charCodeAt(0));
        return window.harness.create("pdf").open(raw.buffer, { ...window.harness.appearance, zoom: 4 });
      }, Buffer.from(bytes).toString("base64"));
      await expect.poll(() => book.page.evaluate(() => !!document.querySelector('[data-page="1"] .ver-pdf-text'))).toBe(true);

      const saved = await book.page.evaluate(async () => {
        const s = document.querySelector(".ver-pdf")!;
        s.scrollTop = 408;
        s.scrollLeft = 900;
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
        return { scrollTop: s.scrollTop, scrollLeft: s.scrollLeft, place: window.harness.view!.place() };
      });
      expect(saved.place?.at).toMatch(/^page=1&area=/);
      expect(saved.place?.pos).toBeGreaterThan(0.15);
      expect(saved.place?.pos).toBeLessThan(0.4);

      await book.page.evaluate(() => window.harness.view!.goTo(0));
      await expect.poll(() => book.page.evaluate(() => document.querySelector(".ver-pdf")!.scrollTop)).toBeLessThan(10);

      await book.page.evaluate(at => window.harness.view!.goTo(at), saved.place!.at);
      await expect.poll(() => book.page.evaluate(() => document.querySelector(".ver-pdf")!.scrollTop)).toBeGreaterThan(300);
      const restored = await book.page.evaluate(() => {
        const s = document.querySelector(".ver-pdf")!;
        return { scrollTop: s.scrollTop, scrollLeft: s.scrollLeft };
      });
      expect(Math.abs(restored.scrollTop - saved.scrollTop)).toBeLessThanOrEqual(2);
      expect(Math.abs(restored.scrollLeft - saved.scrollLeft)).toBeLessThanOrEqual(2);
      clean();
    });

    it("preserves visible viewport instead of jumping to off-screen text at end of page (F34)", async () => {
      book = await openPage(engine, { viewport: { width: 416, height: 528 } }); // 416×464 book area above the 64px harness bar
      const bytes = makePdf([{ content: text("1", 200, 350, 12), size: [400, 400] }]);
      book.info = await book.page.evaluate(async data => {
        const raw = Uint8Array.from(atob(data), c => c.charCodeAt(0));
        return window.harness.create("pdf").open(raw.buffer, { ...window.harness.appearance, zoom: 4 });
      }, Buffer.from(bytes).toString("base64"));
      await expect.poll(() => book.page.evaluate(() => !!document.querySelector('[data-page="1"] .ver-pdf-text'))).toBe(true);

      const res = await book.page.evaluate(async () => {
        const s = document.querySelector(".ver-pdf")!;
        s.scrollTop = 1492;
        s.scrollLeft = 900;
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
        const saved = window.harness.view!.place()!;
        await window.harness.view!.goTo(saved.at);
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
        return {
          saved,
          scrollTop: s.scrollTop,
          scrollLeft: s.scrollLeft,
          after: window.harness.view!.place()!,
        };
      });
      expect(res.saved.at).toMatch(/^page=1&area=/);
      expect(res.saved).toMatchObject({ pos: 1, page: { number: 1, total: 1 } });
      expect(Math.abs(res.scrollTop - 1492)).toBeLessThanOrEqual(2);
      expect(Math.abs(res.scrollLeft - 900)).toBeLessThanOrEqual(2);
      expect(res.after.pos).toBe(1);
      clean();
    });
  });
});

if (ENGINES.includes("chromium")) it("a pinch zooms the PDF without zooming the viewport (Chromium, emulated)", async () => {
  book = await openBook("chromium", PDF.file, { ...PHONE, hasTouch: true, isMobile: true });
  await book.page.evaluate(() => {
    document.head.insertAdjacentHTML("beforeend", '<meta name="viewport" content="width=device-width, initial-scale=1">');
    (window as any).zooms = [];
    window.harness.view!.onZoom!(zoom => (window as any).zooms.push(zoom));
  });
  await book.locate(REPEATED);
  const layout = () => book.page.evaluate(() => ({
    scale: visualViewport!.scale, box: document.querySelector(".ver-pdf-page")!.getBoundingClientRect().toJSON(),
  }));
  const before = await layout();
  const cdp = await book.page.context().newCDPSession(book.page);
  await cdp.send("Input.synthesizePinchGesture", { x: 190, y: 300, scaleFactor: 2, gestureSourceType: "touch" });
  await expect.poll(async () => (await layout()).box.width).toBeGreaterThan(before.box.width * 1.1);
  const after = await layout();
  expect(after.scale).toBe(before.scale);
  expect(await book.page.evaluate(() => (window as any).zooms.length)).toBeGreaterThan(0);
  clean();
});

beforeEach(() => { book = undefined as unknown as Harness; });
