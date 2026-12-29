// The test helpers themselves, on a page that keeps only what is near loaded, as the design asks of both views.
import { expect, it } from "vitest";
import { ENGINES, openPage } from "./harness.ts";

const last = "These are the last words of part 12.";
const first = "These are the last words of part 1.";

it.each(ENGINES.flatMap(engine => (["in a frame", "around a frame", "without a frame"] as const).map(scrolls => [engine, scrolls] as const)))(
  "%s: finds text that isn't loaded, scrolling %s", async (engine, scrolls) => {
    const book = await openPage(engine);
    await book.page.evaluate(scrolls => {
      const container = document.querySelector<HTMLElement>("#book")!;
      const outer = container.appendChild(document.createElement("div"));
      outer.style.cssText = `position: absolute; inset: 0; overflow-y: ${scrolls === "in a frame" ? "hidden" : "auto"}`;
      let parent: HTMLElement = outer;
      let frame: HTMLIFrameElement | undefined;
      if (scrolls !== "without a frame") {
        frame = outer.appendChild(document.createElement("iframe"));
        frame.style.cssText = `display: block; border: 0; width: 100%; height: ${scrolls === "in a frame" ? "100%" : 12 * 1200 + "px"}`;
        parent = frame.contentDocument!.body;
        parent.style.margin = "0";
      }
      const parts = Array.from({ length: 12 }, (_, i) => {
        const part = parent.appendChild(document.createElement("div"));
        part.style.cssText = "height: 1200px; overflow: hidden";
        return { part, text: `${"Some words to fill the part. ".repeat(180)}These are the last words of part ${i + 1}.` };
      });
      const update = () => {
        for (const { part, text } of parts) {
          const top = part.getBoundingClientRect().top + (scrolls === "around a frame" ? frame!.getBoundingClientRect().top : 0);
          const near = top < innerHeight + 300 && top + 1200 > -300;
          if (!near) part.textContent = "";
          else if (!part.textContent) part.textContent = text;
        }
      };
      // Late, as reading a chapter takes time.
      const target = scrolls === "in a frame" ? frame!.contentWindow! : outer;
      target.addEventListener("scroll", () => setTimeout(update, 150));
      update();
    }, scrolls);

    const has = (quote: string) => book.page.evaluate(quote => window.testing.has(quote), quote);
    expect(await has(last)).toBe(false);
    expect(await book.select(last)).toBe(last);
    expect(await has(first)).toBe(false);
    expect(await book.select(first)).toBe(first); // it is above now
    expect(book.errors).toEqual([]);
  });

it.each(ENGINES)("%s: taps, presses long, swipes and pinches, in a frame and outside", async engine => {
  const book = await openPage(engine, { hasTouch: true });
  await book.page.evaluate(() => {
    const seen: string[] = (window as any).seen = [];
    const container = document.querySelector<HTMLElement>("#book")!;
    container.innerHTML = `<div style="height: 400px"></div><iframe style="display: block; border: 0; width: 100%; height: 400px"></iframe>`;
    const watch = (name: string, target: EventTarget) => {
      let most = 0;
      let first = 0;
      const width = (event: TouchEvent) => (event.touches[1] ? event.touches[1].clientX - event.touches[0]!.clientX : 0);
      target.addEventListener("touchstart", event => {
        first = event.timeStamp;
        most = Math.max(most, (event as TouchEvent).touches.length);
      });
      let last = 0;
      target.addEventListener("touchmove", event => { event.preventDefault(); last = width(event as TouchEvent); }, { passive: false });
      target.addEventListener("touchend", event => {
        if ((event as TouchEvent).touches.length) return;
        seen.push(`${name}: ${most} for ${event.timeStamp - first > 600 ? "long" : "short"}${last ? `, ${Math.round(last)} apart` : ""}`);
        most = last = 0;
      });
      target.addEventListener("click", () => seen.push(`${name}: click`));
    };
    watch("outside", container.firstElementChild!);
    const inner = container.querySelector("iframe")!.contentDocument!;
    inner.body.innerHTML = `<p style="height: 350px">Text</p>`;
    watch("frame", inner);
  });
  for (const y of [200, 600]) {
    await book.tap({ x: 300, y });
    await book.longPress({ x: 300, y });
    await book.swipe({ x: 300, y }, { x: 300, y: y + 100 });
    await book.pinch({ x: 300, y }, 60, 200);
  }
  // What the browser itself makes of a touch differs, and harness.ts says how.
  const each = (name: string) => [
    `${name}: 1 for short`, ...name === "frame" && engine === "webkit" ? [] : [`${name}: click`],
    `${name}: 1 for long`, ...engine === "chromium" ? [`${name}: click`] : [],
    `${name}: 1 for short`, `${name}: 2 for short, 200 apart`,
  ];
  expect(await book.page.evaluate(() => (window as any).seen)).toEqual([...each("outside"), ...each("frame")]);
});
