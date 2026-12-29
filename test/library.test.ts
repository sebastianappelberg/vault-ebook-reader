// The library: what it knows of the vault's books.
import { createHash } from "node:crypto";
import { expect, it, vi } from "vitest";

vi.mock("obsidian", () => ({}));
const { createLibrary } = await import("../src/library");

const file = (path: string, text: string) => ({
  path, text, basename: path.replace(/^.*\/|\.[^.]*$/g, ""), extension: path.split(".").pop()!, stat: { ctime: 5, mtime: 7, size: text.length },
});
function setup(...files: ReturnType<typeof file>[]) {
  const readBinary = vi.fn(async (file: { text: string }) => new TextEncoder().encode(file.text).buffer);
  const vault = { getFiles: () => files, getMarkdownFiles: () => [], readBinary };
  return { library: createLibrary({ app: { vault } } as never, async () => { throw new Error("not needed"); }), readBinary };
}

it("lists every EPUB and PDF, and nothing else", () => {
  const { library } = setup(file("Books/One.EPUB", "1"), file("two.pdf", "22"), file("note.md", ""));
  expect(library.books()).toMatchObject([
    { path: "Books/One.EPUB", format: "epub", title: "One", size: 1, added: 5, sha256: null }, { path: "two.pdf", format: "pdf", size: 2 }]);
});

it("finds a book by its hash, and reads each file only once", async () => {
  const { library, readBinary } = setup(file("a.epub", "a"), file("b.pdf", "b"));
  const sha256 = createHash("sha256").update("b").digest("hex");
  expect(await library.find(sha256)).toBe("b.pdf");
  expect(await library.find(sha256)).toBe("b.pdf");
  expect(await library.find("0".repeat(64))).toBeNull();
  expect(readBinary).toHaveBeenCalledTimes(2);
});
