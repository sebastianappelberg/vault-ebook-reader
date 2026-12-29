// The EPUB view in real Obsidian: what a plain page can't show.
import { afterEach, expect, it } from "vitest";
import { EPUB, UNIQUE } from "../fixtures/books.ts";
import { openApp, type App } from "./app.ts";

const LEAF = `app.workspace.getLeavesOfType("vault-ebook-reader")[0]`;
/** Found through the tab, as it may be in another window. */
const FRAME = `${LEAF}.view.contentEl.querySelector("iframe").contentDocument`;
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
  await expect.poll(onScreen, { timeout: 10000 }).toBe(true);
  await app.screenshot("epub-moved");
  expect(await app.select(UNIQUE)).toBe(UNIQUE);

  await app.run(`${FRAME}.before = true; app.workspace.moveLeafToPopout(${LEAF})`);
  await app.until("the book in the new window", `return ${LEAF}.view.contentEl.ownerDocument !== document
    && !${FRAME}.before && ${FRAME}.querySelector("ver-html")`);
  await expect.poll(onScreen, { timeout: 10000 }).toBe(true);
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
  await expect.poll(async () => Math.abs(await top() - before), { timeout: 5000 }).toBeLessThan(3);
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
    }, { timeout: 5000 }).toBe(true);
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
    const { left, right, top, bottom } = document.querySelector("iframe").getBoundingClientRect(); return { left, right, top, bottom }`);
  const y = (top + bottom) / 2;
  const closed = () => app.run<boolean>(`return app.workspace.leftSplit.collapsed && app.workspace.rightSplit.collapsed`);
  expect(await closed()).toBe(true);
  for (const [from, to] of [[left + 5, right - 20], [left + 60, right - 20], [right - 5, left + 20]] as const) {
    await app.swipe({ x: from, y }, { x: to, y });
    await new Promise(resolve => setTimeout(resolve, 600));
    expect(await closed()).toBe(true);
  }
  await app.swipe({ x: 200, y: bottom - 100 }, { x: 200, y: top + 100 });
  await expect.poll(scrolled, { timeout: 5000 }).toBeGreaterThan(100);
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
