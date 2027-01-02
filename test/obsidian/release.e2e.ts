// What the owner meets first with a release: the notes of 0.0.1, and a new vault with the books that come along.
import { copyFileSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { parseNote } from "../../src/notes/format.ts";
import { EPUB, FIXTURES, fixture, LARGE_PDF, PDF, REAL_EPUB, REAL_PDF, REPEATED, UNIQUE } from "../fixtures/books.ts";
import { largePdf } from "../fixtures/generate.ts";
import type { Place } from "../support/page.ts";
import { openApp, PLUGIN, type App } from "./app.ts";

const json = JSON.stringify;
let app: App;
afterEach(() => {
  expect(app.errors).toEqual([]);
  expect(app.requests).toEqual([]);
});

/** Goes to a highlight, clear of the bars, and clicks it, which shows its bar. */
async function choose(path: string, id: string) {
  const reader = `app.workspace.getLeavesOfType("vault-ebook-reader")[0].view.reader`;
  await app.run(`await app.plugins.plugins["vault-ebook-reader"].services.openBook(${json(path)}, { highlight: ${json(id)} })`);
  const place = await app.until<Place>("the highlight clear of the bars", `
    const box = testing.highlights()[${json(id)}]?.[0], x = box?.left + 20, y = (box?.top + box?.bottom) / 2;
    return document.elementFromPoint(x, y)?.closest(".ver-book") && { x, y }`);
  await app.click(place);
  await app.until("the bar of this highlight", `return ${reader}.selectedHighlight?.id === ${json(id)} && testing.control("Delete")`);
}

// The released 0.0.1 wrote these notes in Obsidian: a sentence, one that the book has several times, and one that goes
// over two chapters or pages. They must stay as they are.
it.each([
  { name: "an EPUB", file: EPUB.file, title: EPUB.title, old: "sample-epub.md", across: EPUB.acrossChapters.from, fresh: EPUB.nested },
  { name: "a PDF", file: PDF.file, title: PDF.title, old: "sample-pdf.md", across: PDF.acrossPages.from, fresh: PDF.ligatures.text },
])("goes on with the note that 0.0.1 wrote for $name", async ({ file, title, old, across, fresh }) => {
  const before = fixture("notes-0.0.1/" + old).toString(), path = `Book notes/${title}.md`;
  const read = (note: string) => parseNote(note).entries.map(({ highlight }) => highlight);
  const was = read(before), now = () => read(app.read(path)!);
  const id = (start: string) => was.find(({ quote }) => quote.startsWith(start))!.id;
  app = await openApp({ books: [file], files: { [path]: before } });

  // All three are there, on their text.
  await app.openBook("Books/" + file, UNIQUE);
  for (const text of [UNIQUE, REPEATED, across]) {
    await app.locate(text);
    await app.until(`the highlight on "${text}"`, `
      const box = testing.highlights()[${json(id(text))}]?.[0];
      for (let nth = 0, rects; box && (rects = testing.textRects(${json(text)}, nth)).length; nth++) {
        if (Math.abs(rects[0].left - box.left) < 3 && Math.abs(rects[0].top - box.top) < 3) return true;
      }`);
  }
  // Only the shelf changes, even once the place is saved.
  await expect.poll(() => app.files().filter(file => file.startsWith("Book notes/Reading places/"))).toHaveLength(1);
  await expect.poll(() => app.read(path)).toBe(before.replace("\n---\n", "\nstatus: reading-now\n---\n"));

  // A new one goes into the same note, between the old ones, which stay as they are.
  const added = await app.highlight(fresh);
  await expect.poll(() => now().map(highlight => highlight.id)).toHaveLength(4);
  expect(now().filter(highlight => highlight.id !== added)).toEqual(was);
  expect(app.files().filter(file => file.endsWith(".md") && !file.startsWith("Book notes/Reading places/"))).toEqual([path]);

  await choose("Books/" + file, id(UNIQUE));
  await app.press("Comment");
  await app.sheet();
  await app.type("Said of an old one.");
  await app.press("Save");
  await app.noSheet();
  const commented = was.map(highlight => (highlight.id === id(UNIQUE) ? { ...highlight, comment: "Said of an old one." } : highlight));
  await expect.poll(() => now().filter(highlight => highlight.id !== added)).toEqual(commented);

  await choose("Books/" + file, id(across));
  await app.press("Delete");
  await expect.poll(() => now().filter(highlight => highlight.id !== added)).toEqual(commented.filter(highlight => highlight.id !== id(across)));
  expect(app.read(path)).not.toContain(id(across));
  await app.screenshot("release updated " + file);
});

it("begins in an empty vault, and opens every book that comes with the release", async () => {
  app = await openApp();
  // `npm run test:obsidian` has just built these as a release does.
  const release = ["main.js", "styles.css", "manifest.json"].map(file => readFileSync(join(app.vault, ".obsidian/plugins", PLUGIN, file), "utf8"));
  for (const text of release) expect(text).not.toMatch(/\bsrc\/|sourceMappingURL|harness|vitest/);
  expect(release.join("").length).toBeLessThan(1_000_000);

  expect(await app.command("open-library")).toBe(true);
  await app.until("the empty library", `return document.querySelector(".ver-library-empty")?.textContent === "No EPUB or PDF books in this vault yet."`);
  await app.screenshot("release empty library");
  expect(app.files()).toEqual([]);

  const books = [
    [EPUB.file, UNIQUE], [PDF.file, UNIQUE], [REAL_EPUB.file, REAL_EPUB.text], [REAL_PDF.file, "Drawbridge Operation Regulation"], ["large-test-book.pdf", LARGE_PDF.line(1)],
  ] as const;
  mkdirSync(join(app.vault, "Books"));
  for (const [file] of books) copyFileSync(file === "large-test-book.pdf" ? largePdf() : join(FIXTURES, file), join(app.vault, "Books", file));
  for (const [file, text] of books) {
    await app.openBook("Books/" + file, text);
    await app.screenshot("release " + file);
    await app.press("Library");
    await app.until("the library", `return app.workspace.activeLeaf.view.getViewType() !== "vault-ebook-reader"`);
  }
  await app.until("all books to be known", `
    const books = app.plugins.plugins["vault-ebook-reader"].services.library.books();
    return books.length === ${books.length} && books.every(book => book.sha256 && !book.problem)`);
  await app.screenshot("release library");
  await expect.poll(() => app.files().filter(path => path.startsWith("Book notes/") && !path.startsWith("Book notes/Reading places/"))
    .map(path => app.read(path)?.match(/^status: (.+)$/m)?.[1])).toEqual(books.map(() => "reading-now"));
});
