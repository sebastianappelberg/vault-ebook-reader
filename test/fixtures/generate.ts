// Writes the generated test books: `npm run fixtures`. The same bytes every time and on every system.
// books.ts says what is in them. large.pdf isn't committed; tests that need it call largePdf().
import { existsSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sampleEpub } from "./epub.ts";
import { largePdfBytes, samplePdf } from "./pdf.ts";

const write = (name: string, bytes: Uint8Array) => {
  const path = join(import.meta.dirname, name);
  // Moved into place whole, as tests that run side by side can both need it.
  writeFileSync(`${path}.${process.pid}`, bytes);
  renameSync(`${path}.${process.pid}`, path);
  console.log(`${name}: ${(bytes.length / 1024).toFixed(0)} KB`);
  return path;
};

/** The path of the large PDF, which is made the first time it is needed. */
export function largePdf(): string {
  const path = join(import.meta.dirname, "large.pdf");
  return existsSync(path) ? path : write("large.pdf", largePdfBytes());
}

if (import.meta.main) {
  write("sample.epub", sampleEpub());
  write("sample.pdf", samplePdf());
  write("large.pdf", largePdfBytes());
}
