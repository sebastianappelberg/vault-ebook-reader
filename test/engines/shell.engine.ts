// The full reader around a made-up book, with real layout in Chromium and WebKit.
import { describe, expect, it } from "vitest";
import { damage, makeEpub } from "../epub-books.ts";
import { makePdf, text } from "../pdf-files.ts";
import { type Engine, ENGINES, openPage } from "./harness.ts";

/** A made book in the full reader with its real view. */
async function openReal(engine: Engine, kind: "epub" | "pdf", data: Uint8Array, pages: { unreadable?: number; late?: number } = {}) {
  const book = await openPage(engine);
  await book.load("shell.page.ts");
  await book.page.waitForFunction(() => window.shell?.reader.book);
  await book.page.evaluate(async ([kind, data, pages]) => {
    (window as any).real = await window.shell.openReal(kind, data, pages);
  }, [kind, Buffer.from(data).toString("base64"), pages] as const);
  return {
    book, page: book.page,
    change: (patch: object) => book.page.evaluate(patch => {
      const { settings, sha256 } = (window as any).real;
      if ("zoom" in patch) settings.changeBook(sha256, patch);
      else settings.change(patch);
    }, patch),
    /** As after 20 seconds, without scrolling. */
    read: () => book.page.evaluate(() => { (window as any).real.hasRead = true; (window as any).real.lookForEnd(); }),
    offer: () => book.page.evaluate(() => document.querySelector(".ver-banners")?.textContent ?? ""),
  };
}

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
    expect(await book.page.evaluate(() => window.shell.fullScreenLog)).toEqual([]);
    await book.page.evaluate(() => window.shell.view.tap(null));
    await book.press("Full screen");
    expect(await book.page.evaluate(() => window.shell.fullScreenLog)).toEqual([true]);
    const exit = book.page.getByRole("button", { name: "Exit full screen" });
    await expect.poll(() => exit.isVisible()).toBe(false);
    await book.page.evaluate(() => window.shell.view.tap(null));
    await expect.poll(() => exit.isVisible()).toBe(true);
    await book.press("Exit full screen");
    await book.press("Full screen");
    const after = await metrics();
    expect(after).toEqual(before);

    await book.page.keyboard.press("Escape");
    await expect.poll(() => book.page.evaluate(() => window.shell.fullScreenLog.at(-1))).toBe(false);
    expect(book.errors).toEqual([]);
  });

  it.each(["epub", "pdf"] as const)("moves the outline between adjacent green highlights in %s", async kind => {
    const line = "One passage another passage plain words";
    const { book, page, change } = await openReal(engine, kind, kind === "epub"
      ? makeEpub({ chapters: [`<p>${line}</p>`] })
      : makePdf([{ content: text(line, 180, 650) }, { content: text("Next page", 72, 650) }]));
    const click = async (quote: string) => {
      const { start } = await book.locate(quote);
      await page.mouse.click(start.x + 5, start.y);
    };
    const outline = () => page.evaluate(() => {
      const doc = document.querySelector("iframe")?.contentDocument ?? document;
      const edge = doc.querySelector<HTMLElement>(".ver-highlight-outline > div");
      const id = edge?.parentElement?.dataset.activeHighlight;
      const fill = doc.querySelector<HTMLElement>(`[data-highlight="${id}"]`);
      if (!edge || !fill) return null;
      const a = edge.getBoundingClientRect(), b = fill.getBoundingClientRect();
      return { id, width: a.width, aligned: a.width > 0 && a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height,
        shadow: getComputedStyle(edge).boxShadow, color: fill.style.backgroundColor };
    });

    await book.select("One passage");
    await click("plain words");
    expect(await page.locator(".ver-top-bar.is-hidden").count()).toBe(0);
    for (const [i, quote] of ["One passage", "another passage"].entries()) {
      await book.select(quote);
      await expect.poll(() => page.evaluate(() => (window as any).real.capture?.quote)).toBe(quote);
      await book.press("Green");
      await expect.poll(async () => Object.keys(await book.highlights()).length).toBe(i + 1);
    }
    await click("One passage");
    await expect.poll(outline).toMatchObject({ aligned: true, shadow: expect.stringContaining("255, 255, 255") });
    const first = (await outline())!;
    await click("another passage");
    await expect.poll(outline).toMatchObject({ id: expect.not.stringMatching(first.id!), aligned: true, color: first.color });
    const second = (await outline())!;
    await page.evaluate(() => {
      const reader = (window as any).real;
      reader.view.mark(reader.highlights[1].at);
    });
    await change(kind === "pdf" ? { zoom: 1.4 } : { fontSize: 1.4 });
    await expect.poll(async () => (await outline())?.width ?? 0).toBeGreaterThan(second.width * 1.2);
    if (kind === "pdf") {
      const scroll = page.locator(".ver-pdf");
      const before = await scroll.evaluate(el => el.scrollTop);
      await scroll.evaluate(el => el.scrollBy(0, 40));
      await expect.poll(() => scroll.evaluate(el => el.scrollTop)).toBeGreaterThan(before);
    }
    expect(await outline()).toMatchObject({ id: second.id, aligned: true });
    await click("plain words");
    expect(await outline()).toBeNull();
    expect(await page.evaluate(() => (document.querySelector("iframe")?.contentDocument ?? document)
      .querySelectorAll(".ver-mark, .ver-pdf-mark").length)).toBeGreaterThan(0);
    expect(await page.locator(".ver-top-bar.is-hidden").count()).toBe(0);
    await click("One passage");
    await book.press("Delete");
    await expect.poll(outline).toBeNull();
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

  it.each(["epub", "pdf"] as const)("offers Have Read in step with the layout, without scrolling: %s", async kind => {
    const line = "The keeper counted the steps again and wrote the number down. ";
    const { book, page, change, read, offer } = await openReal(engine, kind, kind === "epub"
      ? makeEpub({ chapters: Array.from({ length: 2 }, () => `<p>${line.repeat(8)}</p>`) })
      : makePdf([{ content: text("The first line.", 72, 700) + text("The last line.", 72, 200) }]));
    await expect.poll(() => page.evaluate(() => (window as any).real.shelf)).toBe("reading-now");
    const [small, large] = kind === "epub" ? [{ fontSize: 1 }, { fontSize: 2 }] : [{ zoom: 0.5 }, { zoom: 2 }];
    await change(small);
    await page.waitForTimeout(600);
    await read();
    await expect.poll(offer).toContain("Finished reading?");
    await change(large);
    await expect.poll(offer).toBe("");
    await change(small);
    await expect.poll(offer).toContain("Finished reading?");
    await page.setViewportSize({ width: 800, height: 260 });
    await expect.poll(offer).toBe("");
    await page.setViewportSize({ width: 800, height: 900 });
    await expect.poll(offer).toContain("Finished reading?");
    expect(book.errors).toEqual([]);
  });

  it("offers Have Read once the last page is there, however late it loads", async () => {
    const { book, page, change, read, offer } = await openReal(engine, "pdf",
      makePdf([{ content: text("The first page.", 72, 700) }, { content: text("The last words.", 72, 700) }]), { late: 2 });
    await change({ zoom: 0.3 });
    await page.evaluate(() => document.querySelector(".ver-pdf")!.scrollBy(0, 40));
    await page.waitForTimeout(600);
    await read();
    await page.waitForTimeout(1000); // all has settled, with the first page at the top and nothing where the last will be
    expect(await page.evaluate(() => [...document.querySelectorAll<HTMLElement>("[data-page]")].map(e => e.dataset.page))).toEqual(["1"]);
    expect(await offer()).toBe("");
    await page.evaluate(() => (window as any).release());
    await expect.poll(offer).toContain("Finished reading?");
    expect(book.errors).toEqual([]);
  });

  it.each(["epub", "pdf"] as const)("doesn't take the message of an unreadable last part for the end: %s", async kind => {
    const { page, change, read, offer } = await openReal(engine, kind, kind === "epub"
      ? damage(makeEpub({ chapters: ["<p>The only words.</p>", "<p>Never seen.</p>"] }), "text/c2.xhtml")
      : makePdf([{ content: text("The only words.", 72, 700) }, { content: text("Never seen.", 72, 700) }]), kind === "pdf" ? { unreadable: 2 } : {});
    if (kind === "pdf") await change({ zoom: 0.3 });
    const message = () => page.evaluate(() => (document.querySelector("iframe")?.contentDocument ?? document)
      .querySelector(".ver-failed, .ver-pdf-failed")?.getBoundingClientRect().top ?? Infinity);
    await expect.poll(message).toBeLessThan(700);
    // The part that can be read may come after the message, and the reader rightly looks again then.
    await expect.poll(() => page.evaluate(() => (document.querySelector("iframe")?.contentDocument ?? document)
      .querySelector(".ver-chapter, .ver-pdf-text")?.textContent)).toContain("The only words.");
    await read();
    await page.waitForTimeout(1000);
    expect(await offer()).toBe("");
    // Nor does it look again and again while nothing changes.
    expect(await page.evaluate(async () => {
      const { view } = (window as any).real;
      const { place } = view;
      let asked = 0;
      view.place = () => { asked++; return place.call(view); };
      await new Promise(resolve => setTimeout(resolve, 1500));
      delete view.place;
      return asked;
    })).toBe(0);
    // Nor at the very end.
    await page.evaluate(() => (window as any).real.view.goTo(1));
    await page.waitForTimeout(1000);
    expect(await page.evaluate(() => (window as any).real.view.place().pos)).toBe(1);
    expect(await offer()).toBe("");
  });

  it("leaves the text in sight beside Appearance on a phone on its side, with every control in reach", async () => {
    const book = await openPage(engine, { viewport: { width: 844, height: 390 }, hasTouch: true });
    await book.load("shell.page.ts");
    await book.page.waitForFunction(() => window.shell?.reader.book);
    await book.press("Appearance");
    const sheet = await book.sheet();
    expect(sheet.left).toBeGreaterThan(844 * 0.45);
    expect(sheet.top).toBeGreaterThanOrEqual(0);
    expect(sheet.bottom).toBeLessThanOrEqual(390);
    await book.page.evaluate(() => [...document.querySelectorAll(".ver-sheet .ver-segment")].at(-1)!.scrollIntoView({ block: "nearest" }));
    await book.press("On");
    await expect.poll(() => book.page.evaluate(() => window.shell.view.appearance?.hyphenate)).toBe(true);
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

  it.each(["pdf", "epub"] as const)("keeps action bar height constant around Comment without stacking or clipping in %s", async kind => {
    const first = "First unique sentence for testing.";
    const second = "Second unique sentence for selection.";
    const { book, page } = await openReal(engine, kind, kind === "epub"
      ? makeEpub({ chapters: [`<p>${first}</p><p>${second}</p>`] })
      : makePdf([{ content: text(first, 72, 650) + text(second, 72, 610) }]));

    const measureBar = () => page.evaluate(() => {
      const chrome = document.querySelector<HTMLElement>(".ver-bottom-chrome")!;
      const modes = [...chrome.querySelectorAll<HTMLElement>(".ver-action-bar, .ver-mode-bar")]
        .filter(el => getComputedStyle(el).display !== "none");
      const active = modes[0];
      const buttons = active ? [...active.querySelectorAll<HTMLButtonElement>("button")]
        .filter(btn => getComputedStyle(btn).display !== "none")
        .map(btn => {
          const r = btn.getBoundingClientRect();
          return { label: btn.getAttribute("aria-label"), w: r.width, h: r.height };
        }) : [];
      return {
        chromeHeight: Math.round(chrome.getBoundingClientRect().height * 10) / 10,
        visibleModeCount: modes.length,
        activeClass: active?.className ?? "",
        direction: active ? getComputedStyle(active).flexDirection : "",
        overflowX: active ? active.scrollWidth > active.clientWidth + 1 : false,
        tooSmall: buttons.filter(b => b.w < 43.5 || b.h < 43.5),
      };
    });

    // Create an initial highlight.
    await book.select(first);
    await expect.poll(() => page.evaluate(() => (window as any).real.capture?.quote)).toBe(first);
    await book.press("Yellow");
    await expect.poll(async () => Object.keys(await book.highlights()).length).toBe(1);

    // Measure room while the normal bottom bar is visible (F3).
    const measureRoom = () => page.evaluate(() => {
      const bookEl = document.querySelector<HTMLElement>(".ver-book")!;
      const topBar = document.querySelector<HTMLElement>(".ver-top-bar")!;
      const bottomBar = document.querySelector<HTMLElement>(".ver-bottom-bar")!;
      return {
        topBarH: topBar.offsetHeight,
        bottomBarH: bottomBar.offsetHeight,
        room: window.harness.ui.roomOf(bookEl),
      };
    });
    await expect.poll(measureRoom).toSatisfy(r =>
      r.topBarH > 0 && r.bottomBarH > 0 && r.room.top === r.topBarH && r.room.bottom === r.bottomBarH);
    const baselineRoom = await measureRoom();

    // Tap the existing highlight and measure before/during/after Comment.
    const clickText = async (quote: string) => {
      const { start } = await book.locate(quote);
      await page.mouse.click(start.x + 5, start.y);
    };
    await clickText(first);
    await expect.poll(() => measureBar().then(m => m.activeClass)).toContain("is-highlight");
    // While highlightBar hides .ver-bottom-bar (offsetHeight === 0), cached room stays unchanged.
    const hiddenRoom = await measureRoom();
    expect(hiddenRoom.bottomBarH).toBe(0);
    expect(hiddenRoom.room).toEqual({ top: baselineRoom.topBarH, bottom: baselineRoom.bottomBarH });
    const before = await measureBar();
    expect(before.visibleModeCount).toBe(1);
    expect(before.overflowX).toBe(false);
    expect(before.tooSmall).toEqual([]);

    await book.press("Comment");
    await book.sheet();
    const during = await measureBar();
    expect(during.chromeHeight).toBe(before.chromeHeight);
    expect(during.visibleModeCount).toBe(1);

    await book.press("Close");
    await book.noSheet();
    const after = await measureBar();
    expect(after.chromeHeight).toBe(before.chromeHeight);
    expect(after.visibleModeCount).toBe(1);

    // Short + narrow viewport (420x450) must not clip horizontally.
    await page.setViewportSize({ width: 420, height: 450 });
    await expect.poll(() => measureBar().then(m => m.overflowX)).toBe(false);
    expect((await measureBar()).tooSmall).toEqual([]);

    // Landscape phone viewport (800x450) uses compact single row without clipping.
    await page.setViewportSize({ width: 800, height: 450 });
    await expect.poll(() => measureBar().then(m => m.direction)).toBe("row");
    const landscape = await measureBar();
    expect(landscape.overflowX).toBe(false);
    expect(landscape.tooSmall).toEqual([]);

    // Back to default size and dismiss highlight bar.
    await page.setViewportSize({ width: 800, height: 900 });
    await page.keyboard.press("Escape");
    await expect.poll(() => measureBar().then(m => m.visibleModeCount)).toBe(0);
    await expect.poll(measureRoom).toSatisfy(r =>
      r.bottomBarH > 0 && r.room.bottom === r.bottomBarH);

    // Regression: select second sentence -> open Comment -> wait past 600ms grace -> Close without saving.
    // For PDF, focusing the textarea clears the DOM selection; selectionBar must dismiss on close instead of stacking.
    await book.select(second);
    await expect.poll(() => page.evaluate(() => (window as any).real.capture?.quote)).toBe(second);
    await book.press("Comment");
    await book.sheet();
    await page.waitForTimeout(800);
    await book.press("Close");
    await book.noSheet();
    if (kind === "pdf") {
      await expect.poll(() => measureBar().then(m => m.visibleModeCount)).toBe(0);
    } else {
      // In EPUB, the iframe keeps its selection; the first click dismisses it (starting grace).
      await clickText(first);
    }

    // Tapping the existing highlight must show only highlightBar at single-bar height.
    await clickText(first);
    await expect.poll(() => measureBar().then(m => m.activeClass)).toContain("is-highlight");
    const afterTap = await measureBar();
    expect(afterTap.visibleModeCount).toBe(1);
    expect(afterTap.chromeHeight).toBe(before.chromeHeight);
    expect(book.errors).toEqual([]);
  });
});

describe.each(ENGINES)("%s position bar", engine => {
  it("uses uneven EPUB sizes and regroups ticks after rotation", async () => {
    const { page } = await openReal(engine, "epub", makeEpub({
      chapters: ["<p>Short</p>", "<p>" + "Long chapter. ".repeat(2000) + "</p>", "<p>End</p>"],
    }));
    const ticks = page.locator(".ver-position-ticks span");
    await page.setViewportSize({ width: 300, height: 900 });
    await expect.poll(() => ticks.count()).toBe(2);
    await page.setViewportSize({ width: 900, height: 300 });
    await expect.poll(() => ticks.count()).toBe(3);
    const positions = await ticks.evaluateAll(nodes => nodes.map(n => parseFloat((n as HTMLElement).style.left)));
    expect(positions[0]).toBe(0);
    expect(positions[1]).toBeLessThan(2);
    expect(positions[2]).toBeGreaterThan(98);
  });

  it("previews PDF outline destinations and pages under zoom, including grouped ticks", async () => {
    const { page, change } = await openReal(engine, "pdf", makePdf(
      Array.from({ length: 4 }, () => ({ size: [600, 800] as [number, number], content: text("Words", 20, 700) })), {
        namedDests: { half: { page: 2, y: 400 } },
        outline: [{ title: "Unknown" }, { title: "Middle", dest: "half", children: [{ title: "Detail", dest: "half" }] }],
      }));
    await change({ zoom: 2 });
    await page.setViewportSize({ width: 320, height: 660 });
    const tick = page.locator(".ver-position-ticks span");
    await expect.poll(() => tick.count()).toBe(1);
    expect(await tick.evaluate(e => (e as HTMLElement).style.left)).toBe("37.5%");
    const track = (await page.locator(".ver-position-track").boundingBox())!;
    await page.mouse.move(track.x, track.y + 2);
    await page.mouse.down();
    await page.mouse.move(track.x + track.width / 2, track.y + 2);
    await expect.poll(() => page.locator(".ver-bottom-info .ver-chapter").textContent()).toBe("Detail");
    expect(await page.locator(".ver-percent").textContent()).toBe("50 %");
    expect(await page.locator(".ver-page").textContent()).toBe("3 / 4");
    await page.mouse.move(track.x + track.width, track.y + 2);
    expect(await page.locator(".ver-page").textContent()).toBe("4 / 4");
    await page.mouse.up();
  });

  it("keeps a book without contents navigable", async () => {
    const { page } = await openReal(engine, "pdf", makePdf([{ content: text("Words", 20, 700) }]));
    expect(await page.locator(".ver-position-ticks span").count()).toBe(0);
    const track = (await page.locator(".ver-position-track").boundingBox())!;
    await page.mouse.click(track.x + track.width, track.y + 2);
    await expect.poll(() => page.locator(".ver-jump-back").isVisible()).toBe(true);
  });
});
