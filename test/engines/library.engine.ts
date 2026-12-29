// The library with real layout. What it shows must not import `obsidian`, so that it can run here.
import { expect, it } from "vitest";
import { ENGINES, openPage } from "./harness.ts";

it.each(ENGINES)("%s: has made-up services", async engine => {
  const book = await openPage(engine);
  await book.load("library.page.ts");
  await book.page.waitForFunction(() => window.services);
  expect(await book.page.evaluate(() => window.services.library.books().map(({ title }) => title))).toEqual(["One", "Two"]);
  expect(book.errors).toEqual([]);
});
