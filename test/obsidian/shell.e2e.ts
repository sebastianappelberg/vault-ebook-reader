// The shell: opening, the bar, links, restart and the phone's layout. Holds for any view and any store.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { EPUB, fixture, PDF, UNIQUE } from "../fixtures/books.ts";
import { openApp, type App } from "./app.ts";

const VIEW = `app.workspace.getLeavesOfType("vault-ebook-reader")`;
const collapsed = (text: string) => text.replace(/\s+/g, " ").trim();
let app: App;
afterEach(() => {
  expect(app.errors).toEqual([]);
  expect(app.requests).toEqual([]);
});

it.each([
  ["an EPUB", EPUB.file],
  ["a PDF", PDF.file],
])("highlights a selection in %s, and removes it again", async (_name, file) => {
  app = await openApp({ books: [file] });
  await app.openBook("Books/" + file, UNIQUE);
  expect(collapsed(await app.select(UNIQUE))).toBe(UNIQUE);
  const id = await app.highlight(UNIQUE);
  expect(id).toMatch(/^[0-9a-z]{10}$/);
  expect(await app.selectedText()).toBe("");
  expect(await app.message()).toBe("");

  expect(await app.command("remove-last-highlight")).toBe(true);
  await app.until("the highlight to go", `return !Object.keys(testing.highlights()).length`);
  expect(await app.command("remove-last-highlight")).toBe(false);
  expect(readFileSync(join(app.vault, "Books", file)).equals(fixture(file))).toBe(true); // the book is untouched
});

it("leaves PDFs to Obsidian unless asked", async () => {
  app = await openApp({ books: [PDF.file] });
  await app.until("Obsidian to know the book", `return !!app.vault.getFileByPath("Books/${PDF.file}")`);
  await app.run(`await app.workspace.getLeaf().openFile(app.vault.getFileByPath("Books/${PDF.file}"))`);
  expect(await app.run(`return app.workspace.activeLeaf.view.getViewType()`)).toBe("pdf");
  const path = `Books/${PDF.file}`;
  await app.run(`app.workspace.getLeavesOfType("file-explorer")[0].view.revealInFolder(app.vault.getFileByPath("${path}"))`);
  await app.until("the file in the list", `
    const title = document.querySelector('.nav-file-title[data-path="${path}"]');
    title?.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 100, clientY: 200 }));
    return !!title;`);
  await app.until("the menu", `
    const item = [...document.querySelectorAll(".menu-item")].find(e => e.innerText.trim() === "Open in reader");
    item?.click();
    return !!item;`);
  await app.until("the book's text", `return testing.has(${JSON.stringify(UNIQUE)})`);
});

it("says so when a file isn't a book", async () => {
  app = await openApp({ files: { "Books/broken.epub": "not a zip" } });
  await app.until("Obsidian to know it", `return !!app.vault.getFileByPath("Books/broken.epub")`);
  await app.run(`await app.workspace.getLeaf().openFile(app.vault.getFileByPath("Books/broken.epub"))`);
  await app.until("the message", `return document.querySelector(".ver-message.is-error")`);
  expect(await app.message()).toMatch(/^This book couldn't be opened: /);
  expect((await app.notices()).join()).toContain("couldn't be opened");
  app.errors.length = 0; // a view may log the reason
});

it("opens a link to a highlight, in a book that is closed and has been moved", async () => {
  // The book's note links to the book, so Obsidian would ask whether to update the link, and wait.
  app = await openApp({ books: [EPUB.file, PDF.file], files: { ".obsidian/app.json": `{"alwaysUpdateLinks":true}` } });
  await app.openBook("Books/" + EPUB.file, UNIQUE);
  const id = await app.highlight(UNIQUE);
  await app.run(`${VIEW}.forEach(leaf => leaf.detach());
    await app.fileManager.renameFile(app.vault.getFileByPath("Books/${EPUB.file}"), "Moved.epub")`);
  const hash = createHash("sha256").update(fixture(EPUB.file)).digest("hex");
  const link = `obsidian://vault-ebook-reader?book=${hash}&highlight=${id}`;
  const onScreen = `const box = testing.highlights()["${id}"]?.[0]; return box && box.top > 0 && box.bottom < innerHeight;`;
  await app.followLink(link);
  await app.until("the highlight on screen", onScreen);
  expect(await app.run(`return ${VIEW}[0].view.file.path`)).toBe("Moved.epub");

  // Now it is open: the same tab scrolls back.
  await app.locate("Short Chapter 20", 0);
  await app.followLink(link);
  await app.until("the highlight on screen again", onScreen);
  expect(await app.run(`return ${VIEW}.length`)).toBe(1);

  await app.followLink(`obsidian://vault-ebook-reader?book=${"0".repeat(64)}`);
  await app.until("the notice", `return [...document.querySelectorAll(".notice")].some(e => e.innerText.includes("isn't in the vault"))`);
});

it("opens the book again after a restart", async () => {
  app = await openApp({ books: [EPUB.file] });
  await app.openBook("Books/" + EPUB.file, UNIQUE);
  await app.restart();
  await app.until("the book's text", `return testing.has(${JSON.stringify(UNIQUE)})`);
  expect(await app.run(`return ${VIEW}.map(leaf => leaf.view.file.path)`)).toEqual(["Books/" + EPUB.file]);
});

it("changes the size, and the highlight stays on its text", async () => {
  app = await openApp({ books: [EPUB.file] });
  await app.openBook("Books/" + EPUB.file, UNIQUE);
  const id = await app.highlight(UNIQUE);
  const misplaced = async () => {
    await app.locate(UNIQUE);
    const text = await app.run<{ left: number; top: number }[]>(`return testing.textRects(${JSON.stringify(UNIQUE)})`);
    const [first] = (await app.highlights())[id]!;
    return Math.max(Math.abs(first!.left - text[0]!.left), Math.abs(first!.top - text[0]!.top));
  };
  expect(await misplaced()).toBeLessThan(2);
  const height = () => app.run<number>(`const [r] = testing.textRects(${JSON.stringify(UNIQUE)}); return r.bottom - r.top`);
  const before = await height();
  await app.run(`const larger = document.querySelectorAll(".ver-scale")[1]; for (let i = 0; i < 3; i++) larger.click()`);
  await expect.poll(height, { timeout: 5000 }).toBeGreaterThan(before * 1.3);
  await expect.poll(misplaced, { timeout: 5000 }).toBeLessThan(2);
});

it.each(["phone", "tablet"] as const)("works with touch in Obsidian's mobile interface on a %s", async device => {
  app = await openApp({ books: [EPUB.file] });
  await app.emulateMobile(device);
  await app.openBook("Books/" + EPUB.file, UNIQUE);
  await app.locate(UNIQUE);
  await app.run(`testing.selectByScript(${JSON.stringify(UNIQUE)})`);
  const button = await app.button(); // reachable, so not under the phone's navigation
  await app.screenshot(`shell-${device}`);
  await app.tap(button);
  await app.until("the highlight", `return Object.keys(testing.highlights()).length === 1`);

  // A swipe over the bar opens the sidebar, so these swipes are real. One in the book doesn't.
  const sidebar = () => app.run<boolean>(`return !app.workspace.leftSplit.collapsed`);
  if (await sidebar()) await app.run(`app.workspace.leftSplit.collapse()`);
  const book = await app.run<{ left: number; right: number; y: number }>(`
    const { left, right, top, bottom } = document.querySelector(".ver-book").getBoundingClientRect();
    return { left, right, y: (top + bottom) / 2 }`);
  const across = (y: number) => app.swipe({ x: book.left + 60, y }, { x: book.right - 40, y });
  await across(book.y);
  await new Promise(resolve => setTimeout(resolve, 700));
  expect(await sidebar()).toBe(false);
  await across(button.y);
  await expect.poll(sidebar, { timeout: 5000 }).toBe(true);
});
