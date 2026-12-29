// What this device knows about the vault's book files, and the tab that shows them.
import type { Plugin } from "obsidian";
import type { Library, Services } from "../contract";
import { formatOf, notBuilt } from "../shared";
import { BookFinder } from "./find";

export function createLibrary({ app }: Plugin, _openBookFile: Services["openBookFile"]): Library {
  const finder = new BookFinder(app);
  return {
    // STAND-IN (Library): only what Obsidian knows of the files. Nothing is read, so nothing ever changes.
    books: () => app.vault.getFiles().flatMap(({ path, basename, extension, stat }) => {
      const format = formatOf(extension);
      return format ? [{
        path, format, size: stat.size, added: stat.ctime, title: basename, author: "", language: "", sha256: null, cover: null, problem: null,
      }] : [];
    }),
    onChange: () => () => {}, // STAND-IN (Library)
    find: async sha256 => (await finder.find(sha256))?.path ?? null,
    learn: () => {}, // STAND-IN (Library)
    pause: () => () => {}, // STAND-IN (Library): there is no reading in the background yet
  };
}

/** Adds the library's tab, icon and commands. Returns what opens it. */
export function registerLibrary(_plugin: Plugin, _services: Services): () => Promise<void> {
  return async () => { throw notBuilt("The library"); }; // STAND-IN (Library)
}
