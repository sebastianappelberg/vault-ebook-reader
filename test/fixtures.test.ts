// @vitest-environment jsdom
// The committed books are the ones the generator makes, and the parsers the views use can read them.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as pdfjs from "pdfjs-dist/legacy/build/pdf.mjs";
import { describe, expect, it } from "vitest";
import { fromRange, joinIndir } from "../vendor/foliate-js/epubcfi.js";
import { collapse, findQuote } from "../src/anchor";
import { openEpub } from "../src/epub/archive";
import { EPUB, fixture, PDF, REAL_EPUB, REAL_PDF, REPEATED, UNIQUE } from "./fixtures/books.ts";
import { sampleEpub } from "./fixtures/epub.ts";
import { samplePdf } from "./fixtures/pdf.ts";

const buffer = (name: string) => new Uint8Array(fixture(name)).buffer;
const occurrences = (text: string, part: string) => text.split(part).length - 1;

async function epubTexts(name: string) {
  const book = await openEpub(buffer(name));
  return { book, texts: await Promise.all(book.sections.map(async section => (await section.createDocument()).body.textContent)) };
}

async function pdfTexts(name: string) {
  const document = await pdfjs.getDocument({ data: buffer(name), verbosity: 0 }).promise;
  const texts: string[] = [];
  for (let page = 1; page <= document.numPages; page++) {
    const { items } = await (await document.getPage(page)).getTextContent();
    texts.push(items.map(item => ("str" in item ? item.str + (item.hasEOL ? "\n" : "") : "")).join(""));
  }
  return { document, texts };
}

describe("the generated books", () => {
  it("are as committed; otherwise run npm run fixtures", () => {
    expect(fixture(EPUB.file).equals(sampleEpub())).toBe(true);
    expect(fixture(PDF.file).equals(samplePdf())).toBe(true);
  });

  it("EPUB: has what books.ts says", async () => {
    const { book, texts } = await epubTexts(EPUB.file);
    expect(book.metadata.title).toBe(EPUB.title);
    expect(book.toc?.map(item => item.label)).toEqual(EPUB.chapters);
    const all = texts.join("\n");
    expect(occurrences(all, UNIQUE)).toBe(1);
    expect(occurrences(all, REPEATED)).toBe(6);
    for (const quote of [EPUB.nested, EPUB.footnoted, EPUB.composed, EPUB.hyphenated, EPUB.arabic, EPUB.mixed,
      EPUB.japanese, EPUB.greek, EPUB.hostileText, EPUB.acrossChapters.from, EPUB.acrossChapters.to]) {
      expect(findQuote(all, quote), quote).not.toBeNull();
    }
    expect(all).not.toContain(EPUB.composed); // it is stored in another form
    expect(all).not.toContain(EPUB.hyphenated);
  });

  it("PDF: has what books.ts says", async () => {
    const { document, texts } = await pdfTexts(PDF.file);
    expect(document.numPages).toBe(PDF.pages);
    expect((await document.getMetadata()).info).toMatchObject({ Title: PDF.title });
    expect(texts[0]).toContain(PDF.acrossPages.from);
    expect(texts[1]).toContain(PDF.acrossPages.to);
    for (const { page, text } of [PDF.rotated, PDF.sideways, PDF.ligatures]) expect(texts[page - 1]).toContain(text);
    expect(texts[PDF.columns.page - 1]).toContain(PDF.columns.rightStart);
    texts.forEach((text, i) => expect(findQuote(text, REPEATED) !== null, `page ${i + 1}`).toBe(PDF.repeatedPages.includes(i + 1)));
  });
});

describe("the real books", () => {
  it("EPUB opens, with positions for its text", async () => {
    const { book, texts } = await epubTexts(REAL_EPUB.file);
    const chapter = texts.findIndex(text => collapse(text).includes(REAL_EPUB.text));
    expect(chapter).toBeGreaterThan(0);
    const section = book.sections[chapter]!;
    const document = await section.createDocument();
    const range = document.createRange();
    range.selectNodeContents(document.querySelector("p")!);
    expect(joinIndir(section.cfi, fromRange(range))).toMatch(/^epubcfi\(\/6\/\d+.*!\/4/);
  });

  it("EPUB opens without what iOS 16.4 lacks", async () => {
    const lacking = [Object, Map] as { groupBy?: unknown }[];
    const kept = lacking.map(({ groupBy }) => groupBy);
    for (const type of lacking) delete type.groupBy;
    try {
      for (const file of [EPUB.file, REAL_EPUB.file]) {
        expect((await openEpub(buffer(file))).metadata.title).toBeTruthy();
      }
    } finally {
      lacking.forEach((type, i) => { type.groupBy = kept[i]; });
    }
  });

  it("PDF opens", async () => {
    const { document, texts } = await pdfTexts(REAL_PDF.file);
    expect(document.numPages).toBe(REAL_PDF.pages);
    expect(texts[0]).toContain("Drawbridge");
  });

  it("say where they come from", () => {
    const readme = readFileSync(join(import.meta.dirname, "fixtures/README.md"), "utf8");
    for (const { file } of [REAL_EPUB, REAL_PDF]) expect(readme).toContain(file);
  });
});
