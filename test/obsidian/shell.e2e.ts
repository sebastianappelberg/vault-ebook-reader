// The shell: opening, the bar, links, restart and the phone's layout. Holds for any view and any store.
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { EPUB, fixture, PDF, UNIQUE } from "../fixtures/books.ts";
import { makePdf, text } from "../pdf-files.ts";
import { openApp, type App } from "./app.ts";

const VIEW = `app.workspace.getLeavesOfType("vault-ebook-reader")`;
const collapsed = (text: string) => text.replace(/\s+/g, " ").trim();
/** The middle of the first line of a text. */
async function onText(text: string) {
  const { start } = await app.locate(text);
  return { x: start.x + 20, y: start.y };
}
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

  await app.click(await onText(UNIQUE));
  await app.press("Delete");
  await app.until("the highlight to go", `return !Object.keys(testing.highlights()).length`);
  expect(await app.message()).toBe("");
  expect(readFileSync(join(app.vault, "Books", file)).equals(fixture(file))).toBe(true); // the book is untouched
});

it("has no command that removes a highlight, as only the owner can point at one", async () => {
  app = await openApp({ books: [EPUB.file] });
  await app.openBook("Books/" + EPUB.file, UNIQUE);
  await app.highlight(UNIQUE);
  expect(await app.command("copy-test-report")).toBe(true); // so this is how ours are found
  const ours = await app.run<string[]>(`return Object.keys(app.commands.commands).filter(id => id.startsWith("vault-ebook-reader:"))`);
  expect(ours).toContain("vault-ebook-reader:open-in-reader");
  expect(ours.filter(id => /remove|delete|last/.test(id))).toEqual([]);
});

it("leaves PDFs to Obsidian unless asked", async () => {
  app = await openApp({ books: [PDF.file] });
  await app.until("Obsidian to know the book", `return !!app.vault.getFileByPath("Books/${PDF.file}")`);
  await app.run(`await app.workspace.getLeaf().openFile(app.vault.getFileByPath("Books/${PDF.file}"))`);
  expect(await app.run(`return app.workspace.activeLeaf.view.getViewType()`)).toBe("pdf");
  expect(app.files().filter(path => path.endsWith(".md"))).toEqual([]);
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
  await expect.poll(() => app.read(`Book notes/${PDF.title}.md`)).toContain("status: reading-now");
});

it("says so when a file isn't a book", async () => {
  app = await openApp({ files: { "Books/broken.epub": "not a zip" } });
  await app.until("Obsidian to know it", `return !!app.vault.getFileByPath("Books/broken.epub")`);
  await app.run(`await app.workspace.getLeaf().openFile(app.vault.getFileByPath("Books/broken.epub"))`);
  await app.until("the message", `return document.querySelector(".ver-message.is-error")`);
  expect(await app.message()).toMatch(/^This book couldn't be opened: /);
  expect((await app.notices()).join()).toContain("couldn't be opened");

  expect(app.files().filter(name => name.endsWith(".md"))).toEqual([]);

  // There is no view to report taps, so entering full screen must leave the exit reachable.
  await app.press("Full screen");
  await app.press("Exit full screen");
  await app.until("the tab to leave full screen", `return !document.querySelector(".ver-fullscreen-leaf")`);

  // The whole file has arrived by now: the same tab opens it.
  writeFileSync(join(app.vault, "Books/broken.epub"), fixture(EPUB.file));
  await app.until("Obsidian to know it", `return app.vault.getFileByPath("Books/broken.epub").stat.size > 100`);
  await app.run(`await app.plugins.plugins["vault-ebook-reader"].services.openBook("Books/broken.epub")`);
  await app.until("the book's text", `return testing.has(${JSON.stringify(UNIQUE)})`);
  await expect.poll(() => app.read(`Book notes/${EPUB.title}.md`)).toContain("status: reading-now");
  expect(await app.message()).toBe("");
  app.errors.length = 0; // a view may log the reason
});

it("opens a link to a highlight, in a book that is closed and has been moved", async () => {
  // The book's note links to the book, so Obsidian would ask whether to update the link, and wait.
  app = await openApp({ books: [EPUB.file, PDF.file], files: { ".obsidian/app.json": `{"alwaysUpdateLinks":true}` } });
  await app.openBook("Books/" + EPUB.file, UNIQUE);
  const id = await app.highlight(UNIQUE);
  await app.press("More");
  await app.press("Have Read");
  const path = `Book notes/${EPUB.title}.md`;
  await expect.poll(() => app.read(path)).toContain("status: have-read");
  await app.run(`${VIEW}.forEach(leaf => leaf.detach());
    await app.fileManager.renameFile(app.vault.getFileByPath("Books/${EPUB.file}"), "Moved.epub")`);
  const hash = createHash("sha256").update(fixture(EPUB.file)).digest("hex");
  const link = `obsidian://vault-ebook-reader?book=${hash}&highlight=${id}`;
  const onScreen = `const box = testing.highlights()["${id}"]?.[0]; return box && box.top > 0 && box.bottom < innerHeight;`;
  await app.followLink(link);
  await app.until("the highlight on screen", onScreen);
  expect(await app.run(`return ${VIEW}[0].view.file.path`)).toBe("Moved.epub");
  await app.until("the finished shelf", `return ${VIEW}[0].view.reader.shelf === "have-read"`);
  expect(app.read(path)).toContain("status: have-read");

  // Now it is open: the same tab scrolls back.
  await app.locate("Short Chapter 20", 0);
  await app.followLink(link);
  await app.until("the highlight on screen again", onScreen);
  expect(await app.run(`return ${VIEW}.length`)).toBe(1);

  await app.followLink(`obsidian://vault-ebook-reader?book=${"0".repeat(64)}`);
  await app.until("the notice", `return [...document.querySelectorAll(".notice")].some(e => e.innerText.includes("isn't in the vault"))`);
});

it("keeps a comment that can't be saved on screen, and in a notice once the book is closed", async () => {
  app = await openApp({ books: [EPUB.file] });
  await app.openBook("Books/" + EPUB.file, UNIQUE);
  await app.select(UNIQUE);
  await app.run(`app.plugins.plugins["vault-ebook-reader"].services.highlights.add = async () => { throw new Error("read-only"); }`);
  await app.press("Comment");
  await app.sheet();
  await app.type("My only copy");
  await app.press("Save");
  await app.until("the message", `return document.querySelector(".ver-comment-error").textContent.includes("read-only")`);
  await app.screenshot("comment-failed");
  await app.press("Copy text");
  await app.until("the copy", `return await navigator.clipboard.readText() === "My only copy"`);
  await app.run(`await navigator.clipboard.writeText(""); ${VIEW}[0].detach()`);
  await app.noSheet();

  const middle = (selector: string): Promise<{ x: number; y: number }> => app.until(selector, `
    const element = document.querySelector(${JSON.stringify(selector)});
    const before = element?.getBoundingClientRect();
    await sleep(150);
    const box = element?.getBoundingClientRect();
    if (!box?.width || before.x !== box.x || before.y !== box.y) return;
    const x = box.x + box.width / 2, y = box.y + box.height / 2;
    return element.contains(document.elementFromPoint(x, y)) && { x, y };`);
  await app.until("the notice", `return document.querySelector(".notice .ver-unsaved-text")?.textContent === "My only copy"`);
  await app.screenshot("comment-notice");
  await app.run(`
    window.noticeClicks = [];
    document.addEventListener("click", e => {
      window.noticeClicks.push([e.target.tagName, e.target.className, e.clientX, e.clientY]);
    }, true);`);
  await app.click(await middle(".notice .ver-unsaved-text"));
  const copy = ".notice .ver-unsaved-text + button";
  const point = await middle(copy);
  const right = await app.run<number>(`return document.querySelector("${copy}").getBoundingClientRect().right`);
  await app.click({ x: right + 3, y: point.y }); // a near miss
  await app.click(await middle(copy));
  await expect.poll(() => app.run(`return { copied: await navigator.clipboard.readText() === "My only copy", clicks: window.noticeClicks }`))
    .toMatchObject({ copied: true });
  await new Promise(resolve => setTimeout(resolve, 11_000)); // longer than other notices stay
  expect((await app.notices()).join()).toContain("The comment couldn't be saved: read-only");
  await app.click(await middle(copy)); // still there to be tapped
  await app.click(await middle(copy + " + button"));
  await app.until("the notice to go", `return !document.querySelector(".notice .ver-unsaved-text")`);
  expect(app.files().filter(name => name.endsWith(".md") && !name.includes("Reading places/"))).toEqual([`Book notes/${EPUB.title}.md`]);
  expect(app.read(`Book notes/${EPUB.title}.md`)).not.toContain("My only copy");
  app.errors.length = 0;
});

it("changes a comment in the note, and shows what is stored after a failure was given up", async () => {
  app = await openApp({ books: [EPUB.file] });
  await app.openBook("Books/" + EPUB.file, UNIQUE);
  await app.select(UNIQUE);
  const note = () => readdirSync(join(app.vault, "Book notes")).filter(name => name.endsWith(".md")).map(name => app.read("Book notes/" + name)).join();
  const comment = () => app.run<string>(`return document.querySelector(".ver-comment-input").value`);
  // Written, but reported as failed, and the note can't be read right after that.
  await app.run(`
    const store = app.plugins.plugins["vault-ebook-reader"].services.highlights, { add, load } = store;
    store.add = async (...args) => {
      store.add = add;
      await add(...args);
      store.load = async () => { store.load = load; throw new Error("busy"); };
      throw new Error("answer lost");
    }`);
  await app.press("Comment");
  await app.sheet();
  await app.type("First words");
  await app.press("Save");
  await app.until("the message", `return document.querySelector(".ver-comment-error").textContent.includes("answer lost")`);
  await app.press("Close without saving");
  await app.noSheet();
  await app.until("the bar of the highlight", `return !document.querySelector(".ver-action-bar.is-highlight").classList.contains("is-hidden")`);
  await app.press("Comment");
  await app.sheet();
  expect(await comment()).toBe("First words");
  await app.press("Close");
  await app.noSheet();
  expect(note()).toContain("> First words");

  await app.press("Comment");
  await app.sheet();
  await app.run(`document.querySelector(".ver-comment-input").value = "Other words\\nand more "`);
  await app.press("Save");
  await app.noSheet();
  await expect.poll(note).toContain("> Other words\n> and more ");
  expect(note()).not.toContain("First words");
  await app.press("Comment");
  await app.sheet();
  expect(await comment()).toBe("Other words\nand more ");
  app.errors.length = 0; // the failure above
});

it("shows a comment that was changed in the note, and replaces it only when asked", async () => {
  app = await openApp({ books: [EPUB.file] });
  await app.openBook("Books/" + EPUB.file, UNIQUE);
  await app.select(UNIQUE);
  await app.press("Comment");
  await app.sheet();
  await app.type("First words");
  const path = await app.run<string>(`
    const { reader } = ${VIEW}[0].view;
    window.dispatchEvent(new Event("pagehide")); // saves, and the sheet stays
    while (!reader.highlights.length) await new Promise(resolve => setTimeout(resolve, 50));
    return (await app.plugins.plugins["vault-ebook-reader"].services.highlights.notes())[0].path`);
  app.write(path, app.read(path)!.replace("First words", "Words of another device"));
  await app.until("Obsidian to read it", `return (await app.vault.cachedRead(app.vault.getFileByPath(${JSON.stringify(path)}))).includes("another device")`);
  await app.type(", and more");
  await app.press("Save");
  await app.until("the other comment", `return document.querySelector(".ver-comment-theirs").textContent === "Words of another device"`);
  await app.screenshot("comment-changed-elsewhere");
  expect(app.read(path)).toContain("> Words of another device");
  await app.press("Replace with mine");
  await app.noSheet();
  await expect.poll(() => app.read(path)).toContain("> First words, and more");
  app.errors.length = 0; // the refusal
});

it("gives a window its bars back when a tab in full screen moves to another one, and listens there (F53)", async () => {
  app = await openApp({ books: [EPUB.file] });
  await app.openBook("Books/" + EPUB.file, UNIQUE);
  const hidden = `document.body.matches(":has(.ver-fullscreen-leaf)")`;
  await app.press("Full screen");
  expect(await app.run(`return ${hidden}`)).toBe(true);
  await app.run(`app.workspace.moveLeafToPopout(${VIEW}[0])`);
  await app.until("the tab in the other window", `return ${VIEW}[0].view.containerEl.ownerDocument !== document`);
  const popout = `${VIEW}[0].view.containerEl.ownerDocument`;
  await app.until("the book there", `return ${VIEW}[0].view.contentEl.querySelector("iframe")?.contentDocument?.body?.innerText.trim()`);
  expect(await app.run(`return ${hidden}`)).toBe(false);
  expect(await app.run(`return ${popout}.body.matches(":has(.ver-fullscreen-leaf)")`)).toBe(true);
  await app.run(`document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`);
  expect(await app.run(`return ${VIEW}[0].view.reader.fullScreen`)).toBe(true);
  await app.run(`${popout}.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`);
  expect(await app.run(`return ${VIEW}[0].view.reader.fullScreen`)).toBe(false);
  expect(await app.run(`return ${hidden}`)).toBe(false);

  // Before the five seconds are over.
  const places = () => app.files().filter(path => path.startsWith("Book notes/Reading places/")).map(path => app.read(path)).join();
  expect(places()).toBe("");
  await app.run(`await ${VIEW}[0].view.reader.goToPos(0.5)`);
  await app.run(`${popout}.defaultView.dispatchEvent(new Event("pagehide"))`);
  await expect.poll(places, { timeout: 3000 }).toMatch(/ [45]\d % %%/);
});

it("opens the book again after a restart", async () => {
  app = await openApp({ books: [EPUB.file] });
  await app.openBook("Books/" + EPUB.file, UNIQUE);
  const note = `Book notes/${EPUB.title}.md`;
  await expect.poll(() => app.read(note)).toContain("status: reading-now");
  const saved = app.read(note);
  await app.restart();
  expect(app.read(note)).toBe(saved);
  await app.until("the book's text", `return testing.has(${JSON.stringify(UNIQUE)})`);
  expect(await app.run(`return ${VIEW}.map(leaf => leaf.view.file.path)`)).toEqual(["Books/" + EPUB.file]);
});

it("changes the size through Appearance, and the highlight stays on its text", async () => {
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
  await app.press("Appearance");
  await app.sheet();
  expect(await app.run(`return document.querySelector(".ver-sheet-layer")?.classList.contains("is-clear")`)).toBe(true);
  await app.run(`
    const input = document.querySelector('.ver-sheet input[aria-label="Font size"]');
    input.value = "1.5";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));`);
  await app.press("Close");
  await app.noSheet();
  await expect.poll(height).toBeGreaterThan(before * 1.3);
  await expect.poll(misplaced).toBeLessThan(2);
});

it("keeps reader actions out of the native header menu", async () => {
  app = await openApp({ books: [EPUB.file] });
  await app.openBook("Books/" + EPUB.file, UNIQUE);
  await app.press("More options");
  const menu = await app.until<string>("the file menu", `return document.querySelector(".menu")?.innerText`);
  expect(menu).not.toContain("Open in reader");
  expect(menu).not.toContain("Full screen");
  expect(menu).toContain("Rename");
});

it("keeps full screen out of the reader overflow menu", async () => {
  app = await openApp({ books: [EPUB.file] });
  await app.openBook("Books/" + EPUB.file, UNIQUE);
  await app.press("More");
  const menu = await app.until<string>("the reader menu", `return document.querySelector(".menu")?.innerText`);
  expect(menu).toContain("Open book note");
  expect(menu).not.toContain("Full screen");
  expect(menu).not.toContain("Rename");
});

it("keeps full-bleed layout, enters/exits full screen, opens Panel and goes to the library", async () => {
  app = await openApp({ books: [EPUB.file], files: { "Note.md": "Another tab" } });
  await app.openBook("Books/" + EPUB.file, UNIQUE);

  // Full-bleed book container matches the full tab size when entering full screen.
  const rect = (sel: string) => app.run<{ width: number; height: number }>(`
    const r = document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect();
    return { width: r.width, height: r.height };`);

  await app.press("Full screen");
  await expect.poll(() => app.run<boolean>(`return document.body.matches(":has(.ver-fullscreen-leaf)")`)).toBe(true);
  expect(await rect(".ver-book")).toEqual(await rect(".view-content.ver-reader"));

  // Leaving the tab restores Obsidian chrome.
  await app.run(`await app.workspace.getLeaf("tab").openFile(app.vault.getFileByPath("Note.md"))`);
  await expect.poll(() => app.run<boolean>(`return document.body.matches(":has(.ver-fullscreen-leaf)")`)).toBe(false);

  expect(await app.command("toggle-full-screen")).toBe(false);

  // Return to reader and exit full screen via Escape.
  await app.run(`await app.workspace.revealLeaf(${VIEW}[0]); app.workspace.setActiveLeaf(${VIEW}[0], { focus: true });`);
  expect(await app.command("toggle-full-screen")).toBe(true);
  await expect.poll(() => app.run<boolean>(`return document.body.matches(":has(.ver-fullscreen-leaf)")`)).toBe(true);
  for (const type of ["keyDown", "keyUp"]) {
    await app.cdp("Input.dispatchKeyEvent", { type, key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  }
  await expect.poll(() => app.run<boolean>(`return document.body.matches(":has(.ver-fullscreen-leaf)")`)).toBe(false);

  // Panel opens Contents side sheet.
  await app.press("Contents");
  const panel = await app.sheet();
  expect(panel.narrow).toBe(false);
  await app.press("Close");
  await app.noSheet();

  // Library button invokes services.openLibrary(), which opens it.
  await app.run(`
    const s = app.plugins.plugins["vault-ebook-reader"].services;
    const orig = s.openLibrary;
    window.__verLib = { called: 0, resolved: false, restore: () => { s.openLibrary = orig; } };
    s.openLibrary = async () => {
      window.__verLib.called++;
      await orig();
      window.__verLib.resolved = true;
    };
  `);
  try {
    await app.press("Library");
    await expect.poll(async () => {
      const state = await app.run<{ called: number; resolved: boolean }>(
        `return { called: window.__verLib.called, resolved: window.__verLib.resolved }`
      );
      return state.called === 1 && state.resolved;
    }).toBe(true);
  } finally {
    await app.run(`window.__verLib?.restore(); delete window.__verLib;`);
  }
});

it.each(["phone", "tablet"] as const)("works with touch in Obsidian's mobile interface on a %s", async device => {
  app = await openApp({ books: [EPUB.file] });
  await app.emulateMobile(device);
  await app.openBook("Books/" + EPUB.file, UNIQUE);

  // Normal reader controls must be visible and reachable immediately on mobile without tapping the book.
  await app.press("Appearance");
  await app.sheet();
  await app.press("Close");
  await app.noSheet();
  for (const label of ["Library", "Contents", "Search", "More"]) {
    expect(await app.run<boolean>(`return !!testing.control(${JSON.stringify(label)})`)).toBe(true);
  }

  // The exit returns with both bars on a plain tap inside the EPUB frame.
  await app.press("Full screen");
  await expect.poll(() => app.run<boolean>(`return document.body.matches(":has(.ver-fullscreen-leaf)")`)).toBe(true);
  await app.until("both bars and the exit to hide", `
    return document.querySelectorAll(".ver-top-bar.is-hidden, .ver-bottom-bar.is-hidden").length === 2 &&
      !testing.control("Exit full screen")`);
  await app.tap(await onText(UNIQUE));
  await app.until("both bars to return", `
    return document.querySelectorAll(".ver-top-bar:not(.is-hidden), .ver-bottom-bar:not(.is-hidden)").length === 2 &&
      !!testing.control("Exit full screen")`);
  await app.press("Exit full screen");
  await expect.poll(() => app.run<boolean>(`return document.body.matches(":has(.ver-fullscreen-leaf)")`)).toBe(false);
  await expect.poll(() => app.run<boolean>(`return !!testing.control("Appearance")`)).toBe(true);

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
  await app.run(`testing.selectByScript(${JSON.stringify(UNIQUE)})`);
  await across((await app.button()).y);
  await expect.poll(sidebar).toBe(true);
});

it("previews the position across the usable track before jumping and returning", async () => {
  app = await openApp({ books: [EPUB.file] });
  await app.openBook("Books/" + EPUB.file, UNIQUE);
  const { left, width, y } = await app.until<{ left: number; width: number; y: number }>("chapter ticks", `
    const track = document.querySelector(".ver-position-track");
    if (track?.querySelectorAll("span").length > 2) {
      const r = track.getBoundingClientRect();
      return { left: r.left, width: r.width, y: r.top + r.height / 2 };
    }`);
  await app.mouse("mousePressed", { x: left, y });
  for (const fraction of [0.5, 1, 0, 0.75]) {
    const x = left + fraction * width;
    await app.mouse("mouseMoved", { x, y }, true);
    await expect.poll(() => app.run<number>(`
      const fill = document.querySelector(".ver-position-fill");
      const thumb = fill.querySelector(".ver-slider-thumb").getBoundingClientRect();
      const track = fill.parentElement.getBoundingClientRect();
      if (Math.abs(thumb.top + thumb.height / 2 - track.top - track.height / 2) > 0.1) return -1;
      return thumb.left + thumb.width / 2;
    `)).toBeCloseTo(x, -1);
    expect(await app.run('return document.querySelector(".ver-percent").textContent')).toBe(Math.round(fraction * 100) + " %");
    expect(await app.run('return document.querySelector(".ver-bottom-info .ver-chapter").textContent')).toBeTruthy();
    expect(await app.run('return document.querySelector(".ver-jump-back").offsetWidth')).toBe(0);
  }
  await app.mouse("mouseReleased", { x: left + width * 0.75, y });
  await app.until("the destination", 'return parseInt(document.querySelector(".ver-percent").textContent) > 60 && !testing.has(' + JSON.stringify(UNIQUE) + ')');
  await app.press("Jump back");
  await app.until("the first chapter", 'return testing.has(' + JSON.stringify(UNIQUE) + ') && !document.querySelector(".ver-jump-back").offsetWidth');
});

it("drags one page at a time by touch in a long PDF on a narrow screen", async () => {
  const file = "Books/Long.pdf";
  const pdf = makePdf(Array.from({ length: 1501 }, (_, i) => ({ content: text("Sheet " + (i + 1), 60, 700) + text("Footer", 60, 42) })));
  app = await openApp({ files: { [file]: pdf } });
  await app.emulateMobile("phone");
  await app.openBook(file, "Sheet 1");
  const { x, y } = await app.until<{ x: number; y: number }>("position thumb", `
    const thumb = document.querySelector(".ver-position-fill .ver-slider-thumb")?.getBoundingClientRect();
    if (thumb?.width && document.querySelector(".ver-page").textContent === "1 / 1501")
      return { x: thumb.left + thumb.width / 2, y: thumb.top + thumb.height / 2 };`);
  const page = () => app.run<string>('return document.querySelector(".ver-page").textContent');
  const touch = (type: string, dx?: number) => app.cdp("Input.dispatchTouchEvent", {
    type, touchPoints: dx === undefined ? [] : [{ x: x + dx, y, id: 0 }],
  });
  await touch("touchStart", 0);
  await touch("touchMove", 12);
  await expect.poll(page).toBe("2 / 1501");
  await touch("touchCancel");
  await expect.poll(page).toBe("1 / 1501");
  await touch("touchStart", 0);
  await touch("touchMove", 12);
  await expect.poll(page).toBe("2 / 1501");
  await touch("touchMove", 24);
  await expect.poll(page).toBe("3 / 1501");
  await touch("touchEnd");
  await app.until("the third page", 'return testing.has("Sheet 3") && document.querySelector(".ver-jump-back").offsetWidth');
  expect(await page()).toBe("3 / 1501");
  // Wait out Chromium's post-drag touch cooldown so the tap on Jump back produces a click.
  await new Promise(resolve => setTimeout(resolve, 400));
  await app.press("Jump back");
  await expect.poll(page).toBe("1 / 1501");
});

it("keeps PDF and EPUB action bars unstacked, unclipped, and with hidden Adjust on areas around Comment", async () => {
  app = await openApp({ books: [PDF.file, EPUB.file] });
  await app.run(`app.workspace.leftSplit.collapse(); app.workspace.rightSplit?.collapse?.();`);

  const measureBar = () => app.run<{
    chromeHeight: number;
    visibleModes: string[];
    overflowX: boolean;
    adjustDisplay: string | null;
    tooSmall: string[];
  }>(`
    const root = [...document.querySelectorAll(".ver-reader")].find(e => e.offsetParent) ?? document.querySelector(".ver-reader");
    const chrome = root.querySelector(".ver-bottom-chrome");
    const modes = [...chrome.querySelectorAll(".ver-action-bar, .ver-mode-bar")]
      .filter(el => getComputedStyle(el).display !== "none");
    const active = modes[0];
    const btns = active ? [...active.querySelectorAll("button")].filter(b => getComputedStyle(b).display !== "none") : [];
    const adjust = active?.querySelector('button[aria-label="Adjust"]') ?? null;
    return {
      chromeHeight: Math.round(chrome.getBoundingClientRect().height * 10) / 10,
      visibleModes: modes.map(el => el.className),
      overflowX: active ? active.scrollWidth > active.clientWidth + 1 : false,
      adjustDisplay: adjust ? getComputedStyle(adjust).display : null,
      tooSmall: btns
        .filter(b => { const r = b.getBoundingClientRect(); return r.width < 43.5 || r.height < 43.5; })
        .map(b => b.getAttribute("aria-label") || b.textContent),
    };
  `);
  const escape = async () => {
    for (const type of ["keyDown", "keyUp"] as const) {
      await app.cdp("Input.dispatchKeyEvent", { type, key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    }
  };

  // --- PDF: desktop 1024x800, short+narrow 420x450, narrow 360x800 ---
  await app.openBook("Books/" + PDF.file, UNIQUE);
  await app.highlight(UNIQUE);

  // Create an area highlight on page 1.
  await app.press("More");
  await app.press("Highlight area");
  await app.until("area pick", `return !!document.querySelector(".ver-pdf-pick")`);
  const pageBox = await app.run<{ left: number; top: number }>(`
    const r = document.querySelector(".ver-pdf-page").getBoundingClientRect();
    return { left: r.left, top: r.top };
  `);
  await app.drag({ x: pageBox.left + 40, y: pageBox.top + 300 }, { x: pageBox.left + 160, y: pageBox.top + 360 });
  await app.until("area highlight", `return Object.keys(testing.highlights()).length >= 2`);

  // 1. PDF selection -> Comment (wait > 600ms grace while open) -> Close without saving -> selectionBar dismissed.
  await app.select("Page 1");
  await app.until("sel bar", `return !document.querySelector(".ver-action-bar.is-selection").classList.contains("is-hidden")`);
  await app.press("Comment");
  await app.sheet();
  await new Promise(r => setTimeout(r, 800));
  await app.press("Close");
  await app.noSheet();
  await expect.poll(() => measureBar().then(m => m.visibleModes)).toEqual([]);

  // 2. Tap PDF text highlight: single bar, unchanged height before/during/after Comment, Adjust visible.
  await app.locate(UNIQUE);
  await app.click(await onText(UNIQUE));
  await app.until("hl bar", `return !document.querySelector(".ver-action-bar.is-highlight").classList.contains("is-hidden")`);
  const pdfBefore = await measureBar();
  expect(pdfBefore.visibleModes).toHaveLength(1);
  expect(pdfBefore.overflowX).toBe(false);
  expect(pdfBefore.tooSmall).toEqual([]);
  expect(pdfBefore.adjustDisplay).not.toBe("none");

  await app.press("Comment");
  await app.sheet();
  expect(await measureBar()).toMatchObject({ chromeHeight: pdfBefore.chromeHeight, visibleModes: pdfBefore.visibleModes });
  await app.press("Close");
  await app.noSheet();
  expect(await measureBar()).toMatchObject({ chromeHeight: pdfBefore.chromeHeight, visibleModes: pdfBefore.visibleModes });

  // Short + narrow viewport (420x450) must not clip horizontally.
  await app.cdp("Emulation.setDeviceMetricsOverride", { width: 420, height: 450, deviceScaleFactor: 1, mobile: false });
  await expect.poll(() => measureBar().then(m => m.overflowX)).toBe(false);
  expect((await measureBar()).tooSmall).toEqual([]);
  // Narrow viewport (360x800).
  await app.cdp("Emulation.setDeviceMetricsOverride", { width: 360, height: 800, deviceScaleFactor: 1, mobile: false });
  await expect.poll(() => measureBar().then(m => m.overflowX)).toBe(false);
  expect((await measureBar()).tooSmall).toEqual([]);
  await app.cdp("Emulation.setDeviceMetricsOverride", { width: 1024, height: 800, deviceScaleFactor: 1, mobile: false });
  await escape();
  await expect.poll(() => measureBar().then(m => m.visibleModes)).toEqual([]);

  // 3. PDF area highlight: Adjust must be hidden (display: none), height unchanged around Comment.
  const areaPt = await app.run<{ x: number; y: number }>(`
    const all = Object.values(testing.highlights());
    const r = all[all.length - 1][0];
    return { x: (r.left + r.right) / 2, y: (r.top + r.bottom) / 2 };
  `);
  await app.click(areaPt);
  await app.until("area hl bar", `return !document.querySelector(".ver-action-bar.is-highlight").classList.contains("is-hidden")`);
  const areaBefore = await measureBar();
  expect(areaBefore.adjustDisplay).toBe("none");
  expect(areaBefore.chromeHeight).toBe(pdfBefore.chromeHeight);
  expect(areaBefore.tooSmall).toEqual([]);
  await app.press("Comment");
  await app.sheet();
  expect(await measureBar()).toMatchObject({ chromeHeight: areaBefore.chromeHeight, adjustDisplay: "none" });
  await app.press("Close");
  await app.noSheet();
  expect(await measureBar()).toMatchObject({ chromeHeight: areaBefore.chromeHeight, adjustDisplay: "none" });

  // --- EPUB desktop parity ---
  await app.run(`app.workspace.getLeavesOfType("vault-ebook-reader").forEach(l => l.detach())`);
  await app.openBook("Books/" + EPUB.file, UNIQUE);
  await app.highlight(UNIQUE);
  await app.click(await onText(UNIQUE));
  await app.until("epub hl bar", `return !document.querySelector(".ver-action-bar.is-highlight").classList.contains("is-hidden")`);
  const epubBefore = await measureBar();
  expect(epubBefore.chromeHeight).toBe(pdfBefore.chromeHeight);
  await app.press("Comment");
  await app.sheet();
  expect(await measureBar()).toMatchObject({ chromeHeight: epubBefore.chromeHeight, visibleModes: epubBefore.visibleModes });
  await app.press("Close");
  await app.noSheet();
  expect(await measureBar()).toMatchObject({ chromeHeight: epubBefore.chromeHeight, visibleModes: epubBefore.visibleModes });

  // --- Mobile phone emulation (Chromium touch emulation; not a real device) ---
  await app.emulateMobile("phone");
  await app.run(`await app.plugins.plugins["vault-ebook-reader"].services.openBook("Books/${PDF.file}")`);
  await app.until("mobile pdf text", `return testing.has(${JSON.stringify(UNIQUE)})`);
  await app.run(`testing.selectByScript("Page 1")`);
  await app.until("mobile sel bar", `return !document.querySelector(".ver-action-bar.is-selection").classList.contains("is-hidden")`);
  await app.press("Comment");
  await app.sheet();
  await new Promise(r => setTimeout(r, 800));
  await app.press("Close");
  await app.noSheet();
  await expect.poll(() => measureBar().then(m => m.visibleModes)).toEqual([]);

  await app.locate(UNIQUE);
  await app.tap(await onText(UNIQUE));
  await app.until("mobile hl bar", `return !document.querySelector(".ver-action-bar.is-highlight").classList.contains("is-hidden")`);
  const mobileBefore = await measureBar();
  expect(mobileBefore.visibleModes).toHaveLength(1);
  expect(mobileBefore.overflowX).toBe(false);
  expect(mobileBefore.tooSmall).toEqual([]);
  await app.press("Comment");
  await app.sheet();
  expect(await measureBar()).toMatchObject({ chromeHeight: mobileBefore.chromeHeight, visibleModes: mobileBefore.visibleModes });
  await app.press("Close");
  await app.noSheet();
  expect(await measureBar()).toMatchObject({ chromeHeight: mobileBefore.chromeHeight, visibleModes: mobileBefore.visibleModes });
});
