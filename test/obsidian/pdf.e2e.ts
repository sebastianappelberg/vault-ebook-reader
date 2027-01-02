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
  await app.press("Appearance");
  await app.sheet();
  await app.run(`
    const input = document.querySelector('.ver-sheet input[aria-label="Zoom"]');
    input.value = "1.75";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));`);
  await app.press("Close");
  await app.noSheet();
  await expect.poll(() => offset(id, quote)).toBeLessThan(1);
  await app.screenshot("pdf-dark-zoomed");
  // In dark mode with default originalColors: false, page is darkened.
  expect(await app.run(`return getComputedStyle(document.querySelector(".ver-pdf-page")).backgroundColor`)).not.toBe("rgb(255, 255, 255)");
  // With originalColors: true, page stays white.
  await app.run(`document.querySelector(".ver-pdf").classList.add("is-original-colors")`);
  expect(await app.run(`return getComputedStyle(document.querySelector(".ver-pdf-page")).backgroundColor`)).toBe("rgb(255, 255, 255)");
  await app.run(`document.querySelector(".ver-pdf").classList.remove("is-original-colors")`);
  // Obsidian's PDF.js says where it draws each character: a line then needs few pieces, one after the other.
  expect(await app.run(`
    return Math.max(...[...document.querySelectorAll(".ver-pdf-line")].flatMap(line => {
      const boxes = [...line.querySelectorAll("span")].map(span => span.getBoundingClientRect());
      return line.style.transform ? [] : boxes.slice(1).map((box, i) => Math.abs(box.left - boxes[i].right) / box.height);
    }))`)).toBeLessThan(0.05);
});

it("selects across a page break and shows the range in the note, Highlights and closed-book Quotes", async () => {
  app = await openApp({ books: [PDF.file] });
  await app.openBook("Books/" + PDF.file, UNIQUE);
  const { from, to } = PDF.acrossPages;
  await app.locate(to);
  const { a, b } = await app.run<{ a: { x: number; y: number }; b: { x: number; y: number } }>(`
    const [first] = testing.textRects(${JSON.stringify(from)}), last = testing.textRects(${JSON.stringify(to)}).at(-1);
    return { a: { x: first.left + 1, y: (first.top + first.bottom) / 2 }, b: { x: last.right - 1, y: (last.top + last.bottom) / 2 } }`);
  await app.drag(a, b);
  expect((await app.selectedText()).replace(/\s+/g, " ").trim()).toBe(`${from} Page 1 ${to}`);
  await app.click(await app.button());
  const id = await app.until<string>("the saved highlight", `return Object.keys(testing.highlights())[0]`);
  expect(app.read("Book notes/" + PDF.title + ".md")).toContain(`highlight=${id}) · Pages 1–2\n`);
  await app.press("Contents");
  await app.sheet();
  await app.press("Highlights");
  await app.until("the range", `return document.querySelector(".ver-highlight-meta")?.innerText.includes("Pages 1–2")`);
  await app.press("Close");
  await app.noSheet();
  await app.run(`
    await app.workspace.getLeavesOfType("vault-ebook-reader")[0].setViewState({ type: "empty" });
    await app.plugins.plugins["vault-ebook-reader"].services.openLibrary();`);
  await app.press("Quotes");
  await app.until("the closed book's range", `return document.querySelector(".ver-quote-footer")?.innerText.includes("Pages 1–2")`);
  expect(await app.run(`return document.querySelector(".ver-quote-text").innerText`)).not.toContain("Pages 1–2");
});

it("runs openPdfFile and PDF view features against Obsidian's bundled PDF.js", async () => {
  app = await openApp({ books: [PDF.file] });
  const fileResult = await app.run<any>(`
    const services = app.plugins.plugins["vault-ebook-reader"].services;
    const file = app.vault.getAbstractFileByPath("Books/${PDF.file}");
    const data = await app.vault.readBinary(file);
    const open = await services.openBookFile("pdf");
    const book = await open(data);
    const info = await book.info();
    const cover = await book.cover(180);
    const placements = await book.place([
      { id: "u", quote: ${JSON.stringify(UNIQUE)}, comment: "", color: "yellow", at: null, pos: 0.1, before: "", after: "", chapter: null, created: "2026-01-01T00:00:00Z" },
      { id: "a", area: true, quote: "Page 1", comment: "", color: "green", at: null, pos: 0, before: "", after: "", chapter: null, created: "2026-01-01T00:00:00Z" },
    ]);
    const pMid = await book.pointAt(0.5);
    book.destroy();
    return { info, coverType: cover?.type ?? null, coverSize: cover?.size ?? 0, placements, pMid };
  `);
  expect(fileResult.info.title).toBe(PDF.title);
  expect(["image/jpeg", "image/png"]).toContain(fileResult.coverType);
  expect(fileResult.coverSize).toBeGreaterThan(0);
  expect(fileResult.placements.map((p: any) => [p.id, p.state])).toEqual([
    ["u", "moved"],
    ["a", "unplaced"],
  ]);
  expect(fileResult.pMid).toMatch(/^page=\d+&char=\d+$/);

  await app.openBook("Books/" + PDF.file, UNIQUE);
  const viewCheck = await app.run<any>(`
    const leaf = app.workspace.getLeavesOfType("vault-ebook-reader")[0];
    const view = leaf?.view?.reader?.view;
    if (!view) throw new Error("no active PDF view");
    const place = view.place();
    const hits = [];
    for await (const h of view.search(${JSON.stringify(UNIQUE)}, new AbortController().signal)) hits.push(h);
    view.mark(hits[0]?.at ?? null);
    const marks = document.querySelectorAll(".ver-pdf-mark").length;
    const markHasHl = [...document.querySelectorAll(".ver-pdf-mark")].some(el => el.hasAttribute("data-highlight"));
    view.mark(null);
    return { place, hitCount: hits.length, marks, markHasHl };
  `);
  expect(viewCheck.place?.page?.total).toBe(PDF.pages);
  expect(viewCheck.hitCount).toBe(1);
  expect(viewCheck.marks).toBeGreaterThan(0);
  expect(viewCheck.markHasHl).toBe(false);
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

it.each([
  [PDF.file, UNIQUE],
  [REAL_PDF.file, "Coast Guard will not retaliate against"],
])("loads fonts offline and aligns highlights with an Android user agent in %s", async (file, quote) => {
  app = await openApp({ books: [file] });
  await app.run(`
    Object.defineProperty(navigator, "userAgent", { value: "Mozilla/5.0 (Linux; Android 14; wv)" });
    await app.plugins.plugins["vault-ebook-reader"].services.openBook("Books/${file}");
  `);
  await app.until("the book’s text", `return testing.has(${JSON.stringify(quote)})`);
  // PDF.js gives binary fonts (bundled Helvetica substitute or embedded) an _f name.
  // Local system substitutes get an _sf name instead.
  await expect.poll(() => app.run(`
    return [...document.fonts].filter(font => font.status === "loaded").map(font => font.family);
  `)).toContainEqual(expect.stringMatching(/^g_d\d+_f\d+$/));
  const id = await app.highlight(quote);
  expect(await offset(id, quote)).toBeLessThan(1);
});
