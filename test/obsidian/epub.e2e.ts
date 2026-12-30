// The EPUB view in real Obsidian: what a plain page can't show.
import { afterEach, expect, it } from "vitest";
import { EPUB, UNIQUE } from "../fixtures/books.ts";
import { openApp, type App } from "./app.ts";

const LEAF = `app.workspace.getLeavesOfType("vault-ebook-reader")[0]`;
/** Found through the tab, as it may be in another window, and Obsidian has a frame of its own for a moment after a start. */
const IFRAME = `${LEAF}.view.contentEl.querySelector("iframe")`;
const FRAME = `${IFRAME}.contentDocument`;
let app: App;
afterEach(() => {
  expect(app.errors).toEqual([]);
  expect(app.requests).toEqual([]);
});

/** Where the highlight and its text are in the frame, or null while they aren't there. */
const placeOf = (id: string) => app.run<{ drawn: number; text: number } | null>(`
  const doc = ${FRAME}, drawn = doc?.querySelector('[data-highlight="${id}"]');
  if (!drawn) return null;
  const walker = doc.createTreeWalker(doc.body, 4), range = doc.createRange();
  while (walker.nextNode()) {
    const at = walker.currentNode.data.indexOf(${JSON.stringify(UNIQUE.slice(0, 20))});
    if (at < 0) continue;
    range.setStart(walker.currentNode, at);
    range.setEnd(walker.currentNode, at + 1);
    return { drawn: drawn.getBoundingClientRect().top, text: range.getBoundingClientRect().top };
  }
  return null;`).catch(() => null);

it("keeps its place and highlights when the tab moves to another pane and to a window of its own", async () => {
  app = await openApp({ books: [EPUB.file], files: { "Note.md": "A note" } });
  await app.openBook("Books/" + EPUB.file, UNIQUE);
  const id = await app.highlight(UNIQUE);
  await app.run(`${FRAME}.scrollingElement.scrollTop += 60`); // away from where the book opens
  await new Promise(resolve => setTimeout(resolve, 400));
  const onScreen = async () => {
    const height = await app.run<number>(`return ${FRAME}.defaultView.innerHeight`).catch(() => 0);
    const place = await placeOf(id);
    return !!place && place.text > 0 && place.text < height && Math.abs(place.text - place.drawn) < 4;
  };
  expect(await onScreen()).toBe(true);
  await app.run(`${FRAME}.before = true`);

  // Another pane: its elements move, so the frame loads again.
  await app.run(`
    const pane = app.workspace.getLeaf("split", "vertical");
    await pane.openFile(app.vault.getFileByPath("Note.md"));
    const leaf = ${LEAF}, from = leaf.parent;
    from.removeChild(leaf);
    pane.parent.insertChild(0, leaf);
    pane.parent.selectTab?.(leaf);`);
  await app.until("the frame to load again", `return !${FRAME}.before && ${FRAME}.querySelector("ver-html")`);
  await expect.poll(onScreen).toBe(true);
  await app.screenshot("epub-moved");
  expect(await app.select(UNIQUE)).toBe(UNIQUE);

  await app.run(`${FRAME}.before = true; app.workspace.moveLeafToPopout(${LEAF})`);
  await app.until("the book in the new window", `return ${LEAF}.view.contentEl.ownerDocument !== document
    && !${FRAME}.before && ${FRAME}.querySelector("ver-html")`);
  await expect.poll(onScreen).toBe(true);
  // A selection there still reaches the shell.
  await app.run(`const doc = ${FRAME}, p = doc.querySelector("p"); doc.getSelection().selectAllChildren(p)`);
  await app.until("the Highlight button there", `return ${LEAF}.view.contentEl.querySelector(".ver-highlight:not(.is-hidden)")`);
});

it("keeps its place while another tab is in front", async () => {
  app = await openApp({ books: [EPUB.file], files: { "Note.md": "A note" } });
  await app.openBook("Books/" + EPUB.file, UNIQUE);
  await app.locate(EPUB.nested);
  await new Promise(resolve => setTimeout(resolve, 400));
  const top = () => app.run<number>(`return testing.textRects(${JSON.stringify(EPUB.nested)})[0]?.top ?? -1`);
  const before = await top();
  await app.run(`await app.workspace.getLeaf("tab").openFile(app.vault.getFileByPath("Note.md"))`);
  await new Promise(resolve => setTimeout(resolve, 500));
  expect(await app.run(`return ${LEAF}.view.contentEl.offsetWidth`)).toBe(0); // hidden
  await app.run(`await app.workspace.revealLeaf(${LEAF})`);
  await expect.poll(async () => Math.abs(await top() - before)).toBeLessThan(3);
});

it("follows Obsidian's theme", async () => {
  app = await openApp({ books: [EPUB.file] });
  await app.openBook("Books/" + EPUB.file, UNIQUE);
  const id = await app.highlight(UNIQUE);
  const colours = () => app.run<string[]>(`
    const doc = ${FRAME}, style = getComputedStyle(${LEAF}.view.contentEl), of = e => doc.defaultView.getComputedStyle(e);
    return [of(doc.querySelector("p")).color, of(doc.documentElement).backgroundColor, style.color, style.backgroundColor]`);
  const seen = new Set<string>();
  for (const theme of ["obsidian", "moonstone"]) {
    await app.run(`app.changeTheme("${theme}")`);
    await expect.poll(async () => {
      const [text, page, around, behind] = await colours();
      return text === around && page === behind;
    }).toBe(true);
    seen.add((await colours())[1]!);
    await app.screenshot(`epub-${theme}`);
  }
  expect(seen.size).toBe(2);
  expect(Object.keys(await app.highlights())).toEqual([id]);
});

it("scrolls by touch, opens no sidebar, and highlights although the tap clears the selection", async () => {
  app = await openApp({ books: [EPUB.file] });
  await app.emulateMobile("phone");
  await app.openBook("Books/" + EPUB.file, UNIQUE);
  const scrolled = () => app.run<number>(`return ${FRAME}.scrollingElement.scrollTop`);
  const { left, right, top, bottom } = await app.run<Record<"left" | "right" | "top" | "bottom", number>>(`
    const { left, right, top, bottom } = ${IFRAME}.getBoundingClientRect(); return { left, right, top, bottom }`);
  const y = (top + bottom) / 2;
  const closed = () => app.run<boolean>(`return app.workspace.leftSplit.collapsed && app.workspace.rightSplit.collapsed`);
  expect(await closed()).toBe(true);
  for (const [from, to] of [[left + 5, right - 20], [left + 60, right - 20], [right - 5, left + 20]] as const) {
    await app.swipe({ x: from, y }, { x: to, y });
    await new Promise(resolve => setTimeout(resolve, 600));
    expect(await closed()).toBe(true);
  }
  await app.swipe({ x: 200, y: bottom - 100 }, { x: 200, y: top + 100 });
  await expect.poll(scrolled).toBeGreaterThan(100);
  // Pulling down opens the command palette or another quick action elsewhere.
  await app.swipe({ x: 200, y: top + 50 }, { x: 200, y: bottom - 50 });
  await app.swipe({ x: 200, y: top + 50 }, { x: 200, y: bottom - 50 });
  await new Promise(resolve => setTimeout(resolve, 600));
  expect(await app.run(`return document.querySelectorAll(".modal-container, .suggestion-container").length`)).toBe(0);

  await app.locate(UNIQUE);
  await app.run(`testing.selectByScript(${JSON.stringify(UNIQUE)})`);
  const button = await app.button();
  // As on a phone where touching outside the selection drops it at once.
  await app.run(`document.querySelector(".ver-highlight").addEventListener("pointerdown", () => ${FRAME}.getSelection().removeAllRanges(), { once: true })`);
  await app.tap(button, 300);
  await app.until("the highlight", `return Object.keys(testing.highlights()).length === 1`);
  await app.screenshot("epub-phone");
});

it("supports appearance themes, search, mark, place, and keydown forwarding in Obsidian", async () => {
  app = await openApp({ books: [EPUB.file] });
  await app.openBook("Books/" + EPUB.file, UNIQUE);

  // Reach the live EpubView held by the reader leaf.
  const place = await app.run<{ pos: number; chapter: string | null } | null>(`
    return ${LEAF}.view.reader.view.place();
  `);
  expect(place).not.toBeNull();
  expect(place!.pos).toBeGreaterThanOrEqual(0);
  expect(place!.chapter).toBeTruthy();

  // Search and mark without creating a data-highlight rectangle.
  const found = await app.run<{ count: number; marked: number; highlights: number }>(`
    const view = ${LEAF}.view.reader.view;
    const hits = [];
    for await (const hit of view.search(${JSON.stringify(UNIQUE.slice(0, 20))}, new AbortController().signal)) hits.push(hit);
    if (hits[0]) view.mark(hits[0].at);
    await new Promise(r => setTimeout(r, 150));
    const doc = ${FRAME};
    return {
      count: hits.length,
      marked: doc.querySelectorAll(".ver-mark").length,
      highlights: doc.querySelectorAll("[data-highlight]").length,
    };
  `);
  expect(found.count).toBe(1);
  expect(found.marked).toBeGreaterThan(0);
  expect(found.highlights).toBe(0);
  await app.run(`${LEAF}.view.reader.view.mark(null)`);
  await expect.poll(() => app.run<number>(`return ${FRAME}.querySelectorAll(".ver-mark").length`)).toBe(0);

  // Appearance themes (sepia and console) update iframe colours.
  const bg = () => app.run<string>(`return ${FRAME}.defaultView.getComputedStyle(${FRAME}.documentElement).backgroundColor`);
  await app.run(`
    const view = ${LEAF}.view.reader.view;
    await view.setAppearance({ theme: "sepia", fontSize: 1.1, font: "", weight: null, lineSpacing: null, margin: 0.5, hyphenate: false, zoom: 1, crop: false, originalColors: false });
  `);
  await expect.poll(bg).toBe("rgb(244, 236, 216)");
  await app.run(`
    const view = ${LEAF}.view.reader.view;
    await view.setAppearance({ theme: "console", fontSize: 1.1, font: "", weight: null, lineSpacing: null, margin: 0.5, hyphenate: false, zoom: 1, crop: false, originalColors: false });
  `);
  await expect.poll(bg).toBe("rgb(12, 15, 12)");

  // Iframe keydown forwards to the container and propagates preventDefault.
  const forwarded = await app.run<{ seen: string[]; cancelled: boolean }>(`
    const container = ${LEAF}.view.contentEl.querySelector(".ver-book");
    const seen = [];
    const onKey = e => { seen.push(e.key); if (e.key === "Escape") e.preventDefault(); };
    container.addEventListener("keydown", onKey);
    const ev = new KeyboardEvent("keydown", { key: "Escape", cancelable: true, bubbles: true });
    ${FRAME}.body.dispatchEvent(ev);
    container.removeEventListener("keydown", onKey);
    return { seen, cancelled: ev.defaultPrevented };
  `);
  expect(forwarded).toEqual({ seen: ["Escape"], cancelled: true });
});
