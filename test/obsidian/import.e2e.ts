// The import from ReadEra in a real Obsidian. Backups here are made up: a real one is never committed.
import { afterEach, expect, it } from "vitest";
import { openApp, type App } from "./app.ts";

let app: App;
afterEach(() => {
  expect(app.errors).toEqual([]);
  expect(app.requests).toEqual([]);
});

it("writes nothing by itself", async () => {
  app = await openApp({ files: { "Mine.md": "Mine" } });
  await app.until("Obsidian to know the note", `return !!app.vault.getFileByPath("Mine.md")`);
  expect(app.files()).toEqual(["Mine.md"]);
});
