// The way the owner tries the plugin on each device, from opening a book to the report. What the parts do in
// detail is tested in the other files.
import { cpSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { EPUB, PDF, UNIQUE } from "../fixtures/books.ts";
import { openApp, type App } from "./app.ts";

const LEAVES = `app.workspace.getLeavesOfType("vault-ebook-reader")`;
let app: App;
afterEach(() => {
  expect(app.errors).toEqual([]);
  expect(app.requests).toEqual([]);
});

const note = () => app.files().find(path => path.endsWith(".md"))!;
const entries = () => app.read(note())!.match(/^> \[!quote/gm)?.length ?? 0;

/** How far the outline of a highlight is from that of its text. */
const offset = (id: string, quote: string) => app.run<number>(`
  await testing.locate(${JSON.stringify(quote)});
  const edges = boxes => [Math.min(...boxes.map(b => b.left)), Math.min(...boxes.map(b => b.top)), Math.max(...boxes.map(b => b.right)), Math.max(...boxes.map(b => b.bottom))];
  const [a, b] = [edges(testing.textRects(${JSON.stringify(quote)}).filter(b => b.right > b.left)), edges(testing.highlights()["${id}"] ?? [])];
  return Math.max(...a.map((edge, i) => Math.abs(edge - b[i])));`);
const fits = (id: string, quote: string) => expect.poll(() => offset(id, quote).catch(() => Infinity)).toBeLessThan(2);

/** Drags from one end to the other. Both are near each other, but in different chapters or on different pages. */
async function selectAcross(from: string, to: string, backwards: boolean) {
  await app.locate(to);
  const { a, b } = await app.run<Record<"a" | "b", { x: number; y: number }>>(`
    const [first] = testing.textRects(${JSON.stringify(from)}), last = testing.textRects(${JSON.stringify(to)}).at(-1);
    return { a: { x: first.left + 1, y: (first.top + first.bottom) / 2 }, b: { x: last.right - 1, y: (last.top + last.bottom) / 2 } }`);
  await (backwards ? app.drag(b, a) : app.drag(a, b));
}

it.each([
  { name: "an EPUB", file: EPUB.file, across: EPUB.acrossChapters, between: /^So the first chapter ends here\. Nested Words Words can sit/ },
  { name: "a PDF", file: PDF.file, across: PDF.acrossPages, between: /^The road turned inland and Page 1 did not meet/ },
])("highlights in $name, and has them again everywhere", async ({ name, file, across, between }) => {
  app = await openApp({ books: [file], files: { ".obsidian/app.json": `{"alwaysUpdateLinks":true}` } });
  const path = "Books/" + file;
  await app.openBook(path, UNIQUE);
  const id = await app.highlight(UNIQUE);
  for (const backwards of [false, true]) {
    await selectAcross(across.from, across.to, backwards);
    await app.click(await app.button());
    await expect.poll(entries).toBe(backwards ? 3 : 2);
  }
  const quotes = [...app.read(note())!.matchAll(/^> \[!quote\|yellow\] ([^\r\n]*(?:\r?\n>(?! ?(?:---|%%))[^\r\n]*)*)/gm)].map(([, block]) => block!.replace(/\r?\n> ?/g, " ").replace(/\s+/g, " ").trim());
  expect(quotes.filter(quote => between.test(quote))).toHaveLength(2);
  await fits(id, UNIQUE);

  // Other sizes via Appearance sheet, and a narrower window.
  const isPdf = file.endsWith(".pdf");
  const sizeLabel = isPdf ? "Zoom" : "Font size";
  await app.press("Appearance");
  await app.sheet();
  for (const value of [1.4, 0.9, 1.15]) {
    await app.run(`
      const input = document.querySelector('.ver-sheet input[aria-label=${JSON.stringify(sizeLabel)}]');
      input.value = String(${value});
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.dispatchEvent(new Event("change", { bubbles: true }));`);
    await fits(id, UNIQUE);
  }
  await app.press("Close");
  await app.noSheet();
  await app.cdp("Emulation.setDeviceMetricsOverride", { width: 620, height: 700, deviceScaleFactor: 1, mobile: false });
  await fits(id, UNIQUE);
  await app.cdp("Emulation.clearDeviceMetricsOverride");

  // Everything moves, and the power goes.
  await app.run(`
    await app.vault.createFolder("Else");
    await app.fileManager.renameFile(app.vault.getFileByPath("${path}"), "Else/Moved ${file}");
    await app.fileManager.renameFile(app.vault.getFileByPath(${JSON.stringify(note())}), "Else/My own name.md");`);
  await app.kill();
  await app.start();
  await app.openBook("Else/Moved " + file, UNIQUE);
  await fits(id, UNIQUE);
  expect(entries()).toBe(3);

  // The note's link leads back to the tab that is open, which is then the one that commands are for.
  await app.run(`await app.workspace.getLeaf("tab").openFile(app.vault.getFileByPath("Else/My own name.md"), { state: { mode: "preview" } })`);
  const link = /obsidian:\S+/.exec(app.read(note())!.split("\n").find(line => line.includes("highlight=" + id))!)![0].replace(/\)$/, "");
  await app.followLink(link);
  await app.until("the highlight on screen", `const box = testing.highlights()["${id}"]?.[0]; return box?.right > 0 && box.top > 0 && box.bottom < innerHeight`);
  await app.until("the book's tab to be active", `return app.workspace.activeLeaf === ${LEAVES}[0] && ${LEAVES}.length === 1`);
  await app.screenshot("journey " + name);

  // The report names nothing.
  await app.run(`navigator.clipboard.writeText = async text => { window.copied = text; }`);
  expect(await app.command("copy-test-report")).toBe(true);
  const report = await app.until<string>("the report", `return window.copied`);
  expect(report).toMatch(/^Vault Ebook Reader \d+\.\d+\.\d+, Obsidian \d+\.\d+\.\d+\nPlatform: desktop app, desktop layout, /);
  expect(report).toMatch(new RegExp(`^Book: ${file.split(".")[1]!.toUpperCase()}, 0\\.\\d MB, opened in \\d+\\.\\d s$`, "m"));
  expect(report).toMatch(/^Highlights: 3 placed \(0 .*\), 0 unplaced, 0 unreadable\nLast errors: none$/m);
  expect(report).not.toMatch(/moved|own name|else|heron|sample|island|pages for/i);

  // Another device gets the same files.
  const first = app;
  app = await openApp();
  mkdirSync(join(app.vault, "Else"));
  cpSync(join(first.vault, "Else"), join(app.vault, "Else"), { recursive: true });
  await app.openBook("Else/Moved " + file, UNIQUE);
  await fits(id, UNIQUE);
  expect(first.errors).toEqual([]);
});

it("leaves room for the book, and for a phone's edges, when the phone is turned", async () => {
  app = await openApp({ books: [EPUB.file] });
  await app.emulateMobile("phone");
  await app.openBook("Books/" + EPUB.file, UNIQUE);
  await app.locate(UNIQUE);
  await app.run(`testing.selectByScript(${JSON.stringify(UNIQUE)})`);
  await app.button();
  // What an iPhone says when it lies on its side.
  await app.run(`for (const [side, size] of Object.entries({ top: 0, bottom: 21, left: 59, right: 59 })) document.body.style.setProperty("--safe-area-inset-" + side, size + "px")`);
  await app.cdp("Emulation.setDeviceMetricsOverride", { width: 844, height: 390, deviceScaleFactor: 2, mobile: true });
  await app.until("the text on screen", `
    const book = document.querySelector(".ver-book").getBoundingClientRect(), [text] = testing.textRects(${JSON.stringify(UNIQUE)});
    return book.height > 180 && text?.top > book.top && text.bottom < book.bottom`);
  await app.screenshot("journey phone turned");
  const { x } = await app.button(); // nothing covers it
  expect(x).toBeLessThan(844 - 59 - 64);
  expect(await app.run(`return [...document.querySelectorAll(".ver-action-bar.is-selection button")].every(button => {
    const { left, top, width, height } = button.getBoundingClientRect();
    return width >= 44 && height >= 44 && button.contains(document.elementFromPoint(left + width / 2, top + height / 2));
  })`)).toBe(true);
  await app.tap(await app.button());
  await app.until("the highlight", `return Object.keys(testing.highlights()).length === 1`);
  expect(await app.run(`return document.activeElement.matches("input, textarea, [contenteditable]")`)).toBe(false); // no keyboard
});
