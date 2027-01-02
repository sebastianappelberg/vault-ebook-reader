// @vitest-environment jsdom
// The EPUB view's parts that need no layout: chapters as text, safe copies, positions, styles, placing.
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Highlight } from "../src/contract";
import { openEpubFile } from "../src/epub";
import { EpubView } from "../src/epub/view";
import { DEFAULT_APPEARANCE } from "../src/shared";
import { openArchive, parseChapter, resolvePath } from "../src/epub/archive";
import { copyContent, readContent, type Content } from "../src/epub/content";
import { Library } from "../src/epub/library";
import { PAGE } from "../src/epub/page";
import { chapterCfi, chapterPoint, fromCfi, toCfi } from "../src/epub/position";
import { scope, selectorsOf } from "../src/epub/styles";
import { damage, makeEpub, TANGLED, withoutFile } from "./epub-books";
import { EPUB, fixture, REAL_EPUB } from "./fixtures/books";
import { png } from "./fixtures/epub";
import { random } from "./fixtures/text";

const none = new Set<Element>();
const buffer = (bytes: Uint8Array) => Uint8Array.from(bytes).buffer;
const xhtml = (body: string) => `<html xmlns="http://www.w3.org/1999/xhtml"><head><title>t</title></head><body>${body}</body></html>`;
const read = (body: string) => readContent(parseChapter(xhtml(body), "a.xhtml"), none);
const copy = (body: string) => {
  const copied = copyContent(parseChapter(xhtml(body), "text/a.xhtml"), none, {
    doc: document, path: "text/a.xhtml", isInBook: path => path === "text/b.xhtml", inlineStyle: css => css,
  });
  return { ...copied, html: copied.root.outerHTML };
};

describe("positions", () => {
  it.each([
    ["the generated book", buffer(fixture(EPUB.file))],
    ["a real book", buffer(fixture(REAL_EPUB.file))],
    ["tangled markup", buffer(makeEpub({ chapters: TANGLED }))],
  ])("come back to the same characters for random places in %s", async (_name, data) => {
    const { epub, text } = await openArchive(data);
    const next = random(3);
    let checked = 0;
    for (const { id, cfi } of epub.sections) {
      const source = (await text(id))!;
      const doc = parseChapter(source, id);
      const content = readContent(doc, none);
      if (!content.nodes.length) continue;
      // Another parse, as positions must hold the next time the book is opened.
      const again = parseChapter(source, id);
      const contentAgain = readContent(again, none);
      expect(contentAgain.text).toBe(content.text);
      const check = (offset: number, atEnd: boolean) => {
        const point = toCfi(cfi, content, offset, atEnd);
        const found = fromCfi(again, contentAgain, point, atEnd)!;
        // Offsets right before and after the line break between two blocks can be the same place.
        const [from, to] = [Math.min(found, offset), Math.max(found, offset)];
        expect(content.text.slice(from, to), `${id} ${offset} ${point}`).toMatch(/^\n?$/);
        // foliate-js, which knows nothing of our text, finds the same character.
        const { startContainer, startOffset } = epub.resolveCFI(point).anchor(again);
        const beside = atEnd ? (startContainer as Text).data?.[startOffset - 1] : (startContainer as Text).data?.[startOffset];
        const wanted = atEnd ? content.text[offset - 1] : content.text[offset];
        if (wanted !== "\n" && beside !== undefined) expect(beside).toBe(wanted);
        checked++;
      };
      const { length } = content.text;
      const every = length < 400;
      for (let i = 0; i < (every ? length : 60); i++) {
        const offset = every ? i : Math.floor(next() * length);
        check(offset, false);
        check(offset + 1, true);
      }
    }
    expect(checked).toBeGreaterThan(300);
  });

  it("are null for what isn't a place in the chapter", () => {
    const doc = parseChapter(xhtml("<p>Some text</p>"), "a.xhtml");
    const content = readContent(doc, none);
    for (const bad of ["", "nonsense", "epubcfi(", "epubcfi()", "epubcfi(/6/2)", "epubcfi(/6/2!/4/98/7:3)", "epubcfi(/6/2!/4/2/1:999)", "epubcfi(/6/2!/4,/2/1:1,/2/1:3)"]) {
      const offset = fromCfi(doc, content, bad);
      expect(offset === null || offset >= 0 && offset <= content.text.length, bad).toBe(true);
    }
  });
});

describe("a chapter's text", () => {
  it("has blocks apart and inline markup joined", () => {
    expect(read("<p>One <b>t<i>w</i>o</b></p><p>three</p>four<br/>five").text).toBe("One two\nthree\nfour\nfive");
    expect(read("<ul><li>a</li><li>b</li></ul>").text).toBe("a\nb");
    expect(read("<p>a<script>no</script><style>no</style><!--no-->b</p>").text).toBe("ab");
  });

  it("is the same in the copy, for every book", async () => {
    for (const data of [fixture(EPUB.file), fixture(REAL_EPUB.file), makeEpub({ chapters: TANGLED })]) {
      const { epub, text } = await openArchive(buffer(data));
      for (const { id } of epub.sections) {
        const doc = parseChapter((await text(id))!, id);
        const content: Content = readContent(doc, none);
        const copied = copyContent(doc, none, { doc: document, path: id, isInBook: () => true, inlineStyle: () => "" });
        expect(copied.nodes.map(node => node.data)).toEqual(content.nodes.map(node => node.data));
        expect(copied.root.textContent).toBe(content.nodes.map(node => node.data).join(""));
      }
    }
  });

  it("reads files that aren't valid XHTML", async () => {
    const { epub, text } = await openArchive(buffer(makeEpub({ chapters: TANGLED })));
    const contentOf = async (i: number) => readContent(parseChapter((await text(epub.sections[i]!.id))!, "a.xhtml"), none).text;
    expect(await contentOf(2)).toBe("Café\u00a0— closed & shut");
    expect(await contentOf(3)).toContain("An open paragraph with crossed tags");
    expect(await contentOf(3)).toContain("another © one");
  });
});

it("what an element's own style hides isn't in the text, unless it is shown again", async () => {
  const chapters = [`<p>Word<span style="display:none">hidden</span> end</p><p style="DISPLAY: None !important">Gone <b style="display: block">too</b></p><p style="display: inline">Seen</p>`];
  const library = new Library(await openArchive(buffer(makeEpub({ chapters }))));
  expect((await library.source(0)).content.text).toBe("Word end\nSeen");
});

describe("the copy", () => {
  it("has nothing that runs, sends or embeds", () => {
    const { html, images } = copy(`<script>x()</script><p onclick="x()" onpointerover="x()">a</p><iframe src="b.xhtml"></iframe><object data="x.swf">b</object>
      <form action="https://a.invalid"><input name="q"/><button>c</button><textarea>d</textarea></form><embed src="x"/><video src="v.mp4" autoplay="">e</video>
      <a href="javascript:x()">f</a><a href="https://a.invalid/">g</a><a href="b.xhtml#h">h</a><a href="data:text/html,x">i</a>
      <img src="https://a.invalid/p.png" srcset="https://a.invalid/q.png 2x" onerror="x()"/><img src="../i/p.png"/>
      <svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" onload="x()"><script>x()</script><a xlink:href="javascript:x()"><text>j</text></a>
        <set attributeName="href" to="javascript:x()"/><animate attributeName="href" values="javascript:x()"/><use href="https://a.invalid/s.svg#x"/><use xlink:href="#ok"/>
        <image xlink:href="https://a.invalid/r.png"/><image xlink:href="../i/r.png"/><rect fill="url(https://a.invalid/#x)" stroke="url(#ok)"/><style>@import "https://a.invalid";</style>
        <foreignObject><iframe xmlns="http://www.w3.org/1999/xhtml" src="x"></iframe></foreignObject></svg>
      <math xmlns="http://www.w3.org/1998/Math/MathML"><maction actiontype="statusline" href="javascript:x()"><mi>k</mi></maction><mi href="javascript:x()">l</mi></math>
      <base href="https://a.invalid/"/><meta http-equiv="refresh" content="0;url=https://a.invalid"/><link rel="stylesheet" href="https://a.invalid/s.css"/>`);
    expect(html).not.toMatch(/invalid|javascript|<script|<iframe|<object|<form|<input|<button|<textarea|<embed|<video|<set|<animate|<style|<base|<meta|<link|srcset|\son\w+=|data:/i);
    expect(images.map(({ path }) => path)).toEqual(["i/p.png", "i/r.png"]);
    expect(html.match(/data-href="[^"]*"/g)).toEqual(['data-href="b.xhtml#h"']);
    expect(html).toContain('href="#ok"');
  });

  it("keeps what a book looks like", () => {
    const { html } = copy(`<p class="x" id="y" style="color: red" lang="fr" dir="rtl">a</p><td-x>b</td-x><table><tr><td colspan="2">c</td></tr></table>`);
    expect(html).toContain('<p class="x" id="y" style="color: red" lang="fr" dir="rtl">a</p>b');
    expect(html).toContain('<td colspan="2">c</td>');
  });
});

it("styles apply to their own chapter, whatever the selector", () => {
  expect(scope("p, body.x > a:not(b, i)", "s")).toBe(":where(.s) p, :where(.s) ver-body.x > a:not(b, i)");
  expect(scope('html body [data-x="body, html"] .body#html', "s")).toBe(':where(.s) ver-html ver-body [data-x="body, html"] .body#html');
  expect(scope(":root a:link::before", "s")).toBe(":where(.s) .ver-root a[data-href]::before");
  expect(scope("details[open] > summary, .details", "s")).toBe(":where(.s) ver-details[open] > ver-summary, :where(.s) .details");
});

it("selectors weigh what they weigh in a browser", () => {
  expect(selectorsOf('p.a > b:first-child, #x [title="a, b"]::before, :where(#x) i, :not(.a, b) *, li:nth-child(2n + 1), [epub|type~="x"]')).toEqual([
    { selector: "p.a > b:first-child", weight: 2002 }, { selector: '#x [title="a, b"]::before', weight: 1001001 }, { selector: ":where(#x) i", weight: 1 },
    { selector: ":not(.a, b) *", weight: 1000 }, { selector: "li:nth-child(2n + 1)", weight: 1001 }, { selector: '[*|type~="x"]', weight: 1000 },
  ]);
  const weights = (list: string) => selectorsOf(list).map(({ weight }) => weight);
  // The strongest in the brackets counts, not their sum, at any depth.
  expect(weights(":is(.note, .aside, .other), .note.visible, a:is(b, :not(.c, i.d, :where(#x)) p), p:has(> .a, #b c)")).toEqual([1000, 2000, 1003, 1000002]);
  expect(weights("li:nth-child(2n + 1 of .a, b.c, #d i), :nth-last-child(odd of p), p:lang(en, fr), ::before")).toEqual([1001002, 1001, 1001, 1]);
  // Escapes, as browsers write a class that begins with a digit.
  expect(weights(String.raw`.\31 23.a\,b, #\31 \(x p`)).toEqual([2000, 1000001]);
});

it("links stay within the book", () => {
  expect(resolvePath("../a%20b.xhtml#x%20y", "text/c.xhtml")).toEqual({ path: "a b.xhtml", hash: "x y" });
  expect(resolvePath("#x", "te xt/c#1.xhtml")).toEqual({ path: "te xt/c#1.xhtml", hash: "x" });
  for (const out of ["https://a.invalid/x", "//a.invalid/x", "javascript:x()", "mailto:x", "data:,x", "file:///x"]) expect(resolvePath(out, "c.xhtml")).toBeNull();
});

describe("books that can't be shown", () => {
  const encrypted = (algorithm: string, uri: string) => ({
    "META-INF/encryption.xml": `<encryption xmlns="urn:oasis:names:tc:opendocument:xmlns:container" xmlns:enc="http://www.w3.org/2001/04/xmlenc#"><enc:EncryptedData><enc:EncryptionMethod Algorithm="${algorithm}"/><enc:CipherData><enc:CipherReference URI="${uri}"/></enc:CipherData></enc:EncryptedData></encryption>`,
  });
  const open = (options: object) => openArchive(buffer(makeEpub({ chapters: ["<p>x</p>"], ...options })));

  it("say why", async () => {
    await expect(open({ files: encrypted("http://www.w3.org/2001/04/xmlenc#aes256-cbc", "text/c1.xhtml") })).rejects.toThrow("DRM");
    await expect(open({ metadata: '<meta property="rendition:layout">pre-paginated</meta>' })).rejects.toThrow("fixed layout");
    await expect(open({ files: { "book.opf": "<package" } })).rejects.toThrow("damaged");
    await expect(openArchive(new ArrayBuffer(10))).rejects.toThrow("isn't an EPUB");
  });

  it("don't include those with obfuscated fonts, which are restored", async () => {
    const font = new Uint8Array(2000).fill(7);
    const { blob } = await open({ files: { "f.otf": font, ...encrypted("http://www.idpf.org/2008/embedding", "f.otf") } });
    const bytes = new Uint8Array(await (await blob("f.otf"))!.arrayBuffer());
    const { createHash } = await import("node:crypto");
    const key = createHash("sha1").update("urn:uuid:00000000-0000-4000-8000-000000000002").digest();
    expect(bytes[0]! ^ 7).toBe(key[0]);
    expect(bytes[1039]! ^ 7).toBe(key[1039 % 20]);
    expect(bytes[1040]).toBe(7);
  });
});


describe("a chapter that can't be read", () => {
  beforeEach(() => { vi.spyOn(console, "warn").mockImplementation(() => {}); });

  /** A book whose second chapter can't be read until `heal` is called. */
  async function broken(chapters: string[]) {
    const archive = await openArchive(buffer(makeEpub({ chapters: chapters.map(text => `<p>${text}</p>`) })));
    let failing = true;
    let tries = 0;
    const library = new Library({
      ...archive,
      text: async path => {
        if (path !== "text/c2.xhtml") return archive.text(path);
        tries++;
        if (failing) throw new Error("no memory");
        return archive.text(path);
      },
    });
    const states = async (...highlights: Highlight[]) => (await library.place(highlights)).map(({ placement }) => placement.state);
    return { library, states, heal: () => { failing = false; }, break: () => { failing = true; }, tries: () => tries };
  }
  const highlight = (quote: string, change: Partial<Highlight> = {}): Highlight =>
    ({ id: quote, quote, at: null, pos: null, before: "", after: "", comment: "", color: "yellow", chapter: null, created: "", ...change });

  it("isn't skipped when searching: no quote runs from the one before into the one after", async () => {
    const { states, heal } = await broken(["The road ends", "in the middle", "at the sea."]);
    const across = highlight("ends at the");
    expect(await states(across)).toEqual(["unplaced"]);
    heal();
    expect(await states(across, highlight("ends in the middle at"))).toEqual(["unplaced", "moved"]);
  });

  it("leaves its highlights unplaced, also if the words are elsewhere, until it can be read", async () => {
    const { library, states, heal } = await broken(["Twice told.", "Twice told. Once only.", "The end."]);
    const point = (at: number) => `epubcfi(/6/4[ref^[2^]]!/4/2/1:${at})`;
    const inside = highlight("Twice told.", { at: { start: point(0), end: point(11) } });
    const searched = highlight("Once only.");
    const other = highlight("The end.");
    expect(await states(inside, searched, other)).toEqual(["unplaced", "unplaced", "moved"]);
    await expect(library.source(1)).rejects.toThrow("can't be read");
    heal();
    expect(await states(inside, searched, other)).toEqual(["exact", "moved", "moved"]);
    expect((await library.place([inside]))[0]!.span!.start).toEqual({ chapter: 1, offset: 0 });
  });

  it("is tried once each time, however many highlights it has", async () => {
    const { states, tries } = await broken(["One.", "Two.", "Three."]);
    const many = Array.from({ length: 50 }, (_, i) =>
      highlight("Two.", { id: `h${i}`, pos: i, at: { start: "epubcfi(/6/4!/4/2/1:0)", end: "epubcfi(/6/4!/4/2/1:4)" } }));
    expect(new Set(await states(...many))).toEqual(new Set(["unplaced"]));
    expect(tries()).toBe(1);
    await states(...many);
    expect(tries()).toBe(2);
  });

  it("doesn't leave an old answer behind if it can be read while a search is running", async () => {
    const { library, heal } = await broken(["One.", "Two.", "Two."]);
    const wanted = highlight("Two.", { before: "One." });
    const placed = async () => (await library.place([wanted]))[0]!.span?.start.chapter;
    const { anchor } = library;
    library.anchor = async span => { // the search is over, but its result isn't kept yet
      library.anchor = anchor;
      heal();
      await library.source(1);
      return library.anchor(span);
    };
    expect(await placed()).toBe(2);
    expect(await placed()).toBe(1);
  });

  it("can't be one that was read before: its file is kept, and with it the places in it", async () => {
    const { library, states, heal, break: fail, tries } = await broken(["One.", "Two.", "Three.", "Four.", "Five.", "Six."]);
    heal();
    const wanted = [highlight("Two.", { at: { start: "epubcfi(/6/4!/4/2/1:0)", end: "epubcfi(/6/4!/4/2/1:4)" } }), highlight("Two", { id: "searched" })];
    expect(await states(...wanted)).toEqual(["exact", "moved"]);
    for (const other of [2, 3, 4, 5]) await library.source(other); // its document is dropped
    fail();
    expect((await library.source(1)).content.text).toBe("Two.");
    expect(library.isUnread(1)).toBe(false);
    expect(await states(...wanted)).toEqual(["exact", "moved"]);
    expect(tries()).toBe(1);
  });

  it("can be one that the list of files doesn't have", async () => {
    const library = new Library(await openArchive(buffer(withoutFile(makeEpub({ chapters: ["<p>The road ends</p>", "<p>in the middle</p>", "<p>at the sea.</p>"] }), 2))));
    expect(library.sections.map(({ id }) => id)).toEqual(["text/c1.xhtml", '(no file for "nowhere")', "text/c3.xhtml"]);
    await expect(library.source(1)).rejects.toThrow("can't be read");
    const placed = await library.place([highlight("ends at the"), highlight("the sea."),
      highlight("road", { at: { start: "epubcfi(/6/4!/4/2/1:4)", end: "epubcfi(/6/4!/4/2/1:8)" } })]);
    expect(placed.map(({ placement }) => placement.state)).toEqual(["unplaced", "moved", "unplaced"]);
    expect(placed[1]!.placement).toMatchObject({ at: { start: expect.stringMatching(/^epubcfi\(\/6\/6/) } });
  });

  it("is told from one that is empty, and from one whose file is missing", async () => {
    const made = await openArchive(buffer(makeEpub({ chapters: ["<p>One.</p>", "", "<p>Three.</p>"] })));
    expect((await new Library(made).source(1)).content.text).toBe("");
    const missing = new Library({ ...made, text: async path => (path === "text/c2.xhtml" ? null : made.text(path)) });
    await expect(missing.source(1)).rejects.toThrow("can't be read");
  });
});

describe("table of contents", () => {
  it("resolves nested TOC entries and fragment anchors", async () => {
    const epub = makeEpub({
      chapters: [
        `<h1 id="top">Opening</h1><p>First chapter.</p><h2 id="sub[1]">Section One</h2><p>Sub text.</p>`,
        `<h1>Second</h1><p>Second chapter.</p>`,
      ],
      files: {
        "nav.xhtml": `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><body>
<nav epub:type="toc"><ol>
  <li><a href="text/c1.xhtml#top">Opening</a><ol><li><a href="text/c1.xhtml#sub[1]">Section One</a></li></ol></li>
  <li><a href="text/missing.xhtml">Nowhere</a></li>
  <li><a href="text/c2.xhtml">Second</a><ol><li><a href="text/c2.xhtml#missing">Missing</a></li></ol></li>
</ol></nav></body></html>`,
      },
    });
    const library = new Library(await openArchive(buffer(epub)));
    const toc = library.tocTree();
    expect(toc).toHaveLength(3);
    expect(toc[0]!.label).toBe("Opening");
    expect(chapterPoint(toc[0]!.at!)).toEqual({ step: 2, id: "top" });
    expect(toc[0]!.children).toHaveLength(1);
    expect(toc[0]!.children[0]!.label).toBe("Section One");
    expect(chapterPoint(toc[0]!.children[0]!.at!)).toEqual({ step: 2, id: "sub[1]" });
    expect(toc[1]).toEqual({ label: "Nowhere", at: null, children: [] });
    expect(chapterPoint(toc[2]!.at!)).toEqual({ step: 4, id: null });
    const marks = await library.chapterMarks();
    expect(marks.map(mark => mark.label)).toEqual(["Opening", "Section One", "Second"]);
    expect(marks[1]!.pos).toBeGreaterThan(marks[0]!.pos);
    expect(marks[1]!.pos).toBeLessThan(marks[2]!.pos);
    expect(marks[2]!.pos).toBeCloseTo(library.size(0) / (library.size(0) + library.size(1)));

    const doc = parseChapter(await library.text(0).then(async () => (await (await openArchive(buffer(epub))).text("text/c1.xhtml"))!), "text/c1.xhtml");
    const content = readContent(doc, none);
    expect(fromCfi(doc, content, toc[0]!.children[0]!.at!)).toBe(content.ids.get("sub[1]"));
    expect(chapterPoint(chapterCfi("epubcfi(/6/2)", "a,b;c=d"))).toEqual({ step: 2, id: "a,b;c=d" });
    library.close();
  });
});

describe("search", () => {
  const collect = async (library: Library, query: string, controller = new AbortController()) => {
    const hits = [];
    for await (const hit of library.search(query, controller.signal)) hits.push(hit);
    return hits;
  };

  it("ignores case, accents, NFC/NFD, whitespace, and soft hyphens in book order", async () => {
    const epub = makeEpub({
      chapters: [
        `<p>Intro text before the cafe.</p><p>The ${"caf\u00e9".normalize("NFD")} was extra\u00adordinary.</p>`,
        `<p>Later the   CAFE\nopened again.</p>`,
      ],
    });
    const library = new Library(await openArchive(buffer(epub)));
    const hits = await collect(library, "cafe");
    expect(hits.map(hit => hit.match.normalize("NFC").toLowerCase())).toEqual(["cafe", "café", "cafe"]);
    expect(hits[0]!.pos).toBeLessThan(hits[1]!.pos);
    expect(hits[1]!.pos).toBeLessThan(hits[2]!.pos);
    expect(hits[1]!.before).toBe("Intro text before the cafe. The ");
    expect(hits[1]!.after).toBe(" was extraordinary.");
    expect(hits[1]!.chapter).toBe("Part 1");
    expect(hits[2]!.chapter).toBe("Part 2");
    // Only where text of the chapter was left out: 32 characters before the second are all there are.
    expect(hits[0]!.after).toBe(". The caf\u00e9 was extraordinary.".normalize("NFD"));
    const long = await collect(library, "extraordinary");
    expect(long[0]!.before).toMatch(/^\u2026.{38,40}$/u);
    expect(long[0]!.after).toBe(".");

    const soft = await collect(library, "extraordinary");
    expect(soft).toHaveLength(1);
    expect(soft[0]!.match).toBe("extraordinary");
    expect(soft[0]!.at.start).toMatch(/^epubcfi\(/);
    library.close();
  });

  it("matches across readable chapters, skips unreadable ones, and honours AbortSignal", async () => {
    const archive = await openArchive(buffer(makeEpub({
      chapters: [
        `<p>The road ends</p>`,
        `<p>in the middle</p>`,
        `<p>at the sea. End phrase.</p>`,
      ],
    })));
    const okLibrary = new Library(archive);
    const cross = await collect(okLibrary, "ends in the middle at");
    expect(cross).toHaveLength(1);
    expect(cross[0]!.at.start).toMatch(/^epubcfi\(\/6\/2/);
    expect(cross[0]!.at.end).toMatch(/^epubcfi\(\/6\/6/);
    okLibrary.close();

    vi.spyOn(console, "warn").mockImplementation(() => {});
    const brokenArchive = await openArchive(buffer(makeEpub({
      chapters: [
        `<p>The road ends</p>`,
        `<p>in the middle</p>`,
        `<p>at the sea.</p>`,
      ],
    })));
    const brokenLibrary = new Library({
      ...brokenArchive,
      text: async path => {
        if (path === "text/c2.xhtml") throw new Error("boom");
        return brokenArchive.text(path);
      },
    });
    expect(await collect(brokenLibrary, "ends at the")).toEqual([]);
    expect((await collect(brokenLibrary, "at the sea")).map(h => h.match)).toEqual(["at the sea"]);
    brokenLibrary.close();

    const abortLib = new Library(await openArchive(buffer(makeEpub({
      chapters: Array.from({ length: 10 }, (_, i) => `<p>Repeat word in chapter ${i + 1}.</p>`),
    }))));
    const controller = new AbortController();
    const partial = [];
    for await (const hit of abortLib.search("repeat word", controller.signal)) {
      partial.push(hit);
      controller.abort();
    }
    expect(partial).toHaveLength(1);
    abortLib.close();
  });

  it("keeps UTF-16 offsets accurate after supplementary characters (emoji, astral symbols)", async () => {
    const library = new Library(await openArchive(buffer(makeEpub({
      chapters: [`<p>😀 cafe next 𝄞 😀 caf\u00e9 end</p>`],
    }))));
    const cafeHits = await collect(library, "cafe");
    expect(cafeHits.map(hit => hit.match)).toEqual(["cafe", "café"]);
    const ch0 = await library.text(0);
    for (const hit of cafeHits) {
      const start = await library.spot(hit.at.start);
      const end = await library.spot(hit.at.end, true);
      expect(start?.chapter).toBe(0);
      expect(end?.chapter).toBe(0);
      expect(ch0.slice(start!.offset, end!.offset)).toBe(hit.match);
    }

    const emojiCafe = await collect(library, "😀 cafe");
    expect(emojiCafe.map(hit => hit.match)).toEqual(["😀 cafe", "😀 café"]);
    expect((await library.spot(emojiCafe[0]!.at.start))?.offset).toBe(0);
    expect((await library.spot(emojiCafe[0]!.at.end, true))?.offset).toBe(7);
    expect(ch0.slice((await library.spot(emojiCafe[1]!.at.start))!.offset, (await library.spot(emojiCafe[1]!.at.end, true))!.offset)).toBe("😀 café");

    const emojis = await collect(library, "😀");
    expect(emojis.map(hit => hit.match)).toEqual(["😀", "😀"]);
    library.close();
  });

  it("collapses whitespace across chapter boundaries including whitespace-only chapters", async () => {
    const library = new Library(await openArchive(buffer(makeEpub({
      chapters: [`<p>The road ends   </p>`, `<p>   last shore</p>`],
    }))));
    const hits = await collect(library, "ends last");
    expect(hits).toHaveLength(1);
    expect(hits[0]!.match).toBe("ends last");
    expect(hits[0]!.at.start).toMatch(/^epubcfi\(\/6\/2/);
    expect(hits[0]!.at.end).toMatch(/^epubcfi\(\/6\/4/);
    library.close();

    const spaced = new Library(await openArchive(buffer(makeEpub({
      chapters: [`<p>alpha </p>`, `<p>   </p>`, `<p> beta</p>`],
    }))));
    const spacedHits = await collect(spaced, "alpha beta");
    expect(spacedHits).toHaveLength(1);
    expect(spacedHits[0]!.match).toBe("alpha beta");
    expect(spacedHits[0]!.at.start).toMatch(/^epubcfi\(\/6\/2/);
    expect(spacedHits[0]!.at.end).toMatch(/^epubcfi\(\/6\/6/);
    spaced.close();
  });
});

describe("openEpubFile", () => {
  it("reports metadata including language, resolves pointAt, places multi-line and single-line quotes, and handles covers", async () => {
    const file = await openEpubFile(buffer(fixture(EPUB.file)));
    expect(await file.info()).toEqual({ title: EPUB.title, author: EPUB.author, language: "en" });
    expect(await file.cover(200)).toBeNull();
    const mid = await file.pointAt(0.5);
    expect(mid).toMatch(/^epubcfi\(/);

    const epubWithCover = makeEpub({
      chapters: [`<p>First paragraph.</p><p>Second paragraph.</p>`],
      files: { "cover.png": png(120, 180, [40, 80, 160]) },
      metadata: `<meta name="cover" content="cover-img"/>`,
    });
    // Add cover item to manifest
    const { unzipSync, strFromU8, strToU8, zipSync } = await import("fflate");
    const files = unzipSync(epubWithCover);
    files["book.opf"] = strToU8(strFromU8(files["book.opf"]!).replace(
      "</manifest>",
      `<item id="cover-img" href="cover.png" media-type="image/png" properties="cover-image"/></manifest>`,
    ));
    const coverFile = await openEpubFile(buffer(zipSync(files)));
    const cover = await coverFile.cover(200);
    expect(cover).not.toBeNull();
    expect(cover!.type).toBe("image/png");

    const base: Highlight = { id: "h", quote: "", comment: "", color: "yellow", at: null, pos: null, before: "", after: "", chapter: null, created: "" };
    const placed = await coverFile.place([
      { ...base, id: "multi", quote: "First paragraph.\nSecond paragraph." },
      { ...base, id: "single", quote: "First paragraph. Second paragraph." },
    ]);
    expect(placed.map(p => p.state)).toEqual(["moved", "moved"]);
    coverFile.destroy();
    expect(await coverFile.cover(200)).toBeNull();
    expect(await coverFile.pointAt(0.5)).toBeNull();
    file.destroy();
  });
});

describe("numeric navigation", () => {
  it("keeps byte-weighted chapter selection when the target chapter fails to read", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const archive = await openArchive(buffer(makeEpub({
      chapters: ["<p>One</p>", "<p>Two</p>", "<p>Three</p>"],
    })));
    const library = new Library({
      ...archive,
      chapters: archive.chapters.map((chapter, index) => ({ ...chapter, size: [900, 50, 50][index]! })),
      text: async path => {
        if (path === "text/c1.xhtml") throw new Error("read failed");
        return archive.text(path);
      },
    });
    expect(library.chapterFor(0.8)).toEqual({ chapter: 0, share: expect.closeTo(800 / 900, 5) });
    expect(library.chapterFor(0.92)?.chapter).toBe(1);
    expect(library.chapterFor(0.97)?.chapter).toBe(2);
    expect(await library.spotAt(0.8)).toBeNull();
    library.close();
  });
});

describe("page layout styles", () => {
  it("applies room padding only to the reader's root main, not semantic main inside chapters", () => {
    const parsed = new DOMParser().parseFromString(PAGE, "text/html");
    const prevHead = document.head.innerHTML;
    const prevBody = document.body.innerHTML;
    const prevStyle = document.documentElement.style.cssText;
    try {
      const style = parsed.head.querySelector("style");
      document.head.replaceChildren(...(style ? [document.importNode(style, true)] : []));
      document.body.replaceChildren(...[...parsed.body.childNodes].map(node => document.importNode(node, true)));
      document.documentElement.style.setProperty("--ver-room-top", "48px");
      document.documentElement.style.setProperty("--ver-room-bottom", "600px");

      const rootMain = document.querySelector("body > main")!;
      const section = document.createElement("section");
      section.className = "ver-chapter";
      const scopeEl = document.createElement("ver-scope");
      scopeEl.append(copy("<main><p>Chapter one</p></main>").root);
      section.append(scopeEl);
      rootMain.append(section);

      const rootStyle = window.getComputedStyle(rootMain);
      expect(rootStyle.paddingTop).toBe("48px");
      expect(rootStyle.paddingBottom).toBe("600px");

      const chapterMain = document.querySelector("ver-body main");
      expect(chapterMain).not.toBeNull();
      const chapterStyle = window.getComputedStyle(chapterMain!);
      expect(parseFloat(chapterStyle.paddingTop || "0")).toBe(0);
      expect(parseFloat(chapterStyle.paddingBottom || "0")).toBe(0);
    } finally {
      document.head.innerHTML = prevHead;
      document.body.innerHTML = prevBody;
      document.documentElement.style.cssText = prevStyle;
    }
  });
});

describe("final chapter progress", () => {
  it("does not report pos 1 at the start of a tall final-chapter image with whitespace or trailing text below the viewport", async () => {
    const prevResizeObserver = globalThis.ResizeObserver;
    class StubResizeObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    globalThis.ResizeObserver = StubResizeObserver as unknown as typeof ResizeObserver;

    const mountView = async (finalBody: string, rangeRect?: () => DOMRect) => {
      const container = document.createElement("div");
      document.body.append(container);
      const view = new EpubView(container);
      const data = buffer(makeEpub({
        chapters: ["<p>First chapter text.</p>", finalBody],
        files: { "images/tall.png": png(400, 1200, [40, 120, 200]) },
      }));
      const openPromise = view.open(data, DEFAULT_APPEARANCE);

      const frame = container.querySelector("iframe")!;
      const win = frame.contentWindow!;
      const doc = frame.contentDocument!;
      (win as unknown as { ResizeObserver: typeof ResizeObserver }).ResizeObserver = StubResizeObserver as unknown as typeof ResizeObserver;
      doc.open();
      doc.write(PAGE);
      doc.close();
      Object.defineProperty(frame, "offsetWidth", { configurable: true, get: () => visible ? 600 : 0 });
      Object.defineProperty(frame, "offsetHeight", { configurable: true, get: () => visible ? 600 : 0 });
      Object.defineProperty(win, "innerWidth", { configurable: true, get: () => 600 });
      Object.defineProperty(win, "innerHeight", { configurable: true, get: () => 600 });
      let visible = true;
      let scrollTop = 1000;
      const scroller = doc.scrollingElement ?? doc.documentElement;
      Object.defineProperty(scroller, "scrollHeight", { configurable: true, get: () => 2650 });
      Object.defineProperty(scroller, "clientHeight", { configurable: true, get: () => 600 });
      Object.defineProperty(scroller, "scrollTop", {
        configurable: true,
        get: () => scrollTop,
        set: value => { scrollTop = value; },
      });
      (win as unknown as { Element: { prototype: { scrollBy?: () => void } } }).Element.prototype.scrollBy ??= () => {};
      (doc as unknown as { elementFromPoint: () => Element | null }).elementFromPoint = () => null;
      if (rangeRect) {
        const winRange = (win as unknown as { Range: typeof Range }).Range;
        winRange.prototype.getBoundingClientRect = rangeRect;
      }
      frame.dispatchEvent(new Event("load"));
      await openPromise;

      const internal = view as unknown as {
        library: Library;
        chapters: { element: HTMLElement; loaded: unknown }[];
        load(chapter: unknown): Promise<void>;
        remember(): void;
      };
      // Force two equally weighted chapters so chapter 1 begins at pos 0.5.
      const lib = internal.library as unknown as { before: number[]; total: number; size(i: number): number };
      lib.before = [0, 1000];
      lib.total = 2000;
      lib.size = () => 1000;

      const [ch0, ch1] = internal.chapters;
      ch0!.element.getBoundingClientRect = () => DOMRect.fromRect({ x: 0, y: -1000, width: 600, height: 1000 });
      ch1!.element.getBoundingClientRect = () => DOMRect.fromRect({ x: 0, y: 0, width: 600, height: 1200 });
      await internal.load(ch1!);

      return {
        view,
        container,
        internal,
        setScrollTop: (value: number) => { scrollTop = value; },
        setVisible: (value: boolean) => { visible = value; },
      };
    };

    const views: { view: EpubView; container: HTMLElement }[] = [];
    try {
      // 1. Whitespace/indentation around a tall image in the final chapter.
      const ws = await mountView(`<div>\n  <img src="../images/tall.png" width="400" height="1200" alt=""/>\n</div>`);
      views.push(ws);
      const wsPlace = ws.view.place()!;
      expect(wsPlace.pos).toBeCloseTo(0.5, 2);
      expect(wsPlace.pos).toBeLessThan(1);
      expect(wsPlace.at).toMatch(/^epubcfi\(\/6\/4/);
      expect((await ws.internal.library.target(wsPlace.at))?.element).not.toBeNull();

      ws.internal.remember();
      ws.setVisible(false);
      expect(ws.view.place()!.pos).toBeCloseTo(0.5, 2);

      // Actually reaching maxScroll (2050) must report pos 1.
      ws.setVisible(true);
      ws.setScrollTop(2050);
      expect(ws.view.place()!.pos).toBe(1);

      // 2. Tall image followed by a readable paragraph below the 600px viewport.
      const withText = await mountView(
        `<figure><img src="../images/tall.png" width="400" height="1200" alt=""/></figure><p>Unread paragraph below the image.</p>`,
        () => DOMRect.fromRect({ x: 0, y: 1200, width: 200, height: 40 }),
      );
      views.push(withText);
      const textPlace = withText.view.place()!;
      expect(textPlace.pos).toBeCloseTo(0.5, 2);
      expect(textPlace.pos).toBeLessThan(1);
      expect(await withText.internal.library.spot(textPlace.at)).toEqual({ chapter: 1, offset: 0 });

      withText.internal.remember();
      withText.setVisible(false);
      expect(withText.view.place()!.pos).toBeCloseTo(0.5, 2);
    } finally {
      for (const { view, container } of views) {
        view.destroy();
        container.remove();
      }
      globalThis.ResizeObserver = prevResizeObserver;
    }
  });
});

describe("illustration reading place", () => {
  it("anchors to the visible illustration and restores back to it for both mid-chapter and leading illustrations", async () => {
    const prevResizeObserver = globalThis.ResizeObserver;
    class StubResizeObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    globalThis.ResizeObserver = StubResizeObserver as unknown as typeof ResizeObserver;

    const mountScrollable = async (
      finalBody: string,
      initialScrollTop: number,
      scrollHeight: number,
      layout: (docY: (y: number) => DOMRect, frameDoc: Document, ch0: HTMLElement, ch1: HTMLElement) => void,
    ) => {
      const container = document.createElement("div");
      document.body.append(container);
      const view = new EpubView(container);
      const data = buffer(makeEpub({
        chapters: ["<p>First chapter text.</p>", finalBody],
        files: { "images/tall.png": png(400, 1200, [40, 120, 200]) },
      }));
      const openPromise = view.open(data, DEFAULT_APPEARANCE);

      const frame = container.querySelector("iframe")!;
      const win = frame.contentWindow!;
      const doc = frame.contentDocument!;
      (win as unknown as { ResizeObserver: typeof ResizeObserver }).ResizeObserver = StubResizeObserver as unknown as typeof ResizeObserver;
      doc.open();
      doc.write(PAGE);
      doc.close();
      let visible = true;
      let scrollTop = initialScrollTop;
      Object.defineProperty(frame, "offsetWidth", { configurable: true, get: () => visible ? 600 : 0 });
      Object.defineProperty(frame, "offsetHeight", { configurable: true, get: () => visible ? 600 : 0 });
      Object.defineProperty(win, "innerWidth", { configurable: true, get: () => 600 });
      Object.defineProperty(win, "innerHeight", { configurable: true, get: () => 600 });
      const scroller = doc.scrollingElement ?? doc.documentElement;
      Object.defineProperty(scroller, "scrollHeight", { configurable: true, get: () => scrollHeight });
      Object.defineProperty(scroller, "clientHeight", { configurable: true, get: () => 600 });
      Object.defineProperty(scroller, "scrollTop", {
        configurable: true,
        get: () => scrollTop,
        set: value => { scrollTop = Math.max(0, Math.min(scrollHeight - 600, value)); },
      });
      (win as unknown as { Element: { prototype: { scrollBy?: () => void } } }).Element.prototype.scrollBy ??= () => {};
      (doc as unknown as { elementFromPoint: () => Element | null }).elementFromPoint = () => null;
      const docY = (top: number, height = 100) => DOMRect.fromRect({ x: 0, y: top - scrollTop, width: 600, height });
      frame.dispatchEvent(new Event("load"));
      await openPromise;

      const internal = view as unknown as {
        library: Library;
        chapters: { element: HTMLElement; loaded: unknown }[];
        load(chapter: unknown): Promise<void>;
        remember(): void;
      };
      const lib = internal.library as unknown as { before: number[]; total: number; size(i: number): number };
      lib.before = [0, 1000];
      lib.total = 2000;
      lib.size = () => 1000;

      const [ch0, ch1] = internal.chapters;
      await internal.load(ch1!);
      layout((y: number, h?: number) => docY(y, h), doc, ch0!.element, ch1!.element);

      return {
        view,
        container,
        internal,
        doc,
        getScrollTop: () => scrollTop,
        setScrollTop: (value: number) => { scrollTop = value; },
        setVisible: (value: boolean) => { visible = value; },
      };
    };

    const views: { view: EpubView; container: HTMLElement }[] = [];
    try {
      // (a) Earlier text above a tall illustration and unread text below it.
      const mid = await mountScrollable(
        `<p>Earlier chapter text.</p><figure><img src="../images/tall.png" width="400" height="1200" alt=""/></figure><p>Unread paragraph below.</p>`,
        2000,
        3900,
        (docY, frameDoc, ch0, ch1) => {
          const rectOf = docY as (y: number, h?: number) => DOMRect;
          ch0.getBoundingClientRect = () => rectOf(0, 1000);
          ch1.getBoundingClientRect = () => rectOf(1000, 2300);
          const img = frameDoc.querySelectorAll("section")[1]!.querySelector("img")!;
          img.getBoundingClientRect = () => rectOf(1900, 1200);
          const [p0, p1] = [...frameDoc.querySelectorAll("section")[1]!.querySelectorAll("p")];
          p0!.getBoundingClientRect = () => rectOf(1050, 100);
          p1!.getBoundingClientRect = () => rectOf(3150, 100);
          const winRange = (frameDoc.defaultView as unknown as { Range: typeof Range }).Range;
          winRange.prototype.getBoundingClientRect = function (this: Range) {
            const text = this.toString();
            if (text.includes("Earlier") || this.startContainer.textContent?.includes("Earlier")) return rectOf(1050, 100);
            if (text.includes("Unread") || this.startContainer.textContent?.includes("Unread")) return rectOf(3150, 100);
            return DOMRect.fromRect({ x: 0, y: 0, width: 0, height: 0 });
          };
        },
      );
      views.push(mid);
      const midSaved = mid.view.place()!;
      expect(midSaved.pos).toBeGreaterThan(0.5);
      expect(midSaved.pos).toBeLessThan(1);
      expect(midSaved.at).toMatch(/^epubcfi\(\/6\/4/);
      expect((await mid.internal.library.target(midSaved.at))?.element).not.toBeNull();

      mid.internal.remember();
      mid.setVisible(false);
      const midHidden = mid.view.place()!;
      expect(midHidden.at).toBe(midSaved.at);
      expect(midHidden.pos).toBeLessThan(1);

      mid.setVisible(true);
      mid.setScrollTop(0);
      await mid.view.goTo(midSaved.at);
      expect(mid.getScrollTop()).toBe(1900);
      expect(mid.view.place()!.at).toBe(midSaved.at);

      // (b) Tall illustration before all text in the chapter.
      const leading = await mountScrollable(
        `<figure><img src="../images/tall.png" width="400" height="1000" alt=""/></figure><p>Text following the illustration.</p>`,
        1000,
        2800,
        (docY, frameDoc, ch0, ch1) => {
          const rectOf = docY as (y: number, h?: number) => DOMRect;
          ch0.getBoundingClientRect = () => rectOf(0, 1000);
          ch1.getBoundingClientRect = () => rectOf(1000, 1200);
          const img = frameDoc.querySelectorAll("section")[1]!.querySelector("img")!;
          img.getBoundingClientRect = () => rectOf(1000, 1000);
          const p = frameDoc.querySelectorAll("section")[1]!.querySelector("p")!;
          p.getBoundingClientRect = () => rectOf(2000, 100);
          const winRange = (frameDoc.defaultView as unknown as { Range: typeof Range }).Range;
          winRange.prototype.getBoundingClientRect = function (this: Range) {
            if (this.startContainer.textContent?.includes("following")) return rectOf(2000, 100);
            return DOMRect.fromRect({ x: 0, y: 0, width: 0, height: 0 });
          };
        },
      );
      views.push(leading);
      const leadSaved = leading.view.place()!;
      expect(leadSaved.pos).toBeCloseTo(0.5, 2);
      expect(leadSaved.pos).toBeLessThan(1);
      expect(leadSaved.at).toMatch(/^epubcfi\(\/6\/4/);
      expect((await leading.internal.library.target(leadSaved.at))?.element).not.toBeNull();

      await leading.view.goTo(leadSaved.at);
      expect(leading.getScrollTop()).toBe(1000);
      expect(leading.view.place()!.at).toBe(leadSaved.at);

      leading.setScrollTop(0);
      await leading.view.goTo(leadSaved.at);
      expect(leading.getScrollTop()).toBe(1000);
      expect(leading.view.place()!.at).toBe(leadSaved.at);

      // (c) Earlier text above a tall trailing illustration with no text after it.
      const trailing = await mountScrollable(
        `<p>Earlier chapter text.</p><figure><img src="../images/tall.png" width="400" height="1200" alt=""/></figure>`,
        2000,
        3900,
        (docY, frameDoc, ch0, ch1) => {
          const rectOf = docY as (y: number, h?: number) => DOMRect;
          ch0.getBoundingClientRect = () => rectOf(0, 1000);
          ch1.getBoundingClientRect = () => rectOf(1000, 2300);
          const p0 = frameDoc.querySelectorAll("section")[1]!.querySelector("p")!;
          p0.getBoundingClientRect = () => rectOf(1050, 100);
          const img = frameDoc.querySelectorAll("section")[1]!.querySelector("img")!;
          img.getBoundingClientRect = () => rectOf(1900, 1200);
          const winRange = (frameDoc.defaultView as unknown as { Range: typeof Range }).Range;
          winRange.prototype.getBoundingClientRect = function (this: Range) {
            if (this.startContainer.textContent?.includes("Earlier")) return rectOf(1050, 100);
            return DOMRect.fromRect({ x: 0, y: 0, width: 0, height: 0 });
          };
        },
      );
      views.push(trailing);
      const trailSaved = trailing.view.place()!;
      expect(trailSaved.pos).toBeGreaterThan(0.5);
      expect(trailSaved.pos).toBeLessThan(1);
      expect(trailSaved.at).toMatch(/^epubcfi\(\/6\/4/);
      expect((await trailing.internal.library.target(trailSaved.at))?.element).not.toBeNull();

      trailing.internal.remember();
      trailing.setVisible(false);
      const trailHidden = trailing.view.place()!;
      expect(trailHidden.at).toBe(trailSaved.at);
      expect(trailHidden.pos).toBeCloseTo(trailSaved.pos, 4);

      trailing.setVisible(true);
      trailing.setScrollTop(0);
      await trailing.view.goTo(trailSaved.at);
      expect(trailing.getScrollTop()).toBe(1900);
      expect(trailing.view.place()!.at).toBe(trailSaved.at);

      // (d) Tall leading illustration at scrollTop = 0 of Chapter 0 when hidden.
      const container0 = document.createElement("div");
      document.body.append(container0);
      const view0 = new EpubView(container0);
      const data0 = buffer(makeEpub({
        chapters: [`<figure><img src="../images/tall.png" width="400" height="1000" alt=""/></figure><p>Text following the illustration.</p>`],
        files: { "images/tall.png": png(400, 1000, [40, 120, 200]) },
      }));
      const open0 = view0.open(data0, DEFAULT_APPEARANCE);
      const frame0 = container0.querySelector("iframe")!;
      const win0 = frame0.contentWindow!;
      const doc0 = frame0.contentDocument!;
      (win0 as unknown as { ResizeObserver: typeof ResizeObserver }).ResizeObserver = StubResizeObserver as unknown as typeof ResizeObserver;
      doc0.open();
      doc0.write(PAGE);
      doc0.close();
      let vis0 = true;
      let scroll0 = 0;
      Object.defineProperty(frame0, "offsetWidth", { configurable: true, get: () => vis0 ? 600 : 0 });
      Object.defineProperty(frame0, "offsetHeight", { configurable: true, get: () => vis0 ? 600 : 0 });
      Object.defineProperty(win0, "innerWidth", { configurable: true, get: () => 600 });
      Object.defineProperty(win0, "innerHeight", { configurable: true, get: () => 600 });
      const scroller0 = doc0.scrollingElement ?? doc0.documentElement;
      Object.defineProperty(scroller0, "scrollHeight", { configurable: true, get: () => 1800 });
      Object.defineProperty(scroller0, "clientHeight", { configurable: true, get: () => 600 });
      Object.defineProperty(scroller0, "scrollTop", {
        configurable: true,
        get: () => scroll0,
        set: value => { scroll0 = Math.max(0, Math.min(1200, value)); },
      });
      (win0 as unknown as { Element: { prototype: { scrollBy?: () => void } } }).Element.prototype.scrollBy ??= () => {};
      (doc0 as unknown as { elementFromPoint: () => Element | null }).elementFromPoint = () => null;
      frame0.dispatchEvent(new Event("load"));
      await open0;
      const internal0 = view0 as unknown as {
        chapters: { element: HTMLElement; loaded: unknown }[];
        load(chapter: unknown): Promise<void>;
        remember(): void;
      };
      await internal0.load(internal0.chapters[0]!);
      const rect0 = (top: number, height: number) => DOMRect.fromRect({ x: 0, y: top - scroll0, width: 600, height });
      internal0.chapters[0]!.element.getBoundingClientRect = () => rect0(0, 1200);
      doc0.querySelectorAll("section")[0]!.querySelector("img")!.getBoundingClientRect = () => rect0(0, 1000);
      doc0.querySelectorAll("section")[0]!.querySelector("p")!.getBoundingClientRect = () => rect0(1000, 100);
      const winRange0 = (win0 as unknown as { Range: typeof Range }).Range;
      winRange0.prototype.getBoundingClientRect = function (this: Range) {
        if (this.startContainer.textContent?.includes("following")) return rect0(1000, 100);
        return DOMRect.fromRect({ x: 0, y: 0, width: 0, height: 0 });
      };
      views.push({ view: view0, container: container0 });

      internal0.remember();
      vis0 = false;
      const hiddenStart = view0.place()!;
      expect(hiddenStart.pos).toBe(0);
      vis0 = true;
      scroll0 = 900;
      await view0.goTo(hiddenStart.at);
      expect(scroll0).toBe(0);
    } finally {
      for (const { view, container } of views) {
        view.destroy();
        container.remove();
      }
      globalThis.ResizeObserver = prevResizeObserver;
    }
  });

  it("interpolates goTo/pointAt through multi-illustration chapters and restores goTo(1) to the last illustration (F23, F24)", async () => {
    class StubResizeObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    const prevResizeObserver = globalThis.ResizeObserver;
    globalThis.ResizeObserver = StubResizeObserver as unknown as typeof ResizeObserver;

    const mountFour = async (finalBody: string) => {
      const container = document.createElement("div");
      document.body.append(container);
      const view = new EpubView(container);
      const data = buffer(makeEpub({
        chapters: ["<p>First chapter text.</p>", finalBody],
        files: { "images/p.png": png(400, 1200, [40, 120, 200]) },
      }));
      const openPromise = view.open(data, DEFAULT_APPEARANCE);

      const frame = container.querySelector("iframe")!;
      const win = frame.contentWindow!;
      const doc = frame.contentDocument!;
      (win as unknown as { ResizeObserver: typeof ResizeObserver }).ResizeObserver = StubResizeObserver as unknown as typeof ResizeObserver;
      doc.open();
      doc.write(PAGE);
      doc.close();
      let visible = true;
      let scrollTop = 0;
      const scrollHeight = 6250;
      Object.defineProperty(frame, "offsetWidth", { configurable: true, get: () => visible ? 600 : 0 });
      Object.defineProperty(frame, "offsetHeight", { configurable: true, get: () => visible ? 600 : 0 });
      Object.defineProperty(win, "innerWidth", { configurable: true, get: () => 600 });
      Object.defineProperty(win, "innerHeight", { configurable: true, get: () => 600 });
      const scroller = doc.scrollingElement ?? doc.documentElement;
      Object.defineProperty(scroller, "scrollHeight", { configurable: true, get: () => scrollHeight });
      Object.defineProperty(scroller, "clientHeight", { configurable: true, get: () => 600 });
      Object.defineProperty(scroller, "scrollTop", {
        configurable: true,
        get: () => scrollTop,
        set: value => { scrollTop = Math.max(0, Math.min(scrollHeight - 600, value)); },
      });
      (win as unknown as { Element: { prototype: { scrollBy?: () => void } } }).Element.prototype.scrollBy ??= () => {};
      (doc as unknown as { elementFromPoint: () => Element | null }).elementFromPoint = () => null;
      const docY = (top: number, height = 100) => DOMRect.fromRect({ x: 0, y: top - scrollTop, width: 600, height });
      frame.dispatchEvent(new Event("load"));
      await openPromise;

      const internal = view as unknown as {
        library: Library;
        chapters: { element: HTMLElement; loaded: unknown }[];
        load(chapter: unknown): Promise<void>;
      };
      const lib = internal.library as unknown as { before: number[]; total: number; size(i: number): number };
      lib.before = [0, 1000];
      lib.total = 2000;
      lib.size = () => 1000;

      const [ch0, ch1] = internal.chapters;
      await internal.load(ch1!);
      ch0!.element.getBoundingClientRect = () => docY(0, 1000);
      ch1!.element.getBoundingClientRect = () => docY(1000, 4800);
      const imgs = [...doc.querySelectorAll("section")[1]!.querySelectorAll("img")];
      expect(imgs).toHaveLength(4);
      imgs.forEach((img, i) => {
        img.getBoundingClientRect = () => docY(1000 + i * 1200, 1200);
      });
      const winRange = (win as unknown as { Range: typeof Range }).Range;
      winRange.prototype.getBoundingClientRect = function (this: Range) {
        if (this.startContainer.textContent?.includes("First chapter")) return docY(50, 100);
        return DOMRect.fromRect({ x: 0, y: 0, width: 0, height: 0 });
      };

      return {
        view,
        container,
        internal,
        imgs,
        getScrollTop: () => scrollTop,
        setScrollTop: (value: number) => { scrollTop = value; },
        setVisible: (value: boolean) => { visible = value; },
      };
    };

    const views: { view: EpubView; container: HTMLElement }[] = [];
    try {
      const compact = `<figure><img src="../images/p.png" width="400" height="1200" alt=""/></figure>`
        .repeat(4);
      const spaced = compact.replace(/<\/figure><figure>/g, "</figure>\n  <figure>");

      for (const body of [compact, spaced]) {
        const ctx = await mountFour(body);
        views.push(ctx);

        // F23: intermediate numeric positions advance through the 4 illustrations.
        await ctx.view.goTo(0.6);
        const s60 = ctx.getScrollTop();
        await ctx.view.goTo(0.8);
        const s80 = ctx.getScrollTop();
        await ctx.view.goTo(0.95);
        const s95 = ctx.getScrollTop();
        expect(s60).toBeGreaterThan(1000);
        expect(s80).toBeGreaterThan(s60);
        expect(s95).toBeGreaterThan(s80);

        const p60 = await ctx.internal.library.pointAt(0.6);
        const p80 = await ctx.internal.library.pointAt(0.8);
        const p95 = await ctx.internal.library.pointAt(0.95);
        expect(p95).not.toBeNull();
        expect(p95).not.toMatch(/!\/0\)$/);
        expect(p95).not.toBe(p60);
        expect(p95).not.toBe(p80);
        expect((await ctx.internal.library.target(p95!))?.element).not.toBeNull();

        // F24: goTo(1) saves the final illustration's element CFI, not chapter start !/0).
        await ctx.view.goTo(1);
        expect(ctx.getScrollTop()).toBe(5650);
        const saved = ctx.view.place()!;
        expect(saved.pos).toBe(1);
        expect(saved.at).not.toMatch(/!\/0\)$/);
        expect((await ctx.internal.library.target(saved.at))?.element).not.toBeNull();

        // Hidden state preserves pos === 1 and the same final-illustration CFI.
        ctx.setVisible(false);
        const hiddenAfterEnd = ctx.view.place()!;
        expect(hiddenAfterEnd.pos).toBe(1);
        expect(hiddenAfterEnd.at).toBe(saved.at);

        await ctx.view.goTo(0);
        await ctx.view.goTo(1);
        const hiddenGoToEnd = ctx.view.place()!;
        expect(hiddenGoToEnd.pos).toBe(1);
        expect(hiddenGoToEnd.at).toBe(saved.at);

        // Restoring saved.at while hidden preserves progress (> 0.85) and saved.at.
        await ctx.view.goTo(saved.at);
        const hiddenRestored = ctx.view.place()!;
        expect(hiddenRestored.at).toBe(saved.at);
        expect(hiddenRestored.pos).toBeGreaterThan(0.85);

        // Restoring saved.at lands on the 4th illustration (scrollTop 4600), not 1000 / pos 0.5.
        ctx.setVisible(true);
        await ctx.view.goTo(0);
        await ctx.view.goTo(saved.at);
        expect(ctx.getScrollTop()).toBe(4600);
        expect(ctx.view.place()!.pos).toBeGreaterThan(0.85);

        // Even with unlaid-out 0×0 element rects, fallback within ratio still lands at 4600 (not 1000).
        const savedRects = ctx.imgs.map(img => img.getBoundingClientRect);
        ctx.imgs.forEach(img => { img.getBoundingClientRect = () => DOMRect.fromRect({ x: 0, y: 0, width: 0, height: 0 }); });
        ctx.setScrollTop(0);
        await ctx.view.goTo(saved.at);
        expect(ctx.getScrollTop()).toBe(4600);
        ctx.imgs.forEach((img, i) => { img.getBoundingClientRect = savedRects[i]!; });
      }
    } finally {
      for (const { view, container } of views) {
        view.destroy();
        container.remove();
      }
      globalThis.ResizeObserver = prevResizeObserver;
    }
  });

  it("reuses Library.targetIn for illustrated-chapter goTo(number) after a transient read failure (F25)", async () => {
    class StubResizeObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    const prevResizeObserver = globalThis.ResizeObserver;
    globalThis.ResizeObserver = StubResizeObserver as unknown as typeof ResizeObserver;

    const container = document.createElement("div");
    document.body.append(container);
    const view = new EpubView(container);
    try {
      const ch2 = `<figure><img src="../images/p.png" width="400" height="1200" alt=""/></figure>`.repeat(4);
      const data = buffer(makeEpub({
        chapters: ["<p>First chapter text.</p>", ch2, ""],
        files: { "images/p.png": png(400, 1200, [40, 120, 200]) },
      }));
      const openPromise = view.open(data, DEFAULT_APPEARANCE);

      const frame = container.querySelector("iframe")!;
      const win = frame.contentWindow!;
      const doc = frame.contentDocument!;
      (win as unknown as { ResizeObserver: typeof ResizeObserver }).ResizeObserver = StubResizeObserver as unknown as typeof ResizeObserver;
      doc.open();
      doc.write(PAGE);
      doc.close();
      let scrollTop = 0;
      const scrollHeight = 6250;
      // Leave the frame hidden during setup. With jsdom's zero chapter rects, open()
      // would otherwise start a prefetch that goTo could reuse after the injected failure.
      Object.defineProperty(win, "innerWidth", { configurable: true, get: () => 600 });
      Object.defineProperty(win, "innerHeight", { configurable: true, get: () => 600 });
      const scroller = doc.scrollingElement ?? doc.documentElement;
      Object.defineProperty(scroller, "scrollHeight", { configurable: true, get: () => scrollHeight });
      Object.defineProperty(scroller, "clientHeight", { configurable: true, get: () => 600 });
      Object.defineProperty(scroller, "scrollTop", {
        configurable: true,
        get: () => scrollTop,
        set: value => { scrollTop = Math.max(0, Math.min(scrollHeight - 600, value)); },
      });
      (win as unknown as { Element: { prototype: { scrollBy?: () => void } } }).Element.prototype.scrollBy ??= () => {};
      (doc as unknown as { elementFromPoint: () => Element | null }).elementFromPoint = () => null;
      const docY = (top: number, height = 100) => DOMRect.fromRect({ x: 0, y: top - scrollTop, width: 600, height });
      frame.dispatchEvent(new Event("load"));
      await openPromise;

      const internal = view as unknown as {
        library: Library;
        chapters: { element: HTMLElement; loading: Promise<void> | null; loaded: { failed: boolean } | null }[];
        kept: { spot: { chapter: number; offset: number }; element: Element | null; share: number; within: number };
      };
      const lib = internal.library;
      const libInternal = lib as unknown as {
        archive: { text(path: string): Promise<string | null> };
        sources: Map<number, unknown>;
        files: Map<number, unknown>;
        before: number[];
        total: number;
        size(i: number): number;
      };
      libInternal.before = [0, 1000, 2000];
      libInternal.total = 2000;
      libInternal.size = i => i < 2 ? 1000 : 1;

      // 1. targetIn matches targetAt on text, illustrated, and empty chapters.
      const s0 = await lib.source(0);
      expect(lib.targetIn(0, 0.25, s0.content)).toEqual(await lib.targetAt(0.125));
      const s2 = await lib.source(2);
      expect(lib.targetIn(2, 0.5, s2.content)).toEqual({
        spot: { chapter: 2, offset: 0 },
        element: null,
        share: 0.5,
        elementShare: 0.5,
      });

      // 2. Start navigation with no pending load or cached copy of the illustrated chapter.
      expect(internal.chapters[1]!.loading).toBeNull();
      expect(libInternal.files.has(1)).toBe(false);
      expect(internal.chapters[1]!.loaded).toBeNull();
      expect(lib.knownText(1)).toBeUndefined();
      expect(libInternal.sources.has(1)).toBe(false);

      const origText = libInternal.archive.text.bind(libInternal.archive);
      let failedOnce = false;
      let attempts = 0;
      libInternal.archive.text = path => {
        if (path === "text/c2.xhtml") {
          attempts++;
          if (!failedOnce) {
            failedOnce = true;
            return Promise.reject(new Error("transient read failure"));
          }
        }
        return origText(path);
      };

      // pos = 0.8 => chapter 1, share = 0.6 => scaled = 2.4 => img[2], elementShare = 0.4.
      Object.defineProperty(frame, "offsetWidth", { configurable: true, get: () => 600 });
      Object.defineProperty(frame, "offsetHeight", { configurable: true, get: () => 600 });
      await view.goTo(0.8);
      expect(failedOnce).toBe(true);
      expect(attempts).toBe(2);
      expect(internal.chapters[1]!.loaded).not.toBeNull();
      expect(internal.chapters[1]!.loaded!.failed).toBe(false);

      const imgs = [...doc.querySelectorAll("section")[1]!.querySelectorAll("img")];
      expect(imgs).toHaveLength(4);
      expect(internal.kept.spot.chapter).toBe(1);
      expect(internal.kept.element).toBe(imgs[2]);
      expect(internal.kept.share).toBeCloseTo(0.4, 5);
      expect(internal.kept.within).toBeCloseTo(0.6, 5);

      const s1 = await lib.source(1);
      expect(lib.targetIn(1, 0.6, s1.content)).toEqual(await lib.targetAt(0.8));

      // Align layout rects with the loaded illustrations and verify place().at matches pointAt(0.8).
      internal.chapters[0]!.element.getBoundingClientRect = () => docY(0, 1000);
      internal.chapters[1]!.element.getBoundingClientRect = () => docY(1000, 4800);
      imgs.forEach((img, i) => {
        img.getBoundingClientRect = () => docY(1000 + i * 1200, 1200);
      });
      scrollTop = 1000 + 2 * 1200 + Math.round(0.4 * 1200);
      const expectedAt = await lib.pointAt(0.8);
      expect(expectedAt).not.toBeNull();
      expect(expectedAt).not.toMatch(/!\/0\)$/);
      expect(view.place()!.at).toBe(expectedAt);
    } finally {
      view.destroy();
      container.remove();
      globalThis.ResizeObserver = prevResizeObserver;
    }
  });
});

it("uses publisher page breaks for a quote, including the exclusive end", async () => {
  const archive = await openArchive(buffer(makeEpub({ chapters: ['<p>Pre<span id="first">One</span><span id="second">Two</span></p>'] })));
  archive.epub.pageList = ["first", "second"].map((id, i) => ({
    label: i ? "iv" : "iii", href: archive.chapters[0]!.id + "#" + id, subitems: null,
  }));
  const library = new Library(archive);
  const pages = async (start: number, end: number) => (await library.anchor({
    start: { chapter: 0, offset: start }, end: { chapter: 0, offset: end },
  })).publisherPages;
  expect(await pages(0, 3)).toBeUndefined();
  expect(await pages(3, 6)).toBe("Page iii");
  expect(await pages(3, 7)).toBe("Pages iii–iv");
  expect(await pages(6, 9)).toBe("Page iv");
});
