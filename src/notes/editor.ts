// Hides the lines with the plugin's JSON in Live Preview. docs/full-design.md describes it under "Notes".
import type { Extension } from "@codemirror/state";

/** For every Markdown editor. `@codemirror/state` and `@codemirror/view` are Obsidian's own at run time. */
export const hideData = (): Extension => []; // STAND-IN (Storage)
