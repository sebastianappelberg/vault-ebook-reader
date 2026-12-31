// The rules of docs/design.md that can be read from the source.
import { globSync, readFileSync } from "node:fs";
import { posix } from "node:path";
import { describe, expect, it } from "vitest";

const files = globSync("src/**/*.ts").map(file => file.replaceAll("\\", "/")).sort();
const json = (file: string) => JSON.parse(readFileSync(file, "utf8"));

/** What a file imports: packages by name, and our own files by their path. */
function imports(file: string): string[] {
  const source = readFileSync(file, "utf8");
  return [...source.matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)["']([^"'\s]+)["']/g)]
    .map(([, name]) => (name!.startsWith(".") ? posix.join(posix.dirname(file), name!) : name!));
}

/** What each part may import besides its own files. The first match counts. */
const ALLOWED: [part: string, allowed: RegExp][] = [
  ["src/contract.ts", /^$/],
  ["src/anchor/", /^$/],
  ["src/shared/", /^(src\/contract$|@noble\/hashes\/)/],
  ["src/ui/", /^src\/contract$/],
  ["src/epub/", /^(src\/(contract|anchor|shared|ui)(\/|$)|vendor\/foliate-js\/|@noble\/hashes\/)/],
  ["src/pdf/", /^src\/(contract|anchor|shared|ui)(\/|$)/],
  ["src/notes/editor.ts", /^(obsidian$|@codemirror\/(state|view)$|src\/(contract|shared|ui)(\/|$)|src\/notes\/format$)/],
  ["src/notes/format.ts", /^src\/contract$/],
  ["src/notes/", /^(obsidian$|src\/(contract|shared|ui)(\/|$))/],
  // Not each other, nor the reader: they get what they need as `Services`.
  ["src/library/", /^(obsidian$|src\/(contract|anchor|shared|ui)(\/|$))/],
  ["src/import/", /^(obsidian$|src\/(contract|anchor|shared|ui)(\/|$)|vendor\/foliate-js\/zip\.js$)/],
  ["src/", /^(obsidian$|@noble\/hashes\/|src\/)/], // so no Node, no Electron
];

describe("imports", () => {
  it.each(files)("%s", file => {
    const [part, allowed] = ALLOWED.find(([part]) => file.startsWith(part))!;
    const own = (name: string) => part.endsWith("/") && name.startsWith(part);
    expect(imports(file).filter(name => !own(name) && !allowed.test(name))).toEqual([]);
  });
});

it("the source never uses the network", () => {
  for (const file of files) {
    expect(readFileSync(file, "utf8"), file).not.toMatch(/\b(fetch|requestUrl|request|XMLHttpRequest|WebSocket|sendBeacon)\s*\(/);
  }
});

it("src/contract.ts is the one in docs/design.md", () => {
  const design = readFileSync("docs/design.md", "utf8").match(/```ts\n([^]*?)```/)![1];
  expect(readFileSync("src/contract.ts", "utf8").endsWith(design!)).toBe(true);
});

it("every stand-in names the part that will replace it", () => {
  for (const file of files) {
    for (const [line] of readFileSync(file, "utf8").matchAll(/^.*STAND-IN.*$/gm)) {
      if (file !== "src/shared/standIn.ts") expect(line, file).toMatch(/\/\/ STAND-IN \((Storage|EPUB|PDF|Reader|Library|Import)\)/);
    }
  }
});

it("the versions agree, and the plugin runs on mobile", () => {
  const manifest = json("manifest.json");
  expect(manifest).toMatchObject({ id: "vault-ebook-reader", name: "Vault Ebook Reader", isDesktopOnly: false });
  expect(json("package.json").version).toBe(manifest.version);
  expect(json("versions.json")[manifest.version]).toBe(manifest.minAppVersion);
});
