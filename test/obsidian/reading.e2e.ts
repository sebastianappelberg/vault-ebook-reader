// Reading and annotating as the owner does it: whole journeys through all parts of the plugin, on a computer, a phone and
// a tablet. Check controls in light and dark for anything covered, cut off, out of reach or hard to read.
// LOOK=1 npm run test:obsidian -- reading saves every step in both themes in test-results/obsidian/.
import { createHash } from "node:crypto";
import { appendFileSync, copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { zlibSync } from "fflate";
import { afterEach, expect, it } from "vitest";
import type { Highlight } from "../../src/contract.ts";
import { insertHighlight, parseNote, removeHighlight, updateHighlight } from "../../src/notes/format.ts";
import { EPUB, fixture, LARGE_PDF, PDF, REPEATED, UNIQUE } from "../fixtures/books.ts";
import { largePdf } from "../fixtures/generate.ts";
import { makeEpub } from "../epub-books.ts";
import type { Place, Rect } from "../support/page.ts";
import { RESULTS, reuseApp, type App, type AppOptions } from "./app.ts";

type Device = "desktop" | "phone" | "tablet";
type Theme = "light" | "dark";
const LEAF = `app.workspace.getLeavesOfType("vault-ebook-reader")[0]`;
const json = JSON.stringify;
const sha256 = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");

let app: App;
let device: Device;
let theme: Theme;
let step: string;
let steps: number;
afterEach(() => {
  expect(app.errors).toEqual([]);
  expect(app.requests).toEqual([]);
});

async function start(name: string, on: Device, first: Theme, options: AppOptions = {}) {
  app = await reuseApp(options, { device: on });
  [device, theme, step, steps] = [on, first, `reading ${name} ${on}`, 0];
  await wear(theme);
}
const wear = (next: Theme) => app.run(`
  const want = "${next === "light" ? "moonstone" : "obsidian"}";
  const wantDark = ${next === "dark"};
  if (app.vault.getConfig("theme") !== want || document.body.classList.contains("theme-dark") !== wantDark) app.changeTheme(want);
`);

/**
 * When LOOK=1 or `bothThemes` is requested, visit both themes and end in the one we began in.
 * Otherwise check the already-active theme once; the 24-test matrix covers both light and dark.
 */
async function shoot(name: string, check = async (_: string) => {}, { bothThemes = false } = {}) {
  const number = String(++steps).padStart(2, "0");
  if (process.env["LOOK"] !== "1" && !bothThemes) {
    await check(`${number} ${name} ${theme}`);
    return;
  }
  for (const now of [theme === "light" ? "dark" : "light", theme] as const) {
    await wear(now);
    await check(`${number} ${name} ${now}`);
    if (process.env["LOOK"] === "1") await app.screenshot(`${step} ${number} ${name} ${now}`);
    // Let the theme paint before switching back or acting on the next control.
    else await app.run(`await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))`);
  }
}

/**
 * Look for what a person would stumble over: a button, a number or a row of a list
 * that something covers, that is cut off, that lies over another one, or whose text is hardly there.
 */
const look = (name: string, options: { bothThemes?: boolean } = {}) => shoot(name, async title => {
  // The mouse is moved away, so that nothing is seen only as it is under it. After a tap that look stays, as on a device.
  if (device === "desktop") await app.mouse("mouseMoved", { x: 0, y: 0 });
  let last: string[] = [];
  await expect.poll(async () => last = await app.run<string[]>(`
    if (document.getAnimations().some(a => a.playState === "running" && a.effect?.getTiming().iterations !== Infinity)) return ["still moving"];
    const sheet = [...document.querySelectorAll(".ver-sheet")].at(-1), found = [];
    const seen = e => e.checkVisibility({ visibilityProperty: true, opacityProperty: true }) && e.getBoundingClientRect().width > 0;
    const name = e => e.getAttribute("aria-label") || e.textContent.trim().slice(0, 40) || e.className;
    const rows = [...(sheet ?? document).querySelectorAll(".ver-toc-item, .ver-highlight-item, .ver-search-hit")];
    rows.forEach((row, i) => {
      if (row.scrollHeight > row.clientHeight + 1 || row.scrollWidth > row.clientWidth + 1) found.push("cut off: " + name(row));
      if (rows[i + 1] && rows[i + 1].getBoundingClientRect().top < row.getBoundingClientRect().bottom - 1) found.push("overlaps the next: " + name(row));
    });
    const ui = sheet ?? ${LEAF}?.view.contentEl;
    if (${device === "desktop"} && ui?.querySelector("button:hover")) found.push("the mouse is still on: " + name(ui.querySelector("button:hover")));
    for (const e of ui?.querySelectorAll("button, input, .ver-percent, .ver-page, .ver-banner-text") ?? []) {
      if (!seen(e) || rows.includes(e)) continue;
      const r = e.getBoundingClientRect(), body = e.closest(".ver-sheet-body")?.getBoundingClientRect();
      const [x, y] = [r.left + r.width / 2, r.top + r.height / 2];
      if (body && (y < body.top || y > body.bottom)) continue; // to be scrolled to
      if (r.left < 0 || r.top < 0 || r.right > innerWidth || r.bottom > innerHeight) found.push("out of the window: " + name(e));
      const hit = document.elementFromPoint(x, y);
      if (e.matches("button, input") ? !e.contains(hit) && !hit?.closest("label")?.contains(e) : hit?.closest(".status-bar, .mobile-navbar, .notice")) found.push("covered: " + name(e));
      if (e.matches("button") && Math.min(r.width, r.height) < 43.5) found.push("too small: " + name(e));
    }
    // The contrast of every text outside the book with what is painted behind it.
    const canvas = new OffscreenCanvas(1, 1).getContext("2d", { willReadFrequently: true });
    const light = ([r, g, b]) => [r, g, b].map(v => (v /= 255) <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4).reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);
    const bgCache = new Map();
    const pairCache = new Map();
    const drawLayers = layers => {
      canvas.clearRect(0, 0, 1, 1);
      for (const color of layers) { canvas.fillStyle = color; canvas.fillRect(0, 0, 1, 1); }
    };
    for (const e of ui?.querySelectorAll("*") ?? []) {
      if (e.closest(".ver-book, option, :disabled") || !seen(e) || ![...e.childNodes].some(n => n.nodeType === 3 && n.data.trim())) continue;
      const layers = [];
      for (let box = e; box; box = box.parentElement) {
        const bg = getComputedStyle(box).backgroundColor;
        if (bg !== "rgba(0, 0, 0, 0)" && bg !== "transparent") layers.unshift(bg);
      }
      const bgKey = layers.join("|");
      const textColor = getComputedStyle(e).color;
      const pairKey = bgKey + "\\0" + textColor;
      let behind = bgCache.get(bgKey);
      let drawn = false;
      if (behind === undefined) {
        drawLayers(layers);
        behind = light(canvas.getImageData(0, 0, 1, 1).data);
        bgCache.set(bgKey, behind);
        drawn = true;
      }
      let text = pairCache.get(pairKey);
      if (text === undefined) {
        if (!drawn) drawLayers(layers);
        canvas.fillStyle = textColor;
        canvas.fillRect(0, 0, 1, 1);
        text = light(canvas.getImageData(0, 0, 1, 1).data);
        pairCache.set(pairKey, text);
      }
      const contrast = (Math.max(behind, text) + 0.05) / (Math.min(behind, text) + 0.05);
      if (contrast < 3) found.push("hard to read (" + contrast.toFixed(1) + "): " + name(e));
    }
    return found;`)).toEqual([]).catch(async error => {
    await app.screenshot(`${step} ${title} WRONG`);
    throw new Error(`${title}: ${last.join("; ")}`, { cause: error });
  });
}, options);

const poke = (place: Place) => (device === "desktop" ? app.click(place) : app.tap(place));
async function move(from: Place, to: Place) {
  if (device === "desktop") return app.drag(from, to);
  await app.swipe(from, to);
  // The browser gives no click for a tap that follows within a tenth of a second, faster than any finger.
  await new Promise(resolve => setTimeout(resolve, 150));
}
async function key(name: string, code: number, modifiers = 0) {
  for (const type of ["keyDown", "keyUp"]) await app.cdp("Input.dispatchKeyEvent", { type, key: name, code: name, windowsVirtualKeyCode: code, modifiers });
}
const text = (selector: string) => app.run<string>(`return document.querySelector(${json(selector)})?.innerText.trim() ?? ""`);
const place = () => app.run<{ pos: number; chapter: string | null; page: { number: number } | null }>(`return ${LEAF}.view.reader.view.place()`);
const settled = () => app.until("the book to stand still", `
  const place = () => JSON.stringify(${LEAF}.view.reader.view.place()), before = place();
  await sleep(150);
  return before === place();`);
const bookRect = () => app.run<Rect>(`const { left, top, right, bottom } = document.querySelector(".ver-book").getBoundingClientRect(); return { left, top, right, bottom }`);
/** Whether a text is where it can be read, clear of the bars and the panel. */
const onScreen = (quote: string) => app.until(`"${quote}" on screen`, `
  const bar = document.querySelector(".ver-top-bar").getBoundingClientRect(), chrome = document.querySelector(".ver-bottom-chrome").getBoundingClientRect();
  const panel = document.querySelector(".ver-sheet")?.getBoundingClientRect();
  for (let nth = 0, rects; (rects = testing.textRects(${json(quote)}, nth)).length; nth++) { // the books repeat much
    if (rects.some(r => r.top >= bar.bottom - 1 && r.bottom <= chrome.top + 1 && r.right > r.left && !(panel && r.right > panel.left && r.bottom > panel.top))) return true;
  }`);
/** The colour that is really on screen at each of these places, as red, green and blue. */
async function painted(...places: Place[]): Promise<number[][]> {
  const { data } = await app.cdp("Page.captureScreenshot");
  return app.run(`
    const image = await createImageBitmap(new Blob([Uint8Array.from(atob("${data}"), c => c.charCodeAt(0))]));
    const canvas = new OffscreenCanvas(image.width, image.height).getContext("2d");
    canvas.drawImage(image, 0, 0);
    const scale = image.width / innerWidth;
    return ${json(places)}.map(({ x, y }) => [...canvas.getImageData(Math.round(x * scale), Math.round(y * scale), 1, 1).data.slice(0, 3)]);`);
}

/** The first words that can be read, to look for them later. */
const firstWords = () => app.until<string>("text on screen", `
  const frame = document.querySelector(".ver-book iframe"), doc = frame?.contentDocument ?? document;
  const top = document.querySelector(".ver-top-bar").getBoundingClientRect().bottom - (frame?.getBoundingClientRect().top ?? 0);
  const walker = doc.createTreeWalker(frame ? doc.body : doc.querySelector(".ver-book"), NodeFilter.SHOW_TEXT), range = doc.createRange();
  while (walker.nextNode()) {
    range.selectNodeContents(walker.currentNode);
    const line = [...range.getClientRects()].find(r => r.top >= top && r.height);
    if (!line || walker.currentNode.data.trim().length < 20) continue;
    const { offsetNode, offset } = doc.caretPositionFromPoint?.(line.left + 2, (line.top + line.bottom) / 2) ?? { offsetNode: walker.currentNode, offset: 0 };
    return (offsetNode === walker.currentNode ? walker.currentNode.data.slice(offset) : walker.currentNode.data).trim().slice(0, 90);
  }`);

/** A finger on the book gives it the focus. Without it, a selection is drawn as one that isn't in use. */
const FOCUS = `document.querySelector(".ver-book iframe")?.contentWindow.focus();`;
/** Selects as the device can: with the mouse, or by script, as touch can't select here. */
async function select(quote: string) {
  if (device === "desktop") return void await app.select(quote);
  await app.locate(quote);
  await app.run(`${FOCUS} testing.selectByScript(${json(quote)})`);
}
/** Selects from the start of one text to the end of another below it. Both are on screen. */
async function selectAcross(first: string, last: string) {
  await app.locate(first);
  const { from, to } = await app.run<{ from: Rect; to: Rect }>(`return { from: testing.textRects(${json(first)})[0], to: testing.textRects(${json(last)}).at(-1) }`);
  if (device === "desktop") return app.drag({ x: from.left + 1, y: (from.top + from.bottom) / 2 }, { x: to.right - 1, y: (to.top + to.bottom) / 2 }, 12);
  await app.run(`${FOCUS}
    testing.selectByScript(${json(first)});
    const chosen = () => [document, ...[...document.querySelectorAll("iframe")].map(f => f.contentDocument)].map(doc => doc.getSelection()).find(s => s.rangeCount && !s.isCollapsed);
    const range = chosen().getRangeAt(0).cloneRange();
    testing.selectByScript(${json(last)});
    const selection = chosen(), end = selection.getRangeAt(0);
    range.setEnd(end.endContainer, end.endOffset);
    selection.removeAllRanges();
    selection.addRange(range);`);
}
/** Taps the highlight on this text, which shows its bar. */
async function tapHighlight(quote: string) {
  const { start } = await app.locate(quote);
  await poke({ x: start.x + 12, y: start.y });
  await app.until("the bar of the highlight", `return testing.control("Delete")`);
}
/** Every outline edge follows the matching fill, including a draft under the handles. */
const outlined = (id: string) => app.run<number>(`
  const doc = document.querySelector(".ver-book iframe")?.contentDocument ?? document;
  const fills = [...doc.querySelectorAll('[data-highlight="${id}"]')];
  const edges = [...doc.querySelectorAll(".ver-highlight-outline > div")];
  const rect = e => JSON.stringify(e.getBoundingClientRect());
  return fills.length === edges.length && fills.every((fill, i) => rect(fill) === rect(edges[i])) ? fills.length : 0;`);
/** Chooses from the menu, once it stands still: on a phone it slides in, and a tap would meet another item. */
async function chooseFromMenu(item: string) {
  await app.press("More");
  await app.until("the menu to settle", `
    const top = () => document.querySelector(".menu")?.getBoundingClientRect().top, before = top();
    await sleep(150);
    return before !== undefined && before === top() && testing.control(${json(item)})`);
  await app.press(item);
  await app.until("the menu to go", `return !document.querySelector(".menu")`);
}
/** Drags or taps a slider to a part of its way. */
async function slide(label: string, part: number) {
  const { left, width, y } = await app.until<{ left: number; width: number; y: number }>(label, `
    const input = document.querySelector('.ver-sheet input[aria-label="${label}"], .ver-bottom-bar input[aria-label="${label}"]');
    if (${json(label)} !== "Position") input?.scrollIntoView({ block: "nearest" });
    const r = input?.getBoundingClientRect();
    return r?.width && { left: r.left, width: r.width, y: r.top + r.height / 2 };`);
  await poke({ x: left + 22 + (width - 44) * part, y });
}
/** How far a highlight is from its text, at worst. */
const misplaced = (id: string, quote: string) => app.run<number>(`
  await testing.locate(${json(quote)});
  const edges = boxes => [Math.min(...boxes.map(b => b.left)), Math.min(...boxes.map(b => b.top)), Math.max(...boxes.map(b => b.right)), Math.max(...boxes.map(b => b.bottom))];
  const [a, b] = [edges(testing.textRects(${json(quote)}).filter(b => b.right > b.left)), edges(testing.highlights()["${id}"] ?? [])];
  return Math.max(...a.map((edge, i) => Math.abs(edge - b[i])));`).catch(() => Infinity);
const fits = (id: string, quote: string) => expect.poll(() => misplaced(id, quote)).toBeLessThan(3);

const notePath = (title: string) => `Book notes/${title}.md`;
const entries = (title: string) => parseNote(app.read(notePath(title)) ?? "").entries.map(({ highlight }) => highlight);
const entry = (title: string, quote: string) => entries(title).find(highlight => highlight.quote.includes(quote));

async function firstBook({ on, theme, file, title, page }: {
  on: Device; theme: Theme; file: string; title: string; page: number | null;
}) {
  await start("first-book", on, theme, { books: [file] });
  const path = "Books/" + file;
  await app.until("Obsidian to know the book", `return !!app.vault.getFileByPath("${path}")`);
  await app.run(`app.workspace.leftSplit.expand(); await app.workspace.getLeavesOfType("file-explorer")[0].view.revealInFolder(app.vault.getFileByPath("${path}"))`);
  const row = await app.until<Place>("the file in the list", `
    const box = document.querySelector('.nav-file-title[data-path="${path}"]')?.getBoundingClientRect();
    await sleep(300); // the drawer moves in
    const now = document.querySelector('.nav-file-title[data-path="${path}"]')?.getBoundingClientRect();
    return box?.width && box.left === now.left && box.left >= 0 && { x: box.left + 40, y: box.top + box.height / 2 };`);
  if (page) {
    for (const type of ["mousePressed", "mouseReleased"]) await app.cdp("Input.dispatchMouseEvent", { type, ...row, button: "right", clickCount: 1 });
    await app.press("Open in reader");
  } else await poke(row);
  await app.until("the book's text", `return testing.has(${json(UNIQUE)})`);
  await app.until("the title", `return document.querySelector(".ver-title").textContent === ${json(title)}`);
  await settled();
  await look("open");

  // Contents, with the current chapter in sight, and back.
  if (!page) {
    await app.press("Contents");
    await app.sheet();
    await look("contents");
    await app.press("Other Scripts");
    await app.noSheet();
    await expect.poll(async () => (await place()).chapter).toBe("Other Scripts");
    await look("another chapter");
    await app.press("Contents");
    expect((await app.sheet()).narrow).toBe(on === "phone");
    await app.until("the current chapter in sight", `
      const item = document.querySelector(".ver-toc-item.is-current"), { top, bottom } = item.getBoundingClientRect();
      const body = item.closest(".ver-sheet-body").getBoundingClientRect();
      return item.textContent === "Other Scripts" && top >= body.top && bottom <= body.bottom`);
    await app.press("Close");
    await app.noSheet();
    await app.press("Jump back");
    await expect.poll(async () => (await place()).chapter).toBe("Plain Beginnings");
  }

  // Search, the next match, and back to where the search began.
  await settled();
  const before = await place();
  await app.press("Search");
  await app.sheet();
  await app.type("ISLAND ever happened");
  await expect.poll(() => text(".ver-search-status")).toBe(page ? "3 results" : "6 results");
  expect(await text(".ver-search-hit .ver-search-snippet")).toMatch(/^….*\. Nothing on the island ever happened twice\. [A-Z].*…$/);
  await look("search");
  await app.press("Next match");
  await app.noSheet(); // it would cover the match, in all of these windows
  await onScreen(REPEATED);
  const total = page ? 3 : 6;
  for (let match = 1; match <= 3; match++) {
    if (match > 1) await app.press("Next match");
    await expect.poll(() => text(".ver-mode-bar.is-search .ver-mode-label")).toBe(`${match} / ${total}`);
    if (page && match === 2) await expect.poll(async () => (await place()).page?.number).toBe(6);
    await settled();
    await onScreen(REPEATED);
    if (match < 3) await look(match === 1 ? "first match" : "next match");
  }
  await app.press("Close search");
  await app.press("Jump back"); // once, from the third match
  await expect.poll(async () => Math.abs((await place()).pos - before.pos)).toBeLessThan(0.02);
  await app.until("no further jump", `return !testing.control("Jump back")`);

  // The slider.
  await slide("Position", 0.7);
  await expect.poll(async () => Math.abs((await place()).pos - 0.7)).toBeLessThan(0.08);
  await expect.poll(() => text(".ver-percent")).toMatch(/^(6|7)\d %$/);
  await settled();
  await look("slider");

  // Plain taps leave Obsidian alone. Only explicit full screen hides its bars.
  const bars = () => app.run<string[]>(`
    return [".titlebar", ".workspace-ribbon", ".workspace-tab-header-container", ".view-header", ".mobile-navbar", ".status-bar"].filter(bar =>
      [...document.querySelectorAll(bar)].some(e => {
        const { left, top, width, height } = e.getBoundingClientRect(), [x, y] = [left + width / 2, top + height / 2];
        return width && height && e.checkVisibility() && x > 0 && x < innerWidth && y > 0 && y < innerHeight && !document.elementFromPoint(x, y)?.closest(".ver-reader");
      }))`);
  const shown = await bars();
  expect(shown).toContain(on === "phone" ? ".mobile-navbar" : ".workspace-tab-header-container");
  const was = await place();
  const middle = async () => {
    const { left, right, top, bottom } = await bookRect();
    return { x: (left + right) / 2, y: (top + bottom) / 2 };
  };
  const hidden = () => app.run<boolean>(`return document.querySelector(".ver-top-bar").classList.contains("is-hidden")`);
  await poke(await middle());
  await expect.poll(hidden).toBe(true);
  expect(await bars()).toEqual(shown);
  await poke(await middle());
  await expect.poll(hidden).toBe(false);
  for (const leave of ["button", on === "desktop" ? "Escape" : "command"]) {
    await app.press("Full screen");
    await expect.poll(bars).toEqual([]);
    await app.until("the reader to fill the window", `
      const { left, top, right, bottom } = document.querySelector(".ver-reader").getBoundingClientRect();
      return !left && !top && right === innerWidth && bottom === innerHeight`);
    await settled();
    expect(Math.abs((await place()).pos - was.pos)).toBeLessThan(0.04);
    expect(await app.run(`return !!testing.control("Exit full screen")`)).toBe(false);
    if (leave === "button") {
      await look("full screen");
      await poke(await middle());
      await expect.poll(hidden).toBe(false);
      expect(await bars()).toEqual([]);
    }
    if (leave === "Escape") await key("Escape", 27);
    else if (leave === "command") expect(await app.command("toggle-full-screen")).toBe(true);
    else await app.press("Exit full screen");
    await expect.poll(bars).toEqual(shown);
  }
  await look("out of full screen");
  await app.press("Library"); // the bars work again
  await app.until("the library", `return !document.body.matches(":has(.ver-fullscreen-leaf)") && app.workspace.activeLeaf.view.getViewType() !== "vault-ebook-reader"`);
}

async function annotate({ on, theme, file, title, other, lines, breaks }: {
  on: Device; theme: Theme; file: string; title: string; other: string; lines: readonly [string, string]; breaks: number;
}) {
  await start("annotate", on, theme, { books: [file] });
  await app.openBook("Books/" + file, UNIQUE);

  // Two colours.
  await select(UNIQUE);
  await app.button();
  await look("selection");
  await app.press("Green");
  await expect.poll(() => entry(title, UNIQUE)?.color).toBe("green");
  await select(other);
  await app.press("Purple");
  await expect.poll(() => entry(title, other)?.color).toBe("purple");

  // Over two paragraphs, which stay apart. The first is printed in seven lines of the PDF, and its quote keeps their breaks.
  await selectAcross(lines[1], lines[0]);
  await app.press("Blue");
  await expect.poll(() => entry(title, lines[1])?.quote.split("\n").at(-1)).toBe(lines[0]);
  const quote = entry(title, lines[1])!.quote;
  const paragraph = quote.split("\n").slice(0, -1);
  expect(paragraph.join(" ")).toMatch(new RegExp(`^${lines[1]}.*\\.$`));
  expect(paragraph).toHaveLength(1 + breaks);
  await look("highlights");

  // A comment, another colour, and a copy.
  await tapHighlight(lines[1]);
  await expect.poll(() => outlined(entry(title, lines[1])!.id)).toBeGreaterThan(1);
  await look("tapped");
  await app.press("Comment");
  await app.sheet();
  await app.type("Why **twice**?\n\nIt was 50 % rain.");
  await look("comment");
  await app.press("Save");
  await app.noSheet();
  await expect.poll(() => entry(title, lines[1])?.comment).toBe("Why **twice**?\n\nIt was 50 % rain.");
  await app.press("Red");
  await expect.poll(() => entry(title, lines[1])?.color).toBe("red");
  await look("commented and red");
  await app.press("Copy");
  await expect.poll(() => app.run(`return navigator.clipboard.readText()`)).toBe(quote);

  // The end of another one, dragged to a word further back.
  await tapHighlight(UNIQUE);
  await app.press("Adjust");
  await look("adjust");
  const shorter = "A single blue heron stood on the harbour wall";
  await settled();
  const { end } = await app.locate(shorter);
  const last = (await app.locate(UNIQUE)).end;
  const handle = await app.until<Place>("the end handle to stand still under the finger", `
    const all = [];
    const look = (doc, x, y) => {
      for (const e of doc.querySelectorAll(".ver-handle, .ver-pdf-handle")) { const r = e.getBoundingClientRect(); all.push({ e, x: x + r.left + r.width / 2, y: y + r.top + r.height / 2 }); }
      for (const frame of doc.querySelectorAll("iframe")) { const r = frame.getBoundingClientRect(); if (frame.contentDocument) look(frame.contentDocument, x + r.left, y + r.top); }
    };
    look(document, 0, 0);
    const { e, x, y } = all.sort((a, b) => a.y - b.y || a.x - b.x).at(-1);
    const before = e.getBoundingClientRect();
    await sleep(150);
    const now = e.getBoundingClientRect();
    if (before.x !== now.x || before.y !== now.y) return;
    const hit = e.ownerDocument.elementFromPoint(now.x + now.width / 2 + 14, now.y + now.height / 2 + 14);
    return e.contains(hit) && { x, y };`);
  // Held off its centre, as by a finger: the end moves by as much, and doesn't jump there.
  const held = { x: handle.x + 14, y: handle.y + 14 };
  await move(held, { x: held.x + end.x - last.x, y: held.y + end.y - last.y });
  // Distinguish a missed drag from a save that disagrees with the preview.
  const adjustingId = entry(title, "heron")!.id;
  await expect.poll(() => app.run(`
    return { dropped: ${LEAF}.view.reader.adjustedCapture?.quote ?? null,
      preview: testing.highlights()[${json(adjustingId)}], target: testing.textRects(${json(shorter)}) };`),
    { message: json({ held, end, last }) }).toMatchObject({ dropped: shorter });
  await fits(adjustingId, shorter);
  await expect.poll(() => outlined(adjustingId)).toBeGreaterThan(0);
  await app.press("Done");
  await expect.poll(() => entry(title, "heron")?.quote).toBe(shorter);
  await fits(entry(title, "heron")!.id, shorter);
  await look("adjusted");

  // Deleted, and there again.
  const kept = app.read(notePath(title));
  await tapHighlight(shorter);
  await app.press("Delete");
  await expect.poll(() => entries(title).length).toBe(2);
  await app.until("the offer", `return testing.control("Undo")`);
  await look("deleted");
  await app.press("Undo");
  await expect.poll(() => app.read(notePath(title))).toBe(kept);
  await look("restored");

  await app.press("Contents");
  await app.sheet();
  await app.press("Highlights");
  await app.until("the highlights", `return document.querySelectorAll(".ver-highlight-item").length === 3`);
  await look("panel");
  expect(await app.run(`return [...document.querySelectorAll(".ver-highlight-comment")].map(e => e.innerText)`)).toEqual(["Why **twice**?\n\nIt was 50 % rain."]);
  await app.press("Close");
  await app.noSheet();

  // The note, in both of Obsidian's looks.
  await chooseFromMenu("Open book note");
  const note = `app.workspace.activeLeaf.view`;
  await app.until("the note", `return ${note}.getViewType() === "markdown" && ${note}.file.path === ${json(notePath(title))}`);
  for (const mode of ["source", "preview"]) {
    await app.run(`const state = app.workspace.activeLeaf.getViewState(); Object.assign(state.state, { mode: "${mode}", source: false }); await app.workspace.activeLeaf.setViewState(state)`);
    const shown = `${note}.contentEl.querySelector("${mode === "source" ? ".markdown-source-view" : ".markdown-reading-view"}")`;
    // The whole note, however far down.
    const seen = await app.until<{ text: string; quotes: string[] }>("the callouts", `
      const box = ${shown}, scroller = box.querySelector(".cm-scroller, .markdown-preview-view");
      const quotes = new Map(), words = [];
      for (scroller.scrollTop = 0; ; ) {
        await sleep(150);
        words.push(box.innerText);
        for (const e of box.querySelectorAll('.callout[data-callout="quote"]')) quotes.set(e.querySelector(".callout-title").innerText, e.innerText);
        const top = scroller.scrollTop;
        scroller.scrollTop += scroller.clientHeight / 2;
        if (scroller.scrollTop === top) break;
      }
      return quotes.size === 3 && { text: words.join("\\n"), quotes: [...quotes.values()] };`);
    expect(seen.text).not.toMatch(/%%|"id"|epubcfi|page=/);
    const commented = seen.quotes.find(q => q.includes(lines[0]))!.split("\n").map(line => line.trim()).filter(Boolean);
    expect(commented).toEqual([...quote.split("\n"), "Why twice?", "It was 50 % rain."]);
    await shoot(`note ${mode}`);
  }

  // The comment is changed by hand in the note. The reader has it.
  await app.run(`
    const state = app.workspace.activeLeaf.getViewState(); state.state.mode = "source"; await app.workspace.activeLeaf.setViewState(state);
    const { editor } = ${note}, line = editor.getValue().split("\\n").findIndex(line => line.includes("50 % rain"));
    editor.focus();
    editor.setCursor({ line, ch: editor.getLine(line).length });`);
  await app.type(" Or snow, by hand.");
  await expect.poll(() => entry(title, lines[1])?.comment).toBe("Why **twice**?\n\nIt was 50 % rain. Or snow, by hand.");

  // The link of a highlight leads from the note to its passage.
  await app.run(`
    const state = app.workspace.activeLeaf.getViewState(); state.state.mode = "preview"; await app.workspace.activeLeaf.setViewState(state);
    window.open = url => window.OBS_ACT(Object.fromEntries([["action", new URL(url).host], ...new URL(url).searchParams])); // which the system does`);
  const { id } = entry(title, lines[1])!;
  const link = await app.until<Place>("the link", `
    const link = ${note}.contentEl.querySelector('.markdown-reading-view a[href*="${id}"]');
    link?.scrollIntoView({ block: "center" });
    await sleep(200);
    const r = link?.getBoundingClientRect();
    return r?.width && { x: r.left + 20, y: r.top + r.height / 2 };`);
  await poke(link);
  await app.until("the book in front", `return app.workspace.activeLeaf === ${LEAF}`);
  await onScreen(lines[1]);
  await look("followed from the note");
  await tapHighlight(lines[1]);
  await app.press("Comment");
  await app.sheet();
  expect(await app.run(`return document.querySelector(".ver-comment-input").value`)).toBe("Why **twice**?\n\nIt was 50 % rain. Or snow, by hand.");
  await app.press("Close");
  await app.noSheet();
}

/** Opens Appearance, does something in it, and closes it again. */
async function inAppearance(change: () => Promise<void>) {
  await app.press("Appearance");
  await app.sheet();
  await change();
  await app.press("Close");
  await app.noSheet();
}
/** Chooses something in the sheet, scrolling to it there if need be. */
async function choose(label: string) {
  await app.run(`[...document.querySelectorAll(".ver-sheet label")].find(e => e.textContent.trim() === ${json(label)}).scrollIntoView({ block: "nearest" })`);
  await app.press(label);
}
/** The controls of Appearance as they are shown. */
const shownSettings = () => app.run<Record<string, string>>(`
  const sheet = document.querySelector(".ver-sheet"), found = {};
  for (const e of sheet.querySelectorAll("input[type=range]")) found[e.getAttribute("aria-label")] = e.value;
  for (const e of sheet.querySelectorAll("[role=radiogroup]")) found[e.getAttribute("aria-label")] = e.querySelector("label:has(:checked)").innerText;
  return found;`);
/** The colours of the page: of the book's frame or the PDF's page, and of what surrounds it. */
const pageColor = () => app.run<string>(`
  const doc = document.querySelector(".ver-book iframe")?.contentDocument;
  return doc ? doc.defaultView.getComputedStyle(doc.documentElement).backgroundColor : getComputedStyle(document.querySelector(".ver-pdf-page")).backgroundColor`);

async function appearance({ on, theme, file }: { on: Device; theme: Theme; file: string }) {
  await start("appearance", on, theme, { books: [file] });
  const path = "Books/" + file;
  await app.openBook(path, UNIQUE);
  await select(UNIQUE);
  await app.press("Green");
  const id = await app.until<string>("the highlight", `return Object.keys(testing.highlights())[0]`);
  await select(EPUB.file === file ? "So the first chapter ends here." : "The road turned inland and");
  await app.press("Purple");
  await fits(id, UNIQUE);
  await settled();
  await look("Obsidian");
  const plain = await pageColor();

  for (const look_ of ["Sepia", "Console"]) {
    await inAppearance(async () => {
      await choose(look_);
      await look(`sheet ${look_}`);
      if (on !== "phone") return;
      // The page can be seen behind it, and a finger gets to the last control without closing it.
      const sheet = await app.sheet();
      const inSight = await app.run<{ top: number; lines: number }>(`
        const { bottom } = document.querySelector(".ver-top-bar").getBoundingClientRect(), frame = document.querySelector(".ver-book iframe");
        const { top } = frame.getBoundingClientRect(), range = frame.contentDocument.createRange();
        range.selectNodeContents(frame.contentDocument.body);
        return { top: bottom, lines: [...range.getClientRects()].filter(r => r.height < 60 && top + r.top >= bottom && top + r.bottom <= ${sheet.top}).length }`);
      expect((sheet.top - inSight.top) / sheet.bottom).toBeGreaterThan(0.35);
      expect(inSight.lines).toBeGreaterThan(5);
      const last = `[...document.querySelectorAll(".ver-sheet .ver-segmented")].at(-1).getBoundingClientRect().bottom <= innerHeight`;
      expect(await app.run(`return ${last}`)).toBe(false);
      for (let i = 0; i < 4; i++) await move({ x: 20, y: sheet.bottom - 60 }, { x: 20, y: sheet.top + 80 });
      await app.until("the last control", `return ${last}`);
      await look(`sheet ${look_} scrolled`);
    });
    await expect.poll(pageColor).not.toBe(plain);
    await fits(id, UNIQUE);
    await settled();
    await look(look_);

    // At the lowest brightness the bars are as dark as the page, and the sheet is as bright as ever.
    const places = await app.run<Place[]>(`
      const bar = document.querySelector(".ver-top-bar").getBoundingClientRect(), bottom = document.querySelector(".ver-bottom-bar").getBoundingClientRect();
      const margin = (document.querySelector(".ver-pdf-page") ?? document.querySelector(".ver-book")).getBoundingClientRect();
      return [{ x: margin.left + 5, y: bar.bottom + 25 }, { x: bar.left + 3, y: bar.top + 3 }, { x: bottom.left + 3, y: bottom.top + 5 }];`);
    const bright = await painted(...places);
    await inAppearance(async () => {
      await slide("Brightness", 0);
      await look(`sheet ${look_} darkest`);
    });
    await look(`${look_} darkest`);
    const dark = await painted(...places);
    const page = look_ === "Sepia" ? [0xf4, 0xec, 0xd8] : [0x0c, 0x0f, 0x0c];
    expect(bright.slice(1)).toEqual([page, page]);
    if (file === EPUB.file) expect(bright[0]).toEqual(page); // a PDF's pages are tinted, each as it is printed
    dark.forEach((color, i) => color.forEach((value, k) => expect(Math.abs(value - bright[i]![k]! * 0.2), json([bright, dark])).toBeLessThan(2)));
    await inAppearance(() => slide("Brightness", 1));
  }

  await inAppearance(async () => {
    await slide("Brightness", 0.5);
    if (file === EPUB.file) {
      await slide("Font size", 0.4);
      await choose("Serif");
      await slide("Weight", 0.6);
      await slide("Line spacing", 0.7);
      await slide("Margins", 0.9);
    }
    await look("sheet changed", { bothThemes: file === EPUB.file });
  });
  await fits(id, UNIQUE);
  await look("changed");
  if (file === PDF.file) {
    // The page as printed, larger, and without its margins.
    await inAppearance(async () => {
      await slide("Zoom", 0.4);
      const on = await app.run<Place[]>(`return ["Original colours", "Crop margins"].map(label => {
        const r = [...document.querySelectorAll('[role=radiogroup][aria-label="' + label + '"] label')].at(-1).getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      })`);
      for (const place of on) await poke(place);
    });
    await expect.poll(pageColor).toBe("rgb(255, 255, 255)");
    await fits(id, UNIQUE);
    await look("zoomed and cropped");
  }

  await app.press("Appearance");
  await app.sheet();
  const before = await shownSettings();
  expect(before).toMatchObject(file === EPUB.file
    ? { Theme: "Console", Font: "Serif", Brightness: "60" }
    : { Theme: "Console", "Crop margins": "On", "Original colours": "On", Brightness: "60" });
  await app.press("Close");
  await app.noSheet();
  if (on === "desktop") await app.restart();
  else await app.emulateMobile(on); // which starts Obsidian's page anew
  await app.until("the book", `return testing.has(${json(UNIQUE)})`);
  await fits(id, UNIQUE);
  await app.press("Appearance");
  await app.sheet();
  expect(await shownSettings()).toEqual(before);
  await look("after a restart");
}

async function threeDevices({ on, theme, file, title, from, others }: {
  on: Device; theme: Theme; file: string; title: string; from: string; others: readonly [string, string];
}) {
  const hash = sha256(fixture(file));
  const placeNote = `Book notes/Reading places/${from}.md`;
  const placeOf = (pos: number, time: string) => `Where this device last was in each book.\n\n- ${title} — ${pos * 100} % %% ${json({ sha256: hash, title, at: null, pos, time })} %%\n`;
  /** The other device was read on just now, and a sync brings its place. */
  const readElsewhere = async (pos: number) => {
    await new Promise(resolve => setTimeout(resolve, 1100)); // times are in seconds
    app.write(placeNote, placeOf(pos, new Date().toISOString().replace(/\.\d+Z$/, "Z")));
    await app.until("Obsidian to know", `return (await app.plugins.plugins["vault-ebook-reader"].services.places.load("${hash}")).other?.pos === ${pos}`);
  };
  await start("three-devices", on, theme, { books: [file], files: { [placeNote]: placeOf(0.3, "2026-01-01T12:00:00Z") } });
  const path = "Books/" + file;
  const banner = () => text(".ver-banner");
  const offers = (percent: number) => expect.poll(banner).toMatch(new RegExp(`^Go to ${percent} %, from ${from}`));

  // At opening, and then no more.
  await app.openBook(path, UNIQUE);
  await offers(30);
  await look("offer");
  await app.press("Go");
  await expect.poll(async () => Math.abs((await place()).pos - 0.3)).toBeLessThan(0.08);
  expect(await banner()).toBe("");
  await settled();
  await look("taken");
  const here = await firstWords();
  const reopen = async () => {
    await app.run(`${LEAF}.detach()`);
    await app.until("an empty tab", `return app.workspace.getLeavesOfType("empty").length`);
    await app.run(`await app.plugins.plugins["vault-ebook-reader"].services.openBook("${path}")`);
    await app.until("the book", `return ${LEAF}?.view.reader?.view?.place()`);
    await settled();
  };
  await reopen();
  await onScreen(here);
  await look("open again");
  expect(await banner()).toBe("");

  // The sync is late: it comes once the book is open, and nobody has scrolled here.
  await readElsewhere(0.8);
  await offers(80);
  await look("late offer");
  await app.press("Dismiss");
  await expect.poll(banner).toBe("");
  await readElsewhere(0.2);
  await offers(20);
  await app.press("Go");
  await expect.poll(async () => Math.abs((await place()).pos - 0.2)).toBeLessThan(0.08);
  await settled();

  // Now somebody has. It waits for the next opening.
  await readElsewhere(0.6);
  await new Promise(resolve => setTimeout(resolve, 500));
  expect(await banner()).toBe("");
  await reopen();
  await offers(60);
  await app.press("Dismiss");

  // What the other device did to the highlights shows up in the open book.
  for (const [quote, color] of [[UNIQUE, "Green"], [others[0], "Blue"]] as const) {
    await select(quote);
    await app.press(color);
    await expect.poll(() => entry(title, quote)?.color).toBe(color.toLowerCase());
  }
  const [commented, removed] = [entry(title, UNIQUE)!, entry(title, others[0])!];
  const added: Highlight = {
    id: "elsewhere1", quote: others[1], comment: "Made elsewhere", color: "purple", at: null, pos: null, before: "", after: "", chapter: null, created: "2026-01-01T12:00:00Z",
  };
  let synced = app.read(notePath(title))!;
  synced = updateHighlight(synced, hash, commented, { comment: "Thought of on the train", color: "red" })!;
  synced = removeHighlight(synced, hash, removed)!;
  synced = insertHighlight(synced, hash, added);
  app.write(notePath(title), synced);
  await app.press("Contents");
  await app.sheet();
  await app.press("Highlights");
  await app.until("the panel to follow", `return [...document.querySelectorAll(".ver-highlight-item")].map(e => e.innerText).join().includes("Made elsewhere")`);
  const list = await app.run<string>(`return document.querySelector(".ver-highlights-list").innerText`);
  expect(list).toContain("Thought of on the train");
  expect(list).not.toContain(others[0]);
  await look("panel");
  await app.press("Close");
  await app.noSheet();
  await app.locate(UNIQUE);
  await app.until("the highlights in the book", `const all = Object.keys(testing.highlights()); return all.includes("${commented.id}") && !all.includes("${removed.id}")`);
  await fits(added.id, added.quote);
  await settled();
  await look("synced highlight");
  await tapHighlight(UNIQUE);
  await app.press("Comment");
  await app.sheet();
  expect(await app.run(`return document.querySelector(".ver-comment-input").value`)).toBe("Thought of on the train");
  await app.press("Close");
  await app.noSheet();
  expect(app.read(notePath(title))).toBe(synced);
}

async function longPdf({ on, theme }: { on: Device; theme: Theme }) {
  await start("long", on, theme);
  mkdirSync(join(app.vault, "Books"), { recursive: true });
  copyFileSync(largePdf(), join(app.vault, "Books/large.pdf"));
  await app.until("Obsidian to know it", `return !!app.vault.getFileByPath("Books/large.pdf")`);
  const timed = async (what: string, limit: number, job: () => Promise<unknown>) => {
    const from = performance.now();
    await job();
    const took = Math.round(performance.now() - from);
    appendFileSync(join(RESULTS, "reading-times.txt"), `${on}, ${what}: ${took} ms\n`);
    expect(took, what).toBeLessThan(limit);
  };
  /** The text is on screen, and its page is drawn. */
  const drawn = (page: number) => app.until(`page ${page}`, `
    return document.querySelector('[data-page="${page}"] canvas') && testing.textRects(${json(LARGE_PDF.line(page))}).some(r => r.top > 0 && r.bottom < innerHeight)`);
  const open = () => app.run(`await app.plugins.plugins["vault-ebook-reader"].services.openBook("Books/large.pdf")`);
  await timed("open", 15_000, async () => { await open(); await drawn(1); });
  await look("open");
  await timed("jump to the end", 5000, async () => {
    await slide("Position", 1);
    await app.until("the last page", `return document.querySelector('[data-page="320"] canvas')`);
  });
  await expect.poll(() => text(".ver-page")).toBe("320 / 320");
  await settled();
  await look("end");

  await app.press("Search");
  await app.sheet();
  await app.type("page 160 of the large");
  await timed("search", 15_000, () => expect.poll(() => text(".ver-search-status")).toBe("1 result"));
  await timed("go to the match", 5000, async () => { await app.press("Next match"); await drawn(160); });
  await app.noSheet();
  await look("match");
  await app.press("Close search");
  await select(LARGE_PDF.line(160));
  await timed("highlight", 3000, async () => {
    await app.press("Blue");
    await app.until("the highlight", `return Object.keys(testing.highlights()).length === 1`);
  });
  await settled();
  await look("highlight");
  const was = await place();
  await app.run(`${LEAF}.detach()`);
  await timed("open again", 15_000, async () => {
    await open();
    await drawn(160);
    await app.until("the highlight", `return Object.keys(testing.highlights()).length === 1`);
  });
  await settled();
  expect((await place()).page).toEqual(was.page);
  await look("open again");
}

async function finishBook({ on, theme, book }: { on: Device; theme: Theme; book: "short" | "pdf" | "epub" }) {
  await start(`finish-${book}`, on, theme, { books: book === "pdf" ? [PDF.file] : book === "epub" ? [EPUB.file] : [] });
  const path = book === "short" ? "Books/Short.epub" : "Books/" + (book === "pdf" ? PDF.file : EPUB.file);
  if (book === "short") {
    mkdirSync(join(app.vault, "Books"), { recursive: true });
    writeFileSync(join(app.vault, path), makeEpub({ chapters: [`<h2>A letter</h2><p>The ferry was late again.</p>`, `<p>We waited on the pier.</p><p>Then it came.</p>`] }));
  }
  await app.openBook(path, book === "short" ? "Then it came." : UNIQUE);
  await settled();
  const banner = () => text(".ver-banner");
  const middle = async () => { const { left, right, top, bottom } = await bookRect(); return { x: (left + right) / 2, y: (top + bottom) / 2 }; };
  const scroll = async (down: number) => {
    const { x, y } = await middle();
    if (on === "desktop") await app.cdp("Input.dispatchMouseEvent", { type: "mouseWheel", x, y, deltaX: 0, deltaY: down });
    else await move({ x, y: y + down / 2 }, { x, y: y - down / 2 });
  };
  // The bars that come and go, in the colours of the page.
  if (book !== "short") {
    await inAppearance(() => choose(book === "pdf" ? "Sepia" : "Console"));
    await select(UNIQUE);
    await app.button();
    await look("selection");
    await app.press("Green");
    await app.until("the highlight", `return Object.keys(testing.highlights()).length === 1`);
    await tapHighlight(UNIQUE);
    await look("tapped");
    await app.press("Delete");
    await app.until("the offer", `return testing.control("Undo")`);
    await look("deleted");
    await expect.poll(banner).toBe(""); // it lasts some seconds
  }
  let last = "Then it came.";
  await new Promise(resolve => setTimeout(resolve, 1000));
  expect(await banner()).toBe("");
  await look("open");
  if (book === "short") {
    if (on === "tablet") {
      await app.until("Finished reading?", `return /^Finished reading\\?/.test(document.querySelector(".ver-banner")?.innerText.trim() ?? "")`, 25_000);
    } else await scroll(40);
  } else {
    await scroll(200); // a sign of reading, but not the end
    await settled();
    expect(await banner()).toBe("");
    await app.run(`await ${LEAF}.view.reader.view.goTo(1)`);
    last = await app.until<string>("the final paragraph to render", `
      const frame = document.querySelector(".ver-book iframe");
      const part = frame
        ? frame.contentDocument?.querySelector(".ver-chapter:last-child ver-scope")
        : document.querySelector('[data-page="${PDF.pages}"] .ver-pdf-text');
      const texts = part ? [...part.querySelectorAll(frame ? "p" : ".ver-pdf-line")].map(e => e.textContent.trim()).filter(Boolean) : [];
      return texts.at(-1) ?? "";`);
    if (book === "pdf") {
      expect(await app.run<string>(`return document.querySelector('[data-page="${PDF.pages}"] .ver-pdf-text')?.textContent ?? ""`)).toContain("8. The End");
    }
    // Approach the final paragraph from the preceding short chapter on the phone.
    await app.run(`await ${LEAF}.view.reader.view.goTo(${book === "epub" ? 0.94 : 0.5})`);
    await settled();
    expect(await banner()).toBe("");
    if (book === "epub") {
      const rects = await app.run<Rect[]>(`return testing.textRects(${json(last)})`);
      expect(rects.length).toBeGreaterThan(0);
      expect(Math.min(...rects.map(r => r.top))).toBeGreaterThanOrEqual((await bookRect()).bottom);
    }
    const isLastOnScreen = () => app.run<boolean>(`
      const rects = testing.textRects(${json(last)}), bar = document.querySelector(".ver-bottom-bar").getBoundingClientRect();
      return rects.length > 0 && rects.every(r => r.bottom <= bar.top + 1)`);
    for (let i = 0; i < 60 && !(await isLastOnScreen()); i++) {
      expect(await banner()).toBe("");
      await scroll(150);
      await settled();
    }
    expect(await isLastOnScreen()).toBe(true);
    if (!await banner()) await scroll(100); // it would have covered the last line
  }
  await expect.poll(banner).toMatch(/^Finished reading\?/);
  await settled();
  await onScreen(last);
  await look("finished");
  await app.press("Have Read");
  await expect.poll(banner).toBe("");
  const note = app.files().find(file => file.startsWith("Book notes/") && !file.includes("Reading places"))!;
  expect(app.read(note)).toMatch(/^status: have-read$/m);
}

async function wideSearch() {
  await start("wide", "desktop", "light", { books: [EPUB.file] });
  await app.cdp("Emulation.setDeviceMetricsOverride", { width: 1920, height: 1000, deviceScaleFactor: 1, mobile: false });
  await app.run(`app.workspace.leftSplit.collapse(); app.workspace.rightSplit.collapse()`);
  await app.openBook("Books/" + EPUB.file, UNIQUE);
  await settled();
  await app.press("Search");
  await app.sheet();
  await app.type("ISLAND ever happened");
  await expect.poll(() => text(".ver-search-status")).toBe("6 results");
  await app.press("Next match");
  await settled();
  await app.press("Next match");
  await settled();
  await onScreen(REPEATED);
  expect((await app.sheet()).narrow).toBe(false);
  await look("matches", { bothThemes: true });
  await app.press("Close");
  await app.noSheet();
  await app.press("Jump back");
  await expect.poll(async () => (await place()).pos).toBeLessThan(0.02);
}

/** A PDF as a scanner makes it: pages that are pictures, without any text. */
function scan(pages: number): Uint8Array {
  const [width, height] = [306, 396];
  const parts: Buffer[] = [Buffer.from("%PDF-1.7\n")];
  const offsets: number[] = [];
  const object = (id: number, head: string, stream?: Uint8Array) => {
    offsets[id] = parts.reduce((sum, part) => sum + part.length, 0);
    parts.push(Buffer.from(`${id} 0 obj\n<< ${head}${stream ? ` /Length ${stream.length} >>\nstream\n` : " >>"}`), ...stream ? [Buffer.from(stream), Buffer.from("\nendstream")] : [], Buffer.from("\nendobj\n"));
  };
  object(1, "/Type /Catalog /Pages 2 0 R");
  object(2, `/Type /Pages /Count ${pages} /Kids [${Array.from({ length: pages }, (_, i) => `${3 + i * 3} 0 R`).join(" ")}]`);
  for (let page = 0; page < pages; page++) {
    const id = 3 + page * 3;
    // Grey paper with dark bars, like lines of text.
    const pixels = Uint8Array.from({ length: width * height }, (_, i) => {
      const [x, y] = [i % width, Math.floor(i / width)];
      return x > 40 && x < 266 - (y * 7) % 50 && y > 40 && y < 350 && y % 12 < 4 && (x * 5 + y) % 23 > 3 ? 60 : 235;
    });
    object(id, `/Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /XObject << /I ${id + 1} 0 R >> >> /Contents ${id + 2} 0 R`);
    object(id + 1, `/Type /XObject /Subtype /Image /Width ${width} /Height ${height} /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /FlateDecode`, zlibSync(pixels));
    object(id + 2, "", Buffer.from("q 612 0 0 792 0 0 cm /I Do Q"));
  }
  const from = parts.reduce((sum, part) => sum + part.length, 0);
  parts.push(Buffer.from(`xref\n0 ${offsets.length}\n0000000000 65535 f \n${offsets.slice(1).map(at => `${String(at).padStart(10, "0")} 00000 n \n`).join("")}trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${from}\n%%EOF\n`));
  return Buffer.concat(parts);
}

async function scannedPage({ on, theme }: { on: Device; theme: Theme }) {
  await start("scan", on, theme);
  mkdirSync(join(app.vault, "Books"), { recursive: true });
  writeFileSync(join(app.vault, "Books/Scanned letters.pdf"), scan(3));
  await app.until("Obsidian to know it", `return !!app.vault.getFileByPath("Books/Scanned letters.pdf")`);
  await app.run(`await app.plugins.plugins["vault-ebook-reader"].services.openBook("Books/Scanned letters.pdf")`);
  await app.until("the page", `return document.querySelector('[data-page="1"] canvas')`);
  await chooseFromMenu("Highlight area");
  await look("draw");
  const page = await app.run<Rect>(`const { left, top, right, bottom } = document.querySelector('[data-page="1"] .ver-pdf-page').getBoundingClientRect(); return { left, top, right, bottom }`);
  const at = (x: number, y: number) => ({ x: page.left + (page.right - page.left) * x, y: page.top + (page.bottom - page.top) * y });
  await move(at(0.2, 0.2), at(0.7, 0.4));
  const id = await app.until<string>("the box", `return Object.keys(testing.highlights())[0]`);
  await poke(at(0.4, 0.3));
  await expect.poll(() => outlined(id)).toBe(1);
  await app.press("Comment");
  await app.sheet();
  await app.type("The date is wrong");
  await look("comment");
  await app.press("Save");
  await app.noSheet();
  await look("tapped");
  const [box] = (await app.highlights())[id]!;
  for (const [edge, want] of [[box!.left, at(0.2, 0).x], [box!.right, at(0.7, 0).x], [box!.top, at(0, 0.2).y], [box!.bottom, at(0, 0.4).y]] as const) expect(Math.abs(edge - want)).toBeLessThan(3);
  expect(entries("Scanned letters")).toMatchObject([{ quote: "Area on page 1", comment: "The date is wrong", area: true }]);

  // From the last page, the panel leads back to it.
  await poke(at(0.9, 0.1)); // closes the highlight's bar, which is over the slider
  await app.until("the outline to go", `return !document.querySelector(".ver-highlight-outline")`);
  await slide("Position", 1);
  await expect.poll(() => text(".ver-page")).toBe("3 / 3");
  await settled();
  await app.press("Contents");
  await app.sheet();
  await app.press("Highlights");
  await app.until("the box in the panel", `return document.querySelector(".ver-highlight-item")?.innerText.includes("The date is wrong")`);
  await look("panel");
  expect(await text(".ver-highlight-meta")).toBe("Page 1");
  expect(app.read(notePath("Scanned letters"))).toContain(`highlight=${id}) · Page 1\n`);
  await app.press("Area on page 1The date is wrongPage 1");
  await app.noSheet();
  await app.until("the box on screen", `const box = testing.highlights()["${id}"]?.[0]; return box && box.top > 0 && box.bottom < innerHeight`);
  await settled();
  await look("found again");

  await chooseFromMenu("Open book note");
  await app.until("the note", `return app.workspace.activeLeaf.view.contentEl.querySelector(".callout")?.innerText.includes("The date is wrong")`);
  expect(await app.run(`return app.workspace.activeLeaf.view.contentEl.innerText`)).toMatch(/Area on page 1\s+The date is wrong/);
  await shoot("note");
}

// Grouped by device (desktop, phone, tablet) so Electron boots ~3 times instead of 24.
// Appearance tests run last per group because desktop calls restart() and mobile reloads emulation.

// Desktop (10 tests)
// Runs first so it boots the warm desktop instance with a custom app.json and proves reset() restores clean defaults.
it("restores clean vault config after a warm instance boots with custom app.json", async () => {
  app = await reuseApp({ files: { ".obsidian/app.json": `{"alwaysUpdateLinks":true}` } }, { device: "desktop" });
  expect(await app.run<unknown>(`return app.vault.getConfig("alwaysUpdateLinks")`)).toBe(true);
  expect(JSON.parse(app.read(".obsidian/app.json")!)).toMatchObject({ alwaysUpdateLinks: true });

  app = await reuseApp({}, { device: "desktop" });
  expect(await app.run<unknown>(`return app.vault.getConfig("alwaysUpdateLinks")`)).toBe(false);
  const raw = app.read(".obsidian/app.json");
  expect(raw ? (JSON.parse(raw) as Record<string, unknown>).alwaysUpdateLinks : undefined).toBeUndefined();
});
it("finds the way through a first book on a desktop", () =>
  firstBook({ on: "desktop", theme: "dark", file: PDF.file, title: PDF.title, page: 1 }));
it("annotates on a desktop, and reads the notes in Obsidian", () =>
  annotate({ on: "desktop", theme: "light", file: EPUB.file, title: EPUB.title, other: "So the first chapter ends here.", lines: ["An unfinished map forgot three small stones", "Her younger brother repaired the sound of rain"], breaks: 0 }));
it("takes over on a desktop from iPhone k3f9", () =>
  threeDevices({ on: "desktop", theme: "dark", file: PDF.file, title: PDF.title, from: "iPhone k3f9", others: ["The road turned inland and", PDF.acrossPages.to] }));
it("gets through a long PDF without a wait on a desktop", () =>
  longPdf({ on: "desktop", theme: "light" }));
it("finishes a book (short) on a desktop", () =>
  finishBook({ on: "desktop", theme: "light", book: "short" }));
it("finishes a book (pdf) on a desktop", () =>
  finishBook({ on: "desktop", theme: "dark", book: "pdf" }));
it("keeps the results beside the text where there is room for both", () =>
  wideSearch());
it("marks a part of a scanned page on a desktop", () =>
  scannedPage({ on: "desktop", theme: "dark" }));
it("keeps highlights on their text in every look on a desktop, and the look after a restart", () =>
  appearance({ on: "desktop", theme: "dark", file: PDF.file }));

// Phone (8 tests)
it("finds the way through a first book on a phone", () =>
  firstBook({ on: "phone", theme: "dark", file: EPUB.file, title: EPUB.title, page: null }));
it("annotates on a phone, and reads the notes in Obsidian", () =>
  annotate({ on: "phone", theme: "light", file: EPUB.file, title: EPUB.title, other: "So the first chapter ends here.", lines: ["An unfinished map forgot three small stones", "Her younger brother repaired the sound of rain"], breaks: 0 }));
it("takes over on a phone from Android tablet w7x2", () =>
  threeDevices({ on: "phone", theme: "dark", file: PDF.file, title: PDF.title, from: "Android tablet w7x2", others: ["The road turned inland and", PDF.acrossPages.to] }));
it("gets through a long PDF without a wait on a phone", () =>
  longPdf({ on: "phone", theme: "dark" }));
it("finishes a book (short) on a phone", () =>
  finishBook({ on: "phone", theme: "dark", book: "short" }));
it("finishes a book (epub) on a phone", () =>
  finishBook({ on: "phone", theme: "light", book: "epub" }));
it("marks a part of a scanned page on a phone", () =>
  scannedPage({ on: "phone", theme: "light" }));
it("keeps highlights on their text in every look on a phone, and the look after a restart", () =>
  appearance({ on: "phone", theme: "light", file: EPUB.file }));

// Tablet (7 tests)
it("finds the way through a first book on a tablet", () =>
  firstBook({ on: "tablet", theme: "light", file: EPUB.file, title: EPUB.title, page: null }));
it("annotates on a tablet, and reads the notes in Obsidian", () =>
  annotate({ on: "tablet", theme: "dark", file: PDF.file, title: PDF.title, other: "The road turned inland and", lines: ["The clockmaker described the narrow path", "The lighthouse keeper ignored the narrow path"], breaks: 6 }));
it("takes over on a tablet from iPhone k3f9", () =>
  threeDevices({ on: "tablet", theme: "light", file: EPUB.file, title: EPUB.title, from: "iPhone k3f9", others: ["So the first chapter ends here.", EPUB.acrossChapters.to] }));
it("gets through a long PDF without a wait on a tablet", () =>
  longPdf({ on: "tablet", theme: "light" }));
it("finishes a book (short) on a tablet", () =>
  finishBook({ on: "tablet", theme: "light", book: "short" }));
it("marks a part of a scanned page on a tablet", () =>
  scannedPage({ on: "tablet", theme: "dark" }));
it("keeps highlights on their text in every look on a tablet, and the look after a restart", () =>
  appearance({ on: "tablet", theme: "light", file: PDF.file }));
