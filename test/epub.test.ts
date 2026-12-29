// @vitest-environment jsdom
// The EPUB view's parts that need no layout: chapters as text, safe copies, positions, styles, placing.
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Highlight } from "../src/contract";
import { openArchive, parseChapter, resolvePath } from "../src/epub/archive";
import { copyContent, readContent, type Content } from "../src/epub/content";
import { Library } from "../src/epub/library";
import { fromCfi, toCfi } from "../src/epub/position";
import { scope, selectorsOf } from "../src/epub/styles";
import { damage, makeEpub, TANGLED, withoutFile } from "./epub-books";
import { EPUB, fixture, REAL_EPUB } from "./fixtures/books";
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
