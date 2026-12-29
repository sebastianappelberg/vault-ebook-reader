// @vitest-environment jsdom
// The test report, which the owner may paste anywhere: it must not name what is read.
import { expect, it, vi } from "vitest";
import { engineOf, testReport } from "../src/shell/report";
import { lastErrors, logError } from "../src/ui";
import { redact } from "../src/ui/log";

it.each([
  ["EACCES: permission denied, open '/storage/emulated/0/My Vault/Book notes/Bob's Diary.md'"],
  ["Book notes/My Secret Diary.md can't be read: EIO: i/o error"],
  ["its id is there more than once, in Secret/A.md and Diary B.md. Delete the other copies of it, or links to it, by hand"],
  ["the folder My Secret Diary can't be read: no access"],
  ["the folder Private/My Secret Diary can't be read: no access"],
  ["ENOENT: no such file or directory, stat 'C:\\Users\\Bob\\Secret Diary\\x'"],
  ["File does not exist: C:\\Users\\Bob\\Secret Diary\\x"],
  ['Unexpected token "Secret Diary" in JSON'],
  ["“Secret Diary” isn't valid"],
  ["Failed to load capacitor://localhost/_capacitor_file_/Secret%20Diary.epub?1"],
])("cuts names out of an error: %s", message => {
  for (const quotesCode of [false, true]) expect(redact(message, quotesCode)).not.toMatch(/secret|diary|bob|vault|private/i);
});

it("keeps what helps to find a fault", () => {
  expect(redact("the file isn't an EPUB, or it is damaged")).toBe("the file isn't an EPUB, or it is damaged");
  expect(redact("Cannot read properties of null (reading 'width')", true)).toBe("Cannot read properties of null (reading 'width')");
  expect(redact("EACCES: permission denied, open '/a/b.md'")).not.toBe("");
});

it("keeps the last 20 errors, with the place in main.js", () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  for (let i = 0; i < 25; i++) logError(`page ${i} can't be drawn`, new TypeError("x is null"));
  const error = Object.assign(new Error("denied, open '/v/Secret.md'"), { code: "EACCES" });
  error.stack = "Error\n    at a.b (plugin:vault-ebook-reader:12:3456)\n    at /home/bob/x";
  logError("The highlight was NOT saved", error);
  expect(warn).toHaveBeenCalledTimes(26);
  expect(lastErrors()).toHaveLength(20);
  expect(lastErrors()[0]).toMatch(/^\d\d:\d\d:\d\d page 6 can't be drawn: TypeError: x is null$/);
  expect(lastErrors().at(-1)).toMatch(/ The highlight was NOT saved: Error EACCES: …'? \(main\.js:12:3456\)$/);
});

it.each([
  ["Mozilla/5.0 (iPhone; CPU iPhone OS 17_5_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148", "iOS 17.5.1", "WebKit 605.1.15"],
  ["Mozilla/5.0 (Linux; Android 14; SM-X700 Build/UP1A; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/143.0.7499.34 Safari/537.36", "Android 14", "Chromium 143.0.7499.34"],
  ["Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) obsidian/1.16.2 Chrome/142.0.1 Electron/39 Safari/537.36", "Windows NT 10.0", "Chromium 142.0.1"],
  ["", "unknown system", "unknown web view"],
])("knows the system and the web view of %s", (userAgent, system, engine) => {
  expect(engineOf(userAgent)).toEqual({ system, engine });
});

it("reads like this", () => {
  const facts = {
    plugin: "0.0.1", obsidian: "1.16.2", platform: { isMobileApp: true, isMobile: true, isPhone: true, isIosApp: true }, touch: true,
    window: {
      navigator: { userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko)" },
      screen: { width: 390, height: 844 }, innerWidth: 390, innerHeight: 844, devicePixelRatio: 3,
    } as Window,
    book: { format: "pdf", size: 32_100_000, zoom: 1.15, opening: 1234, exact: 3, moved: 1, unplaced: 2, unreadable: 0, width: 390, height: 540 },
    errors: ["12:00:00 page 4 can't be drawn: Error: no memory"],
  };
  expect(testReport(facts)).toBe(`Vault Ebook Reader 0.0.1, Obsidian 1.16.2
Platform: iOS app, phone layout, iOS 17.5
Web view: WebKit 605.1.15
Screen: 390 × 844, density 3, window 390 × 844
Touch used: yes
Book: PDF, 32.1 MB, opened in 1.2 s
Zoom: 115 %, book area 390 × 540
Highlights: 4 placed (1 of them found again by their text), 2 unplaced, 0 unreadable
Last errors: 1
12:00:00 page 4 can't be drawn: Error: no memory
`);
  expect(testReport({ ...facts, book: null, errors: [] })).toMatch(/\nBook: none open\nLast errors: none\n$/);
});
