// Moves highlights and reading progress over from a ReadEra backup.
import type { Plugin } from "obsidian";
import type { Services } from "../contract";
import { notBuilt } from "../shared";

/** Adds the import's command. Returns what starts it, for the library's menu. */
export function registerImport(_plugin: Plugin, _services: Services): () => Promise<void> {
  return async () => { throw notBuilt("The import from ReadEra"); }; // STAND-IN (Import)
}
