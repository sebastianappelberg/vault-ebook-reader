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
