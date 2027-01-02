// Outside dismissal of the reader's More menu across real EPUB (iframe) and PDF views in Chromium and WebKit.
import { describe, expect, it } from "vitest";
import { makeEpub } from "../epub-books.ts";
import { makePdf, text } from "../pdf-files.ts";
import { type Engine, ENGINES, openPage } from "./harness.ts";

const LINE = "Plain words for testing outside menu dismissal.";

async function openRealBook(engine: Engine, kind: "epub" | "pdf") {
  const h = await openPage(engine, { hasTouch: true });
  await h.load("shell.page.ts");
  await h.page.waitForFunction(() => window.shell?.reader.book);
  const data = kind === "epub"
    ? makeEpub({ chapters: [`<p>${LINE}</p>`] })
    : makePdf([{ content: text(LINE, 72, 650) }]);
  await h.page.evaluate(async ([kind, base64]) => {
    await window.shell.openReal(kind, base64);
  }, [kind, Buffer.from(data).toString("base64")] as const);
  await h.locate(LINE);
  return h;
}

describe.each(ENGINES)("%s reader More menu", engine => {
  it.each(["epub", "pdf"] as const)("dismisses on first outside press without click-through in %s", async kind => {
    const h = await openRealBook(engine, kind);
    const { page } = h;
    const barsHidden = () => page.evaluate(() => document.querySelector(".ver-top-bar")!.classList.contains("is-hidden"));
    const menuOpen = () => page.evaluate(() => !!document.querySelector(".menu"));
    const openMore = async () => {
      await h.press("More");
      await expect.poll(menuOpen).toBe(true);
    };

    // 1. Plain book text: first click dismisses menu only, second hides bars.
    const { start } = await h.locate(LINE);
    const bookPt = { x: start.x + 12, y: start.y };
    await openMore();
    await page.mouse.click(bookPt.x, bookPt.y);
    await expect.poll(menuOpen).toBe(false);
    expect(await barsHidden()).toBe(false);
    await page.mouse.click(bookPt.x, bookPt.y);
    await expect.poll(barsHidden).toBe(true);
    await page.mouse.click(bookPt.x, bookPt.y);
    await expect.poll(barsHidden).toBe(false);

    // 2. Toolbar Appearance button: first click dismisses only, second opens sheet.
    const appBox = (await page.locator('[aria-label="Appearance"]').boundingBox())!;
    const appPt = { x: appBox.x + appBox.width / 2, y: appBox.y + appBox.height / 2 };
    await openMore();
    await page.mouse.click(appPt.x, appPt.y);
    await expect.poll(menuOpen).toBe(false);
    expect(await page.locator(".ver-sheet").count()).toBe(0);
    await page.mouse.click(appPt.x, appPt.y);
    await h.sheet();
    await h.press("Close");
    await h.noSheet();

    // 3. More button itself: first click dismisses only without reopening, second reopens.
    const moreBox = (await page.locator('[aria-label="More"]').boundingBox())!;
    const morePt = { x: moreBox.x + moreBox.width / 2, y: moreBox.y + moreBox.height / 2 };
    await openMore();
    await page.mouse.click(morePt.x, morePt.y);
    await expect.poll(menuOpen).toBe(false);
    await page.waitForTimeout(100);
    expect(await menuOpen()).toBe(false);
    await page.mouse.click(morePt.x, morePt.y);
    await expect.poll(menuOpen).toBe(true);

    // 4. Escape closes the menu, and the next press works immediately.
    await page.keyboard.press("Escape");
    await expect.poll(menuOpen).toBe(false);
    await openMore();

    // 5. Item click works.
    await h.press("Favorite");
    await expect.poll(menuOpen).toBe(false);
    expect(await page.evaluate(() => document.querySelector(".ver-top-bar")!.classList.contains("is-hidden"))).toBe(false);

    // 6. Touch tap outside on book text dismisses menu only, second hides bars (Chromium supports real touch gestures).
    if (engine === "chromium") {
      await openMore();
      await h.tap(bookPt);
      await expect.poll(menuOpen).toBe(false);
      expect(await barsHidden()).toBe(false);
      await h.tap(bookPt);
      await expect.poll(barsHidden).toBe(true);
    }

    expect(h.errors).toEqual([]);
  });

  it("guards a real EPUB iframe created after a DOM menu opens", async () => {
    const h = await openPage(engine, { hasTouch: true });
    const { page } = h;
    const data = makeEpub({ chapters: [`<p>${LINE}</p>`] });

    // Open a guarded DOM menu before any EPUB iframe exists.
    await page.evaluate(() => {
      const state = { hideCount: 0, bookClicks: 0, el: null as HTMLElement | null, onHide: null as (() => void) | null };
      (window as any).__menuTest = state;
      const menu = {
        hide() {
          state.hideCount++;
          state.el?.remove();
          state.el = null;
          state.onHide?.();
          state.onHide = null;
        },
        onHide(cb: () => void) {
          state.onHide = cb;
        },
      };
      window.harness.ui.showGuardedMenu(document, menu, () => {
        const el = document.createElement("div");
        el.className = "menu";
        el.style.cssText = "position:fixed;top:0;right:0;width:120px;height:60px;z-index:9999;background:white;";
        document.body.append(el);
        state.el = el;
      });
    });

    // Now create and open the real EPUB view (appends <iframe class="ver-epub"> and loads srcdoc).
    await page.evaluate(async base64 => {
      const bytes = Uint8Array.from(atob(base64), c => c.charCodeAt(0));
      const view = window.harness.create("epub");
      await view.open(bytes.buffer, window.harness.appearance);
      const frameDoc = document.querySelector<HTMLIFrameElement>("iframe.ver-epub")!.contentDocument!;
      frameDoc.addEventListener("click", () => { (window as any).__menuTest.bookClicks++; });
    }, Buffer.from(data).toString("base64"));

    const { start } = await h.locate(LINE);
    const bookPt = { x: start.x + 12, y: start.y };

    // First click dismisses the menu only with zero clicks reaching the loaded EPUB iframe.
    await page.mouse.click(bookPt.x, bookPt.y);
    await expect.poll(() => page.evaluate(() => !document.querySelector(".menu"))).toBe(true);
    expect(await page.evaluate(() => (window as any).__menuTest)).toMatchObject({ hideCount: 1, bookClicks: 0 });

    // Second click reaches the loaded EPUB iframe.
    await page.mouse.click(bookPt.x, bookPt.y);
    await expect.poll(() => page.evaluate(() => (window as any).__menuTest.bookClicks)).toBe(1);

    expect(h.errors).toEqual([]);
  });
});
