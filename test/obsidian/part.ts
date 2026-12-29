import { build } from "esbuild";
import { join } from "node:path";

/** A file of src and all it imports as a script for `app.run`, which then has its exports as `part`. */
export async function bundlePart(file: string): Promise<string> {
  const { outputFiles } = await build({
    entryPoints: [join(import.meta.dirname, "../../src", file)], bundle: true, write: false, format: "iife", globalName: "part", target: "chrome110",
    external: ["obsidian"],
  });
  return outputFiles[0]!.text;
}
