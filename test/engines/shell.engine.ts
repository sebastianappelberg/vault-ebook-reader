// The reader around a made-up book, with real layout. Not how a view shows a book: that is in the views' own files.
import { describe, expect, it } from "vitest";
import { ENGINES, openPage } from "./harness.ts";

describe.each(ENGINES)("%s", engine => {
  it("shows a book, and highlights what is selected", async () => {
    const book = await openPage(engine);
    await book.load("shell.page.ts");
    await book.page.waitForFunction(() => window.shell?.reader.book);
    expect(await book.page.evaluate(() => window.testing.has("He counted the steps"))).toBe(true);
    await book.page.evaluate(() => window.shell.view.select("He counted the steps"));
    await book.press("Highlight");
    await expect.poll(() => book.page.evaluate(() => window.shell.view.highlights.map(({ quote }) => quote))).toEqual(["He counted the steps"]);
    expect(await book.page.evaluate(() => window.shell.store.all.map(({ title }) => title))).toEqual(["The Lighthouse That Wasn't"]);
    expect(await book.page.evaluate(() => window.shell.notices)).toEqual([]);
    expect(book.errors).toEqual([]);
  });
});
