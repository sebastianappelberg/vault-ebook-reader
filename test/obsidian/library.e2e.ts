// The library in a real Obsidian.
import { createHash } from "node:crypto";
import { afterEach, expect, it } from "vitest";
import { EPUB, fixture, PDF, UNIQUE } from "../fixtures/books.ts";
import { openApp, type App } from "./app.ts";

const SERVICES = `app.plugins.plugins["vault-ebook-reader"].services`;
let app: App;
afterEach(() => {
  expect(app.errors).toEqual([]);
  expect(app.requests).toEqual([]);
});

it("knows the vault's books, reads them without a view, and opens them", async () => {
  app = await openApp({ books: [EPUB.file, PDF.file], files: { "Mine.md": "Mine" } });
  await app.until("Obsidian to know the books", `return ${SERVICES}.library.books().length === 2`);
  const paths = await app.run<string[]>(`return ${SERVICES}.library.books().map(({ path }) => path).sort()`);
  expect(paths).toEqual(["Books/" + PDF.file, "Books/" + EPUB.file].sort());
  const infos = await app.run(`
    const infos = {};
    for (const { path, format } of ${SERVICES}.library.books()) {
      const file = await (await ${SERVICES}.openBookFile(format))(await app.vault.readBinary(app.vault.getFileByPath(path)));
      infos[format] = await file.info();
      file.destroy();
    }
    return infos;`);
  expect(infos).toMatchObject({ epub: { title: EPUB.title, author: EPUB.author }, pdf: { title: PDF.title, author: PDF.author } });

  const hash = createHash("sha256").update(fixture(PDF.file)).digest("hex");
  const path = await app.run<string>(`return ${SERVICES}.library.find("${hash}")`);
  expect(path).toBe("Books/" + PDF.file);
  expect(await app.run(`return await ${SERVICES}.highlights.notes()`)).toEqual([]);
  const tabs = () => app.run(`return app.workspace.getLeavesOfType("vault-ebook-reader").length`);
  for (let i = 0; i < 2; i++) { // the second time, in the tab that it has
    await app.run(`await ${SERVICES}.openBook(${JSON.stringify(path)})`);
    await app.until("the book's text", `return testing.has(${JSON.stringify(UNIQUE)})`);
    expect(await tabs()).toBe(1);
  }
  await app.run(`await ${SERVICES}.openBook("Books/gone.pdf")`);
  expect((await app.notices()).join()).toContain("Books/gone.pdf isn't in the vault any more");
});

it("opens the library tab, indexes books in the background, restores across restart, and opens books and menus", async () => {
  app = await openApp({ books: [EPUB.file, PDF.file] });
  const libraryTabs = () => app.run<number>(`return app.workspace.getLeavesOfType("vault-ebook-library").length`);

  // Open via command, then ribbon, then services.openLibrary(): always reuses one tab
  expect(await app.command("open-library")).toBe(true);
  await app.until("the library UI", `return document.querySelectorAll(".ver-book-card").length === 2`);
  await app.press("Open library");
  await app.run(`await ${SERVICES}.openLibrary()`);
  expect(await libraryTabs()).toBe(1);

  // Background indexer fills in real EPUB/PDF metadata & hashes once library tab is open
  await app.until("books to be indexed", `
    const books = ${SERVICES}.library.books();
    return books.length === 2 && books.every(b => !!b.sha256);`);
  const indexed = await app.run(`return ${SERVICES}.library.books().map(({ format, title, author }) => ({ format, title, author })).sort((a, b) => a.format.localeCompare(b.format))`);
  expect(indexed).toEqual([
    { format: "epub", title: EPUB.title, author: EPUB.author },
    { format: "pdf", title: PDF.title, author: PDF.author },
  ]);

  expect(await app.run(`return await ${SERVICES}.highlights.notes()`)).toEqual([]);

  // Toggle List view, check Quotes tab, switch back to Books
  await app.press("List view");
  await app.until("list rows", `return document.querySelectorAll(".ver-book-row").length === 2`);
  await app.press("Quotes");
  await app.until("quotes pane", `return document.querySelector(".ver-quotes-list, .ver-library-empty")`);
  await app.press("Books");

  // Open the native menu from the keyboard.
  await app.run(`document.querySelector('[aria-label="Actions for ${EPUB.title}"]').focus()`);
  for (const type of ["keyDown", "keyUp"]) await app.cdp("Input.dispatchKeyEvent", { type, key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: type === "keyDown" ? "\r" : "" });
  await app.until("native menu", `return document.querySelector(".menu")`);
  const menuItems = await app.run<string[]>(`return [...document.querySelectorAll(".menu-item")].map(e => e.textContent.trim())`);
  expect(menuItems).toContain("To Read");
  expect(menuItems).toContain("Reading Now");
  expect(menuItems).toContain("Have Read");
  expect(menuItems).toContain("Favorite");
  expect(menuItems).toContain("Show in file list");
  await app.press("Show in file list");
  await app.until("menu closes", `return !document.querySelector(".menu")`);

  await app.press(`Actions for ${EPUB.title}`);
  await app.press("Reading Now");
  await app.until("Reading Now saved", `return (await ${SERVICES}.highlights.notes())[0]?.shelf === "reading-now"`);
  await app.press("Reading Now");
  await app.until("only the chosen book", `return document.querySelectorAll(".ver-book-row").length === 1 && testing.control(${JSON.stringify(EPUB.title)})`);

  // Library menu -> Import from ReadEra starts without uncaught errors
  await app.press("Library menu");
  await app.until("library menu", `return document.querySelector(".menu")`);
  await app.press("Import from ReadEra");

  // Restart Obsidian: library tab is restored automatically
  await app.restart();
  await app.until("restored library tab", `return app.workspace.getLeavesOfType("vault-ebook-library").length === 1 && document.querySelectorAll(".ver-book-row, .ver-book-card").length === 1 && document.querySelector(".ver-shelf-tabs [aria-pressed=true]").textContent === "Reading Now"`);

  const note = await app.run<string>(`return (await ${SERVICES}.highlights.notes())[0].path`);
  const saved = app.read(note);
  expect(saved).toContain("status: reading-now");
  // Clicking a book opens it in the reader tab
  await app.press(EPUB.title);
  await app.until("book opened from library", `return testing.has(${JSON.stringify(UNIQUE)})`);
  expect(app.read(note)).toBe(saved);
});

it("fits cleanly on mobile emulation", async () => {
  app = await openApp({ books: [EPUB.file, PDF.file] });
  await app.emulateMobile("phone");
  expect(await app.command("open-library")).toBe(true);
  await app.until("library on mobile", `return document.querySelectorAll(".ver-book-card, .ver-book-row").length === 2`);
  const overflow = await app.run<boolean>(`
    const lib = document.querySelector(".ver-library");
    return lib.scrollWidth > lib.clientWidth + 1;`);
  expect(overflow).toBe(false);
});

it.each(["mouse", "touch"])("dismisses a library menu with one outside %s press and accepts the next", async input => {
  app = await openApp({ books: [EPUB.file, PDF.file] });
  if (input === "touch") await app.cdp("Emulation.setTouchEmulationEnabled", { enabled: true });
  await app.command("open-library");
  await app.until("both covers", `return testing.control(${JSON.stringify(EPUB.title)}) && testing.control(${JSON.stringify(PDF.title)})`);
  // Keep the grid visible while counting all attempts to open a book.
  await app.run(`window.opened = []; ${SERVICES}.openBook = async path => window.opened.push(path)`);
  const actions = `Actions for ${EPUB.title}`;
  const press = async (label: string) => {
    const place = await app.until<{ x: number; y: number }>(label, label === "space" ? `
      const r = document.querySelector(".ver-library").getBoundingClientRect();
      const x = r.right - 45, y = r.bottom - 80;
      return document.elementFromPoint(x,y).closest(".ver-library") && { x, y };` : `return testing.control(${JSON.stringify(label)})`);
    if (input === "mouse") await app.click(place);
    else await app.tap(place);
  };
  const closed = () => app.until("dismissed", 'return !document.querySelector(".menu")');
  const open = async () => {
    await press(actions);
    await app.until("book menu", 'return document.querySelector(".menu .menu-item")');
  };
  for (const target of ["space", actions, "Favorites", PDF.title, EPUB.title]) {
    await open();
    await press(target);
    await closed();
    expect(await app.run('return document.querySelector(".ver-shelf-tabs [aria-pressed=true]").textContent')).toBe("All");
    expect(await app.run("return window.opened")).toEqual([]);
    if (target === actions || target === "space") {
      await open();
      await expect.poll(async () => {
        for (const type of ["keyDown", "keyUp"]) await app.cdp("Input.dispatchKeyEvent", { type, key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
        return app.run('return document.querySelectorAll(".menu").length');
      }).toBe(0);
    } else if (target === "Favorites") {
      await press(target);
      await app.until("favorites", 'return document.querySelector(".ver-shelf-tabs [aria-pressed=true]").textContent === "Favorites"');
      await press("All");
    } else {
      await press(target);
      expect(await app.run("return window.opened.splice(0)")).toEqual(["Books/" + (target === EPUB.title ? EPUB.file : PDF.file)]);
    }
  }
});

it("releases the next press while a phone menu slides out after dismissal or activation", async () => {
  app = await openApp({ books: [EPUB.file] });
  await app.emulateMobile("phone");
  await app.command("open-library");
  const open = async () => {
    await app.press("Library menu");
    await app.until("phone menu", 'return document.querySelector(".menu .menu-item")');
  };
  await open();
  // Dispatch synchronously so the slide-out cannot complete between presses.
  expect(await app.run(`
    const target = document.querySelector(".ver-shelf-tabs button");
    const press = type => target.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, pointerType: "touch" }));
    return [press("pointerdown"), press("pointerup"), press("pointerdown")];
  `)).toEqual([false, false, true]);
  await app.until("dismissed", 'return !document.querySelector(".menu")');
  await open();
  expect(await app.run(`
    document.querySelector(".menu .menu-item:not(.is-label)").click();
    const sheet = document.querySelector(".ver-sheet");
    return sheet?.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true, pointerType: "touch" }));
  `)).toBe(true);
});
