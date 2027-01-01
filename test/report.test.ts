// @vitest-environment jsdom
// The test report, which the owner may paste anywhere: it must not name what is read.
import { strToU8, zipSync } from "fflate";
import { expect, it, vi } from "vitest";
import { openArchive } from "../src/epub/archive";
import { engineOf, testReport } from "../src/shell/report";
import { lastErrors, logError } from "../src/ui";

const logged = (error: unknown) => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  logError("The highlight was NOT saved", error);
  expect(warn).toHaveBeenCalledOnce(); // with all of it, on the owner's own screen
  warn.mockRestore();
  return lastErrors().at(-1)!.replace(/^\d\d:\d\d:\d\d The highlight was NOT saved: /, "");
};

it("names no file of a damaged EPUB", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const data = zipSync({
    "META-INF/container.xml": strToU8(`<container xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles>
      <rootfile full-path="My Secret Diary.package" media-type="application/oebps-package+xml"/></rootfiles></container>`),
    "My Secret Diary.package": strToU8("<package><metadata></package>"),
  });
  await expect(openArchive(new Uint8Array(data).buffer)).rejects.toThrow("the EPUB is damaged");
  expect(String(warn.mock.calls[0]![1])).toContain("My Secret Diary.package"); // so the name was there to be told
  expect(lastErrors().at(-1)).toMatch(/^\d\d:\d\d:\d\d the package of the EPUB can't be read: Error$/);
  warn.mockRestore();
});

it("keeps nothing of an error that can be a name", () => {
  const secret = "My Secret Diary.package";
  expect(logged(new Error(secret))).toBe("Error");
  expect(logged(new TypeError(`"${secret}" cannot be parsed as a URL.`))).toBe("TypeError");
  expect(logged(new Error(`the folder ${secret} can't be read`, { cause: Object.assign(new Error(secret), { code: "EACCES" }) }))).toBe("Error, from Error EACCES");
  expect(logged({ name: secret, message: secret, code: secret, stack: `at /home/${secret}:1:2` })).toBe("Error");
  expect(logged(secret)).toBe("string");
  expect(logged(null)).toBe("object");
});

it("keeps the places in the code", () => {
  const error = new RangeError("Secret");
  error.stack = `RangeError: Secret
    at a.b (plugin:vault-ebook-reader:12:3456)
    at c (app://obsidian.md/lib/pdfjs/pdf.min.mjs:1:20)
    at d (app://obsidian.md/app.js:3:40)
    at /home/bob/Secret.js:5:6`;
  expect(logged(error)).toBe("RangeError (main.js:12:3456, pdf.min.mjs:1:20, app.js:3:40)");
});

it("keeps the last 20 errors", () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  for (let i = 0; i < 25; i++) logError(`page ${i} can't be drawn`, null);
  warn.mockRestore();
  expect(lastErrors()).toHaveLength(20);
  expect(lastErrors()[0]).toMatch(/ page 5 can't be drawn: object$/);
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
    plugin: "0.1.0", obsidian: "1.16.2", platform: { isMobileApp: true, isMobile: true, isPhone: true, isIosApp: true }, touch: true,
    window: {
      navigator: { userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko)" },
      screen: { width: 390, height: 844 }, innerWidth: 390, innerHeight: 844, devicePixelRatio: 3,
    } as Window,
    book: { format: "pdf", size: 32_100_000, zoom: 1.15, opening: 1234, exact: 3, moved: 1, unplaced: 2, unreadable: 0, width: 390, height: 540 },
    errors: ["12:00:00 page 4 can't be drawn: Error (main.js:1:2)"],
  };
  expect(testReport(facts)).toBe(`Vault Ebook Reader 0.1.0, Obsidian 1.16.2
Platform: iOS app, phone layout, iOS 17.5
Web view: WebKit 605.1.15
Screen: 390 × 844, density 3, window 390 × 844
Touch used: yes
Book: PDF, 32.1 MB, opened in 1.2 s
Zoom: 115 %, book area 390 × 540
Highlights: 4 placed (1 of them found again by their text), 2 unplaced, 0 unreadable
Last errors: 1
12:00:00 page 4 can't be drawn: Error (main.js:1:2)
`);
  expect(testReport({ ...facts, book: null, errors: [] })).toMatch(/\nBook: none open\nLast errors: none\n$/);
});
