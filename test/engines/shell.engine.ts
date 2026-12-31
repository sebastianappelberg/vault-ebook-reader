// The full reader around a made-up book, with real layout in Chromium and WebKit.
import { describe, expect, it } from "vitest";
import { ENGINES, openPage } from "./harness.ts";

describe.each(ENGINES)("%s", engine => {
  it("keeps the book full-bleed without resizing when bars toggle, and sets room", async () => {
    const book = await openPage(engine);
    await book.load("shell.page.ts");
    await book.page.waitForFunction(() => window.shell?.reader.book);

    const metrics = () => book.page.evaluate(() => {
      const container = document.querySelector<HTMLElement>(".ver-book")!;
      const rect = container.getBoundingClientRect();
      return {
        width: rect.width,
        height: rect.height,
        roomTop: parseFloat(container.style.getPropertyValue("--ver-room-top")),
        roomBottom: parseFloat(container.style.getPropertyValue("--ver-room-bottom")),
      };
    });

    const before = await metrics();
    expect(before.width).toBe(800);
    expect(before.height).toBe(900);
    expect(before.roomTop).toBeGreaterThanOrEqual(44);
    expect(before.roomBottom).toBeGreaterThanOrEqual(44);

    await book.page.evaluate(() => window.shell.view.tap(null));
    await expect.poll(() => book.page.evaluate(() => window.shell.fullScreenLog.at(-1))).toBe(true);
    const after = await metrics();
    expect(after).toEqual(before);

    await book.page.keyboard.press("Escape");
    await expect.poll(() => book.page.evaluate(() => window.shell.fullScreenLog.at(-1))).toBe(false);
    expect(book.errors).toEqual([]);
  });

  it("highlights from the selection bar, remembers colour, edits comment, recolours, adjusts, and undoes delete", async () => {
    const book = await openPage(engine);
    await book.load("shell.page.ts");
    await book.page.waitForFunction(() => window.shell?.reader.book);

    expect(await book.page.evaluate(() => window.testing.has("He counted the steps"))).toBe(true);
    await book.page.evaluate(() => window.shell.view.select("He counted the steps"));
    await book.press("Green");
    await expect.poll(() => book.page.evaluate(() => window.shell.view.highlights.map(({ quote, color }) => [quote, color])))
      .toEqual([["He counted the steps", "green"]]);
    expect(await book.page.evaluate(() => document.querySelector(".ver-action-bar.is-selection .ver-highlight")?.getAttribute("aria-label")))
      .toBe("Green");

    const id = await book.page.evaluate(() => window.shell.reader.highlights[0]!.id);
    await book.page.evaluate(id => window.shell.view.tap(id), id);
    await book.press("Comment");
    const sheet = await book.sheet();
    expect(sheet.title).toBe("Comment");
    await book.page.keyboard.type("Saved on close");
    await book.press("Close");
    await book.noSheet();
    await expect.poll(() => book.page.evaluate(() => window.shell.reader.highlights[0]?.comment)).toBe("Saved on close");

    await book.press("Blue");
    await expect.poll(() => book.page.evaluate(() => window.shell.reader.highlights[0]?.color)).toBe("blue");

    await book.press("Adjust");
    await book.page.evaluate(() => window.shell.view.drop("The numbers never agreed."));
    await book.press("Done");
    await expect.poll(() => book.page.evaluate(() => window.shell.reader.highlights[0]?.quote)).toBe("The numbers never agreed.");

    await book.page.evaluate(id => window.shell.view.tap(id), id);
    await book.press("Delete");
    await expect.poll(() => book.page.evaluate(() => window.shell.reader.highlights.length)).toBe(0);
    await book.press("Undo");
    await expect.poll(() => book.page.evaluate(() => window.shell.reader.highlights.length)).toBe(1);
    expect(book.errors).toEqual([]);
  });

  it("opens Panel as side sheet on desktop with Contents, Highlights and streaming Search", async () => {
    const book = await openPage(engine);
    await book.load("shell.page.ts");
    await book.page.waitForFunction(() => window.shell?.reader.book);

    await book.press("Contents");
    const side = await book.sheet();
    expect(side.narrow).toBe(false);
    expect(side.right).toBe(800);
    expect(side.top).toBe(0);
    expect(side.bottom).toBe(900);

    await book.press("Departure");
    await book.noSheet();
    await expect.poll(() => book.page.evaluate(() => window.shell.view.place()?.chapter)).toBe("Departure");
    await book.press("Jump back");
    await expect.poll(() => book.page.evaluate(() => window.shell.view.place()?.chapter)).toBe("Arrival");

    await book.press("Search");
    await book.sheet();
    await book.page.keyboard.type("tide came in");
    await expect.poll(() => book.page.evaluate(() => document.querySelector(".ver-search-status")?.textContent)).toBe("2 results");
    await book.press("Next match");
    await expect.poll(() => book.page.evaluate(() => window.shell.view.marked !== null)).toBe(true);
    await book.press("Close");
    await book.noSheet();
    expect(await book.page.evaluate(() => window.shell.view.marked)).toBeNull();
    expect(book.errors).toEqual([]);
  });

  it("opens Panel as narrow bottom sheet on phone and hands search off to the bottom search bar", async () => {
    const book = await openPage(engine, { viewport: { width: 390, height: 844 }, hasTouch: true });
    await book.load("shell.page.ts");
    await book.page.waitForFunction(() => window.shell?.reader.book);

    await book.press("Search");
    const narrow = await book.sheet();
    expect(narrow.narrow).toBe(true);
    expect(narrow.left).toBe(0);
    expect(narrow.right).toBe(390);
    expect(narrow.bottom).toBe(844);

    await book.page.keyboard.type("tide came in");
    await expect.poll(() => book.page.evaluate(() => document.querySelector(".ver-search-status")?.textContent)).toBe("2 results");
    await book.press("Next match");
    await book.noSheet();
    await expect.poll(() => book.page.evaluate(() => document.querySelector(".ver-mode-bar.is-search")?.textContent)).toContain("1 / 2");
    await book.press("Next match");
    await expect.poll(() => book.page.evaluate(() => document.querySelector(".ver-mode-bar.is-search")?.textContent)).toContain("2 / 2");
    await book.press("Close search");
    expect(await book.page.evaluate(() => window.shell.view.marked)).toBeNull();
    expect(book.errors).toEqual([]);
  });

  it("opens Appearance sheet (clear: true) with ≥ 44px controls, live theme & brightness", async () => {
    const book = await openPage(engine, { viewport: { width: 390, height: 844 }, hasTouch: true });
    await book.load("shell.page.ts");
    await book.page.waitForFunction(() => window.shell?.reader.book);

    await book.press("Appearance");
    await book.sheet();
    expect(await book.page.evaluate(() => document.querySelector(".ver-sheet-layer")?.classList.contains("is-clear"))).toBe(true);
    const small = await book.page.evaluate(() => [...document.querySelectorAll(".ver-sheet :is(button, input)")]
      .filter(el => { const { width, height } = el.getBoundingClientRect(); return width < 44 || height < 44; })
      .map(el => el.outerHTML));
    expect(small).toEqual([]);

    await book.press("Console");
    expect(await book.page.evaluate(() => document.querySelector<HTMLElement>(".view-content")?.dataset["theme"])).toBe("console");
    expect(await book.page.evaluate(() => window.shell.view.appearance?.theme)).toBe("console");
    expect(await book.page.evaluate(() => getComputedStyle(document.querySelector(".ver-dimmer")!).pointerEvents)).toBe("none");
    await book.press("Close");
    await book.noSheet();
    expect(book.errors).toEqual([]);
  });
});
