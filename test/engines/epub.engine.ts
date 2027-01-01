// The EPUB view's own behaviour, in both engines. What both views promise is in contract.engine.ts.
import { join } from "node:path";
import { mkdirSync } from "node:fs";
import type { BrowserContextOptions } from "playwright";
import { describe, expect, it } from "vitest";
import type { Capture, Highlight } from "../../src/contract.ts";
import { damage, longNovel, makeEpub, withoutFile, type BookOptions } from "../epub-books.ts";
import { EPUB, REAL_EPUB, REPEATED, UNIQUE } from "../fixtures/books.ts";
import { png } from "../fixtures/epub.ts";
import { paragraph, random } from "../fixtures/text.ts";
import { ENGINES, openBook, openPage, type Engine, type Harness } from "./harness.ts";

const collapsed = (text: string) => text.replace(/\s+/g, " ").trim();
const clean = (book: Harness) => {
  expect(book.errors).toEqual([]);
  expect(book.requests).toEqual([]);
};

/** Opens a book made for one test. */
async function openMade(engine: Engine, options: BookOptions | Uint8Array, context?: BrowserContextOptions): Promise<Harness> {
  const book = await openPage(engine, context);
  const data = Buffer.from(options instanceof Uint8Array ? options : makeEpub(options)).toString("base64");
  book.info = await book.page.evaluate(async data =>
    window.harness.create("epub").open(Uint8Array.from(atob(data), c => c.charCodeAt(0)).buffer, window.harness.appearance), data);
  return book;
}

/** Runs in the page with the frame's document. */
const inFrame = <T, A>(book: Harness, run: (doc: Document, argument: A) => T, argument?: A): Promise<T> =>
  book.page.evaluate(([code, argument]) => {
    const doc = document.querySelector("iframe")!.contentDocument!;
    return (0, eval)(`(${code})`)(doc, argument) as T;
  }, [run.toString(), argument] as const) as Promise<T>;

const text = (seed: number, sentences: number) => paragraph(random(seed), sentences);
/** A chapter that is long enough to be loaded and freed on its own. */
const long = (name: string, seed: number) =>
  `<h2>${name}</h2>` + Array.from({ length: 30 }, (_, i) => `<p>${name}, paragraph ${i + 1}. ${text(seed * 100 + i, 5)}</p>`).join("\n");

/** Returning from chapter one loads the chapter and its pictures afresh. */
async function restoredPictures(book: Harness, count: number) {
  await expect.poll(() => inFrame(book, doc => [...doc.images].map(img => img.complete && img.naturalHeight)))
    .toEqual(Array(count).fill(1200));
}

/** Selects between two characters on screen with the mouse, from the first to the second. */
async function selectBetween(book: Harness, from: string, to: string, backwards = false) {
  await book.page.evaluate(() => window.harness.view!.clearSelection());
  await book.locate(from);
  await book.locate(to); // both on screen, as the texts are near each other
  const places = await book.page.evaluate(([from, to]) => {
    const [first] = window.testing.textRects(from);
    const last = window.testing.textRects(to).at(-1)!;
    return [{ x: first!.left + 1, y: (first!.top + first!.bottom) / 2 }, { x: last.right - 1, y: (last.top + last.bottom) / 2 }] as const;
  }, [from, to] as const);
  await (backwards ? book.drag(places[1], places[0]) : book.drag(places[0], places[1]));
  return (await book.capture())!;
}

/** Highlights whose rectangles don't cover their text exactly, compared with each character's own place. */
const misplaced = (book: Harness, quotes: Record<string, string>) => book.page.evaluate(quotes => {
  const wrong: string[] = [];
  const doc = document.querySelector("iframe")!.contentDocument!;
  const drawn = window.testing.highlights();
  for (const [id, quote] of Object.entries(quotes)) {
    if (!window.testing.has(quote)) continue;
    const boxes = drawn[id] ?? [];
    const texts = window.testing.textRects(quote).filter(({ left, right }) => right > left);
    if (!boxes.length) wrong.push(`${id} isn't drawn`);
    const slack = 1.5;
    for (const t of texts) {
      const y = (t.top + t.bottom) / 2;
      const fits = boxes.some(b => b.left <= t.left + slack && b.right >= t.right - slack && b.top <= y && b.bottom >= y);
      if (!fits) wrong.push(`${id} misses ${JSON.stringify(t)} in ${JSON.stringify(boxes)}`);
    }
    // Nothing beyond the text either.
    for (const b of boxes) {
      const line = texts.filter(t => (t.top + t.bottom) / 2 > b.top && (t.top + t.bottom) / 2 < b.bottom);
      if (!line.length || b.left < Math.min(...line.map(t => t.left)) - slack || b.right > Math.max(...line.map(t => t.right)) + slack) wrong.push(`${id} covers too much`);
    }
  }
  void doc;
  return wrong;
}, quotes);

describe.each(ENGINES)("%s", engine => {
  describe("selecting", () => {
    it("captures nested, right-to-left and composed text, and across paragraphs and chapters, either way", async () => {
      const book = await openBook(engine, EPUB.file);
      for (const whole of [EPUB.nested, EPUB.arabic, EPUB.mixed, EPUB.japanese, EPUB.greek]) {
        // The mouse helper takes a full stop for left-to-right, so here it would end on its wrong side.
        const quote = [EPUB.arabic, EPUB.mixed].includes(whole) ? whole.slice(0, -1) : whole;
        await book.select(quote);
        expect((await book.capture())?.quote).toBe(quote);
      }
      await book.select(EPUB.composed);
      expect((await book.capture())!.quote.normalize("NFC")).toBe(EPUB.composed);
      const { from, to } = EPUB.acrossChapters;
      for (const backwards of [false, true]) {
        const capture = await selectBetween(book, from, to, backwards);
        expect(capture.quote).toBe(`${from}\nNested Words\n${to}`);
        expect(capture.chapter).toBe("Plain Beginnings");
        expect(capture.at.start).toMatch(/^epubcfi\(\/6\/2.*!/);
        expect(capture.at.end).toMatch(/^epubcfi\(\/6\/4.*!/);
      }
      const capture = await selectBetween(book, UNIQUE, "without saying a word.");
      expect(collapsed(capture.quote)).toBe(collapsed(await book.selectedText()));
      expect(capture.quote).toContain("\n");
      clean(book);
    });

    it("captures exactly the characters between any two places on screen", async () => {
      const book = await openBook(engine, EPUB.file, { viewport: { width: 500, height: 900 } });
      const next = random(11);
      for (const near of [UNIQUE, EPUB.nested, "Closed in winter"]) {
        await book.locate(near);
        for (let i = 0; i < 8; i++) {
          // Two characters of text that are on screen, and what is between them, read from the page by itself.
          const picked = await inFrame(book, (doc, [a, b]) => {
            const view = doc.defaultView!;
            const walker = doc.createTreeWalker(doc.querySelector("main")!, 4);
            const seen: { node: Text; at: number; left: number; right: number; y: number }[] = [];
            const range = doc.createRange();
            while (walker.nextNode()) {
              const node = walker.currentNode as Text;
              for (let at = 0; at < node.length; at++) {
                if (!/[\w.,]/.test(node.data[at]!)) continue;
                range.setStart(node, at);
                range.setEnd(node, at + 1);
                const { left, right, top, bottom } = range.getBoundingClientRect();
                if (top > 5 && bottom < view.innerHeight - 5 && right > left) seen.push({ node, at, left, right, y: (top + bottom) / 2 });
              }
            }
            const [first, last] = [a!, b!].map(share => Math.floor(share * seen.length)).sort((x, y) => x - y).map(n => seen[n]!);
            range.setStart(first!.node, first!.at);
            range.setEnd(last!.node, last!.at + 1);
            return { from: { x: first!.left + 0.5, y: first!.y }, to: { x: last!.right - 0.5, y: last!.y }, words: range.toString().replace(/\s+/g, "") };
          }, [next(), next()]);
          // Pressing on what is selected would drag it away instead.
          await book.page.evaluate(() => window.harness.view!.clearSelection());
          await (i % 2 ? book.drag(picked.to, picked.from) : book.drag(picked.from, picked.to));
          expect((await book.capture())?.quote.replace(/\s+/g, "")).toBe(picked.words);
        }
      }
      clean(book);
    });

    it("leaves out the space at the ends, and ends at the paragraph for a triple click", async () => {
      const book = await openMade(engine, { chapters: ["<p>  First  words here.  </p>\n\n<p>Second one.</p>\n<p> </p>", "<p>Third one.</p>"] });
      await expect.poll(() => book.page.evaluate(() => window.testing.has("Third one."))).toBe(true);
      const { start } = await book.locate("words");
      await book.page.mouse.dblclick(start.x + 3, start.y);
      expect((await book.capture())?.quote).toBe("words");
      await book.page.mouse.click(start.x + 3, start.y, { clickCount: 3 });
      expect(await book.capture()).toMatchObject({ quote: "First words here.", before: "", after: "Second one. Third one." });
      // As a drag ends that goes a little too far: at the very start of the next block, or chapter.
      const captureOf = (from: string, to: string, offset: number) => inFrame(book, (doc, [from, to, offset]) => {
        const nodeOf = (text: string) => {
          const walker = doc.createTreeWalker(doc.querySelector("main")!, 4);
          while (walker.nextNode()) if ((walker.currentNode as Text).data.includes(text)) return walker.currentNode;
          throw new Error(text);
        };
        doc.getSelection()!.setBaseAndExtent(nodeOf(from as string), 0, nodeOf(to as string), offset as number);
        return (window as unknown as { harness: { view: { capture(): Capture | null } } }).harness.view.capture()?.quote;
      }, [from, to, offset]);
      expect(await captureOf("First", "Second", 0)).toBe("First words here.");
      expect(await captureOf("Second", "Third", 0)).toBe("Second one.");
      expect(await captureOf("Third", "Third", 0)).toBeUndefined();
      // Whole blocks, which is what "select all" gives.
      await inFrame(book, doc => { doc.getSelection()!.selectAllChildren(doc.body); });
      expect((await book.capture())?.quote).toBe("First words here.\nSecond one.\nThird one.");
      clean(book);
    });

    it("gives nothing, rather than a part, when everything in a long book is selected", async () => {
      const book = await openMade(engine, { chapters: Array.from({ length: 6 }, (_, i) => long(`Part${i + 1}`, i)) });
      await inFrame(book, doc => { doc.getSelection()!.selectAllChildren(doc.body); });
      expect(await book.capture()).toBeNull();
      clean(book);
    });

    it("tells listeners of a selection, and of touches in the frame", async () => {
      const book = await openBook(engine, EPUB.file, { hasTouch: true });
      const { start } = await book.locate(UNIQUE);
      await book.page.evaluate(() => {
        const seen: string[] = (window as unknown as { seen: string[] }).seen = [];
        document.querySelector("iframe")!.contentDocument!.addEventListener("touchstart", () => seen.push("frame"));
        for (const target of [document, document.querySelector("#book")!.parentElement!]) target.addEventListener("touchstart", () => seen.push("parent"));
      });
      await book.page.touchscreen.tap(start.x, start.y);
      expect(await book.page.evaluate(() => (window as unknown as { seen: string[] }).seen)).toEqual(["frame"]);
      await book.page.evaluate(quote => window.testing.selectByScript(quote), UNIQUE);
      await expect.poll(() => book.page.evaluate(() => window.harness.captures.at(-1)?.quote)).toBe(UNIQUE);
      await inFrame(book, doc => doc.getSelection()!.removeAllRanges());
      await expect.poll(() => book.page.evaluate(() => window.harness.captures.at(-1))).toBeNull();
      clean(book);
    });
  });

  it("captures a space where the page parts the words, and only there", async () => {
    const book = await openMade(engine, {
      css: `.line { display: block } .run { display: inline } .cap { float: left; font-size: 3em } .row { display: flex } .off { position: absolute; right: 0 }`,
      chapters: [`<p>Before the lines.</p><p><span class="line">First</span><span class="line">Second</span><b style="display: block !important">Third</b></p>
        <div><p class="run">Joi</p><p class="run">ned</p><div style="display: inline">up</div></div>
        <p><span class="cap">O</span>nce <ruby>漢<rt>kan</rt></ruby>字 a<br/>b c<img src="../p.png" alt="" class="line"/>d H<sub>2</sub>O</p>
        <div class="row"><span>left</span><span>right</span></div><table><tr><td>x</td><td>y</td></tr></table>
        <p>x<svg xmlns="http://www.w3.org/2000/svg" width="9" height="9"><path d="M0 0"/></svg>y <math xmlns="http://www.w3.org/1998/Math/MathML"><mi>e</mi><mo>=</mo><mi>m</mi></math> The end.</p>`,
      "<p><span class='line'>Next</span><span class='line'>part.</span></p>"],
      files: { "p.png": png(40, 40, [1, 2, 3]) },
    });
    await book.locate("part.");
    const captureOf = (from: string, to: string) => inFrame(book, (doc, [from, to]) => {
      const walker = doc.createTreeWalker(doc.querySelector("main")!, 4);
      const range = doc.createRange();
      let started = false;
      for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
        if (!started && node.data.includes(from!)) { range.setStart(node, node.data.indexOf(from!)); started = true; }
        if (started && node.data.includes(to!)) { range.setEnd(node, node.data.indexOf(to!) + to!.length); break; }
      }
      doc.getSelection()!.removeAllRanges();
      doc.getSelection()!.addRange(range);
      return (window as unknown as { harness: { view: { capture(): Capture } } }).harness.view.capture();
    }, [from, to]);
    const lines = await captureOf("First", "Second");
    expect(lines).toMatchObject({ quote: "First\nSecond", before: "Before the lines.", after: expect.stringMatching(/^Third Joinedup Once 漢kan字 a b c d H2O/) });
    const all = await captureOf("Before", "part.");
    expect(all.quote).toBe("Before the lines.\nFirst\nSecond\nThird\nJoinedup\nOnce 漢kan字 a\nb c\nd H2O\nleft\nright\nx\ny\nxy e=m The end.\nNext\npart.");
    expect(await captureOf("part.", "part.")).toMatchObject({ quote: "part.", before: expect.stringMatching(/ left right x y xy e=m The end\. Next$/) });
    // Found again as they are, and by their words alone (both multi-line and 0.0.1 single-line).
    const highlights = [lines, all].map((capture, i): Highlight => ({ ...capture, id: `h${i}`, comment: "", color: "yellow", created: "" }));
    expect((await book.show(highlights)).map(({ state }) => state)).toEqual(["exact", "exact"]);
    const again = await book.show(highlights.map(highlight => ({ ...highlight, at: null })));
    expect(again).toMatchObject([lines, all].map(({ at }) => ({ state: "moved", at })));
    const singleLine = await book.show(highlights.map(highlight => ({ ...highlight, quote: highlight.quote.replaceAll("\n", " "), at: null })));
    expect(singleLine).toMatchObject([lines, all].map(({ at }) => ({ state: "moved", at })));
    clean(book);
  });

  describe("highlights", () => {
    it("sit on their text at every size and width, and after chapters are freed and loaded again", async () => {
      const book = await openBook(engine, EPUB.file);
      const quotes: Record<string, string> = {};
      const highlights: Highlight[] = [];
      for (const quote of [UNIQUE, EPUB.nested, EPUB.arabic.slice(0, -1), EPUB.mixed.slice(0, -1), EPUB.japanese]) {
        const { highlight } = await book.highlight(quote);
        quotes[highlight.id] = quote;
        highlights.push(highlight);
      }
      for (const [width, scale] of [[800, 1], [390, 1], [390, 2.5], [1300, 0.6], [844, 1.3]] as const) {
        await book.page.setViewportSize({ width, height: 850 });
        await book.page.evaluate(scale => window.harness.resize(scale), scale);
        for (const quote of [UNIQUE, EPUB.nested, EPUB.mixed]) {
          await book.locate(quote);
          await expect.poll(() => misplaced(book, quotes), { message: `${width} at ${scale}` }).toEqual([]);
        }
      }
      await book.locate("Short Chapter 20");
      expect(await book.page.evaluate(quote => window.testing.has(quote), UNIQUE)).toBe(false); // freed
      await book.locate(UNIQUE);
      await expect.poll(() => misplaced(book, quotes)).toEqual([]);
      expect(Object.keys(await book.highlights())).toContain(highlights[0]!.id);
      clean(book);
    });

    it("are out of reach of the book's styles", async () => {
      const book = await openMade(engine, {
        css: `* { margin: 3px !important } div { display: none; padding: 9px !important; border: 5px solid !important; transform: translate(30px, 40px) !important; opacity: 0 !important }
          section > div, html ~ div, :root ~ div, main div, [data-highlight] { display: none !important; min-width: 500px !important }`,
        chapters: [`<p>Before it. A sentence to mark. ${text(6, 4)}</p>`],
      });
      const { highlight } = await book.highlight("A sentence to mark.");
      expect(await misplaced(book, { [highlight.id]: "A sentence to mark." })).toEqual([]);
      expect(await inFrame(book, doc => {
        const { display, transform, paddingTop, opacity } = doc.defaultView!.getComputedStyle(doc.querySelector(".ver-highlights")!);
        return { display, transform, paddingTop, opacity };
      })).toEqual({ display: "block", transform: "none", paddingTop: "0px", opacity: "0.4" });
      clean(book);
    });

    it("are cut off where the text is, in what scrolls sideways", async () => {
      const words = Array.from({ length: 6 }, (_, i) => `<td>Unbreakable${i}</td>`).join("");
      const book = await openMade(engine, { chapters: [`<p>Before it.</p><div style="width: 180px"><table><tr>${words}</tr></table></div><p>After it.</p>`] },
        { viewport: { width: 500, height: 800 } });
      const scrollTo = (left: number) => inFrame(book, (doc, left) => {
        const box = doc.querySelector("ver-table")!;
        box.scrollLeft = left;
        const { left: from, right: to } = box.getBoundingClientRect();
        return { from, to };
      }, left);
      await scrollTo(1e5);
      const { highlight } = await book.highlight("Unbreakable5");
      const { id } = highlight;
      const { from, to } = await scrollTo(0);
      await expect.poll(async () => (await book.highlights())[id] ?? []).toEqual([]);
      // Half in view: up to the edge and no further.
      const [word] = await book.textRects("Unbreakable5");
      await scrollTo((word!.left + word!.right) / 2 - to);
      await expect.poll(async () => (await book.highlights())[id]?.map(({ right }) => Math.round(right))).toEqual([Math.round(to)]);
      await scrollTo(1e5);
      await expect.poll(() => misplaced(book, { [id]: "Unbreakable5" })).toEqual([]);
      // One that goes on before and after the table.
      await scrollTo(0);
      const across = await selectBetween(book, "Before it.", "After it.");
      await book.show([{ ...highlight, ...across, id: "across" }]);
      const boxes = (await book.highlights())["across"]!;
      expect(boxes).toHaveLength(3);
      expect(boxes.every(({ left, right }) => left >= from - 1 && right <= to + 1)).toBe(true);
      clean(book);
    });

    it("follow text that only the height of the screen moves", async () => {
      const book = await openMade(engine, { css: "@media (max-height: 500px) { p { text-align: right } }", chapters: ["<p>Some words.</p>" + long("A", 1)] },
        { viewport: { width: 600, height: 800 } });
      const { highlight } = await book.highlight("Some words.");
      await book.page.evaluate(() => window.harness.view!.clearSelection());
      const left = async () => (await book.textRects("Some words."))[0]!.left;
      const before = await left();
      for (const [height, moved] of [[450, true], [800, false]] as const) {
        await book.page.setViewportSize({ width: 600, height });
        await expect.poll(async () => await left() > before + 100).toBe(moved);
        await expect.poll(() => misplaced(book, { [highlight.id]: "Some words." })).toEqual([]);
      }
      clean(book);
    });

    it("follow text in a table that is scrolled sideways, and out of collapsed parts", async () => {
      const words = Array.from({ length: 12 }, (_, i) => `<td>Unbreakable${i}</td>`).join("");
      const book = await openMade(engine, { chapters: [`<table><tr>${words}</tr></table><details><summary>More</summary><p>${text(5, 2)}</p></details>`] },
        { viewport: { width: 400, height: 800 } });
      const { highlight } = await book.highlight("Unbreakable1");
      await inFrame(book, doc => { doc.querySelector("ver-table")!.scrollLeft = 60; });
      await expect.poll(() => misplaced(book, { [highlight.id]: "Unbreakable1" })).toEqual([]);
      expect(await inFrame(book, doc => doc.documentElement.scrollWidth <= doc.defaultView!.innerWidth)).toBe(true);
      expect(await inFrame(book, doc => doc.querySelector("ver-details p")!.getClientRects().length)).toBe(1);
      clean(book);
    });
  });

  describe("the reading place", () => {
    /** The first whole paragraph on screen, and how far it is from the top. */
    const topmost = (book: Harness) => inFrame(book, doc => {
      for (const p of doc.querySelectorAll("p")) {
        const { top } = p.getBoundingClientRect();
        if (top > 20) return { text: p.textContent.slice(0, 30), top };
      }
      throw new Error("nothing on screen");
    });
    const topOf = (book: Harness, text: string) => inFrame(book, (doc, text) =>
      [...doc.querySelectorAll("p")].find(p => p.textContent.startsWith(text!))?.getBoundingClientRect().top ?? NaN, text);

    it("doesn't jump while scrolling up through chapters that load", async () => {
      const book = await openMade(engine, { chapters: Array.from({ length: 8 }, (_, i) => long(`Part${i + 1}`, i)), css: "p { margin: 1.7em 0; font-size: 1.2em }" });
      await book.locate("Part8, paragraph 25.");
      // Straight to the middle, which hasn't been loaded, and up from there.
      await inFrame(book, doc => { doc.scrollingElement!.scrollTop *= 0.55; });
      await book.page.waitForTimeout(500);
      let loaded = 0;
      for (let i = 0; i < 40; i++) {
        const before = await topmost(book);
        const step = 180;
        await inFrame(book, (doc, step) => { doc.scrollingElement!.scrollTop -= step!; }, step);
        await book.page.waitForTimeout(i % 5 ? 20 : 300);
        const after = await topOf(book, before.text);
        expect(Math.abs(after - before.top - step), `step ${i}`).toBeLessThan(2);
        loaded = Math.max(loaded, await inFrame(book, doc => doc.querySelectorAll("ver-html").length));
      }
      expect(loaded).toBeLessThan(8); // those far away are freed
      await inFrame(book, doc => { doc.scrollingElement!.scrollTop = 0; });
      await expect.poll(() => topOf(book, "Part1, paragraph 1.")).toBeLessThan(200);
      expect(await topOf(book, "Part1, paragraph 1.")).toBeGreaterThan(0);
      clean(book);
    });

    it("leaves nothing out of reach above the top", async () => {
      const book = await openMade(engine, { chapters: Array.from({ length: 5 }, (_, i) => long(`Part${i + 1}`, i)), css: "p { font-size: 1.4em }" });
      await book.locate("Part5, paragraph 28."); // the first chapters are freed
      // Up in jumps, with chapters loading meanwhile that may be taller than was thought.
      const above = await inFrame(book, async doc => {
        const scroller = doc.scrollingElement!;
        let worst = 0;
        for (let i = 0; i < 60; i++) {
          scroller.scrollTop -= 700;
          await new Promise(resolve => setTimeout(resolve, 20));
          if (scroller.scrollTop < 1) worst = Math.min(worst, doc.querySelector("section")!.getBoundingClientRect().top);
        }
        return worst;
      });
      expect(above).toBeGreaterThan(-2);
      clean(book);
    });

    it.each(["stationary finger", "scroll", "selection"])("respects a %s while restoring a delayed illustration", async action => {
      const book = await openMade(engine, {
        chapters: [long("Intro", 1), '<img src="../p.png" alt=""/>'],
        files: { "p.png": png(400, 1200, [180, 60, 60]) },
      });
      const before = await book.page.evaluate(async () => {
        const view = window.harness.view!;
        const { library } = view as unknown as { library: { pointAt(n: number): Promise<string>; newUrl(path: string): Promise<string> } };
        const newUrl = library.newUrl.bind(library);
        let release!: () => void;
        const wait = new Promise<void>(resolve => { release = resolve; });
        library.newUrl = async path => { await wait; return newUrl(path); };
        await view.goTo(await library.pointAt(1));
        const doc = document.querySelector("iframe")!.contentDocument!;
        doc.dispatchEvent(Object.assign(new Event("touchstart"), { touches: [{}] }));
        release();
        return doc.images[0]!.getBoundingClientRect().top;
      });
      expect(before).toBeGreaterThan(50);
      await restoredPictures(book, 1);
      const top = () => inFrame(book, doc => doc.images[0]!.getBoundingClientRect().top);
      expect(await top()).toBeCloseTo(before, 0);
      if (action === "selection") {
        // Clear it before release so only the earlier selectionchange can cancel the retry.
        await inFrame(book, async doc => {
          const selection = doc.getSelection()!;
          const changed = new Promise<void>(resolve => doc.addEventListener("selectionchange", () => resolve(), { once: true }));
          selection.selectAllChildren([...doc.querySelectorAll("p")].at(-1)!);
          await changed;
          selection.removeAllRanges();
        });
      }
      if (action === "scroll") await inFrame(book, doc => { doc.scrollingElement!.scrollTop += 400; });
      await inFrame(book, doc => doc.dispatchEvent(Object.assign(new Event("touchend"), { touches: [] })));
      if (action !== "stationary finger") {
        await book.page.waitForTimeout(400); // past settlement
        const expected = action === "scroll" ? before - 400 : before;
        expect(Math.abs(await top() - expected)).toBeLessThan(2);
      } else {
        await expect.poll(async () => Math.abs(await top())).toBeLessThan(2);
      }
      clean(book);
    });

    it("keeps a loading SVG image URL alive when its chapter is freed", async () => {
      const book = await openMade(engine, {
        chapters: [long("Intro", 1), '<svg xmlns="http://www.w3.org/2000/svg" width="400" height="600"><image href="../p.png" width="400" height="600"/></svg>'],
        files: { "p.png": png(400, 600, [180, 60, 60]) },
      });
      const result = await book.page.evaluate(async at => {
        const view = window.harness.view!;
        const reader = view as unknown as { library: { urls: Set<string> }; chapters: unknown[]; free(chapter: unknown): void };
        const doc = document.querySelector("iframe")!.contentDocument!;
        const freed = new Promise<{ url: string; retained: boolean }>(resolve => {
          const observer = new MutationObserver(() => {
            const image = doc.querySelector("image[href]");
            if (!image) return;
            observer.disconnect();
            const url = image.getAttribute("href")!;
            reader.free(reader.chapters[1]);
            resolve({ url, retained: reader.library.urls.has(url) });
          });
          observer.observe(doc.body, { subtree: true, attributes: true, attributeFilter: ["href"] });
        });
        await view.goTo(at);
        return freed;
      }, book.info!.toc[1]!.at!);
      expect(result.retained).toBe(true);
      await expect.poll(() => book.page.evaluate(url =>
        (window.harness.view as unknown as { library: { urls: Set<string> } }).library.urls.has(url), result.url)).toBe(false);
      clean(book);
    });

    it("stays when pictures arrive above it, and when size and width change and change back", async () => {
      const pictures = Array.from({ length: 6 }, (_, i) => `<p>Before picture ${i}</p><img src="../p.png" alt=""/>`).join("");
      const book = await openMade(engine, { chapters: [pictures + long("Body", 1)], files: { "p.png": png(700, 500, [9, 200, 90]) } });
      await book.locate("Body, paragraph 14.");
      await book.page.waitForTimeout(300);
      const before = await topmost(book);
      // As if they came only now.
      await inFrame(book, doc => { for (const img of doc.querySelectorAll("img")) { const { src } = img; img.src = ""; setTimeout(() => { img.src = src; }, 400); } });
      await book.page.waitForTimeout(250);
      expect(Math.abs(await topOf(book, before.text) - before.top)).toBeLessThan(2);
      await book.page.waitForTimeout(800);
      expect(Math.abs(await topOf(book, before.text) - before.top)).toBeLessThan(2);

      const { start } = await book.locate("Body, paragraph 14.");
      await inFrame(book, (doc, y) => { doc.scrollingElement!.scrollTop += y! - 5; }, start.y - 10);
      await book.page.waitForTimeout(300);
      const first = await topOf(book, "Body, paragraph 14.");
      for (const change of [
        () => book.page.setViewportSize({ width: 900, height: 420 }), () => book.page.evaluate(() => window.harness.resize(1.75)),
        () => book.page.setViewportSize({ width: 390, height: 800 }), () => book.page.evaluate(() => window.harness.resize(1)),
        () => book.page.setViewportSize({ width: 800, height: 900 }),
      ]) {
        await change();
        await book.page.waitForTimeout(250);
        expect(Math.abs(await topOf(book, "Body, paragraph 14.") - first)).toBeLessThan(25);
      }
      expect(Math.abs(await topOf(book, "Body, paragraph 14.") - first)).toBeLessThan(2);
      clean(book);
    });

    it("is where the reader has just scrolled to, even if a picture arrives before the browser has said so", async () => {
      const book = await openMade(engine, { chapters: [`<p><img src="../p.png" alt=""/></p>` + long("Part1", 1), ...[2, 3, 4, 5, 6].map(n => long(`Part${n}`, n))], files: { "p.png": png(60, 50, [9, 90, 200]) } });
      await book.page.waitForTimeout(500);
      await inFrame(book, doc => {
        doc.scrollingElement!.scrollTop = doc.querySelectorAll("section")[4]!.offsetTop + 600;
        const picture = doc.querySelector("img")!;
        picture.style.height = "400px";
        picture.dispatchEvent(new Event("load"));
      });
      await expect.poll(() => inFrame(book, doc => {
        const { top, bottom } = doc.querySelectorAll("section")[4]!.getBoundingClientRect();
        return top < 0 && bottom > 0 && doc.querySelectorAll("section")[4]!.querySelectorAll("p").length;
      })).toBe(30);
      clean(book);
    });

    it("stays when pictures arrive in a chapter that wasn't there yet when it was scrolled to", async () => {
      const picture = `<p><img src="../p.png" alt=""/></p>`;
      const book = await openMade(engine, {
        chapters: Array.from({ length: 8 }, (_, i) => picture + picture + long(`Part${i + 1}`, i)), files: { "p.png": png(600, 500, [9, 90, 200]) },
      });
      // Pictures wait until they are let go.
      await book.page.evaluate(() => {
        const { archive } = (window.harness.view as unknown as { library: { archive: { blob(path: string): Promise<Blob | null> } } }).library;
        const { blob } = archive;
        const free = new Promise<void>(resolve => { (window as unknown as { letGo(): void }).letGo = resolve; });
        archive.blob = async path => { await free; return blob(path); };
      });
      const into = await inFrame(book, doc => {
        const section = doc.querySelectorAll("section")[5]!;
        doc.scrollingElement!.scrollTop += section.getBoundingClientRect().top + section.getBoundingClientRect().height / 2;
        return section.childElementCount;
      });
      expect(into).toBe(0); // it isn't there
      await expect.poll(() => inFrame(book, doc => doc.querySelectorAll("section")[5]!.querySelectorAll("p").length)).toBeGreaterThan(30);
      await book.page.waitForTimeout(600);
      const first = () => inFrame(book, doc => {
        const p = [...doc.querySelectorAll("section")[5]!.querySelectorAll("p")].find(p => p.textContent && p.getBoundingClientRect().bottom > 40)!;
        return { text: p.textContent!.slice(0, 22), top: p.getBoundingClientRect().top };
      });
      const topOf = (text: string) => inFrame(book, (doc, text) => [...doc.querySelectorAll("p")].find(p => p.textContent!.startsWith(text))!.getBoundingClientRect().top, text);
      const before = await first();
      await book.page.evaluate(() => (window as unknown as { letGo(): void }).letGo());
      await expect.poll(() => inFrame(book, doc => [...doc.querySelectorAll("section")[5]!.querySelectorAll("img")].filter(({ offsetHeight }) => offsetHeight > 300).length)).toBe(2);
      await book.page.waitForTimeout(400);
      expect(Math.abs(await topOf(before.text) - before.top)).toBeLessThan(2);
      // Larger text: the paragraph at the top is still there.
      await book.page.evaluate(() => window.harness.resize(1.5));
      await book.page.waitForTimeout(400);
      expect((await first()).text).toBe(before.text);
      await book.page.evaluate(() => window.harness.resize(1));
      await book.page.waitForTimeout(400);
      expect(Math.abs(await topOf(before.text) - before.top)).toBeLessThan(2);
      clean(book);
    });

    it("is where the reader has just scrolled to, even if the browser hasn't said so yet", async () => {
      const book = await openMade(engine, { chapters: Array.from({ length: 5 }, (_, i) => long(`Part${i + 1}`, i)) });
      await book.page.waitForTimeout(300);
      const before = await topmost(book);
      const { text, top } = await inFrame(book, doc => {
        doc.scrollingElement!.scrollTop = 1500;
        const p = [...doc.querySelectorAll("p")].find(p => p.getBoundingClientRect().top >= 0)!;
        const found = { text: p.textContent.slice(0, 30), top: p.getBoundingClientRect().top };
        void (window as unknown as { harness: { resize(size: number): Promise<void> } }).harness.resize(1.3);
        return found;
      });
      expect(text).not.toBe(before.text);
      await book.page.waitForTimeout(400);
      expect(Math.abs(await topOf(book, text) - top)).toBeLessThan(60); // the line above it grew too
      clean(book);
    });

    it("stays while text is selected, and the selection survives what loads", async () => {
      const book = await openMade(engine, { chapters: Array.from({ length: 6 }, (_, i) => long(`Part${i + 1}`, i)) });
      const quote = "Part4, paragraph 2.";
      await book.locate("Part5, paragraph 28.");
      await book.select(quote);
      const top = await topOf(book, quote);
      await inFrame(book, doc => { (doc.querySelector("ver-html") as HTMLElement).style.paddingTop = "500px"; });
      await book.page.waitForTimeout(400);
      expect(Math.abs(await topOf(book, quote) - top)).toBeLessThan(2);
      expect((await book.capture())?.quote).toBe(quote);
      await book.page.evaluate(() => window.harness.view!.clearSelection());
      await book.page.waitForTimeout(400);
      expect(Math.abs(await topOf(book, quote) - top)).toBeLessThan(2);
      expect(await inFrame(book, doc => doc.querySelector("main")!.style.marginTop)).toBe("");
      // A chapter with a selection is never freed.
      await book.select(quote);
      await inFrame(book, doc => { doc.scrollingElement!.scrollTop = 0; });
      await book.page.waitForTimeout(500);
      expect((await book.capture())?.quote).toBe(quote);
      clean(book);
    });

    it("keeps the selected text on screen when a phone is turned", async () => {
      const book = await openBook(engine, EPUB.file, { viewport: { width: 390, height: 750 } });
      // Near the end of the screen, where turning pushes it off.
      const quote = EPUB.acrossChapters.to;
      await book.locate(quote);
      await book.page.evaluate(() => { document.querySelector("iframe")!.contentDocument!.scrollingElement!.scrollTop -= 230; });
      await book.page.evaluate(quote => window.testing.selectByScript(quote), quote);
      await expect.poll(() => book.capture().then(capture => capture?.quote)).toBe(quote);
      await book.page.waitForTimeout(300);
      for (const [width, height] of [[750, 300], [390, 750]] as const) {
        await book.page.setViewportSize({ width, height });
        await expect.poll(async () => {
          const [box] = await book.textRects(quote);
          return !!box && box.top > 0 && box.bottom < height - 64;
        }).toBe(true);
        expect((await book.capture())!.quote).toBe(quote);
      }
      expect(book.errors).toEqual([]);
    });

    it("doesn't move the page between pressing and letting go", async () => {
      const book = await openMade(engine, { chapters: Array.from({ length: 6 }, (_, i) => long(`Part${i + 1}`, i)) });
      await book.locate("Part5, paragraph 28.");
      await book.select("Part4, paragraph 2.");
      await inFrame(book, doc => { (doc.querySelector("ver-html") as HTMLElement).style.paddingTop = "40px"; });
      await book.page.waitForTimeout(400);
      const { start, end } = await book.locate("Part4, paragraph 3.");
      const scrollTop = () => inFrame(book, doc => doc.scrollingElement!.scrollTop);
      const before = await scrollTop();
      const { mouse } = book.page;
      await mouse.move(start.x, start.y);
      await mouse.down();
      await book.page.waitForTimeout(500);
      expect(await scrollTop()).toBe(before);
      await mouse.move(end.x, end.y, { steps: 5 });
      await mouse.up();
      expect((await book.capture())?.quote).toBe("Part4, paragraph 3.");
      await book.page.evaluate(() => window.harness.view!.clearSelection());
      await expect.poll(() => inFrame(book, doc => doc.querySelector("main")!.style.marginTop)).toBe("");
      clean(book);
    });

    it("survives being moved to another place in the document, with its highlights", async () => {
      const book = await openBook(engine, EPUB.file);
      const { highlight } = await book.highlight(REPEATED, 3);
      const top = (await book.highlights())[highlight.id]![0]!.top;
      await book.page.evaluate(() => {
        const around = document.createElement("div");
        document.body.prepend(around);
        around.append(document.querySelector("#book")!); // reloads the frame
      });
      await expect.poll(async () => (await book.highlights())[highlight.id]?.length).toBeGreaterThan(0);
      await expect.poll(async () => Math.abs((await book.highlights())[highlight.id]![0]!.top - top)).toBeLessThan(3);
      expect(await book.select(UNIQUE)).toBe(UNIQUE);
      expect((await book.capture())?.quote).toBe(UNIQUE);
      await expect.poll(() => book.page.evaluate(() => window.harness.captures.at(-1)?.quote)).toBe(UNIQUE);
      clean(book);
    });
  });

  it("keeps its place in a chapter of pictures when it is moved", async () => {
    const pictures = Array.from({ length: 10 }, () => `<p><img src="../p.png" alt=""/></p>`).join("");
    const book = await openMade(engine, { chapters: [long("A", 1), pictures, long("B", 2)], files: { "p.png": png(700, 900, [9, 200, 90]) } });
    await book.locate("A, paragraph 30.");
    await book.page.waitForTimeout(500);
    const into = () => inFrame(book, doc => {
      const { top, height } = doc.querySelectorAll("section")[1]!.getBoundingClientRect();
      return doc.querySelectorAll("img").length ? -top / height : NaN;
    });
    await inFrame(book, doc => { const { scrollingElement } = doc; scrollingElement!.scrollTop += doc.querySelectorAll("section")[1]!.getBoundingClientRect().top + 3000; });
    await book.page.waitForTimeout(500);
    const before = await into();
    expect(before).toBeGreaterThan(0.2);
    await book.page.evaluate(() => { const around = document.createElement("div"); document.body.prepend(around); around.append(document.querySelector("#book")!); });
    await book.page.waitForTimeout(1200);
    expect(await into()).toBeCloseTo(before, 1);
    clean(book);
  });

  it("goes to the right one of repeated sentences, and finds damaged positions again", async () => {
    const book = await openBook(engine, EPUB.file);
    const made: Highlight[] = [];
    for (let n = 0; n < 6; n++) made.push((await book.highlight(REPEATED, n)).highlight);
    expect(new Set(made.map(({ at }) => at!.start)).size).toBe(6);
    const damaged = made.flatMap((h, n): Highlight[] => [
      { ...h, id: `none${n}`, at: null },
      { ...h, id: `cut${n}`, at: { start: h.at!.start.slice(0, -4), end: h.at!.end } },
      { ...h, id: `shift${n}`, at: { start: h.at!.start.replace(/:(\d+)\)$/, (_, i) => `:${+i + 3})`), end: h.at!.end } },
    ]);
    const placements = await book.show([...made, ...damaged]);
    for (const { id, ...placement } of placements) {
      const number = /^[a-z]+(\d)$/.exec(id);
      if (number && placement.state !== "exact") expect(placement, id).toMatchObject({ state: "moved", at: made[Number(number[1])]!.at });
      else expect(placement.state, id).toBe("exact");
    }
    clean(book);
  });

  it.each([0, 1500])("shows a message for a chapter that is damaged from byte %s, and the rest of the book works", async from => {
    const chapters = [long("A", 1) + "<p>Last of A.</p>", long("B", 2), "<p>First of C.</p>" + long("C", 3)];
    const book = await openMade(engine, damage(makeEpub({ chapters }), "text/c2.xhtml", from));
    const message = () => inFrame(book, doc => doc.querySelector(".ver-failed")?.textContent);
    await book.locate("Last of A.");
    await expect.poll(message).toBe("This part of the book can't be shown.");
    // Up to it, over it, and right to its edge.
    expect((await selectBetween(book, "Last", "of A.")).quote).toBe("Last of A.");
    const captureTo = (end: string) => inFrame(book, (doc, end) => {
      const find = (text: string) => [...doc.querySelectorAll("p")].find(p => p.textContent === text)!.firstChild!;
      doc.getSelection()!.setBaseAndExtent(find("Last of A."), 0, end === "message" ? doc.querySelector(".ver-failed")! : find(end!), 0);
      return (window as unknown as { harness: { view: { capture(): Capture | null } } }).harness.view.capture()?.quote ?? null;
    }, end);
    expect(await captureTo("message")).toBe("Last of A.");
    expect(await captureTo("First of C.")).toBeNull();
    await inFrame(book, doc => doc.getSelection()!.removeAllRanges());

    const { highlight } = await book.highlight("First of C.");
    const inside = { start: "epubcfi(/6/4!/4/4/1:0)", end: "epubcfi(/6/4!/4/4/1:15)" };
    const placements = await book.show([highlight, { ...highlight, id: "inside", at: inside, quote: "B, paragraph 1." },
      { ...highlight, id: "across", at: null, quote: "Last of A. First of C." }]);
    expect(placements.map(({ state }) => state)).toEqual(["exact", "unplaced", "unplaced"]);
    expect(await book.page.evaluate(at => window.harness.view!.goTo(at).then(() => "went", error => String(error.message)), inside)).toMatch(/can't be read/);
    clean(book);
  });

  it("opens a book whose first chapter is damaged", async () => {
    const book = await openMade(engine, damage(makeEpub({ chapters: [long("A", 1), long("B", 2)] }), "text/c1.xhtml"));
    await expect.poll(() => book.page.evaluate(() => window.testing.has("B, paragraph 1."))).toBe(true);
    expect(await book.select("B, paragraph 1.")).toBe("B, paragraph 1.");
    clean(book);
  });

  it("shows a message for a chapter that the list of files doesn't have", async () => {
    const book = await openMade(engine, withoutFile(makeEpub({ chapters: ["<p>The road ends</p>", "<p>in the middle</p>", "<p>at the sea.</p>"] }), 2));
    await expect.poll(() => inFrame(book, doc => [...doc.querySelectorAll("section")].map(({ textContent }) => textContent)))
      .toEqual(["The road ends", "This part of the book can't be shown.", "at the sea."]);
    expect((await book.highlight("at the sea.")).highlight.at!.start).toMatch(/^epubcfi\(\/6\/6/);
    clean(book);
  });

  describe("a failure that passes", () => {
    /** Makes the archive fail for some files, as when memory runs out. */
    const fail = (book: Harness, paths: string[]) => book.page.evaluate(paths => {
      const { archive } = (window.harness.view as unknown as { library: { archive: { text(path: string): Promise<string | null>; whole?: (path: string) => Promise<string | null> } } }).library;
      archive.whole ??= archive.text;
      archive.text = path => (paths.includes(path) ? Promise.reject(new Error("no memory")) : archive.whole!(path));
    }, paths);
    const messages = (book: Harness) => inFrame(book, doc => doc.querySelectorAll(".ver-failed").length);
    const parts = (count: number) => Array.from({ length: count }, (_, i) => long(`Part${i + 1}`, i));
    const highlight = (quote: string): Highlight =>
      ({ id: "late", quote, at: null, pos: null, before: "", after: "", comment: "", color: "yellow", chapter: null, created: "" });

    it("leaves nothing behind: a chapter comes when it is scrolled to again, but its styles and fonts aren't tried again", async () => {
      const late = `<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml"><head><title>t</title><link rel="stylesheet" href="../late.css"/></head><body>${long("Part5", 4)}</body></html>`;
      const font = `<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml"><head><title>t</title><link rel="stylesheet" href="../font.css"/></head><body>${long("Part6", 5)}</body></html>`;
      const book = await openMade(engine, {
        chapters: [...parts(4), late, font, long("Part7", 6)],
        files: { "late.css": "p { letter-spacing: 3px } h2 { display: none }", "font.css": "@font-face { font-family: Far; src: url(far.woff) } p { font-family: Far }", "far.woff": "not really a font" },
      });
      await book.page.evaluate(() => {
        const { archive } = (window.harness.view as unknown as { library: { archive: { blob(path: string): Promise<Blob | null> } } }).library;
        const reads: string[] = (window as unknown as { reads: string[] }).reads = [];
        archive.blob = async path => { reads.push(path); throw new Error("no memory"); };
      });
      const reads = () => book.page.evaluate(() => (window as unknown as { reads: string[] }).reads);
      await fail(book, ["text/c5.xhtml", "late.css"]);
      await book.locate("Part7, paragraph 1.");
      await expect.poll(reads).toEqual(["far.woff"]);
      // Going there, as a chapter that took long to fail is freed by now, message and all: it is far above.
      await expect.poll(async () => {
        await inFrame(book, doc => { doc.querySelectorAll(".ver-chapter")[4]!.scrollIntoView(); });
        return messages(book);
      }).toBe(1);
      const top = async () => { await inFrame(book, doc => { doc.scrollingElement!.scrollTop = 0; }); await expect.poll(() => messages(book)).toBe(0); };
      await top();
      await fail(book, ["late.css"]);
      // What is in the text stays the same from the first time on, also when the file could be read.
      for (const paths of [["late.css"], []]) {
        await fail(book, paths);
        await book.locate("Part5, paragraph 3.");
        expect(await inFrame(book, doc => {
          const section = doc.querySelectorAll(".ver-chapter")[4]!;
          return [section.querySelector("h2")?.textContent, doc.defaultView!.getComputedStyle(section.querySelector("p")!).letterSpacing];
        })).toEqual(["Part5", "normal"]);
        expect(await book.page.evaluate(() => (window.harness.view as unknown as { library: { knownText(i: number): string } }).library.knownText(4).slice(0, 5))).toBe("Part5");
        await book.locate("Part7, paragraph 1.");
        await top();
      }
      expect(await reads()).toEqual(["far.woff"]);
      clean(book);
    });

    it("changes no placement by itself: a chapter that can be read again shows its text, and highlights follow when they are set", async () => {
      const book = await openMade(engine, { chapters: parts(3) });
      await fail(book, ["text/c3.xhtml"]);
      const wanted = highlight("Part3, paragraph 1.");
      const there = highlight("Part2, paragraph 30.");
      const both = [wanted, { ...there, id: "there" }];
      expect((await book.show(both)).map(({ state }) => state)).toEqual(["unplaced", "moved"]);
      await expect.poll(async () => { await inFrame(book, doc => { doc.scrollingElement!.scrollTop = 1e6; }); return messages(book); }).toBe(1);
      await fail(book, []);
      await inFrame(book, doc => { doc.scrollingElement!.scrollTop = 0; });
      await expect.poll(() => messages(book)).toBe(0);
      await book.locate(wanted.quote);
      await book.page.waitForTimeout(500);
      expect(Object.keys(await book.highlights())).toEqual(["there"]);
      expect((await book.show(both)).map(({ state }) => state)).toEqual(["moved", "moved"]);
      await expect.poll(async () => (await book.highlights())["late"]?.length).toBe(1);
      expect(await misplaced(book, { late: wanted.quote, there: there.quote })).toEqual([]);
      clean(book);
    });

    it("shows a chapter in place of its message on screen when a highlight is placed in it", async () => {
      const book = await openMade(engine, { chapters: parts(3) });
      await fail(book, ["text/c3.xhtml"]);
      await expect.poll(async () => { await inFrame(book, doc => { doc.scrollingElement!.scrollTop = 1e6; }); return messages(book); }).toBe(1);
      await fail(book, []);
      const wanted = highlight("Part3, paragraph 1.");
      expect((await book.show([wanted]))[0]!.state).toBe("moved");
      await expect.poll(async () => (await book.highlights())["late"]?.length).toBe(1);
      expect(await messages(book)).toBe(0);
      expect(await misplaced(book, { late: wanted.quote })).toEqual([]);
      clean(book);
    });

    it("shows the start of the first chapter when it comes in place of its message", async () => {
      const book = await openMade(engine, { chapters: parts(3) });
      // Opened again as if its first chapter had failed from the start.
      await book.page.evaluate(async () => {
        const view = window.harness.view as unknown as { library: { files: Map<number, unknown>; sources: Map<number, unknown>; archive: unknown };
          chapters: unknown[]; free(chapter: unknown): void; load(chapter: unknown): Promise<void>; remember(): void };
        const archive = view.library.archive as { text(path: string): Promise<string | null> };
        const { text } = archive;
        archive.text = () => Promise.reject(new Error("no memory"));
        view.library.files.clear();
        view.library.sources.clear();
        view.free(view.chapters[0]);
        await view.load(view.chapters[0]);
        view.remember();
        archive.text = text;
      });
      expect(await messages(book)).toBe(1);
      expect((await book.show([highlight("Part1, paragraph 1.")]))[0]!.state).toBe("moved");
      await expect.poll(() => messages(book)).toBe(0);
      await expect.poll(async () => (await book.highlights())["late"]?.length).toBe(1);
      await book.page.waitForTimeout(400);
      expect(await inFrame(book, doc => doc.scrollingElement!.scrollTop)).toBeLessThan(2);
      clean(book);
    });
  });

  it("has on screen exactly the text it knows, whatever hides or shows it", async () => {
    const book = await openMade(engine, {
      css: `@namespace epub "http://www.idpf.org/2007/ops"; span, i { display: inline } .number { display: none } [epub|type~="pagebreak"] { display: none }
        :is(.number, .aside, .other) { display: none } .number.kept { display: inline } #strong { display: inline } .strong { display: none } .must { display: none !important }
        @media (min-width: 100px) { .wide { display: none } } @media print { .print { display: none } .number { display: inline } } @media not print { .screen { display: none } }
        .faint { visibility: hidden } p::before { content: "*"; display: none }`,
      chapters: [`<p>One <span class="number">[1]</span>two <span epub:type="pagebreak">[2]</span>three <span class="number kept">four</span> <span id="strong" class="strong">five</span>
        <span class="must" style="display: inline">[3]</span>six <i style="display: none">[4]</i>seven <span class="number" style="display: inline">eight</span> <span class="wide">nine</span>
        <span class="print">ten</span> <span class="screen">[5]</span><span class="faint">eleven</span> <span style="visibility: hidden">twelve</span>.</p>`],
    });
    const all = "One two three four five six seven eight nine ten eleven twelve.";
    expect((await selectBetween(book, "One", "twelve.")).quote).toBe(all);
    const seen = await inFrame(book, doc => {
      const p = doc.querySelector("p")!;
      return { text: p.innerText, selected: doc.getSelection()!.toString(), before: doc.defaultView!.getComputedStyle(p, "::before").display };
    });
    expect(collapsed(seen.text)).toBe(all);
    expect(collapsed(seen.selected)).toBe(all);
    expect(seen.before).toBe("none");
    clean(book);
  });

  it("runs nothing from a book and loads nothing from the network, even if the copying let it through", async () => {
    const book = await openBook(engine, EPUB.file);
    const { start } = await book.locate("A link that runs a script");
    await book.page.mouse.click(start.x + 5, start.y);
    await book.locate("Clicking this must do nothing.").then(({ start }) => book.page.mouse.click(start.x + 5, start.y));
    const ran = () => book.page.evaluate(name => (window as unknown as Record<string, unknown>)[name], EPUB.hostileGlobal);
    expect(await ran()).toBeUndefined();
    clean(book);
    // The second barrier: the same things, put straight into the frame's page.
    await inFrame(book, (doc, [name, host]) => {
      const part = doc.createElement("div");
      part.innerHTML = `<img src="x" onerror="top.${name}=1"><img src="https://${host}/a.png"><iframe src="https://${host}/f"></iframe>
        <iframe srcdoc="<script>top.${name}=2</script>"></iframe><div style="background:url(https://${host}/b.png)">x</div>
        <style>@import "https://${host}/s.css"; @font-face { font-family: q; src: url(https://${host}/q.woff) } div { font-family: q }</style>
        <a href="javascript:top.${name}=3">x</a>`;
      doc.body.append(part);
      part.querySelector("a")!.click();
      const script = doc.createElement("script");
      script.textContent = `top.${name}=4`;
      doc.body.append(script);
    }, [EPUB.hostileGlobal, EPUB.hostileHost]);
    await book.page.waitForTimeout(500);
    expect(await ran()).toBeUndefined();
    expect(book.requests).toEqual([]);
  });

  it.each(["inline", "in a stylesheet"])("lets no style of the book win against the reader's own rules, also not with !important, %s", async where => {
    const rules = {
      page: "position: fixed; overflow: hidden; height: 50px; writing-mode: vertical-rl; transform: scale(2); display: none",
      height: "height: 40px; max-height: 40px; overflow: hidden",
      logical: "block-size: 40px; max-block-size: 40px; overflow: hidden",
      bold: "display: block; height: 20px; overflow: hidden",
      clamp: "display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 1; overflow: hidden",
      ratio: "aspect-ratio: 20 / 1; overflow: hidden",
      contain: "contain: size; overflow: hidden",
      cell: "display: block; height: 20px; overflow: hidden",
      fixed: "position: fixed; top: 0; left: 0",
      sticky: "position: sticky; top: 0",
      dodge: "--p: fixed; position: var(--p)",
      select: "-webkit-user-select: none; user-select: none; pointer-events: none",
      wide: "width: 3000px; min-width: 3000px; max-width: none; white-space: nowrap",
    };
    const important = (css: string) => css.split(";").map(rule => (rule.trim().startsWith("--") ? rule : rule + " !important")).join(";");
    const inline = where === "inline";
    const use = (name: keyof typeof rules) => (inline ? `style="${important(rules[name])}"` : `class="${name}"`);
    const words = text(3, 8);
    const part = (tag: string, name: keyof typeof rules) => `<${tag} id="${name}" ${use(name)}>${words} End of ${name}.</${tag}>`;
    const css = inline ? "" : Object.entries(rules).map(([name, rule]) => `.${name} { ${important(rule)} }`).join("\n")
      + "div, main div, [data-highlight], .ver-highlights { opacity: 0 !important; z-index: -1 !important; position: static !important }";
    const body = `${part("div", "height")}${part("section", "logical")}<p>${part("b", "bold")}</p>${part("div", "clamp")}${part("div", "ratio")}${part("div", "contain")}
      <table><tr>${part("td", "cell")}</tr></table>${part("p", "fixed")}${part("p", "sticky")}${part("p", "dodge")}${part("p", "select")}${part("p", "wide")}<p>The last one.</p>`;
    const chapter = `<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml" ${use("page")}><head><title>t</title><link rel="stylesheet" href="../style.css"/></head><body ${use("page")}>${body}</body></html>`;
    const book = await openMade(engine, { css, chapters: [chapter, "<p>The next chapter.</p>"] }, { viewport: { width: 390, height: 800 } });
    const wrong = await inFrame(book, doc => {
      const view = doc.defaultView!;
      const found: string[] = [];
      for (const element of doc.querySelectorAll<HTMLElement>("ver-body [id]")) {
        const range = doc.createRange();
        range.selectNodeContents(element);
        const text = range.getBoundingClientRect();
        const box = element.getBoundingClientRect();
        if (text.height < 60 || box.bottom < text.bottom - 1 || box.right > 391) found.push(`${element.id}: ${text.height} in ${box.height}, to ${box.right}`);
        const { position, userSelect, webkitUserSelect, pointerEvents } = view.getComputedStyle(element);
        if (position !== "static") found.push(`${element.id} is ${position}`);
        if ((userSelect || webkitUserSelect) === "none" || pointerEvents === "none") found.push(`${element.id} can't be selected`);
      }
      for (const name of ["ver-html", "ver-body"]) {
        const { position, overflowY, transform, writingMode, display } = view.getComputedStyle(doc.querySelector(name)!);
        found.push([name, position, overflowY, transform, writingMode, display].join(" "));
      }
      const [first, second] = [...doc.querySelectorAll("section.ver-chapter")].map(section => section.getBoundingClientRect());
      if (second!.top < first!.bottom || doc.querySelector("#wide")!.getBoundingClientRect().bottom > first!.bottom) found.push("the chapter is too short");
      if (doc.documentElement.scrollWidth > view.innerWidth) found.push("it scrolls sideways");
      return found;
    });
    expect(wrong).toEqual(["ver-html relative visible none horizontal-tb block", "ver-body static visible none horizontal-tb block"]);
    for (const quote of ["End of height.", "End of contain.", "End of select."]) {
      const { highlight } = await book.highlight(quote);
      expect(await misplaced(book, { [highlight.id]: quote })).toEqual([]);
    }
    expect(await inFrame(book, doc => {
      const { opacity, position, zIndex } = doc.defaultView!.getComputedStyle(doc.querySelector(".ver-highlights")!);
      return { opacity, position, zIndex };
    })).toEqual({ opacity: "0.4", position: "absolute", zIndex: "1" });
    clean(book);
  });

  it("blocks what styles would load or break", async () => {
    const book = await openMade(engine, {
      css: `@import "https://tracker.invalid/i.css"; @import url(https://tracker.invalid/j.css); @font-face { font-family: Far; src: url(https://tracker.invalid/f.woff) }
        body { height: 100vh; overflow: hidden; position: fixed; column-count: 2; background: u\\72l(https://tracker.invalid/e.png); font-family: Far }
        p { background-image: image-set("https://tracker.invalid/s.png" 1x); --x: url(https://tracker.invalid/v.png); -webkit-user-select: none; user-select: none }
        .fixed { height: 40px; overflow: hidden } .wide { width: 3000px } p::selection { background: transparent; color: transparent } .gone { display: none }
        .hidden-number { display: none }`,
      chapters: [`<div class="fixed"><p>${text(1, 12)}</p></div><p class="wide">A wide one. ${text(2, 5)}</p><img class="wide" src="../p.png" alt=""/>
        <p>Words before <span class="hidden-number">[12]</span>and after.</p><p>The end of the first.</p>`, "<p>The second begins.</p>"],
      files: { "p.png": png(3000, 100, [1, 2, 3]) },
    }, { viewport: { width: 390, height: 800 } });
    expect(await book.select("Words before and after.")).toBe("Words before and after.");
    expect((await book.capture())?.quote).toBe("Words before and after.");
    const layout = await inFrame(book, doc => {
      const [first, second] = [...doc.querySelectorAll("section")].map(e => e.getBoundingClientRect());
      const bottom = (at: number) => doc.querySelectorAll("p")[at]!.getBoundingClientRect();
      return { sideways: doc.documentElement.scrollWidth - doc.defaultView!.innerWidth, gap: second!.top - first!.bottom, overlap: bottom(0).bottom - bottom(1).top,
        picture: doc.querySelector("img")!.getBoundingClientRect().width };
    });
    expect(layout.sideways).toBeLessThanOrEqual(0);
    expect(layout.gap).toBe(0);
    expect(layout.overlap).toBeLessThanOrEqual(0);
    expect(layout.picture).toBeLessThanOrEqual(390);
    clean(book);
  });

  it("follows links in the book, and ignores those that lead out of it", async () => {
    const book = await openMade(engine, { chapters: [`<p><a href="c4.xhtml#there">Inside</a> and <a href="https://tracker.invalid/">outside</a></p>` + long("A", 1), long("B", 2), long("C", 3),
      long("D", 4) + `<p id="there">Here is the target.</p>` + long("E", 5)] });
    const click = async (quote: string) => { const { start } = await book.locate(quote); await book.page.mouse.click(start.x + 3, start.y); };
    await click("outside");
    await click("Inside");
    await expect.poll(() => inFrame(book, doc => doc.querySelector("#there")?.getBoundingClientRect().top ?? -1)).toBeCloseTo(21, -1);
    expect(book.page.url()).toMatch(/^http:\/\/127/);
    clean(book);
  });

  it("shows a picture that comes before the text when a book opens and when a link leads to it", async () => {
    const picture = `<img src="../p.png" alt=""/>`;
    const links = ["c2.xhtml", "c3.xhtml#figure", "c3.xhtml#named", "c3.xhtml#drawn", "c3.xhtml#after", "c3.xhtml#nowhere"];
    const book = await openMade(engine, {
      chapters: [`<p id="first">${picture}</p><p>${links.map((href, i) => `<a href="${href}">Link${i}</a>`).join(" ")}</p>` + long("A", 1),
        `<p>${picture}</p>` + long("B", 2),
        `<p>${picture}</p>` + long("C", 3) + `<figure id="figure">\n${picture}<figcaption id="after">Its caption.</figcaption></figure>` + long("D", 4)
          + `<p><a name="named"></a>${picture}</p>` + long("E", 5)
          + `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 60 80"><g id="drawn"><rect width="60" height="80"/><text y="60">Drawn</text></g></svg>` + long("F", 6)],
      files: { "p.png": png(600, 800, [90, 9, 200]) },
    });
    const topOf = (selector: string) => inFrame(book, (doc, selector) => {
      const element = doc.querySelector(selector);
      return element && (element.localName !== "img" || (element as HTMLElement).offsetHeight > 300) ? Math.round(element.getBoundingClientRect().top) : null;
    }, selector);
    const section = (n: number) => `section:nth-of-type(${n})`;
    await expect.poll(() => topOf("#first img")).not.toBeNull();
    await book.page.waitForTimeout(400);
    expect(await topOf("#first img")).toBeGreaterThanOrEqual(0);
    expect(await inFrame(book, doc => doc.scrollingElement!.scrollTop)).toBe(0);

    const wanted: [string, number][] = [[section(2), 0], ["#figure img", 24], [`${section(3)} h2:nth-of-type(3)`, NaN], [`${section(3)} svg`, 24], ["#after", 24], [section(3), 0]];
    for (const [i, [selector, y]] of wanted.entries()) {
      // At the start of the book, the picture that comes above the links moves them down.
      await book.locate(`Link${i}`);
      await expect.poll(() => topOf("#first img")).not.toBeNull();
      const { start } = await book.locate(`Link${i}`);
      await book.page.mouse.click(start.x + 3, start.y);
      const arrived = i === 2 ? async () => inFrame(book, doc => { // the picture after the anchor without an id
        const image = [...doc.querySelectorAll<HTMLElement>("section:nth-of-type(3) img")].at(-1);
        return image && image.offsetHeight > 300 ? Math.round(image.getBoundingClientRect().top) - 24 : null;
      }) : async () => { const top = await topOf(selector); return top === null ? null : top - y; };
      await expect.poll(async () => Math.abs(await arrived() ?? NaN), { message: links[i] }).toBeLessThan(5);
      await book.page.waitForTimeout(400); // for what still comes
      expect(Math.abs(await arrived() ?? NaN), links[i]).toBeLessThan(5);
      if (i !== 1) continue;
      // It stays the place when the size changes and when the tab is moved.
      await book.page.evaluate(() => window.harness.resize(1.5));
      await book.page.waitForTimeout(400);
      expect(Math.abs(await arrived() ?? NaN)).toBeLessThan(5);
      await book.page.evaluate(() => window.harness.resize(1));
      await book.page.evaluate(() => { const around = document.createElement("div"); document.body.prepend(around); around.append(document.querySelector("#book")!); });
      await book.page.waitForTimeout(1200);
      expect(Math.abs(await arrived() ?? NaN)).toBeLessThan(60);
    }
    clean(book);
  });

  it("shows all of a part that could be folded, with nothing to fold it, so that a selection has no unseen text", async () => {
    const book = await openMade(engine, {
      css: "details { border-top: 3px solid red } details[open] > summary { font-weight: 700 } summary > a { font-style: italic }",
      chapters: [`<p>Before</p><details><p>Hidden stuff</p></details><p>After</p><p>Start</p><details><summary>More <a href="#end">Onwards</a></summary><p>Inner text</p></details><p>Stop</p>${long("A", 1)}<p id="end">The end.</p>`],
    });
    expect(await inFrame(book, doc => {
      const styleOf = (selector: string) => doc.defaultView!.getComputedStyle(doc.querySelector(selector)!);
      return [doc.querySelectorAll("details, summary").length, styleOf("ver-details").borderTopWidth, styleOf("ver-summary").fontWeight,
        styleOf("ver-summary").display, styleOf("ver-summary a").fontStyle];
    })).toEqual([0, "3px", "700", "block", "italic"]);
    // Everywhere a control could be, above all where the browser would make one of its own.
    const boxes = await inFrame(book, doc => [...doc.querySelectorAll("ver-details")].map(part => {
      const { left, top, bottom } = part.getBoundingClientRect();
      return { left, top, bottom };
    }));
    for (const { left, top, bottom } of boxes) {
      for (let y = top + 4; y < bottom; y += 10) await book.page.mouse.click(left + 5, y);
    }
    for (const [from, to, quote] of [["Before", "After", "Before\nHidden stuff\nAfter"], ["Start", "Stop", "Start\nMore Onwards\nInner text\nStop"]] as const) {
      const capture = await selectBetween(book, from, to);
      expect(capture.quote).toBe(quote);
      expect(collapsed(await book.selectedText())).toBe(collapsed(quote));
      const highlight: Highlight = { ...capture, id: from, comment: "", color: "yellow", created: "" };
      expect(await book.show([highlight])).toEqual([{ id: from, state: "exact" }]);
    }
    await book.page.evaluate(() => window.harness.view!.clearSelection());
    const link = await book.locate("Onwards");
    await book.page.mouse.click(link.start.x + 3, link.start.y);
    await expect.poll(() => inFrame(book, doc => doc.scrollingElement!.scrollTop)).toBeGreaterThan(1000);
    clean(book);
  });

  it("shows what a book's styles hide until a part is opened", async () => {
    const book = await openMade(engine, {
      css: "details:not([open]) > p { display: none } details[open] > .teaser { display: none } details:not([open]) { font-size: 2px }",
      chapters: ["<details><summary>More</summary><p>Important text</p><div class='teaser'>Open me</div></details><p>After</p>"],
    });
    const capture = await selectBetween(book, "More", "After");
    expect(capture.quote).toBe("More\nImportant text\nAfter");
    expect(collapsed(await book.selectedText())).toBe(collapsed(capture.quote));
    expect(await inFrame(book, doc => doc.defaultView!.getComputedStyle(doc.querySelector("ver-details p")!).fontSize)).toBe("16px");
    clean(book);
  });

  it("shows all parts of a group of which a browser opens only one", async () => {
    const part = (n: number, open = "") => `<details name="group"${open}><summary>More${n}</summary><p>Text${n}</p></details>`;
    const book = await openMade(engine, {
      css: "details:not([open]) > p { display: none }", chapters: [`<p>Before</p>${part(1)}${part(2, ' open=""')}${part(3)}<p>After</p>`],
    });
    const capture = await selectBetween(book, "Before", "After");
    expect(capture.quote).toBe("Before\nMore1\nText1\nMore2\nText2\nMore3\nText3\nAfter");
    expect(collapsed(await book.selectedText())).toBe(collapsed(capture.quote));
    clean(book);
  });

  it.each(["inline", "in a stylesheet"])("shows a book without its transforms, so that highlights fit and are gone to, %s", async where => {
    const css = "transform: scale(.75) rotate(3deg); transform-origin: left top; scale: .75; rotate: 3deg; translate: 40px 10px; perspective: 100px; "
      + "offset-path: path('M 0 0 L 90 90'); offset-distance: 50%; zoom: .75; animation: move 1s infinite; transition: all 9s; will-change: transform";
    const words = Array.from({ length: 10 }, (_, i) => `<td>Unbreakable${i}</td>`).join("");
    const inline = where === "inline";
    const book = await openMade(engine, {
      css: `@keyframes move { from { transform: scale(.75) } } .box { width: 180px } ${inline ? "" : `.box, p, td { ${css.replaceAll(";", " !important;")} }`}`,
      chapters: [long("A", 1) + `<div class="box" ${inline ? `style="${css}"` : ""}><table><tr>${words}</tr></table></div>` + long("B", 2)],
    }, { viewport: { width: 500, height: 800 } });
    await book.locate("A, paragraph 30.");
    const scrollTo = (left: number) => inFrame(book, (doc, left) => {
      const box = doc.querySelector("ver-table")!;
      box.scrollLeft = left;
      const { left: from, right: to } = box.getBoundingClientRect();
      return { from, to };
    }, left);
    await scrollTo(1e5);
    const { highlight } = await book.highlight("Unbreakable9");
    const { from, to } = await scrollTo(0);
    expect(to - from).toBeCloseTo(180, 0);
    expect(await inFrame(book, doc => {
      const { transform, scale, rotate, translate, perspective, animationName, zoom } = doc.defaultView!.getComputedStyle(doc.querySelector(".box")!);
      return [transform, scale, rotate, translate, perspective, animationName, zoom];
    })).toEqual(["none", "none", "none", "none", "none", "none", "1"]);
    await book.page.evaluate(at => window.harness.view!.goTo(at), highlight.at!);
    const [word] = await book.textRects("Unbreakable9");
    expect(word!.left).toBeGreaterThanOrEqual(from);
    expect(word!.left).toBeLessThan(to);
    // Partly in view: the colour ends where the box does.
    await scrollTo(0);
    const [away] = await book.textRects("Unbreakable9");
    await scrollTo((away!.left + away!.right) / 2 - to);
    await expect.poll(async () => (await book.highlights())[highlight.id]?.map(({ right }) => Math.round(right))).toEqual([Math.round(to)]);
    clean(book);
  });

  it("follows a link to a part that begins with spaces that aren't shown", async () => {
    const short = Array.from({ length: 100 }, (_, i) => `<p>${i}</p>`).join("");
    const book = await openMade(engine, { chapters: [`<p><a href="#target">Link</a></p>${short}<section id="target">\n    \n<!-- x -->\n  <h2>\n  Heading</h2></section><p>${text(1, 300)}</p>`] });
    const { start } = await book.locate("Link");
    await book.page.mouse.click(start.x + 3, start.y);
    await book.page.waitForTimeout(500);
    const top = (await book.textRects("Heading"))[0]!.top;
    expect(Math.abs(top - 24)).toBeLessThan(8);
    clean(book);
  });

  it("goes to a highlight that is out of sight sideways, in either direction of writing", async () => {
    const row = (words: string[]) => `<table><tr>${words.map(word => `<td>${word}</td>`).join("")}</tr></table>`;
    const latin = Array.from({ length: 11 }, (_, i) => `Unbreakablecolumn${i}x`);
    const hebrew = Array.from({ length: 11 }, (_, i) => "שלוםעולםגדול" + "אבגדהוזחטיכ"[i]);
    const book = await openMade(engine, {
      css: "div { scroll-behavior: smooth }",
      chapters: [long("A", 1) + row(latin) + long("B", 2) + `<div dir="rtl">${row(hebrew)}</div>` + long("C", 3)
        + `<div style="overflow-x: auto; width: 300px"><table><tr><td>Firstunbreakableword</td><td>Secondunbreakableword</td><td>${row(latin.map(word => "In" + word))}</td></tr></table></div>` + long("D", 4)],
    }, { viewport: { width: 500, height: 800 } });
    const quotes = [latin[10]!, latin[0]!, hebrew[10]!, hebrew[0]!, "In" + latin[10]!];
    const highlights: Highlight[] = [];
    for (const [i, quote] of quotes.entries()) {
      await book.locate(quote);
      const capture = await book.page.evaluate(quote => { window.testing.selectByScript(quote); return window.harness.view!.capture(); }, quote);
      expect(capture?.quote).toBe(quote);
      highlights.push({ ...capture!, id: `h${i}`, comment: "", color: "yellow", created: "" });
    }
    await book.page.evaluate(() => window.harness.view!.clearSelection());
    expect((await book.show(highlights)).map(({ state }) => state)).toEqual(quotes.map(() => "exact"));
    const scrollAll = (to: number) => inFrame(book, (doc, to) => { for (const box of doc.querySelectorAll("ver-table, div")) box.scrollLeft = to; }, to);
    for (const [i, quote] of quotes.entries()) {
      for (const from of [-1e5, 1e5]) { // from either end
        await scrollAll(from);
        await book.page.evaluate(at => window.harness.view!.goTo(at), highlights[i]!.at!);
        // The first character, in view in every box around it, and on top there.
        const seen = await inFrame(book, (doc, quote) => {
          const walker = doc.createTreeWalker(doc.querySelector("main")!, 4);
          while (walker.nextNode()) {
            const node = walker.currentNode as Text;
            if (node.data !== quote) continue;
            const range = doc.createRange();
            range.setStart(node, 0);
            range.setEnd(node, 1);
            const { left, right, top, bottom } = range.getBoundingClientRect();
            const inView = left >= 0 && right <= doc.defaultView!.innerWidth && top >= 0 && bottom <= doc.defaultView!.innerHeight;
            return inView && !!doc.elementFromPoint((left + right) / 2, (top + bottom) / 2)?.contains(node);
          }
          return null;
        }, quote);
        expect(seen, `${quote} from ${from}`).toBe(true);
        // The last one is in a box of 300 pixels, which can cut off its end.
        const edge = i === 4 ? 316 : 500;
        await expect.poll(async () => {
          const [word] = await book.textRects(quote);
          const drawn = (await book.highlights())[`h${i}`] ?? [];
          return drawn.length === 1 && Math.abs(drawn[0]!.left - word!.left) < 1.5 && Math.abs(drawn[0]!.right - Math.min(edge, word!.right)) < 1.5
            && Math.abs(drawn[0]!.top - word!.top) < 1.5;
        }, { message: `${quote} from ${from}` }).toBe(true);
      }
    }
    clean(book);
  });

  it("follows Obsidian's look when it changes", async () => {
    const book = await openMade(engine, { chapters: [`<p style="color: #000; background: #fff">Dark words</p>`], css: "body { background: white; color: #111 }" });
    const look = () => inFrame(book, doc => {
      const style = doc.defaultView!.getComputedStyle(doc.querySelector("p")!);
      return [style.color, style.backgroundColor, doc.defaultView!.getComputedStyle(doc.documentElement).backgroundColor];
    });
    expect(await look()).toEqual(["rgb(0, 0, 0)", "rgb(255, 255, 255)", "rgb(255, 255, 255)"]);
    await book.page.evaluate(() => {
      const style = document.head.appendChild(document.createElement("style"));
      style.textContent = ".theme-dark { background: rgb(30, 30, 30); color: rgb(218, 218, 218) }";
      document.body.classList.add("theme-dark");
    });
    await expect.poll(look).toEqual(["rgb(218, 218, 218)", "rgba(0, 0, 0, 0)", "rgb(30, 30, 30)"]);
    clean(book);
  });

  it("opens a long novel and places hundreds of highlights quickly", async () => {
    const book = await openPage(engine);
    // READER_SLOWDOWN=6 measures as if the processor were six times slower, in Chromium.
    const slowdown = Number(process.env.READER_SLOWDOWN ?? 1);
    if (engine === "chromium" && slowdown > 1) {
      await (await book.page.context().newCDPSession(book.page)).send("Emulation.setCPUThrottlingRate", { rate: slowdown });
    }
    const data = Buffer.from(longNovel()).toString("base64");
    const times = await book.page.evaluate(async data => {
      const bytes = Uint8Array.from(atob(data), c => c.charCodeAt(0)).buffer;
      const view = window.harness.create("epub");
      const time = async (work: () => Promise<unknown>) => { const from = performance.now(); await work(); return Math.round(performance.now() - from); };
      const open = await time(() => view.open(bytes, window.harness.appearance));
      const wanted = Array.from({ length: 400 }, (_, i) => {
        const chapter = i % 60 + 1, p = i * 7 % 55 + 1;
        return { id: `h${i}`, quote: `Paragraph ${p} of chapter ${chapter}.`, comment: "", color: "yellow" as const, at: null, pos: chapter / 60, before: "", after: "", chapter: null, created: "" };
      });
      let placed: Awaited<ReturnType<typeof view.setHighlights>> = [];
      const search = await time(async () => { placed = await view.setHighlights(wanted); });
      const moved = wanted.map((h, i) => { const p = placed[i]!; return p.state === "moved" ? { ...h, at: p.at, pos: p.pos } : h; });
      const states = placed.map(({ state }) => state);
      // As the next time the book is opened, when all positions are known.
      const again = window.harness.create("epub");
      await again.open(Uint8Array.from(atob(data), c => c.charCodeAt(0)).buffer, window.harness.appearance);
      let exact: string[] = [];
      const known = await time(async () => { exact = (await again.setHighlights(moved)).map(({ state }) => state); });
      const same = await time(() => again.setHighlights(moved));
      return { open, search, known, same, states, exact };
    }, data);
    const { states, exact, ...ms } = times;
    console.log(`${engine}, 1.2 million characters, 400 highlights, in ms:`, ms);
    expect(new Set(states)).toEqual(new Set(["moved"]));
    expect(new Set(exact)).toEqual(new Set(["exact"]));
    if (slowdown > 1) return;
    expect(ms.open).toBeLessThan(3000);
    expect(ms.known).toBeLessThan(6000);
    expect(ms.same).toBeLessThan(300);
    clean(book);
  });

  it("shows every chapter of a real book, with highlights through it", async () => {
    const book = await openBook(engine, REAL_EPUB.file, { viewport: { width: 390, height: 844 } });
    const quotes: Record<string, string> = {};
    for (const quote of [REAL_EPUB.text, "The Carew Murder Case"]) {
      const { highlight, placements } = await book.highlight(quote);
      expect(placements.every(({ state }) => state === "exact")).toBe(true);
      quotes[highlight.id] = quote;
      expect(await misplaced(book, quotes)).toEqual([]);
    }
    mkdirSync(join(import.meta.dirname, "../../test-results/engines"), { recursive: true });
    await book.page.screenshot({ path: join(import.meta.dirname, `../../test-results/engines/epub-${engine}.png`) });
    clean(book);
  });

  describe("full EPUB features", () => {
    it("captures multi-line quotes across headings, paragraphs, list items and <br>, while collapsing wrapped source lines", async () => {
      const book = await openMade(engine, {
        chapters: [`<h2>Chapter Title</h2><p>Wrapped\nsource   text.</p><ul><li>First item</li><li>Second item</li></ul><p>Line one<br/>Line two</p><pre>Pre one\nPre two</pre>`],
      });
      await book.locate("Chapter Title");
      const wrapped = await selectBetween(book, "Wrapped", "text.");
      expect(wrapped.quote).toBe("Wrapped source text.");
      const multi = await selectBetween(book, "Chapter Title", "Line two");
      expect(multi.quote).toBe("Chapter Title\nWrapped source text.\nFirst item\nSecond item\nLine one\nLine two");
      const pre = await selectBetween(book, "Pre one", "Pre two");
      expect(pre.quote).toBe("Pre one\nPre two");
      // Both multi-line and 0.0.1 single-line quotes place cleanly.
      const base: Highlight = { ...multi, id: "m", comment: "", color: "yellow", created: "" };
      const singleAt: Highlight = { ...base, id: "s1", quote: multi.quote.replaceAll("\n", " ") };
      const singleNoAt: Highlight = { ...base, id: "s2", quote: multi.quote.replaceAll("\n", " "), at: null };
      const placements = await book.show([base, singleAt, singleNoAt]);
      expect(placements.map(p => p.state)).toEqual(["exact", "exact", "moved"]);
      clean(book);
    });

    it("returns nested TOC items with resolved Point anchors and navigates to chapters and fragments", async () => {
      const book = await openMade(engine, {
        chapters: [
          `<h1 id="c1">Chapter One</h1>` + long("One", 1) + `<h2 id="sec">Section Target</h2>` + long("OneB", 2),
          `<h1 id="c2">Chapter Two</h1>` + long("Two", 3),
        ],
        files: {
          "nav.xhtml": `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><body>
<nav epub:type="toc"><ol>
  <li><a href="text/c1.xhtml#c1">One</a><ol><li><a href="text/c1.xhtml#sec">Section Target</a></li></ol></li>
  <li><a href="text/c2.xhtml">Two</a></li>
  <li><a href="text/missing.xhtml">Missing</a></li>
</ol></nav></body></html>`,
        },
      });
      expect(book.info.toc).toHaveLength(3);
      expect(book.info.toc[0]!.label).toBe("One");
      expect(book.info.toc[0]!.at).toMatch(/^epubcfi\(/);
      expect(book.info.toc[0]!.children).toHaveLength(1);
      expect(book.info.toc[0]!.children[0]!.label).toBe("Section Target");
      expect(book.info.toc[2]!.at).toBeNull();

      await book.page.evaluate(at => window.harness.view!.goTo(at), book.info.toc[0]!.children[0]!.at!);
      await expect.poll(() => inFrame(book, doc => doc.querySelector("#sec")?.getBoundingClientRect().top ?? -1)).toBeGreaterThan(0);
      expect(await inFrame(book, doc => doc.querySelector("#sec")!.getBoundingClientRect().top)).toBeLessThan(900 / 3 + 20);

      await book.page.evaluate(at => window.harness.view!.goTo(at), book.info.toc[1]!.at!);
      await expect.poll(() => inFrame(book, doc => doc.querySelector("#c2")?.getBoundingClientRect().top ?? -1)).toBeGreaterThanOrEqual(0);
      expect(await inFrame(book, doc => doc.querySelector("#c2")!.getBoundingClientRect().top)).toBeLessThan(120);
      clean(book);
    });

    it("applies themes, font, weight, lineSpacing, margin, and hyphenate while keeping place and highlight alignment", async () => {
      const book = await openMade(engine, {
        chapters: [long("Styled", 1) + `<p>Antidisestablishmentarianism and extraordinary words sit here.</p>` + long("After", 2)],
        css: `p { color: #111; background: #fff; font-family: serif; font-weight: 400; line-height: 1.2; }`,
      });
      await book.locate("Antidisestablishmentarianism");
      const { highlight } = await book.highlight("extraordinary words sit here.");
      await book.page.evaluate(() => window.harness.view!.clearSelection());

      const readStyles = () => inFrame(book, doc => {
        const win = doc.defaultView!;
        const html = win.getComputedStyle(doc.documentElement);
        const p = win.getComputedStyle([...doc.querySelectorAll("p")].find(el => el.textContent.includes("extraordinary"))!);
        const ch = win.getComputedStyle(doc.querySelector(".ver-chapter")!);
        return {
          bg: html.backgroundColor, color: p.color, font: p.fontFamily,
          weight: p.fontWeight, lineHeight: parseFloat(p.lineHeight),
          fontSize: parseFloat(p.fontSize), padLeft: parseFloat(ch.paddingLeft),
          hyphens: p.hyphens || (p as unknown as { webkitHyphens: string }).webkitHyphens,
        };
      });

      const base = await readStyles();
      const apply = (patch: Record<string, unknown>) => book.page.evaluate(patch =>
        window.harness.view!.setAppearance({ ...window.harness.appearance, ...patch }), patch);

      await apply({ theme: "sepia" });
      await expect.poll(async () => (await readStyles()).bg).toBe("rgb(244, 236, 216)");
      expect((await readStyles()).color).toBe("rgb(74, 58, 40)");

      await apply({ theme: "console" });
      await expect.poll(async () => (await readStyles()).bg).toBe("rgb(12, 15, 12)");
      expect((await readStyles()).color).toBe("rgb(127, 216, 143)");

      await apply({ theme: "obsidian", fontSize: 1.4, font: "monospace", weight: 700, lineSpacing: 2.2, margin: 1, hyphenate: true });
      const custom = await readStyles();
      expect(custom.font.toLowerCase()).toContain("monospace");
      expect(Number(custom.weight)).toBe(700);
      expect(custom.fontSize).toBeGreaterThan(base.fontSize * 1.3);
      expect(custom.lineHeight).toBeGreaterThan(custom.fontSize * 2);
      expect(custom.padLeft).toBeGreaterThan(base.padLeft);
      expect(custom.hyphens).toBe("auto");
      await expect.poll(() => misplaced(book, { [highlight.id]: "extraordinary words sit here." })).toEqual([]);

      await apply({ margin: 0, hyphenate: false, lineSpacing: 1.1 });
      const narrow = await readStyles();
      expect(narrow.padLeft).toBeLessThan(base.padLeft);
      expect(narrow.hyphens).toBe("none");
      await expect.poll(() => misplaced(book, { [highlight.id]: "extraordinary words sit here." })).toEqual([]);
      clean(book);
    });

    it("respects bar room from setRoom, reports place/onScroll/onPlace, and navigates with goTo(number)", async () => {
      const book = await openPage(engine);
      const beforeOpen = await book.page.evaluate(() => window.harness.create("epub").place());
      expect(beforeOpen).toBeNull();

      await book.page.evaluate(() => window.harness.ui.setRoom(document.querySelector<HTMLElement>("#book")!, { top: 64, bottom: 72 }));
      const data = Buffer.from(makeEpub({
        chapters: Array.from({ length: 6 }, (_, i) => long(`Chapter${i + 1}`, i + 1)),
      })).toString("base64");
      await book.page.evaluate(async data => {
        const bytes = Uint8Array.from(atob(data), c => c.charCodeAt(0)).buffer;
        const events: string[] = [];
        (window as unknown as { events: string[] }).events = events;
        const view = window.harness.view!;
        view.onScroll(() => events.push("scroll"));
        view.onPlace(p => events.push(`place:${p.pos.toFixed(3)}`));
        await view.open(bytes, window.harness.appearance);
      }, data);

      const firstTop = await inFrame(book, doc => doc.querySelector("h2")!.getBoundingClientRect().top);
      expect(firstTop).toBeGreaterThanOrEqual(64);
      const startPlace = await book.page.evaluate(() => window.harness.view!.place());
      expect(startPlace).not.toBeNull();
      expect(startPlace!.pos).toBeGreaterThanOrEqual(0);
      expect(startPlace!.chapter).toBe("Part 1");

      // Go to middle (0.5): target lands in upper third clear of bars.
      await book.page.evaluate(() => window.harness.view!.goTo(0.5));
      await expect.poll(() => book.page.evaluate(() => window.harness.view!.place()!.pos)).toBeGreaterThan(0.35);
      expect(await book.page.evaluate(() => window.harness.view!.place()!.pos)).toBeLessThan(0.65);

      // Go to final paragraph via search: target lands in upper third clear of top bar.
      const lastHit = await book.page.evaluate(async () => {
        for await (const hit of window.harness.view!.search("Chapter6, paragraph 30.", new AbortController().signal)) return hit;
        return null;
      });
      expect(lastHit).not.toBeNull();
      await book.page.evaluate(at => window.harness.view!.goTo(at), lastHit!.at);
      await expect.poll(() => inFrame(book, doc => {
        const lastP = [...doc.querySelectorAll("p")].find(p => p.textContent?.includes("Chapter6, paragraph 30."));
        return lastP ? { top: lastP.getBoundingClientRect().top, frameH: doc.defaultView!.innerHeight } : null;
      })).not.toBeNull();
      const placedLast = await inFrame(book, doc => {
        const lastP = [...doc.querySelectorAll("p")].find(p => p.textContent?.includes("Chapter6, paragraph 30."))!;
        return { top: lastP.getBoundingClientRect().top, frameH: doc.defaultView!.innerHeight };
      });
      const usable = placedLast.frameH - 64 - 72;
      expect(placedLast.top).toBeGreaterThanOrEqual(64);
      expect(placedLast.top).toBeLessThanOrEqual(64 + usable / 3);

      // Go to end (1): bottom text clears bottom room and place stays near 1.
      await book.page.evaluate(() => window.harness.view!.goTo(1));
      await expect.poll(() => inFrame(book, doc => {
        const lastP = [...doc.querySelectorAll("p")].at(-1);
        return lastP ? doc.defaultView!.innerHeight - lastP.getBoundingClientRect().bottom : -1;
      })).toBeGreaterThanOrEqual(70);
      expect(await book.page.evaluate(() => window.harness.view!.place()!.pos)).toBeGreaterThan(0.85);

      // Scroll away and back to start: onScroll fires before onPlace, and onPlace fires even back at start.
      await book.page.evaluate(() => window.harness.view!.goTo(0));
      await book.page.evaluate(() => { (window as unknown as { events: string[] }).events.length = 0; });
      await inFrame(book, doc => { doc.scrollingElement!.scrollTop = 400; });
      await book.page.waitForTimeout(80);
      await inFrame(book, doc => { doc.scrollingElement!.scrollTop = 0; });
      await expect.poll(() => book.page.evaluate(() => (window as unknown as { events: string[] }).events.filter(e => e.startsWith("place:")).length)).toBeGreaterThan(0);
      const events = await book.page.evaluate(() => (window as unknown as { events: string[] }).events);
      expect(events.indexOf("scroll")).toBeGreaterThanOrEqual(0);
      expect(events.indexOf("scroll")).toBeLessThan(events.findIndex(e => e.startsWith("place:")));
      clean(book);
    });

    it("places a search hit on the final line of a single long chapter in the upper third and keeps place near 1", async () => {
      const book = await openPage(engine);
      await book.page.evaluate(() => window.harness.ui.setRoom(document.querySelector<HTMLElement>("#book")!, { top: 64, bottom: 72 }));
      const data = Buffer.from(makeEpub({
        chapters: [long("Only", 1) + `<p>Final sentinel line of the book.</p>`],
      })).toString("base64");
      await book.page.evaluate(async data => {
        const bytes = Uint8Array.from(atob(data), c => c.charCodeAt(0)).buffer;
        const view = window.harness.create("epub");
        await view.open(bytes, window.harness.appearance);
      }, data);

      const hit = await book.page.evaluate(async () => {
        for await (const found of window.harness.view!.search("Final sentinel line of the book.", new AbortController().signal)) return found;
        return null;
      });
      expect(hit).not.toBeNull();
      await book.page.evaluate(at => window.harness.view!.goTo(at), hit!.at);
      await expect.poll(() => inFrame(book, doc => {
        const lastP = [...doc.querySelectorAll("p")].at(-1);
        return lastP ? { top: lastP.getBoundingClientRect().top, frameH: doc.defaultView!.innerHeight } : null;
      })).not.toBeNull();
      const placed = await inFrame(book, doc => {
        const lastP = [...doc.querySelectorAll("p")].at(-1)!;
        return { top: lastP.getBoundingClientRect().top, frameH: doc.defaultView!.innerHeight };
      });
      const usable = placed.frameH - 64 - 72;
      expect(placed.top).toBeGreaterThanOrEqual(64);
      expect(placed.top).toBeLessThanOrEqual(64 + usable / 3);

      // Scrolling all the way into the trailing bottom space keeps place near 1 (never resets to 0).
      await inFrame(book, doc => { doc.scrollingElement!.scrollTop = doc.scrollingElement!.scrollHeight; });
      await book.page.waitForTimeout(200);
      expect(await book.page.evaluate(() => window.harness.view!.place()!.pos)).toBeGreaterThan(0.85);
      // Also verify when hidden while scrolled into trailing bottom space.
      await book.page.evaluate(() => { document.querySelector<HTMLElement>("#book")!.style.display = "none"; });
      expect(await book.page.evaluate(() => window.harness.view!.place()!.pos)).toBeGreaterThan(0.85);
      await book.page.evaluate(() => { document.querySelector<HTMLElement>("#book")!.style.display = ""; });
      clean(book);
    });

    it("applies room padding only to the reader's root main, not semantic main inside chapters", async () => {
      const book = await openMade(engine, {
        chapters: ["<main><p>Chapter one</p></main>", "<main><p>Chapter two</p></main>"],
      });
      await expect.poll(() => inFrame(book, doc => doc.querySelectorAll("ver-body main").length)).toBe(2);
      const paddings = await inFrame(book, doc => {
        doc.documentElement.style.setProperty("--ver-room-top", "64px");
        doc.documentElement.style.setProperty("--ver-room-bottom", "600px");
        const win = doc.defaultView!;
        const root = win.getComputedStyle(doc.querySelector("body > main")!);
        const chapters = [...doc.querySelectorAll("ver-body main")].map(el => {
          const style = win.getComputedStyle(el);
          return { top: style.paddingTop, bottom: style.paddingBottom };
        });
        return { rootTop: root.paddingTop, rootBottom: root.paddingBottom, chapters };
      });
      expect(paddings.rootTop).toBe("64px");
      expect(paddings.rootBottom).toBe("600px");
      expect(paddings.chapters).toEqual([
        { top: "0px", bottom: "0px" },
        { top: "0px", bottom: "0px" },
      ]);
      clean(book);
    });

    it("keeps the reading position clear of top bar room when room changes after opening via resize and setAppearance", async () => {
      const book = await openMade(engine, {
        chapters: Array.from({ length: 4 }, (_, i) => long(`Room${i + 1}`, i + 1)),
      });
      // Opened with default room (top: 0, bottom: 0).
      expect(await inFrame(book, doc => doc.scrollingElement!.scrollTop)).toBeLessThan(1);
      expect(await inFrame(book, doc => doc.querySelector("h2")!.getBoundingClientRect().top)).toBeLessThan(60);

      // Increase top room after opening and trigger a resize.
      await book.page.evaluate(() => window.harness.ui.setRoom(document.querySelector<HTMLElement>("#book")!, { top: 80, bottom: 72 }));
      await book.page.setViewportSize({ width: 720, height: 700 });
      await expect.poll(() => inFrame(book, doc => doc.querySelector("section.ver-chapter")!.getBoundingClientRect().top)).toBeGreaterThanOrEqual(80);
      expect(await inFrame(book, doc => doc.querySelector("h2")!.getBoundingClientRect().top)).toBeGreaterThanOrEqual(80);
      expect(await inFrame(book, doc => doc.scrollingElement!.scrollTop)).toBeLessThan(1);

      // Decrease top room (entering fullscreen) and apply appearance.
      await book.page.evaluate(async () => {
        window.harness.ui.setRoom(document.querySelector<HTMLElement>("#book")!, { top: 0, bottom: 0 });
        await window.harness.view!.setAppearance({ ...window.harness.appearance });
      });
      await expect.poll(() => inFrame(book, doc => doc.querySelector("h2")!.getBoundingClientRect().top)).toBeLessThan(60);
      expect(await inFrame(book, doc => doc.scrollingElement!.scrollTop)).toBeLessThan(1);

      // Scroll mid-book so a known paragraph sits near the top with room.top === 0, then settle.
      await book.locate("Room2, paragraph 5.");
      await book.page.evaluate(() => {
        (window as unknown as { roomPlaces: number }).roomPlaces = 0;
        window.harness.view!.onPlace(() => { (window as unknown as { roomPlaces: number }).roomPlaces++; });
      });
      await inFrame(book, doc => {
        const p = [...doc.querySelectorAll("p")].find(el => el.textContent?.includes("Room2, paragraph 5."))!;
        doc.scrollingElement!.scrollTop += p.getBoundingClientRect().top - 16;
      });
      await expect.poll(() => book.page.evaluate(() => (window as unknown as { roomPlaces: number }).roomPlaces)).toBeGreaterThan(0);

      // Increase top room and change fontSize; the paragraph must stay clear of the new 80px top bar.
      await book.page.evaluate(async () => {
        window.harness.ui.setRoom(document.querySelector<HTMLElement>("#book")!, { top: 80, bottom: 72 });
        await window.harness.view!.setAppearance({ ...window.harness.appearance, fontSize: 1.15 });
      });
      await expect.poll(() => inFrame(book, doc => {
        const p = [...doc.querySelectorAll("p")].find(el => el.textContent?.includes("Room2, paragraph 5."));
        return p ? p.getBoundingClientRect().top : -1;
      })).toBeGreaterThanOrEqual(80);
      const midTop = await inFrame(book, doc => {
        const p = [...doc.querySelectorAll("p")].find(el => el.textContent?.includes("Room2, paragraph 5."))!;
        return p.getBoundingClientRect().top;
      });
      expect(midTop).toBeLessThan(240);
      clean(book);
    });

    it("preserves end-of-book destination when goTo(1) completes while hidden and restores it when shown", async () => {
      const book = await openMade(engine, {
        chapters: [long("First", 1), long("Second", 2)],
      });
      await book.page.evaluate(() => {
        const places: { at: string; pos: number; chapter: string | null }[] = [];
        (window as unknown as { hiddenGoToPlaces: typeof places }).hiddenGoToPlaces = places;
        window.harness.view!.onPlace(place => places.push(place));
      });

      await book.page.evaluate(async () => {
        document.querySelector<HTMLElement>("#book")!.style.display = "none";
        await window.harness.view!.goTo(1);
      });

      const hiddenState = await book.page.evaluate(() => ({
        emitted: (window as unknown as { hiddenGoToPlaces: { at: string; pos: number; chapter: string | null }[] }).hiddenGoToPlaces,
        place: window.harness.view!.place(),
      }));
      expect(hiddenState.emitted.length).toBeGreaterThan(0);
      const lastEmitted = hiddenState.emitted.at(-1)!;
      expect(lastEmitted.pos).toBeGreaterThan(0.85);
      expect(lastEmitted.chapter).toBe("Part 2");
      expect(lastEmitted.at).toMatch(/^epubcfi\(\/6\/4/);
      expect(hiddenState.place!.pos).toBeGreaterThan(0.85);
      expect(hiddenState.place!.chapter).toBe("Part 2");
      expect(hiddenState.place!.at).toMatch(/^epubcfi\(\/6\/4/);

      await book.page.evaluate(() => {
        document.querySelector<HTMLElement>("#book")!.style.display = "";
      });
      await expect.poll(() => inFrame(book, doc => doc.scrollingElement!.scrollTop)).toBeGreaterThan(500);
      await expect.poll(() => book.page.evaluate(() => window.harness.view!.place()!.pos)).toBeGreaterThan(0.85);
      expect(await book.page.evaluate(() => window.harness.view!.place()!.chapter)).toBe("Part 2");
      await expect.poll(() => book.page.evaluate(() => window.testing.has("Second, paragraph 30."))).toBe(true);
      clean(book);

      // Empty final chapter while hidden must still report pos 1 at the last chapter.
      const emptyEnd = await openMade(engine, {
        chapters: [long("First", 1), ""],
      });
      await emptyEnd.page.evaluate(() => {
        const places: { at: string; pos: number; chapter: string | null }[] = [];
        (window as unknown as { hiddenEmptyEndPlaces: typeof places }).hiddenEmptyEndPlaces = places;
        window.harness.view!.onPlace(place => places.push(place));
      });
      await emptyEnd.page.evaluate(async () => {
        document.querySelector<HTMLElement>("#book")!.style.display = "none";
        await window.harness.view!.goTo(1);
      });
      const emptyHidden = await emptyEnd.page.evaluate(() => ({
        emitted: (window as unknown as { hiddenEmptyEndPlaces: { at: string; pos: number; chapter: string | null }[] }).hiddenEmptyEndPlaces,
        place: window.harness.view!.place(),
      }));
      expect(emptyHidden.emitted.length).toBeGreaterThan(0);
      expect(emptyHidden.emitted.at(-1)!.pos).toBe(1);
      expect(emptyHidden.emitted.at(-1)!.at).toMatch(/^epubcfi\(\/6\/4/);
      expect(emptyHidden.place!.pos).toBe(1);
      expect(emptyHidden.place!.at).toMatch(/^epubcfi\(\/6\/4/);
      clean(emptyEnd);
    });

    it("lets a picture finish loading when its chapter is freed", async () => {
      const book = await openMade(engine, {
        chapters: [long("First", 1) + long("Intro", 2), '<img src="../images/dot.png" alt="End"/>'],
        files: { "images/dot.png": png(80, 80, [40, 120, 200]) },
      });
      const result = await book.page.evaluate(async () => {
        const doc = document.querySelector("iframe")!.contentDocument!;
        const requested = new Promise<HTMLImageElement>(resolve => {
          const observer = new MutationObserver(() => {
            const img = doc.images[0];
            if (!img?.src) return;
            observer.disconnect();
            resolve(img);
          });
          observer.observe(doc, { subtree: true, attributes: true, attributeFilter: ["src"] });
        });
        await window.harness.view!.goTo(1);
        const img = await requested;
        await window.harness.view!.goTo(0);
        await img.decode();
        return { attached: img.isConnected, height: img.naturalHeight };
      });
      expect(result).toEqual({ attached: false, height: 80 });
      clean(book);
    });

    it("reports pos 1 at the end of an image-only final chapter when visible and across hidden-to-visible transitions", async () => {
      // 1. Tall image-only final chapter.
      const book = await openMade(engine, {
        chapters: [long("First", 1), '<figure><img src="../images/end.png" width="400" height="600" alt="End"/></figure>'],
        files: { "images/end.png": png(400, 600, [40, 120, 200]) },
      });
      await book.page.evaluate(() => {
        const places: { at: string; pos: number; chapter: string | null }[] = [];
        (window as unknown as { imgEndPlaces: typeof places }).imgEndPlaces = places;
        window.harness.view!.onPlace(place => places.push(place));
      });

      await book.page.evaluate(() => window.harness.view!.goTo(1));
      const visibleEnd = await book.page.evaluate(() => ({
        emitted: (window as unknown as { imgEndPlaces: { at: string; pos: number; chapter: string | null }[] }).imgEndPlaces,
        place: window.harness.view!.place(),
      }));
      expect(visibleEnd.emitted.length).toBeGreaterThan(0);
      expect(visibleEnd.emitted.at(-1)!.pos).toBe(1);
      expect(visibleEnd.emitted.at(-1)!.chapter).toBe("Part 2");
      expect(visibleEnd.emitted.at(-1)!.at).toMatch(/^epubcfi\(\/6\/4/);
      expect(visibleEnd.place!.pos).toBe(1);
      expect(visibleEnd.place!.chapter).toBe("Part 2");
      expect(visibleEnd.place!.at).toMatch(/^epubcfi\(\/6\/4/);

      await expect.poll(() => inFrame(book, doc => {
        const img = doc.querySelector<HTMLImageElement>("img");
        return !!img && img.complete && img.naturalHeight > 0;
      })).toBe(true);
      expect(await book.page.evaluate(() => window.harness.view!.place()!.pos)).toBe(1);

      // Start of the tall image-only final chapter must not report pos 1.
      const ch2At = book.info!.toc[1]!.at;
      expect(ch2At).not.toBeNull();
      await book.page.evaluate(at => window.harness.view!.goTo(at), ch2At!);
      expect(await book.page.evaluate(() => window.harness.view!.place()!.pos)).toBeLessThan(1);

      // Hidden goTo(1) -> visible -> hidden must keep pos === 1 throughout.
      await book.page.evaluate(() => window.harness.view!.goTo(0));
      await book.page.evaluate(async () => {
        document.querySelector<HTMLElement>("#book")!.style.display = "none";
        (window as unknown as { imgEndPlaces: unknown[] }).imgEndPlaces.length = 0;
        await window.harness.view!.goTo(1);
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      });
      const hiddenEnd = await book.page.evaluate(() => ({
        emitted: (window as unknown as { imgEndPlaces: { at: string; pos: number; chapter: string | null }[] }).imgEndPlaces,
        place: window.harness.view!.place(),
      }));
      expect(hiddenEnd.emitted.length).toBeGreaterThan(0);
      expect(hiddenEnd.emitted.at(-1)!.pos).toBe(1);
      expect(hiddenEnd.emitted.at(-1)!.at).toMatch(/^epubcfi\(\/6\/4/);
      expect(hiddenEnd.place!.pos).toBe(1);
      expect(hiddenEnd.place!.at).toMatch(/^epubcfi\(\/6\/4/);

      await book.page.evaluate(() => {
        document.querySelector<HTMLElement>("#book")!.style.display = "";
      });
      await expect.poll(() => inFrame(book, doc => doc.scrollingElement!.scrollTop)).toBeGreaterThan(200);
      const restored = await book.page.evaluate(() => window.harness.view!.place()!);
      expect(restored.pos).toBe(1);
      expect(restored.chapter).toBe("Part 2");
      expect(restored.at).toMatch(/^epubcfi\(\/6\/4/);

      await book.page.evaluate(() => {
        document.querySelector<HTMLElement>("#book")!.style.display = "none";
      });
      expect(await book.page.evaluate(() => window.harness.view!.place()!.pos)).toBe(1);
      clean(book);

      // 2. Short image-only final chapter.
      const shortImg = await openMade(engine, {
        chapters: [long("First", 1), '<figure><img src="../images/dot.png" width="80" height="80" alt="End"/></figure>'],
        files: { "images/dot.png": png(80, 80, [40, 120, 200]) },
      });
      await shortImg.page.evaluate(() => {
        const places: { at: string; pos: number; chapter: string | null }[] = [];
        (window as unknown as { shortImgPlaces: typeof places }).shortImgPlaces = places;
        window.harness.view!.onPlace(place => places.push(place));
      });
      await shortImg.page.evaluate(() => window.harness.view!.goTo(1));
      const shortVisible = await shortImg.page.evaluate(() => ({
        emitted: (window as unknown as { shortImgPlaces: { at: string; pos: number; chapter: string | null }[] }).shortImgPlaces,
        place: window.harness.view!.place()!,
      }));
      expect(shortVisible.emitted.length).toBeGreaterThan(0);
      expect(shortVisible.emitted.at(-1)!.pos).toBe(1);
      expect(shortVisible.emitted.at(-1)!.at).toMatch(/^epubcfi\(\/6\/4/);
      expect(shortVisible.place.pos).toBe(1);
      expect(shortVisible.place.at).toMatch(/^epubcfi\(\/6\/4/);

      await shortImg.page.evaluate(() => window.harness.view!.goTo(0));
      await shortImg.page.evaluate(async () => {
        document.querySelector<HTMLElement>("#book")!.style.display = "none";
        await window.harness.view!.goTo(1);
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      });
      expect(await shortImg.page.evaluate(() => window.harness.view!.place()!.pos)).toBe(1);

      await shortImg.page.evaluate(() => {
        document.querySelector<HTMLElement>("#book")!.style.display = "";
      });
      await expect.poll(() => inFrame(shortImg, doc => doc.scrollingElement!.scrollTop)).toBeGreaterThan(200);
      const shortRestored = await shortImg.page.evaluate(() => window.harness.view!.place()!);
      expect(shortRestored.pos).toBe(1);
      expect(shortRestored.at).toMatch(/^epubcfi\(\/6\/4/);
      await expect.poll(() => inFrame(shortImg, doc => doc.images[0]?.naturalHeight)).toBe(80);
      clean(shortImg);
    });

    it("does not report pos 1 partway through a tall final-chapter image with whitespace or trailing text below the viewport", async () => {
      // 1. Whitespace/indentation around a tall image in the final chapter.
      const wsBook = await openMade(engine, {
        chapters: [long("First", 1), `<div>\n  <img src="../images/tall.png" width="400" height="1200" alt="Tall"/>\n</div>`],
        files: { "images/tall.png": png(400, 1200, [40, 120, 200]) },
      });
      await expect.poll(() => inFrame(wsBook, doc => doc.querySelectorAll("section").length)).toBe(2);
      const wsCh2 = wsBook.info!.toc[1]!.at!;
      await wsBook.page.evaluate(at => window.harness.view!.goTo(at), wsCh2);
      await expect.poll(() => inFrame(wsBook, doc => {
        const img = doc.querySelector<HTMLImageElement>("img");
        return !!img && img.complete && img.naturalHeight > 0;
      })).toBe(true);

      const wsStart = await wsBook.page.evaluate(() => window.harness.view!.place()!);
      expect(wsStart.pos).toBeLessThan(1);

      // Scroll to the start of the final chapter (so chapter 1 is above the viewport and the tall image extends below it).
      await inFrame(wsBook, doc => {
        const ch2 = doc.querySelectorAll("section")[1]!;
        doc.scrollingElement!.scrollTop += Math.ceil(ch2.getBoundingClientRect().top);
      });
      await wsBook.page.waitForTimeout(200);
      const wsAtCh2 = await wsBook.page.evaluate(() => window.harness.view!.place()!);
      expect(wsAtCh2.pos).toBeLessThan(1);
      expect(wsAtCh2.at).toMatch(/^epubcfi\(\/6\/4/);
      await wsBook.page.evaluate(() => { document.querySelector<HTMLElement>("#book")!.style.display = "none"; });
      expect(await wsBook.page.evaluate(() => window.harness.view!.place()!.pos)).toBeLessThan(1);
      await wsBook.page.evaluate(() => { document.querySelector<HTMLElement>("#book")!.style.display = ""; });

      await inFrame(wsBook, doc => {
        doc.scrollingElement!.scrollTop += 150;
      });
      await wsBook.page.waitForTimeout(200);
      const wsMid = await wsBook.page.evaluate(() => window.harness.view!.place()!);
      expect(wsMid.pos).toBeLessThan(1);
      expect(wsMid.at).toMatch(/^epubcfi\(\/6\/4/);

      await wsBook.page.evaluate(() => window.harness.view!.goTo(1));
      expect(await wsBook.page.evaluate(() => window.harness.view!.place()!.pos)).toBe(1);
      clean(wsBook);

      // 2. Tall image followed by a readable paragraph below the viewport.
      const textBook = await openMade(engine, {
        chapters: [
          long("First", 1),
          `<figure><img src="../images/tall.png" width="400" height="1200" alt="Tall"/></figure><p>Unread trailing paragraph below the tall image.</p>`,
        ],
        files: { "images/tall.png": png(400, 1200, [80, 100, 180]) },
      });
      const textCh2 = textBook.info!.toc[1]!.at!;
      await textBook.page.evaluate(at => window.harness.view!.goTo(at), textCh2);
      await expect.poll(() => inFrame(textBook, doc => {
        const img = doc.querySelector<HTMLImageElement>("img");
        return !!img && img.complete && img.naturalHeight > 0;
      })).toBe(true);

      await inFrame(textBook, doc => {
        const ch2 = doc.querySelectorAll("section")[1]!;
        doc.scrollingElement!.scrollTop += Math.ceil(ch2.getBoundingClientRect().top) + 120;
      });
      await textBook.page.waitForTimeout(200);
      const textMid = await textBook.page.evaluate(() => window.harness.view!.place()!);
      expect(textMid.pos).toBeLessThan(1);
      expect(textMid.at).toMatch(/^epubcfi\(\/6\/4/);
      const textSpot = await textBook.page.evaluate(async at => {
        const lib = (window.harness.view as unknown as { library: { spot(cfi: string): Promise<{ chapter: number; offset: number } | null> } }).library;
        return lib.spot(at);
      }, textMid.at);
      expect(textSpot).toEqual({ chapter: 1, offset: 0 });

      await textBook.page.evaluate(() => { document.querySelector<HTMLElement>("#book")!.style.display = "none"; });
      expect(await textBook.page.evaluate(() => window.harness.view!.place()!.pos)).toBeLessThan(1);
      await textBook.page.evaluate(() => { document.querySelector<HTMLElement>("#book")!.style.display = ""; });

      // Reopening from the saved anchor must restore to the tall illustration with the unread paragraph still below the viewport.
      await textBook.page.evaluate(() => window.harness.view!.goTo(0));
      await textBook.page.evaluate(at => window.harness.view!.goTo(at), textMid.at);
      await restoredPictures(textBook, 1);
      const restoredTextBook = await inFrame(textBook, doc => {
        const img = doc.querySelector("img")!;
        const p = [...doc.querySelectorAll("p")].find(el => el.textContent?.includes("Unread trailing paragraph"))!;
        return {
          imgTop: img.getBoundingClientRect().top,
          unreadTop: p.getBoundingClientRect().top,
          height: doc.defaultView!.innerHeight,
        };
      });
      expect(Math.abs(restoredTextBook.imgTop)).toBeLessThan(5);
      expect(restoredTextBook.unreadTop).toBeGreaterThanOrEqual(restoredTextBook.height - 1);
      expect(await textBook.page.evaluate(() => window.harness.view!.place()!.at)).toBe(textMid.at);
      expect(await textBook.page.evaluate(() => window.harness.view!.place()!.pos)).toBeLessThan(1);
      clean(textBook);
    });

    it("restores reading place to a tall mid-chapter illustration instead of jumping back or skipping ahead", async () => {
      const book = await openMade(engine, {
        chapters: [
          // Long enough to free the next chapter even with compact fallback fonts.
          long("First", 1) + long("First", 3),
          long("Earlier", 2)
            + `<figure><img src="../images/tall.png" width="400" height="1200" alt="Tall"/></figure>`
            + `<p>Unread trailing paragraph below the tall image.</p>`,
        ],
        files: { "images/tall.png": png(400, 1200, [80, 100, 180]) },
      });
      const ch2At = book.info!.toc[1]!.at!;
      await book.page.evaluate(at => window.harness.view!.goTo(at), ch2At);
      await expect.poll(() => inFrame(book, doc => {
        const img = doc.querySelector<HTMLImageElement>("img");
        return !!img && img.complete && img.naturalHeight > 0;
      })).toBe(true);

      // Scroll so only the tall illustration fills the viewport (earlier text above, unread paragraph below).
      await inFrame(book, doc => {
        const img = doc.querySelector("img")!;
        doc.scrollingElement!.scrollTop += Math.ceil(img.getBoundingClientRect().top) + 120;
      });
      await book.page.waitForTimeout(200);
      const saved = await book.page.evaluate(() => window.harness.view!.place()!);
      expect(saved.pos).toBeGreaterThan(0.5);
      expect(saved.pos).toBeLessThan(1);
      expect(saved.at).toMatch(/^epubcfi\(\/6\/4/);

      await book.page.evaluate(() => { document.querySelector<HTMLElement>("#book")!.style.display = "none"; });
      const hiddenPlace = await book.page.evaluate(() => window.harness.view!.place()!);
      expect(hiddenPlace.at).toBe(saved.at);
      expect(hiddenPlace.pos).toBeLessThan(1);
      await book.page.evaluate(() => { document.querySelector<HTMLElement>("#book")!.style.display = ""; });

      // Make the chapter available before the picture, even on a fast machine.
      await book.page.evaluate(() => {
        const { library } = window.harness.view as unknown as { library: { newUrl(path: string): Promise<string | null> } };
        const original = library.newUrl.bind(library);
        library.newUrl = async path => {
          await new Promise(resolve => setTimeout(resolve, 200));
          return original(path);
        };
      });
      // Reopening from saved.at must land on the illustration, not back at chapter start or ahead at the trailing paragraph.
      await book.page.evaluate(() => window.harness.view!.goTo(0));
      expect(await inFrame(book, doc => doc.images.length)).toBe(0);
      await book.page.evaluate(at => window.harness.view!.goTo(at), saved.at);
      await restoredPictures(book, 1);
      const geom = await inFrame(book, doc => {
        const ch2 = doc.querySelectorAll("section")[1]!;
        const img = ch2.querySelector("img")!;
        const firstP = ch2.querySelector("p")!;
        const unreadP = [...ch2.querySelectorAll("p")].find(el => el.textContent?.includes("Unread trailing paragraph"))!;
        return {
          imgTop: img.getBoundingClientRect().top,
          firstTop: firstP.getBoundingClientRect().top,
          unreadTop: unreadP.getBoundingClientRect().top,
          height: doc.defaultView!.innerHeight,
        };
      });
      expect(Math.abs(geom.imgTop)).toBeLessThan(5);
      expect(geom.firstTop).toBeLessThan(-500);
      expect(geom.unreadTop).toBeGreaterThanOrEqual(geom.height - 1);
      expect(await book.page.evaluate(() => window.harness.view!.place()!.at)).toBe(saved.at);
      clean(book);
    });

    it("interpolates goTo/pointAt across a multi-illustration chapter and restores goTo(1) to the last illustration (F23, F24)", async () => {
      const files: Record<string, Uint8Array> = {
        "images/p1.png": png(400, 1200, [180, 60, 60]),
        "images/p2.png": png(400, 1200, [60, 180, 60]),
        "images/p3.png": png(400, 1200, [60, 60, 180]),
        "images/p4.png": png(400, 1200, [180, 160, 60]),
      };
      const ch2 = [1, 2, 3, 4].map(n => `<figure><img src="../images/p${n}.png" width="400" height="1200" alt="Page ${n}"/></figure>`).join("");
      const data = makeEpub({ chapters: [long("Intro", 1), ch2], files });
      const book = await openMade(engine, data);
      await book.page.evaluate(at => window.harness.view!.goTo(at), book.info!.toc[1]!.at!);
      await expect.poll(() => inFrame(book, doc => {
        const imgs = [...doc.querySelectorAll<HTMLImageElement>("img")];
        return imgs.length === 4 && imgs.every(img => img.complete && img.naturalHeight > 0);
      })).toBe(true);

      // Force equal chapter weights so 0.6/0.8/0.95 all fall inside chapter 2.
      await book.page.evaluate(() => {
        const lib = (window.harness.view as unknown as { library: { before: number[]; total: number; size: () => number } }).library;
        lib.before = [0, 1000];
        lib.total = 2000;
        lib.size = () => 1000;
      });

      const scrollAt = async (pos: number) => {
        await book.page.evaluate(p => window.harness.view!.goTo(p), pos);
        return inFrame(book, doc => doc.scrollingElement!.scrollTop);
      };
      const s60 = await scrollAt(0.6);
      const s80 = await scrollAt(0.8);
      const s95 = await scrollAt(0.95);
      expect(s80).toBeGreaterThan(s60);
      expect(s95).toBeGreaterThan(s80);

      // Check openEpubFile.pointAt(0.95) on an image-only final chapter returns an element CFI (not chapter start !/0)).
      const pointData = Buffer.from(makeEpub({ chapters: ["<p>Intro.</p>", ch2], files })).toString("base64");
      const point95 = await book.page.evaluate(async b64 => {
        const bytes = Uint8Array.from(atob(b64), c => c.charCodeAt(0)).buffer;
        const bf = await window.harness.openFile("epub", bytes);
        try { return await bf.pointAt(0.95); } finally { bf.destroy(); }
      }, pointData);
      expect(point95).not.toBeNull();
      expect(point95).not.toMatch(/!\/0\)$/);

      // goTo(1) saves a CFI that restores back to the 4th illustration, not the 1st.
      await book.page.evaluate(() => window.harness.view!.goTo(1));
      const endPlace = await book.page.evaluate(() => window.harness.view!.place()!);
      expect(endPlace.pos).toBe(1);
      expect(endPlace.at).not.toMatch(/!\/0\)$/);

      await book.page.evaluate(() => window.harness.view!.goTo(0));
      await book.page.evaluate(at => window.harness.view!.goTo(at), endPlace.at);
      await restoredPictures(book, 4);
      const restored = await inFrame(book, doc => {
        const imgs = [...doc.querySelectorAll("section")[1]!.querySelectorAll("img")];
        return {
          img1Top: imgs[0]!.getBoundingClientRect().top,
          img4Top: imgs[3]!.getBoundingClientRect().top,
        };
      });
      expect(Math.abs(restored.img4Top)).toBeLessThan(5);
      expect(restored.img1Top).toBeLessThan(-2000);
      expect(await book.page.evaluate(() => window.harness.view!.place()!.pos)).toBeGreaterThan(0.85);
      clean(book);
    });

    it("keeps byte-weighted chapter target on goTo(number) when the target chapter fails to read", async () => {
      // Persistent failure on a dominant first chapter: 0.8 must stay at chapter 0, not jump to chapter 2.
      const huge = Array.from({ length: 12 }, (_, i) => long(`Huge${i + 1}`, 1)).join("");
      const damaged = await openMade(engine, damage(makeEpub({
        chapters: [huge, long("Mid", 2), long("End", 3)],
      }), "text/c1.xhtml"));
      const ratio0 = await damaged.page.evaluate(() => {
        const lib = (window.harness.view as unknown as { library: { size(i: number): number; sections: unknown[] } }).library;
        const sizes = lib.sections.map((_, i) => lib.size(i));
        return sizes[0]! / sizes.reduce((a, b) => a + b, 0);
      });
      expect(ratio0).toBeGreaterThan(0.8);

      await damaged.page.evaluate(() => window.harness.view!.goTo(1));
      await expect.poll(() => inFrame(damaged, doc => doc.scrollingElement!.scrollTop)).toBeGreaterThan(500);
      await damaged.page.evaluate(() => window.harness.view!.goTo(0.8));

      const afterFail = await damaged.page.evaluate(() => ({
        chapter: (window.harness.view as unknown as { kept: { spot: { chapter: number } } }).kept.spot.chapter,
      }));
      expect(afterFail.chapter).toBe(0);
      const geom = await inFrame(damaged, doc => {
        const section0 = doc.querySelectorAll("section")[0]!;
        return {
          failedCount: section0.querySelectorAll(".ver-failed").length,
          top: section0.getBoundingClientRect().top,
          innerHeight: doc.defaultView!.innerHeight,
          scrollTop: doc.scrollingElement!.scrollTop,
        };
      });
      expect(geom.failedCount).toBe(1);
      expect(geom.top).toBeGreaterThanOrEqual(0);
      expect(geom.top).toBeLessThan(geom.innerHeight);
      expect(geom.scrollTop).toBeLessThan(100);
      clean(damaged);

      // Transient single failure on a dominant third chapter: keep it far outside prefetch on open(),
      // verify it is uncached, confirm the first read fails and the retry succeeds, and check offset restoration.
      const book = await openMade(engine, {
        chapters: [
          long("Open1", 1),
          long("Open2", 2),
          Array.from({ length: 24 }, (_, i) => long(`Big${i + 1}`, 3)).join(""),
          "<p>Short four.</p>",
          "<p>Short five.</p>",
          "<p>Short six.</p>",
        ],
      });
      const bounds = await book.page.evaluate(() => {
        const lib = (window.harness.view as unknown as {
          library: { size(i: number): number; sections: unknown[]; knownText(i: number): string | undefined; sources: Map<number, unknown> };
          chapters: { loaded: unknown }[];
        }).library;
        const view = window.harness.view as unknown as { chapters: { loaded: unknown }[] };
        const sizes = lib.sections.map((_, i) => lib.size(i));
        const total = sizes.reduce((a, b) => a + b, 0);
        const start = (sizes[0]! + sizes[1]!) / total;
        const end = (sizes[0]! + sizes[1]! + sizes[2]!) / total;
        return {
          start,
          end,
          loaded: view.chapters[2]!.loaded !== null,
          hasText: lib.knownText(2) !== undefined,
          hasSource: lib.sources.has(2),
        };
      });
      expect(bounds.start).toBeLessThan(0.8);
      expect(bounds.end).toBeGreaterThan(0.8);
      expect(bounds.loaded).toBe(false);
      expect(bounds.hasText).toBe(false);
      expect(bounds.hasSource).toBe(false);

      const result = await book.page.evaluate(async () => {
        const view = window.harness.view as unknown as {
          library: { archive: { text(path: string): Promise<string | null> } };
          kept: { spot: { chapter: number; offset: number } };
          goTo(pos: number): Promise<void>;
          place(): { at: string; pos: number; chapter: string | null } | null;
        };
        const { archive } = view.library;
        const orig = archive.text.bind(archive);
        let failedOnce = false;
        let attempts = 0;
        archive.text = path => {
          if (path === "text/c3.xhtml") {
            attempts++;
            if (!failedOnce) {
              failedOnce = true;
              return Promise.reject(new Error("transient read failure"));
            }
          }
          return orig(path);
        };
        await view.goTo(0.8);
        return {
          failedOnce,
          attempts,
          recovered: view.place()!,
          spot: view.kept.spot,
        };
      });
      expect(result.failedOnce).toBe(true);
      expect(result.attempts).toBe(2);
      expect(result.recovered.chapter).toBe("Part 3");
      expect(result.recovered.pos).toBeGreaterThan(0.7);
      expect(result.recovered.pos).toBeLessThan(0.9);
      expect(result.spot.chapter).toBe(2);
      expect(result.spot.offset).toBeGreaterThan(0);
      expect(await inFrame(book, doc => doc.querySelectorAll(".ver-failed").length)).toBe(0);
      clean(book);
    });

    it("interpolates an illustrated chapter on goTo(number) after a transient read failure (F25)", async () => {
      const files: Record<string, Uint8Array> = {
        "images/p1.png": png(400, 1600, [180, 60, 60]),
        "images/p2.png": png(400, 1600, [60, 180, 60]),
        "images/p3.png": png(400, 1600, [60, 60, 180]),
        "images/p4.png": png(400, 1600, [180, 160, 60]),
      };
      const ch3 = [1, 2, 3, 4].map(n => `<figure><img src="../images/p${n}.png" width="400" height="1600" alt="Page ${n}"/></figure>`).join("");
      const book = await openMade(engine, {
        chapters: [long("Open1", 1), long("Open2", 2), ch3, long("Tail", 4)],
        files,
      });

      const setup = await book.page.evaluate(() => {
        const view = window.harness.view as unknown as {
          library: {
            size(i: number): number;
            sections: unknown[];
            knownText(i: number): string | undefined;
            sources: Map<number, unknown>;
          };
          chapters: { loaded: unknown }[];
        };
        const lib = view.library;
        const sizes = lib.sections.map((_, i) => lib.size(i));
        const total = sizes.reduce((a, b) => a + b, 0);
        const before2 = sizes[0]! + sizes[1]!;
        const posLate = (before2 + 0.85 * sizes[2]!) / total;
        return {
          posLate,
          loaded: view.chapters[2]!.loaded !== null,
          hasText: lib.knownText(2) !== undefined,
          hasSource: lib.sources.has(2),
        };
      });
      expect(setup.loaded).toBe(false);
      expect(setup.hasText).toBe(false);
      expect(setup.hasSource).toBe(false);

      const nav = await book.page.evaluate(async posLate => {
        const view = window.harness.view as unknown as {
          library: {
            archive: { text(path: string): Promise<string | null> };
            pointAt(pos: number): Promise<string | null>;
          };
          chapters: { element: HTMLElement }[];
          kept: { spot: { chapter: number; offset: number }; element: Element | null; share: number; within: number };
          goTo(pos: number): Promise<void>;
        };
        const { archive } = view.library;
        const orig = archive.text.bind(archive);
        let failedOnce = false;
        let attempts = 0;
        archive.text = path => {
          if (path === "text/c3.xhtml") {
            attempts++;
            if (!failedOnce) {
              failedOnce = true;
              return Promise.reject(new Error("transient read failure"));
            }
          }
          return orig(path);
        };
        await view.goTo(posLate);
        const imgs = [...view.chapters[2]!.element.querySelectorAll("img")];
        const expectedAt = await view.library.pointAt(posLate);
        return {
          failedOnce,
          attempts,
          chapter: view.kept.spot.chapter,
          elementIsFourth: view.kept.element === imgs[3],
          share: view.kept.share,
          within: view.kept.within,
          expectedAt,
        };
      }, setup.posLate);

      expect(nav.failedOnce).toBe(true);
      expect(nav.attempts).toBe(2);
      expect(nav.chapter).toBe(2);
      expect(nav.elementIsFourth).toBe(true);
      expect(nav.share).toBeCloseTo(0.4, 5);
      expect(nav.expectedAt).not.toBeNull();
      expect(nav.expectedAt).not.toMatch(/!\/0\)$/);

      await expect.poll(() => inFrame(book, doc => {
        const imgs = [...doc.querySelectorAll("section")[2]!.querySelectorAll<HTMLImageElement>("img")];
        return imgs.length === 4 && imgs.every(img => img.complete && img.naturalHeight > 0);
      })).toBe(true);

      await expect.poll(() => book.page.evaluate(() => {
        const view = window.harness.view as unknown as {
          kept: { spot: { chapter: number }; element: Element | null; share: number; within: number };
          chapters: { element: HTMLElement }[];
        };
        const imgs = [...view.chapters[2]!.element.querySelectorAll("img")];
        return {
          elementIsFourth: view.kept.element === imgs[3],
          within: view.kept.within,
        };
      })).toMatchObject({ elementIsFourth: true });
      const afterLoad = await book.page.evaluate(() => {
        const view = window.harness.view as unknown as { kept: { within: number; share: number } };
        return { within: view.kept.within, share: view.kept.share };
      });
      expect(afterLoad.within).toBeCloseTo(0.85, 1);
      expect(afterLoad.share).toBeCloseTo(0.4, 2);

      const geom = await inFrame(book, doc => {
        const imgs = [...doc.querySelectorAll("section")[2]!.querySelectorAll("img")];
        return {
          failedCount: doc.querySelectorAll(".ver-failed").length,
          img1Top: imgs[0]!.getBoundingClientRect().top,
          img4Top: imgs[3]!.getBoundingClientRect().top,
          img4Bottom: imgs[3]!.getBoundingClientRect().bottom,
        };
      });
      expect(geom.failedCount).toBe(0);
      expect(geom.img1Top).toBeLessThan(-2000);
      expect(geom.img4Top).toBeLessThanOrEqual(20);
      expect(geom.img4Bottom).toBeGreaterThan(0);

      const placed = await book.page.evaluate(() => window.harness.view!.place()!);
      expect(placed.at).toBe(nav.expectedAt);
      expect(placed.at).not.toMatch(/!\/0\)$/);
      clean(book);
    });

    it("settles onPlace when layout height grows above an active selection and clears slack after selection ends", async () => {
      const book = await openMade(engine, {
        chapters: Array.from({ length: 6 }, (_, i) => long(`Part${i + 1}`, i)),
      });
      const quote = "Part4, paragraph 2.";
      await book.locate("Part5, paragraph 28.");
      await book.select(quote);
      await book.page.evaluate(() => {
        const events: string[] = [];
        (window as unknown as { selEvents: string[] }).selEvents = events;
        window.harness.view!.onScroll(() => events.push("scroll"));
        window.harness.view!.onPlace(p => events.push(`place:${p.pos.toFixed(3)}`));
      });

      await inFrame(book, doc => {
        doc.scrollingElement!.scrollTop += 20;
        (doc.querySelector("ver-html") as HTMLElement).style.paddingTop = "300px";
      });
      await expect.poll(() => inFrame(book, doc => doc.querySelector("main")!.style.marginTop)).not.toBe("");
      await expect.poll(() => book.page.evaluate(() => (window as unknown as { selEvents: string[] }).selEvents.some(e => e.startsWith("place:")))).toBe(true);
      const events = await book.page.evaluate(() => (window as unknown as { selEvents: string[] }).selEvents);
      expect(events.indexOf("scroll")).toBeGreaterThanOrEqual(0);
      expect(events.indexOf("scroll")).toBeLessThan(events.findIndex(e => e.startsWith("place:")));
      // Selection is still active, so slack remains deferred until selection clears.
      expect((await book.capture())?.quote).toBe(quote);
      expect(await inFrame(book, doc => doc.querySelector("main")!.style.marginTop)).not.toBe("");

      await book.page.evaluate(() => window.harness.view!.clearSelection());
      await expect.poll(() => inFrame(book, doc => doc.querySelector("main")!.style.marginTop)).toBe("");
      clean(book);
    });

    it("recovers a failed placeholder chapter when goTo targets a search hit in it", async () => {
      const book = await openMade(engine, {
        chapters: [long("Part1", 1), long("Part2", 2), `<p>Recovered target passage.</p>` + long("Part3", 3)],
      });
      await book.page.evaluate(() => {
        const { archive } = (window.harness.view as unknown as {
          library: { archive: { text(path: string): Promise<string | null>; origText?: (path: string) => Promise<string | null> } };
        }).library;
        archive.origText = archive.text.bind(archive);
        archive.text = path => (path === "text/c3.xhtml" ? Promise.reject(new Error("no memory")) : archive.origText!(path));
      });
      await expect.poll(async () => {
        await inFrame(book, doc => { doc.scrollingElement!.scrollTop = 1e6; });
        return inFrame(book, doc => doc.querySelectorAll(".ver-failed").length);
      }).toBe(1);

      // Restore archive read for chapter 3; placeholder stays mounted until goTo() runs.
      await book.page.evaluate(() => {
        const { archive } = (window.harness.view as unknown as {
          library: { archive: { text(path: string): Promise<string | null>; origText?: (path: string) => Promise<string | null> } };
        }).library;
        archive.text = archive.origText!;
      });
      const hit = await book.page.evaluate(async () => {
        for await (const found of window.harness.view!.search("Recovered target passage.", new AbortController().signal)) return found;
        return null;
      });
      expect(hit).not.toBeNull();
      expect(await inFrame(book, doc => doc.querySelectorAll(".ver-failed").length)).toBe(1);

      await book.page.evaluate(at => window.harness.view!.goTo(at), hit!.at);
      await expect.poll(() => inFrame(book, doc => doc.querySelectorAll(".ver-failed").length)).toBe(0);
      await expect.poll(() => book.page.evaluate(() => window.testing.has("Recovered target passage."))).toBe(true);
      const rect = await inFrame(book, doc => {
        const p = [...doc.querySelectorAll("p")].find(el => el.textContent?.includes("Recovered target passage."));
        return p ? { top: p.getBoundingClientRect().top, frameH: doc.defaultView!.innerHeight } : null;
      });
      expect(rect).not.toBeNull();
      expect(rect!.top).toBeGreaterThanOrEqual(0);
      expect(rect!.top).toBeLessThanOrEqual(rect!.frameH / 3 + 20);
      clean(book);
    });

    it("settles pending onPlace even if the tab is hidden before settlement and stays working when shown again", async () => {
      const book = await openMade(engine, {
        chapters: Array.from({ length: 4 }, (_, i) => long(`Hidden${i + 1}`, i + 1)),
      });
      await book.page.evaluate(() => {
        const events: string[] = [];
        (window as unknown as { hideEvents: string[] }).hideEvents = events;
        window.harness.view!.onScroll(() => events.push("scroll"));
        window.harness.view!.onPlace(p => events.push(`place:${p.pos.toFixed(3)}`));
      });
      // Scroll and hide immediately after onScroll fires (before the 150ms settlement timer).
      await inFrame(book, doc => { doc.scrollingElement!.scrollTop = 500; });
      await expect.poll(() => book.page.evaluate(() => (window as unknown as { hideEvents: string[] }).hideEvents.includes("scroll"))).toBe(true);
      await book.page.evaluate(() => { document.querySelector<HTMLElement>("#book")!.style.display = "none"; });
      await expect.poll(() => book.page.evaluate(() => (window as unknown as { hideEvents: string[] }).hideEvents.some(e => e.startsWith("place:")))).toBe(true);

      // Show again and verify subsequent scroll still settles and emits onScroll -> onPlace.
      await book.page.evaluate(() => {
        document.querySelector<HTMLElement>("#book")!.style.display = "";
        (window as unknown as { hideEvents: string[] }).hideEvents.length = 0;
      });
      await book.page.waitForTimeout(200);
      await inFrame(book, doc => { doc.scrollingElement!.scrollTop += 400; });
      await expect.poll(() => book.page.evaluate(() => (window as unknown as { hideEvents: string[] }).hideEvents.some(e => e.startsWith("place:")))).toBe(true);
      const after = await book.page.evaluate(() => (window as unknown as { hideEvents: string[] }).hideEvents);
      expect(after.indexOf("scroll")).toBeGreaterThanOrEqual(0);
      expect(after.indexOf("scroll")).toBeLessThan(after.findIndex(e => e.startsWith("place:")));

      // Also cover hiding while a mouse button is down (touching = true).
      await book.page.evaluate(() => { (window as unknown as { hideEvents: string[] }).hideEvents.length = 0; });
      await inFrame(book, doc => {
        doc.dispatchEvent(new MouseEvent("mousedown", { clientX: 20, clientY: 20, bubbles: true }));
        doc.scrollingElement!.scrollTop += 300;
      });
      await expect.poll(() => book.page.evaluate(() => (window as unknown as { hideEvents: string[] }).hideEvents.includes("scroll"))).toBe(true);
      await book.page.evaluate(() => { document.querySelector<HTMLElement>("#book")!.style.display = "none"; });
      await expect.poll(() => book.page.evaluate(() => (window as unknown as { hideEvents: string[] }).hideEvents.some(e => e.startsWith("place:")))).toBe(true);
      await book.page.evaluate(() => { document.querySelector<HTMLElement>("#book")!.style.display = ""; });
      clean(book);
    });

    it("fires onTap (shortest wins on overlap, suppressed by selection/links), onJump on links, and forwards keydown", async () => {
      const book = await openMade(engine, {
        chapters: [`<p>Tap here. <a href="c2.xhtml#dest">Go next</a>. Overlapping target words here.</p>` + long("Pad", 1),
          `<h2 id="dest">Destination</h2>` + long("Two", 2)],
      });
      await book.page.evaluate(() => {
        const state = (window as unknown as { taps: unknown[]; jumps: unknown[]; keys: unknown[] });
        state.taps = []; state.jumps = []; state.keys = [];
        window.harness.view!.onTap(tap => state.taps.push(tap));
        window.harness.view!.onJump(from => state.jumps.push(from));
        document.querySelector("#book")!.addEventListener("keydown", (event: Event) => {
          const ke = event as KeyboardEvent;
          state.keys.push({ key: ke.key, ctrlKey: ke.ctrlKey, cancelable: ke.cancelable });
          if (ke.key === "Escape") ke.preventDefault();
        });
      });

      // Plain text tap
      const plain = await book.locate("Tap here.");
      await book.page.mouse.click(plain.start.x + 2, plain.start.y);
      await expect.poll(() => book.page.evaluate(() => (window as unknown as { taps: unknown[] }).taps.length)).toBe(1);
      expect(await book.page.evaluate(() => (window as unknown as { taps: { highlight: string | null; box: unknown }[] }).taps[0])).toMatchObject({ highlight: null, box: null });

      // Overlapping highlights: shortest wins
      const outer = (await book.highlight("Overlapping target words here.")).highlight;
      const inner = (await book.highlight("target")).highlight;
      await book.show([outer, inner]);
      await book.page.evaluate(() => { (window as unknown as { taps: unknown[] }).taps = []; });
      const targetRect = (await book.textRects("target"))[0]!;
      await book.page.mouse.click((targetRect.left + targetRect.right) / 2, (targetRect.top + targetRect.bottom) / 2);
      await expect.poll(() => book.page.evaluate(() => (window as unknown as { taps: unknown[] }).taps.length)).toBe(1);
      const hitTap = await book.page.evaluate(() => (window as unknown as { taps: { highlight: string | null; x: number; y: number; box: { top: number; bottom: number } | null }[] }).taps[0]!);
      expect(hitTap.highlight).toBe(inner.id);
      expect(hitTap.box).not.toBeNull();
      expect(hitTap.box!.bottom).toBeGreaterThan(hitTap.box!.top);

      // Internal link fires onJump (not onTap)
      await book.page.evaluate(() => { (window as unknown as { taps: unknown[] }).taps = []; });
      const link = await book.locate("Go next");
      await book.page.mouse.click(link.start.x + 3, link.start.y);
      await expect.poll(() => book.page.evaluate(() => (window as unknown as { jumps: unknown[] }).jumps.length)).toBe(1);
      expect(await book.page.evaluate(() => (window as unknown as { taps: unknown[] }).taps)).toEqual([]);
      await expect.poll(() => inFrame(book, doc => doc.scrollingElement!.scrollTop)).toBeGreaterThan(500);
      const from = await book.page.evaluate(() => (window as unknown as { jumps: { at: string }[] }).jumps[0]!);
      await book.page.evaluate(at => window.harness.view!.goTo(at), from.at);
      await expect.poll(() => inFrame(book, doc => doc.scrollingElement!.scrollTop)).toBeLessThan(120);

      // Key forwarding & preventDefault propagation
      const cancelled = await inFrame(book, doc => {
        const esc = new KeyboardEvent("keydown", { key: "Escape", cancelable: true, bubbles: true });
        doc.body.dispatchEvent(esc);
        const arrow = new KeyboardEvent("keydown", { key: "ArrowDown", ctrlKey: true, cancelable: true, bubbles: true });
        doc.body.dispatchEvent(arrow);
        return { escCancelled: esc.defaultPrevented, arrowCancelled: arrow.defaultPrevented };
      });
      expect(cancelled).toEqual({ escCancelled: true, arrowCancelled: false });
      expect(await book.page.evaluate(() => (window as unknown as { keys: unknown[] }).keys)).toEqual([
        { key: "Escape", ctrlKey: false, cancelable: true },
        { key: "ArrowDown", ctrlKey: true, cancelable: true },
      ]);
      clean(book);
    });

    it("searches across chapters (ignoring case/accents/whitespace, skipping damaged), aborts, and marks distinctly", async () => {
      const book = await openMade(engine, {
        chapters: [
          `<p>Before the ${"caf\u00e9".normalize("NFD")} stood tall.</p>`,
          `<p>Later   the CAFE\nclosed.</p>`,
        ],
      });
      const hits = await book.page.evaluate(async () => {
        const out = [];
        for await (const hit of window.harness.view!.search("cafe", new AbortController().signal)) out.push(hit);
        return out;
      });
      expect(hits).toHaveLength(2);
      expect(hits[0]!.pos).toBeLessThan(hits[1]!.pos);

      // mark() uses .ver-mark without data-highlight
      await book.page.evaluate(at => window.harness.view!.mark(at), hits[0]!.at);
      await expect.poll(() => inFrame(book, doc => doc.querySelectorAll(".ver-mark").length)).toBeGreaterThan(0);
      expect(await book.highlights()).toEqual({});
      expect(await inFrame(book, doc => doc.querySelectorAll(".ver-mark [data-highlight], .ver-mark[data-highlight]").length)).toBe(0);
      await book.page.evaluate(() => window.harness.view!.mark(null));
      await expect.poll(() => inFrame(book, doc => doc.querySelectorAll(".ver-mark").length)).toBe(0);

      // Abort stops iteration
      const aborted = await book.page.evaluate(async () => {
        const c = new AbortController();
        const found = [];
        for await (const hit of window.harness.view!.search("cafe", c.signal)) {
          found.push(hit);
          c.abort();
        }
        return found.length;
      });
      expect(aborted).toBe(1);

      // Never matches across damaged chapter
      const broken = await openMade(engine, damage(makeEpub({
        chapters: [`<p>First road ends</p>`, `<p>middle gap</p>`, `<p>last shore starts</p>`],
      }), "text/c2.xhtml"));
      const acrossHits = await broken.page.evaluate(async () => {
        const out = [];
        for await (const hit of window.harness.view!.search("ends last", new AbortController().signal)) out.push(hit);
        return out;
      });
      expect(acrossHits).toEqual([]);
      clean(broken);
      clean(book);
    });

    it("adjusts a placed highlight with 44px+ handles, handles reversed drag, and cleans up on stop()", async () => {
      const book = await openMade(engine, {
        chapters: [`<p>Alpha beta gamma delta epsilon zeta eta theta.</p>`],
      });
      await expect(book.page.evaluate(() => window.harness.view!.adjust("missing", () => {})).then(() => "ok", e => String(e.message))).resolves.toMatch(/not|isn't/i);
      const { highlight } = await book.highlight("gamma delta");
      await book.page.evaluate(id => {
        const drops: Capture[] = (window as unknown as { drops: Capture[] }).drops = [];
        (window as unknown as { adj: { stop(): void } }).adj = window.harness.view!.adjust(id, c => drops.push(c));
      }, highlight.id);

      const sizes = await inFrame(book, doc => [...doc.querySelectorAll<HTMLElement>(".ver-handle")].map(h => {
        const r = h.getBoundingClientRect(), pin = h.firstElementChild!.getBoundingClientRect();
        return { which: h.dataset.handle, w: r.width, h: r.height, x: pin.left + pin.width / 2, y: pin.top + pin.height / 2 };
      }));
      expect(sizes).toHaveLength(2);
      for (const s of sizes) {
        expect(s.w).toBeGreaterThanOrEqual(44);
        expect(s.h).toBeGreaterThanOrEqual(44);
      }
      const endHandle = sizes.find(s => s.which === "end")!;
      const zetaRect = (await book.textRects("zeta"))[0]!;
      await book.drag({ x: endHandle.x, y: endHandle.y }, { x: zetaRect.right - 1, y: (zetaRect.top + zetaRect.bottom) / 2 });
      await expect.poll(() => book.page.evaluate(() => (window as unknown as { drops: Capture[] }).drops.length)).toBe(1);
      const firstDrop = await book.page.evaluate(() => (window as unknown as { drops: Capture[] }).drops[0]!);
      expect(firstDrop.quote).toContain("gamma");
      expect(firstDrop.quote).toContain("zeta");

      // Reversed drag: drag start handle past end of text to "theta"
      const curStart = await inFrame(book, doc => {
        const r = doc.querySelector<HTMLElement>('.ver-handle[data-handle="start"] .ver-handle-pin')!.getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      });
      const thetaRect = (await book.textRects("theta"))[0]!;
      await book.drag(curStart, { x: thetaRect.right - 1, y: (thetaRect.top + thetaRect.bottom) / 2 });
      await expect.poll(() => book.page.evaluate(() => (window as unknown as { drops: Capture[] }).drops.length)).toBe(2);
      const secondDrop = await book.page.evaluate(() => (window as unknown as { drops: Capture[] }).drops[1]!);
      expect(secondDrop.quote).toContain("theta");

      // Stop removes handles
      await book.page.evaluate(() => (window as unknown as { adj: { stop(): void } }).adj.stop());
      expect(await inFrame(book, doc => doc.querySelectorAll(".ver-handle").length)).toBe(0);
      clean(book);
    });

    it("moves an end by as much as the finger, wherever its handle is grabbed", async () => {
      const book = await openMade(engine, {
        chapters: [`<p>Alpha beta gamma delta epsilon zeta eta theta.</p>`],
      });
      const { highlight } = await book.highlight("gamma delta");
      await book.page.evaluate(id => {
        const drops: Capture[] = (window as unknown as { gripDrops: Capture[] }).gripDrops = [];
        (window as unknown as { gripAdj: { stop(): void } }).gripAdj = window.harness.view!.adjust(id, c => drops.push(c));
      }, highlight.id);
      const drop = async (count: number) => {
        await expect.poll(() => book.page.evaluate(() => (window as unknown as { gripDrops: Capture[] }).gripDrops.length)).toBe(count);
        return book.page.evaluate(() => (window as unknown as { gripDrops: Capture[] }).gripDrops.at(-1)!.quote);
      };
      const edge = async (word: string) => { // WebKit may give a word in parts
        const parts = await book.textRects(word);
        return { left: Math.min(...parts.map(r => r.left)), right: Math.max(...parts.map(r => r.right)) };
      };
      const [beta, gamma, delta, epsilon] = [await edge("beta"), await edge("gamma"), await edge("delta"), await edge("epsilon")];

      // With the mouse, at the outer side of the end's handle: 30 px from its pin, which is more than a letter or two.
      const box = await inFrame(book, doc => doc.querySelector('.ver-handle[data-handle="end"]')!.getBoundingClientRect().toJSON() as DOMRect);
      const from = { x: box.right - 4, y: box.bottom - 6 };
      await book.drag(from, { x: from.x + epsilon.right - delta.right, y: from.y });
      expect(await drop(1)).toBe("gamma delta epsilon");

      // With a finger, at the outer side of the start's.
      await inFrame(book, (doc, by) => {
        const win = doc.defaultView!;
        const handle = doc.querySelector<HTMLElement>('.ver-handle[data-handle="start"]')!;
        const r = handle.getBoundingClientRect();
        const touch = (target: EventTarget, type: string, x: number) => {
          const event = new win.Event(type, { bubbles: true, cancelable: true });
          Object.defineProperty(event, "touches", { value: type === "touchend" ? [] : [{ clientX: x, clientY: r.top + 6 }] });
          target.dispatchEvent(event);
        };
        touch(handle, "touchstart", r.left + 4);
        touch(win, "touchmove", r.left + 4 + by);
        touch(win, "touchend", 0);
      }, beta.left - gamma.left);
      expect(await drop(2)).toBe("beta gamma delta epsilon");

      await book.page.evaluate(() => (window as unknown as { gripAdj: { stop(): void } }).gripAdj.stop());
      clean(book);
    });

    it("restores highlight preview and handles on pointercancel and touchcancel without calling the listener", async () => {
      const book = await openMade(engine, {
        chapters: [`<p>Alpha beta gamma delta epsilon zeta eta theta.</p>`],
      });
      const { highlight } = await book.highlight("gamma delta");
      await book.page.evaluate(id => {
        const drops: Capture[] = (window as unknown as { cancelDrops: Capture[] }).cancelDrops = [];
        (window as unknown as { cancelAdj: { stop(): void } }).cancelAdj = window.harness.view!.adjust(id, c => drops.push(c));
      }, highlight.id);

      const snapshot = async () => {
        const hl = (await book.highlights())[highlight.id]!;
        const right = Math.max(...hl.map(r => r.right));
        const endLeft = await inFrame(book, doc => doc.querySelector<HTMLElement>('.ver-handle[data-handle="end"]')!.getBoundingClientRect().left);
        return { right, endLeft };
      };
      const before = await snapshot();
      const zetaRect = (await book.textRects("zeta"))[0]!;
      const zetaPoint = { x: zetaRect.right - 1, y: (zetaRect.top + zetaRect.bottom) / 2 };

      // Pointer drag cancelled by pointercancel
      await inFrame(book, (doc, target) => {
        const win = doc.defaultView!;
        const handle = doc.querySelector<HTMLElement>('.ver-handle[data-handle="end"]')!;
        const r = handle.getBoundingClientRect();
        const PE = (win as unknown as { PointerEvent: typeof PointerEvent }).PointerEvent;
        handle.dispatchEvent(new PE("pointerdown", { pointerId: 7, button: 0, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, bubbles: true, cancelable: true }));
        win.dispatchEvent(new PE("pointermove", { pointerId: 7, clientX: target.x, clientY: target.y, bubbles: true, cancelable: true }));
      }, zetaPoint);
      const duringPointer = await snapshot();
      expect(duringPointer.right).toBeGreaterThan(before.right + 20);
      await inFrame(book, doc => {
        const win = doc.defaultView!;
        const PE = (win as unknown as { PointerEvent: typeof PointerEvent }).PointerEvent;
        win.dispatchEvent(new PE("pointercancel", { pointerId: 7, bubbles: true }));
      });
      const afterPointer = await snapshot();
      expect(Math.abs(afterPointer.right - before.right)).toBeLessThan(1.5);
      expect(Math.abs(afterPointer.endLeft - before.endLeft)).toBeLessThan(1.5);
      expect(await book.page.evaluate(() => (window as unknown as { cancelDrops: Capture[] }).cancelDrops.length)).toBe(0);

      // Synthetic touch drag cancelled by touchcancel
      await inFrame(book, (doc, target) => {
        const win = doc.defaultView!;
        const handle = doc.querySelector<HTMLElement>('.ver-handle[data-handle="end"]')!;
        const r = handle.getBoundingClientRect();
        const makeTouchEvent = (type: string, x: number, y: number) => {
          const ev = new win.Event(type, { bubbles: true, cancelable: true });
          Object.defineProperty(ev, "touches", { value: type === "touchcancel" ? [] : [{ clientX: x, clientY: y }] });
          return ev;
        };
        handle.dispatchEvent(makeTouchEvent("touchstart", r.left + r.width / 2, r.top + r.height / 2));
        win.dispatchEvent(makeTouchEvent("touchmove", target.x, target.y));
      }, zetaPoint);
      const duringTouch = await snapshot();
      expect(duringTouch.right).toBeGreaterThan(before.right + 20);
      await inFrame(book, doc => {
        const win = doc.defaultView!;
        const ev = new win.Event("touchcancel", { bubbles: true });
        Object.defineProperty(ev, "touches", { value: [] });
        win.dispatchEvent(ev);
      });
      const afterTouch = await snapshot();
      expect(Math.abs(afterTouch.right - before.right)).toBeLessThan(1.5);
      expect(Math.abs(afterTouch.endLeft - before.endLeft)).toBeLessThan(1.5);
      expect(await book.page.evaluate(() => (window as unknown as { cancelDrops: Capture[] }).cancelDrops.length)).toBe(0);

      // Subsequent drag of start handle to "beta" still ends at "delta" (not cancelled "zeta").
      const startHandle = await inFrame(book, doc => {
        const r = doc.querySelector<HTMLElement>('.ver-handle[data-handle="start"] .ver-handle-pin')!.getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      });
      const betaRect = (await book.textRects("beta"))[0]!;
      await book.drag(startHandle, { x: betaRect.left + 1, y: (betaRect.top + betaRect.bottom) / 2 });
      await expect.poll(() => book.page.evaluate(() => (window as unknown as { cancelDrops: Capture[] }).cancelDrops.length)).toBe(1);
      const drop = await book.page.evaluate(() => (window as unknown as { cancelDrops: Capture[] }).cancelDrops[0]!);
      expect(drop.quote).toContain("beta");
      expect(drop.quote).toContain("delta");
      expect(drop.quote).not.toContain("zeta");

      await book.page.evaluate(() => (window as unknown as { cancelAdj: { stop(): void } }).cancelAdj.stop());
      clean(book);
    });

    it("keeps active adjustment preview across unrelated setHighlights reloads and stops if removed", async () => {
      const book = await openMade(engine, {
        chapters: [`<p>Alpha beta gamma delta epsilon zeta eta theta.</p>`],
      });
      const { highlight } = await book.highlight("gamma delta");
      await book.page.evaluate(id => {
        const drops: Capture[] = (window as unknown as { reloadDrops: Capture[] }).reloadDrops = [];
        (window as unknown as { reloadAdj: { stop(): void } }).reloadAdj = window.harness.view!.adjust(id, c => drops.push(c));
      }, highlight.id);

      const endHandle = await inFrame(book, doc => {
        const r = doc.querySelector<HTMLElement>('.ver-handle[data-handle="end"] .ver-handle-pin')!.getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      });
      const zetaRect = (await book.textRects("zeta"))[0]!;
      await book.drag(endHandle, { x: zetaRect.right - 1, y: (zetaRect.top + zetaRect.bottom) / 2 });
      await expect.poll(() => book.page.evaluate(() => (window as unknown as { reloadDrops: Capture[] }).reloadDrops.length)).toBe(1);
      const drop = await book.page.evaluate(() => (window as unknown as { reloadDrops: Capture[] }).reloadDrops[0]!);
      expect(drop.quote).toContain("gamma");
      expect(drop.quote).toContain("zeta");

      const snapshot = async () => {
        const hl = (await book.highlights())[highlight.id]!;
        const right = Math.max(...hl.map(r => r.right));
        const endLeft = await inFrame(book, doc => doc.querySelector<HTMLElement>('.ver-handle[data-handle="end"]')!.getBoundingClientRect().left);
        return { right, endLeft };
      };
      const adjusted = await snapshot();

      // Reload with unchanged persisted highlight: active preview and handles stay put.
      await book.show([highlight]);
      expect(await book.page.evaluate(() => (window as unknown as { reloadDrops: Capture[] }).reloadDrops.length)).toBe(1);
      const afterReload = await snapshot();
      expect(Math.abs(afterReload.right - adjusted.right)).toBeLessThan(1.5);
      expect(Math.abs(afterReload.endLeft - adjusted.endLeft)).toBeLessThan(1.5);
      expect(await inFrame(book, doc => doc.querySelectorAll(".ver-handle").length)).toBe(2);

      // Removing the highlight stops adjustment and removes handles.
      await book.show([]);
      expect(await inFrame(book, doc => doc.querySelectorAll(".ver-handle").length)).toBe(0);
      clean(book);
    });

    it("places and drags adjustment handles on the right/left visual edges for RTL passages", async () => {
      const book = await openMade(engine, {
        chapters: [`<p dir="rtl">אחד שתיים שלוש ארבע חמש שש</p>`],
      });
      const { highlight } = await book.highlight("שלוש ארבע");
      await book.page.evaluate(id => {
        const drops: Capture[] = (window as unknown as { rtlDrops: Capture[] }).rtlDrops = [];
        (window as unknown as { rtlAdj: { stop(): void } }).rtlAdj = window.harness.view!.adjust(id, c => drops.push(c));
      }, highlight.id);

      const handles = () => inFrame(book, doc => {
        const read = (which: "start" | "end") => {
          const el = doc.querySelector<HTMLElement>(`.ver-handle[data-handle="${which}"]`)!;
          const r = el.getBoundingClientRect();
          const pin = el.firstElementChild!.getBoundingClientRect();
          return { side: el.dataset.side, left: r.left, x: pin.left + pin.width / 2, y: pin.top + pin.height / 2 };
        };
        return { start: read("start"), end: read("end") };
      });
      const initial = await handles();
      expect(initial.start.side).toBe("right");
      expect(initial.end.side).toBe("left");
      expect(initial.start.left).toBeGreaterThan(initial.end.left);

      // Drag start handle (visual right) rightward onto "שתיים" -> expands logical start, keeps end.
      const word2 = (await book.textRects("שתיים"))[0]!;
      await book.drag({ x: initial.start.x, y: initial.start.y }, { x: word2.right - 1, y: (word2.top + word2.bottom) / 2 });
      await expect.poll(() => book.page.evaluate(() => (window as unknown as { rtlDrops: Capture[] }).rtlDrops.length)).toBe(1);
      expect(await book.page.evaluate(() => (window as unknown as { rtlDrops: Capture[] }).rtlDrops[0]!.quote)).toBe("שתיים שלוש ארבע");

      // Drag end handle (visual left) leftward onto "חמש" -> expands logical end, keeps start.
      const moved = await handles();
      const word5 = (await book.textRects("חמש"))[0]!;
      await book.drag({ x: moved.end.x, y: moved.end.y }, { x: word5.left + 1, y: (word5.top + word5.bottom) / 2 });
      await expect.poll(() => book.page.evaluate(() => (window as unknown as { rtlDrops: Capture[] }).rtlDrops.length)).toBe(2);
      expect(await book.page.evaluate(() => (window as unknown as { rtlDrops: Capture[] }).rtlDrops[1]!.quote)).toBe("שתיים שלוש ארבע חמש");

      await book.page.evaluate(() => (window as unknown as { rtlAdj: { stop(): void } }).rtlAdj.stop());
      expect(await inFrame(book, doc => doc.querySelectorAll(".ver-handle").length)).toBe(0);
      clean(book);
    });

    it("cancels stale in-flight showId and goTo navigations when a newer navigation supersedes them", async () => {
      const book = await openMade(engine, {
        chapters: [
          `<p><a href="c4.xhtml#dest4">Jump four</a></p>` + long("One", 1),
          long("Two", 2),
          long("Three", 3),
          `<h2 id="dest4">Chapter Four</h2>` + long("Four", 4),
          `<h2 id="dest5">Chapter Five</h2>` + long("Five", 5),
        ],
      });
      await book.page.evaluate(() => {
        const view = window.harness.view as unknown as {
          library: { archive: { text(path: string): Promise<string | null> } };
          onJump(listener: (from: { at: string; pos: number }) => void): () => void;
          goTo(target: string | number): Promise<void>;
          place(): { pos: number } | null;
        };
        const { archive } = view.library;
        const origText = archive.text.bind(archive);
        const requested: Record<string, boolean> = {};
        const release: Record<string, () => void> = {};
        const gates: Record<string, Promise<void>> = {};
        for (const name of ["c4", "c5"]) {
          gates[name] = new Promise<void>(resolve => { release[name] = resolve; });
        }
        archive.text = async path => {
          const match = /^text\/(c[45])\.xhtml$/.exec(path);
          if (match) {
            requested[match[1]!] = true;
            await gates[match[1]!];
          }
          return origText(path);
        };
        const jumps: { at: string; pos: number }[] = [];
        view.onJump(from => jumps.push(from));
        Object.assign(window, { navRace: { requested, release, jumps } });
      });

      try {
        // Case A: link navigation (showId) superseded by goTo back to origin.
        const link = await book.locate("Jump four");
        await book.page.mouse.click(link.start.x + 3, link.start.y);
        await expect.poll(() => book.page.evaluate(() => {
          const r = (window as unknown as { navRace: { requested: Record<string, boolean>; jumps: unknown[] } }).navRace;
          return r.jumps.length === 1 && !!r.requested.c4;
        })).toBe(true);
        await book.page.evaluate(async () => {
          const r = (window as unknown as { navRace: { release: Record<string, () => void>; jumps: { at: string }[] } }).navRace;
          await window.harness.view!.goTo(r.jumps[0]!.at);
          r.release.c4!();
        });
        await book.page.waitForTimeout(250);
        expect(await inFrame(book, doc => doc.scrollingElement!.scrollTop)).toBeLessThan(120);
        expect(await book.page.evaluate(() => window.harness.view!.place()!.pos)).toBeLessThan(0.2);

        // Case B: goTo(chapter 5) superseded by goTo(0).
        const ch5At = book.info.toc[4]!.at!;
        await book.page.evaluate(at => {
          (window as unknown as { __nav5: Promise<void> }).__nav5 = window.harness.view!.goTo(at);
        }, ch5At);
        await expect.poll(() => book.page.evaluate(() => !!(window as unknown as { navRace: { requested: Record<string, boolean> } }).navRace.requested.c5)).toBe(true);
        await book.page.evaluate(async () => {
          await window.harness.view!.goTo(0);
          (window as unknown as { navRace: { release: Record<string, () => void> } }).navRace.release.c5!();
          await (window as unknown as { __nav5: Promise<void> }).__nav5;
        });
        await book.page.waitForTimeout(250);
        expect(await inFrame(book, doc => doc.scrollingElement!.scrollTop)).toBeLessThan(120);
        expect(await book.page.evaluate(() => window.harness.view!.place()!.pos)).toBeLessThan(0.2);
      } finally {
        await book.page.evaluate(() => {
          const r = (window as unknown as { navRace?: { release: Record<string, () => void> } }).navRace;
          r?.release.c4?.();
          r?.release.c5?.();
        }).catch(() => {});
      }
      clean(book);
    });

    it("extracts and resizes raster and SVG covers via openEpubFile, and resolves pointAt", async () => {
      const page = await openPage(engine);
      // Real EPUB with viewBox-only SVG cover
      const svgResult = await page.page.evaluate(async file => {
        const bf = await window.harness.openFile("epub", await window.harness.read(file));
        const info = await bf.info();
        const cover = await bf.cover(180);
        const point = await bf.pointAt(0.4);
        let dims: { w: number; h: number } | null = null;
        if (cover) {
          const url = URL.createObjectURL(cover);
          const img = new Image();
          await new Promise<void>((res, rej) => { img.onload = () => res(); img.onerror = rej; img.src = url; });
          dims = { w: img.naturalWidth, h: img.naturalHeight };
          URL.revokeObjectURL(url);
        }
        bf.destroy();
        return { info, type: cover?.type ?? null, dims, point };
      }, REAL_EPUB.file);
      expect(svgResult.info.title.replaceAll("\u00a0", " ")).toBe("The Strange Case of Dr. Jekyll and Mr. Hyde");
      expect(svgResult.type).toMatch(/^image\/(png|jpeg)$/);
      expect(svgResult.dims).not.toBeNull();
      expect(svgResult.dims!.w).toBeGreaterThan(0);
      expect(svgResult.dims!.w).toBeLessThanOrEqual(180);
      expect(svgResult.dims!.h).toBeGreaterThan(0);
      expect(svgResult.point).toMatch(/^epubcfi\(/);

      // Large PNG cover gets scaled down to <= maxWidth
      const wideCoverData = await (async () => {
        const { strFromU8, strToU8, unzipSync, zipSync } = await import("fflate");
        const base = makeEpub({
          chapters: [`<p>Hello</p>`],
          files: { "cover.png": png(600, 900, [50, 120, 200]) },
          metadata: `<meta name="cover" content="cover-img"/>`,
        });
        const files = unzipSync(base);
        files["book.opf"] = strToU8(strFromU8(files["book.opf"]!).replace(
          "</manifest>",
          `<item id="cover-img" href="cover.png" media-type="image/png" properties="cover-image"/></manifest>`,
        ));
        return Buffer.from(zipSync(files)).toString("base64");
      })();
      const pngResult = await page.page.evaluate(async data => {
        const bytes = Uint8Array.from(atob(data), c => c.charCodeAt(0)).buffer;
        const bf = await window.harness.openFile("epub", bytes);
        const cover = await bf.cover(150);
        let dims: { w: number; h: number } | null = null;
        if (cover) {
          const url = URL.createObjectURL(cover);
          const img = new Image();
          await new Promise<void>((res, rej) => { img.onload = () => res(); img.onerror = rej; img.src = url; });
          dims = { w: img.naturalWidth, h: img.naturalHeight };
          URL.revokeObjectURL(url);
        }
        bf.destroy();
        return { type: cover?.type ?? null, dims };
      }, wideCoverData);
      expect(pngResult.type).toBe("image/png");
      expect(pngResult.dims).toEqual({ w: 150, h: 225 });

      // SVG cover with explicit width/height and NO viewBox must scale coordinates rather than crop.
      const svgNoViewBoxData = await (async () => {
        const { strFromU8, strToU8, unzipSync, zipSync } = await import("fflate");
        const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="600" height="900"><rect x="0" y="0" width="600" height="900" fill="#ffffff"/><rect x="300" y="450" width="300" height="450" fill="#0000ff"/></svg>`;
        const base = makeEpub({
          chapters: [`<p>Hello</p>`],
          files: { "cover.svg": strToU8(svg) },
          metadata: `<meta name="cover" content="cover-svg"/>`,
        });
        const files = unzipSync(base);
        files["book.opf"] = strToU8(strFromU8(files["book.opf"]!).replace(
          "</manifest>",
          `<item id="cover-svg" href="cover.svg" media-type="image/svg+xml" properties="cover-image"/></manifest>`,
        ));
        return Buffer.from(zipSync(files)).toString("base64");
      })();
      const svgScaleResult = await page.page.evaluate(async data => {
        const bytes = Uint8Array.from(atob(data), c => c.charCodeAt(0)).buffer;
        const bf = await window.harness.openFile("epub", bytes);
        const cover = await bf.cover(150);
        let dims: { w: number; h: number } | null = null;
        let topLeft: number[] | null = null;
        let bottomRight: number[] | null = null;
        if (cover) {
          const url = URL.createObjectURL(cover);
          const img = new Image();
          await new Promise<void>((res, rej) => { img.onload = () => res(); img.onerror = rej; img.src = url; });
          dims = { w: img.naturalWidth, h: img.naturalHeight };
          const canvas = document.createElement("canvas");
          canvas.width = img.naturalWidth;
          canvas.height = img.naturalHeight;
          const ctx = canvas.getContext("2d")!;
          ctx.drawImage(img, 0, 0);
          topLeft = [...ctx.getImageData(37, 56, 1, 1).data];
          bottomRight = [...ctx.getImageData(112, 168, 1, 1).data];
          URL.revokeObjectURL(url);
        }
        bf.destroy();
        return { type: cover?.type ?? null, dims, topLeft, bottomRight };
      }, svgNoViewBoxData);
      expect(svgScaleResult.type).toBe("image/png");
      expect(svgScaleResult.dims).toEqual({ w: 150, h: 225 });
      expect(svgScaleResult.topLeft![0]).toBeGreaterThan(240);
      expect(svgScaleResult.topLeft![1]).toBeGreaterThan(240);
      expect(svgScaleResult.topLeft![2]).toBeGreaterThan(240);
      expect(svgScaleResult.bottomRight![0]).toBeLessThan(20);
      expect(svgScaleResult.bottomRight![1]).toBeLessThan(20);
      expect(svgScaleResult.bottomRight![2]).toBeGreaterThan(235);
      clean(page);
    });
  });
});

it.each(ENGINES)("%s: places highlights without a view as the view does", async engine => {
  const book = await openBook(engine, EPUB.file);
  const { highlight } = await book.highlight(UNIQUE);
  const highlights = [highlight, { ...highlight, id: "imported", at: null, pos: null }, { ...highlight, id: "lost", at: null, quote: "Not in the book." }];
  const inView = await book.show(highlights);
  const inFile = await book.page.evaluate(async ([file, highlights]) => {
    const book = await window.harness.openFile("epub", await window.harness.read(file));
    const placements = await book.place(highlights);
    book.destroy();
    return placements;
  }, [EPUB.file, highlights] as const);
  expect(inFile.map(({ state }) => state)).toEqual(["exact", "moved", "unplaced"]);
  expect(inFile).toEqual(inView);
  clean(book);
});
