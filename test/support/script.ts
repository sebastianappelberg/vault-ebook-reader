import { buildSync } from "esbuild";
import { join } from "node:path";

/** page.ts as a script that sets `window.testing`. */
export const PAGE_SCRIPT = buildSync({
  entryPoints: [join(import.meta.dirname, "page.ts")], bundle: true, write: false, format: "iife", globalName: "testing",
}).outputFiles[0]!.text + "\nwindow.testing = testing;";
