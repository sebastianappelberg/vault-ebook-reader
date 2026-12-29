// The PDF view in a real Obsidian, with the PDF.js that it ships.
import { afterEach, expect, it } from "vitest";
import { LARGE_PDF, PDF, REAL_PDF, UNIQUE } from "../fixtures/books.ts";
import { openApp, type App } from "./app.ts";

let app: App;
afterEach(() => {
  expect(app.errors).toEqual([]);
  expect(app.requests).toEqual([]);
});

/** How far a highlight's corners are from its text's. */
const offset = (id: string, quote: string) => app.run<number>(`
  await testing.locate(${JSON.stringify(quote)});
  const edges = boxes => [Math.min(...boxes.map(b => b.left)), Math.min(...boxes.map(b => b.top)), Math.max(...boxes.map(b => b.right)), Math.max(...boxes.map(b => b.bottom))];
  const [a, b] = [edges(testing.textRects(${JSON.stringify(quote)})), edges(testing.highlights()["${id}"] ?? [])];
  return Math.max(...a.map((edge, i) => Math.abs(edge - b[i])));`);

it("highlights real pages, and keeps them in place in every size", async () => {
  app = await openApp({ books: [REAL_PDF.file] });
  const quote = "Coast Guard will not retaliate against";
  await app.openBook("Books/" + REAL_PDF.file, quote);
  await app.run(`document.body.classList.replace("theme-light", "theme-dark")`);
  expect((await app.select(quote)).trim()).toBe(quote);
  const id = await app.highlight(quote);
  expect(await offset(id, quote)).toBeLessThan(1);
  for (let i = 0; i < 4; i++) await app.run(`document.querySelectorAll(".ver-scale")[1].click()`);
  await expect.poll(() => offset(id, quote)).toBeLessThan(1);
  await app.screenshot("pdf-dark-zoomed");
  expect(await app.run(`return getComputedStyle(document.querySelector(".ver-pdf-page")).backgroundColor`)).toBe("rgb(255, 255, 255)");
  // Obsidian's PDF.js says where it draws each character: a line then needs few pieces, one after the other.
  expect(await app.run(`
    return Math.max(...[...document.querySelectorAll(".ver-pdf-line")].flatMap(line => {
      const boxes = [...line.querySelectorAll("span")].map(span => span.getBoundingClientRect());
      return line.style.transform ? [] : boxes.slice(1).map((box, i) => Math.abs(box.left - boxes[i].right) / box.height);
    }))`)).toBeLessThan(0.05);
});

it("selects across a page break", async () => {
  app = await openApp({ books: [PDF.file] });
  await app.openBook("Books/" + PDF.file, UNIQUE);
  const { from, to } = PDF.acrossPages;
  await app.locate(to);
  const { a, b } = await app.run<{ a: { x: number; y: number }; b: { x: number; y: number } }>(`
    const [first] = testing.textRects(${JSON.stringify(from)}), last = testing.textRects(${JSON.stringify(to)}).at(-1);
    return { a: { x: first.left + 1, y: (first.top + first.bottom) / 2 }, b: { x: last.right - 1, y: (last.top + last.bottom) / 2 } }`);
  await app.drag(a, b);
  expect((await app.selectedText()).replace(/\s+/g, " ").trim()).toBe(`${from} Page 1 ${to}`);
});

it.each(["phone", "tablet"] as const)("scrolls the large book in Obsidian's mobile interface on a %s", async device => {
  app = await openApp({ files: {} });
  const { largePdf } = await import("../fixtures/generate.ts");
  const { copyFileSync, mkdirSync } = await import("node:fs");
  mkdirSync(app.vault + "/Books", { recursive: true });
  copyFileSync(largePdf(), app.vault + "/Books/large.pdf");
  await app.emulateMobile(device);
  await app.openBook("Books/large.pdf", LARGE_PDF.line(1));
  await app.until("the first page", `return document.querySelector(".ver-pdf-slot canvas")`);
  const { x, y } = await app.run<{ x: number; y: number }>(`
    const { left, top, width, height } = document.querySelector(".ver-book").getBoundingClientRect();
    return { x: left + width / 2, y: top + height / 2 }`);
  const scrolled = () => app.run<number>(`return document.querySelector(".ver-pdf").scrollTop`);
  await app.swipe({ x, y: y + 150 }, { x, y: y - 150 });
  await expect.poll(scrolled).toBeGreaterThan(100);
  const most = await app.run<{ pixels: number; pages: number }>(`
    const scroller = document.querySelector(".ver-pdf");
    const most = { pixels: 0, pages: 0 };
    for (let before = -1; scroller.scrollTop > before;) {
      before = scroller.scrollTop;
      scroller.scrollTop += 1800;
      await new Promise(resolve => setTimeout(resolve, 20));
      const pixels = [...scroller.querySelectorAll("canvas")].reduce((sum, c) => sum + c.width * c.height, 0);
      most.pixels = Math.max(most.pixels, pixels);
      most.pages = Math.max(most.pages, scroller.querySelectorAll(".ver-pdf-slot").length);
    }
    return most`);
  await app.until("the last page", `return testing.has(${JSON.stringify(LARGE_PDF.line(320))})`);
  expect(most.pixels).toBeLessThanOrEqual(24_000_000);
  expect(most.pages).toBeLessThanOrEqual(8);
  await app.screenshot("pdf-" + device);
});
