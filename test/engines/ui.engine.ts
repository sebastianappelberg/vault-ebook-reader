// src/ui with real layout, in both engines.
import { describe, expect, it } from "vitest";
import { ENGINES, openPage } from "./harness.ts";

const SAMPLE = `<style>#text { position: relative; width: 300px; padding: 20px; font: 16px/1.5 serif } p { margin: 0 0 1em; padding: 4px; border: 1px solid }</style>
<div id="text">
<p id="plain">A paragraph that is long enough to run over several lines in a narrow column, as text does.</p>
<p id="nested">With <b>bold <i>and <a href="#">nested <code>code</code></a></i></b> text and a <span style="font-size: 1.6em">larger</span> word in between.</p>
<p id="sup">The area is 40 m<sup>2</sup> and water is H<sub>2</sub>O, says the note<sup>12</sup> at the end of this longer sentence.</p>
<p id="tight" style="line-height: 0.9">Lines that are set so tightly that their boxes overlap each other a little, over and over again.</p>
<p id="rtl" dir="rtl">وصلت السفينة Aurora في عام 1912 إلى الميناء، ثم غادرت المدينة في صباح اليوم التالي.</p>
<p id="last">The end.</p>
</div>`;

describe.each(ENGINES)("%s", engine => {
  it("has the plugin's styles in the harness page", async () => {
    const { page, errors } = await openPage(engine);
    // From src/shell/shell.css.
    const height = await page.evaluate(() => {
      document.querySelector("#bar")!.innerHTML = '<div class="ver-toolbar"><button class="ver-scale">A</button></div>';
      return getComputedStyle(document.querySelector(".ver-scale")!).height;
    });
    expect(height).toBe("44px");
    expect(errors).toEqual([]);
  });

  /** Line rectangles for the text of an element, next to the measures of the text itself. */
  async function measure(selector: string) {
    const { page } = await openPage(engine);
    return page.evaluate(([html, selector]) => {
      document.querySelector("#book")!.innerHTML = html;
      const range = document.createRange();
      range.selectNodeContents(document.querySelector(selector)!);
      const lines = window.harness.ui.lineRects(range);
      // Every character must be covered.
      const missed: string[] = [];
      const walker = document.createTreeWalker(range.commonAncestorContainer, NodeFilter.SHOW_TEXT);
      while (walker.nextNode()) {
        const node = walker.currentNode as Text;
        for (let i = 0; i < node.length; i++) {
          range.setStart(node, i);
          range.setEnd(node, i + 1);
          const { left, right, top, bottom, width } = range.getBoundingClientRect();
          const x = (left + right) / 2, y = (top + bottom) / 2;
          if (width && node.data[i]!.trim() && !lines.some(l => l.left <= x && x <= l.right && l.top <= y && y <= l.bottom)) missed.push(node.data[i]!);
        }
      }
      let overlaps = 0;
      lines.forEach((a, i) => lines.slice(i + 1).forEach(b => {
        if (Math.min(a.right, b.right) - Math.max(a.left, b.left) > 0.01 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 0.01) overlaps++;
      }));
      const box = document.querySelector(selector)!.getBoundingClientRect();
      return { lines, missed, overlaps, height: box.height };
    }, [SAMPLE, selector] as const);
  }

  it.each(["#plain", "#nested", "#sup", "#tight", "#rtl"])("covers %s with one rectangle per line", async selector => {
    const { lines, missed, overlaps, height } = await measure(selector);
    expect(missed).toEqual([]);
    expect(overlaps).toBe(0);
    // Lines are 24 pixels apart, or 14.4 where they are tight; the padding and border take 10.
    const distance = selector === "#tight" ? 14.4 : 24;
    expect(lines.length).toBeGreaterThan(1);
    expect(Math.abs(lines.length - (height - 10) / distance)).toBeLessThan(1);
  });

  it("covers several paragraphs without the space around them", async () => {
    const { lines, missed, overlaps } = await measure("#text");
    expect(missed).toEqual([]);
    expect(overlaps).toBe(0);
    for (const { top, bottom } of lines) expect(bottom - top).toBeLessThan(45);
  });

  it.each(["ltr", "rtl"])("ends a line at its words, not at the spaces before and after them, in %s", async dir => {
    const { page } = await openPage(engine);
    const { lines, left, right } = await page.evaluate(dir => {
      document.querySelector("#book")!.innerHTML = `<p id="ends" dir="${dir}" style="font: 20px serif; white-space: pre"><s>  </s><b>one</b><s> </s><b>two</b><s>  </s></p>`;
      const range = document.createRange();
      range.selectNodeContents(document.querySelector("#ends")!);
      const words = [...document.querySelectorAll("#ends b")].map(word => word.getBoundingClientRect());
      return { lines: window.harness.ui.lineRects(range), left: Math.min(...words.map(({ left }) => left)), right: Math.max(...words.map(({ right }) => right)) };
    }, dir);
    expect(lines).toHaveLength(1);
    expect(lines[0]!.left).toBeCloseTo(left, 1);
    expect(lines[0]!.right).toBeCloseTo(right, 1);
  });

  it.each(["normal", "pre-wrap"])("leaves no hole where a piece is only a space, and marks no blank line, with white-space: %s", async space => {
    const { page } = await openPage(engine);
    const { lines, left, right } = await page.evaluate(space => {
      document.querySelector("#book")!.innerHTML = `<div id="spaces" style="font: 20px serif; width: 400px; text-align: justify; text-align-last: justify; white-space: ${space}"><p><b>one</b> <i>two</i>&nbsp;<u>three</u><s> </s><b>four</b></p>   \n   <p>five</p></div>`;
      const range = document.createRange();
      range.selectNodeContents(document.querySelector("#spaces")!);
      const lines = window.harness.ui.lineRects(range);
      const words = document.querySelectorAll("#spaces b");
      return { lines, left: words[0]!.getBoundingClientRect().left, right: words[1]!.getBoundingClientRect().right };
    }, space);
    expect(lines).toHaveLength(2);
    expect(lines[0]!.left).toBeCloseTo(left, 0);
    expect(lines[0]!.right).toBeCloseTo(right, 0);
  });

  it("covers only the selected part", async () => {
    const { page } = await openPage(engine);
    const [line, word, count] = await page.evaluate(html => {
      document.querySelector("#book")!.innerHTML = html;
      const node = document.querySelector("#last")!.firstChild!;
      const range = document.createRange();
      range.setStart(node, 4);
      range.setEnd(node, 7);
      const lines = window.harness.ui.lineRects(range);
      const { left, right } = range.getBoundingClientRect();
      return [lines[0]!, { left, right }, lines.length] as const;
    }, SAMPLE);
    expect(count).toBe(1);
    expect(line).toMatchObject(word);
  });

  it.each([1, 1.5])("draws exactly where it was told, without taking clicks, at zoom %s", async zoom => {
    const { page } = await openPage(engine);
    const { drawn, told, hit } = await page.evaluate(([html, zoom]) => {
      const book = document.querySelector("#book")!;
      book.innerHTML = html;
      const text = document.querySelector<HTMLElement>("#text")!;
      text.style.transform = `scale(${zoom})`;
      text.style.transformOrigin = "0 0";
      const layer = window.harness.ui.createHighlightLayer(text);
      const range = document.createRange();
      range.selectNodeContents(document.querySelector("#plain")!);
      const told = window.harness.ui.lineRects(range);
      layer.draw("a", "yellow", told);
      const drawn = window.testing.highlights()["a"]!;
      const { left, top, bottom } = drawn[0]!;
      return { drawn, told, hit: document.elementFromPoint(left + 20, (top + bottom) / 2)?.id };
    }, [SAMPLE, zoom] as const);
    expect(drawn).toHaveLength(told.length);
    drawn.forEach((box, i) => {
      for (const side of ["left", "top", "right", "bottom"] as const) expect(Math.abs(box[side] - told[i]![side])).toBeLessThan(0.5);
    });
    expect(hit).toBe("plain");
  });

  it("doesn't get darker where highlights overlap", async () => {
    const { page } = await openPage(engine);
    await page.evaluate(() => {
      const book = document.querySelector<HTMLElement>("#book")!;
      const layer = window.harness.ui.createHighlightLayer(book);
      layer.draw("a", "yellow", [{ left: 0, top: 0, right: 100, bottom: 50 }]);
      layer.draw("b", "yellow", [{ left: 50, top: 0, right: 150, bottom: 50 }]);
    });
    const pixel = async (x: number) => (await page.screenshot({ clip: { x, y: 25, width: 1, height: 1 } })).toString("base64");
    expect(await pixel(75)).toBe(await pixel(25));
    expect(await pixel(75)).not.toBe(await pixel(400));
  });
});
