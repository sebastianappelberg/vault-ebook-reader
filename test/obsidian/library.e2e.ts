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

  // Toggle List view, check Quotes tab, switch back to Books
  await app.press("List view");
  await app.until("list rows", `return document.querySelectorAll(".ver-book-row").length === 2`);
  await app.press("Quotes");
  await app.until("quotes pane", `return document.querySelector(".ver-quotes-list, .ver-library-empty")`);
  await app.press("Books");

  // Book menu opens Obsidian's native .menu
  await app.press(`Actions for ${EPUB.title}`);
  await app.until("native menu", `return document.querySelector(".menu")`);
  const menuItems = await app.run<string[]>(`return [...document.querySelectorAll(".menu-item")].map(e => e.textContent.trim())`);
  expect(menuItems).toContain("To Read");
  expect(menuItems).toContain("Have Read");
  expect(menuItems).toContain("Favorite");
  expect(menuItems).toContain("Show in file list");
  await app.press("Show in file list");
  await app.until("menu closes", `return !document.querySelector(".menu")`);

  // Library menu -> Import from ReadEra handles stand-in or real import without uncaught errors
  await app.press("Library menu");
  await app.until("library menu", `return document.querySelector(".menu")`);
  await app.press("Import from ReadEra");

  // Restart Obsidian: library tab is restored automatically
  await app.restart();
  await app.until("restored library tab", `return app.workspace.getLeavesOfType("vault-ebook-library").length === 1 && document.querySelectorAll(".ver-book-row, .ver-book-card").length === 2`);

  // Clicking a book opens it in the reader tab
  await app.press(EPUB.title);
  await app.until("book opened from library", `return testing.has(${JSON.stringify(UNIQUE)})`);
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
