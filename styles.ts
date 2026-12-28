// styles.css is every CSS file in src, so that each part of the plugin has its own.
// Used by the build and by the harness page, so that a view is tested with the styles it is installed with.
import { globSync, readFileSync } from "node:fs";
import { join } from "node:path";

const root = import.meta.dirname;

/** Relative to the repository, with forward slashes, in the order in which they are joined. */
export function styleFiles(): string[] {
  return globSync("src/**/*.css", { cwd: root }).map(file => file.replaceAll("\\", "/")).sort();
}

export function styles(): string {
  return styleFiles().map(file => `/* ${file} */\n${readFileSync(join(root, file), "utf8").trim()}\n`).join("\n");
}
