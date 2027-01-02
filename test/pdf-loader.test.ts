// @vitest-environment jsdom
import { expect, it, vi } from "vitest";
import { openPdfFile } from "../src/pdf/index.ts";

it.each([
  ["Mozilla/5.0 (Linux; Android 14; wv)", false],
  ["Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)", undefined],
  ["Mozilla/5.0 (X11; Linux x86_64)", undefined],
])("sets the PDF.js font policy for %s", async (userAgent, expected) => {
  using agent = vi.spyOn(window.navigator, "userAgent", "get").mockReturnValue(userAgent);
  const getDocument = vi.fn((_options: { useSystemFonts?: boolean }) => ({
    promise: Promise.resolve({ numPages: 0 }), destroy: async () => {},
  }));
  const book = await openPdfFile({ getDocument })(new ArrayBuffer(0));
  book.destroy();
  expect(getDocument.mock.calls[0]![0].useSystemFonts).toBe(expected);
});
