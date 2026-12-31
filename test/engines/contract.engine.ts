// What src/contract.ts promises, for both views in both engines. It doesn't depend on how a view is built;
// tests of one view's own behaviour belong in epub.engine.ts and pdf.engine.ts.
import { describe, expect, it } from "vitest";
import type { Highlight } from "../../src/contract.ts";
import { EPUB, PDF, REAL_EPUB, REAL_PDF, REPEATED, UNIQUE } from "../fixtures/books.ts";
import { ENGINES, openBook, openPage, type Harness } from "./harness.ts";

const collapsed = (text: string) => text.replace(/\s+/g, " ").trim();
const clean = (book: Harness) => {
  expect(book.errors).toEqual([]);
  expect(book.requests).toEqual([]);
};

/** The furthest that a highlight's first corner is from its text's. */
async function offset(book: Harness, id: string, quote: string) {
  await book.locate(quote);
  const [text] = await book.textRects(quote);
  const [drawn] = (await book.highlights())[id] ?? [];
  return drawn ? Math.max(Math.abs(drawn.left - text!.left), Math.abs(drawn.top - text!.top)) : Infinity;
}

describe.each(ENGINES)("%s", engine => {
  describe.each([EPUB, PDF])("$file", ({ file, title, author }) => {
    it("captures exactly what the mouse selects", async () => {
      const book = await openBook(engine, file);
      expect(book.info.title).toBe(title);
      expect(await book.capture()).toBeNull();
      expect(collapsed(await book.select(UNIQUE))).toBe(UNIQUE);
      const capture = (await book.capture())!;
      expect(capture.quote).toBe(UNIQUE);
      expect(capture.before.length).toBeGreaterThan(20);
      expect(capture.after.length).toBeLessThanOrEqual(40);
      expect(capture.pos).toBeGreaterThan(0);
      expect(capture.pos).toBeLessThan(0.3);
      await expect.poll(() => book.page.evaluate(() => window.harness.captures.at(-1)?.quote)).toBe(UNIQUE);

      await book.page.evaluate(() => window.harness.view!.clearSelection());
      expect(await book.capture()).toBeNull();
      await expect.poll(() => book.page.evaluate(() => window.harness.captures.at(-1))).toBeNull();
      clean(book);
    });

    it("shows a highlight on its text, also at another size", async () => {
      const book = await openBook(engine, file);
      const { highlight, placements } = await book.highlight(UNIQUE);
      expect(placements).toEqual([{ id: highlight.id, state: "exact" }]);
      await expect.poll(() => offset(book, highlight.id, UNIQUE)).toBeLessThan(3);
      await book.page.evaluate(() => window.harness.resize(1.5));
      await expect.poll(() => offset(book, highlight.id, UNIQUE)).toBeLessThan(3);
      await book.page.setViewportSize({ width: 500, height: 700 });
      await expect.poll(() => offset(book, highlight.id, UNIQUE)).toBeLessThan(3);

      await book.show([]);
      await expect.poll(async () => Object.keys(await book.highlights())).toEqual([]);
      clean(book);
    });

    it("finds highlights again whose position is wrong or missing, and says which it can't place", async () => {
      const book = await openBook(engine, file);
      const { highlight } = await book.highlight(UNIQUE);
      const other = await book.highlight(REPEATED);
      const make = (id: string, change: Partial<Highlight>): Highlight => ({ ...highlight, id, ...change });
      const placements = await book.show([
        make("same", {}),
        make("spaces", { quote: UNIQUE.replaceAll(" ", "  ") }),
        make("elsewhere", { at: other.highlight.at }),
        make("nowhere", { at: { start: "nonsense", end: "nonsense" } }),
        make("imported", { at: null, pos: null, before: "", after: "" }),
        make("lost", { quote: "These words are not in the book." }),
        make("lost too", { at: null, quote: "Nor are these." }),
      ]);
      expect(Object.fromEntries(placements.map(({ id, state }) => [id, state]))).toEqual({
        same: "exact", spaces: "exact", elsewhere: "moved", nowhere: "moved", imported: "moved", lost: "unplaced", "lost too": "unplaced",
      });
      for (const placement of placements) if (placement.state === "moved") expect(placement.at).toEqual(highlight.at);
      expect(placements.find(({ id }) => id === "elsewhere")).toHaveProperty("pos", expect.closeTo(highlight.pos!, 1));
      clean(book);
    });

    it("goes to a place far away and back", async () => {
      const book = await openBook(engine, file);
      const { highlight } = await book.highlight(UNIQUE);
      const onScreen = () => book.page.evaluate(id => {
        const box = window.testing.highlights()[id]?.[0];
        return !!box && box.top >= 0 && box.bottom <= innerHeight - 64;
      }, highlight.id);
      const [last] = await book.show([highlight, {
        ...highlight, id: "last", at: null, before: "", after: "", pos: 1, quote: file === EPUB.file ? "Short Chapter 20" : "8. The End",
      }]).then(placements => placements.filter(({ id }) => id === "last"));
      expect(last?.state).toBe("moved");
      if (last?.state !== "moved") return;
      await book.page.evaluate(at => window.harness.view!.goTo(at), last.at);
      await expect.poll(onScreen).toBe(false);
      await book.page.evaluate(at => window.harness.view!.goTo(at), highlight.at!);
      await expect.poll(onScreen).toBe(true);
      clean(book);
    });

    it("goes to a position that is given alone, as a saved place is", async () => {
      const book = await openBook(engine, file);
      const { highlight } = await book.highlight(UNIQUE);
      await book.locate(REPEATED);
      await book.page.evaluate(async point => {
        await window.harness.view!.goTo(0);
        await window.harness.view!.goTo(point);
      }, highlight.at!.start);
      await expect.poll(() => book.page.evaluate(id => window.testing.highlights()[id]?.[0]?.top ?? -1, highlight.id)).toBeGreaterThan(0);
      clean(book);
    });

    it("still knows the place when its tab is hidden, as that is when it is saved", async () => {
      const book = await openBook(engine, file);
      const places = await book.page.evaluate(async () => {
        const view = window.harness.view!;
        const told: number[] = [];
        await view.goTo(0.5);
        const shown = view.place()!.pos;
        view.onPlace(({ pos }) => told.push(pos));
        document.querySelector<HTMLElement>("#book")!.style.display = "none";
        const hidden = view.place()!.pos;
        await new Promise(resolve => setTimeout(resolve, 500)); // what was still to be told of the scrolling
        return { shown, all: [hidden, ...told, view.place()!.pos] };
      });
      expect(places.shown).toBeGreaterThan(0.3);
      // Somewhere on that screen, which is a good part of so short a book.
      for (const pos of places.all) expect(Math.abs(pos - places.shown)).toBeLessThan(0.06);
      clean(book);
    });

    it("tells about the book without a view, and rejects a damaged file with a message", async () => {
      const book = await openPage(engine);
      const [info, message] = await book.page.evaluate(async ([kind, file]) => {
        const { harness } = window;
        const open = await harness.openFile(kind, await harness.read(file));
        const info = await open.info();
        open.destroy();
        open.destroy();
        return [info, await harness.openFile(kind, new TextEncoder().encode("not a book").buffer).then(() => "opened", error => String(error.message))] as const;
      }, [file === PDF.file ? "pdf" : "epub", file] as const);
      expect(info).toMatchObject({ title, author });
      expect(message).not.toBe("opened");
      expect(message).not.toBe("");
      clean(book);
    });

    it("can be destroyed twice, and while opening", async () => {
      const book = await openBook(engine, file);
      const left = await book.page.evaluate(async ([kind, file]) => {
        const { harness } = window;
        harness.view!.destroy();
        harness.view!.destroy();
        const data = await harness.read(file);
        const view = harness.create(kind);
        const opening = view.open(data, harness.appearance).catch(() => {}); // either is fine
        view.destroy();
        await opening;
        return document.querySelector("#book")!.childElementCount;
      }, [file === PDF.file ? "pdf" : "epub", file] as const);
      expect(left).toBe(0);
      clean(book);
    });

    it("rejects a damaged file with a message", async () => {
      const book = await openPage(engine);
      const message = await book.page.evaluate(kind =>
        window.harness.create(kind).open(new TextEncoder().encode("not a book").buffer, window.harness.appearance).then(() => "opened", error => String(error.message)),
      file === PDF.file ? "pdf" as const : "epub" as const);
      expect(message).not.toBe("opened");
      expect(message).not.toBe("");
    });
  });

  // The PDF has no title of its own. The shell uses the file's name then.
  it.each([[REAL_EPUB.file, "The Strange Case of Dr. Jekyll and Mr. Hyde"], [REAL_PDF.file, ""]])("opens the real book %s", async (file, title) => {
    const book = await openBook(engine, file);
    expect(book.info.title.replaceAll("\u00a0", " ")).toBe(title);
    clean(book);
  });
});
