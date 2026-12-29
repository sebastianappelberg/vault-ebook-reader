// Small EPUBs made for one test each, with only made-up text.
import { strFromU8, strToU8, unzipSync, zipSync, type Zippable } from "fflate";
import { paragraph, random } from "./fixtures/text.ts";

export interface BookOptions {
  /** The body of each chapter, or the whole file if it starts with "<?xml" or "<!doctype". */
  chapters: string[];
  css?: string;
  /** Goes into each chapter's head. */
  head?: string;
  files?: Record<string, string | Uint8Array>;
  /** Goes into the package's metadata. */
  metadata?: string;
}

export function makeEpub({ chapters, css = "", head = "", files = {}, metadata = "" }: BookOptions): Uint8Array {
  const each = (line: (n: number) => string) => chapters.map((_, i) => line(i + 1)).join("");
  const zip: Zippable = {
    mimetype: [strToU8("application/epub+zip"), { level: 0 }],
    "META-INF/container.xml": strToU8(`<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="book.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`),
    "book.opf": strToU8(`<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="id"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
<dc:identifier id="id">urn:uuid:00000000-0000-4000-8000-000000000002</dc:identifier><dc:title>Made for a test</dc:title><dc:language>en</dc:language>${metadata}</metadata>
<manifest><item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>${each(n => `<item id="c${n}" href="text/c${n}.xhtml" media-type="application/xhtml+xml"/>`)}</manifest>
<spine>${each(n => `<itemref idref="c${n}" id="ref[${n}]"/>`)}</spine></package>`),
    "nav.xhtml": strToU8(`<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><body><nav epub:type="toc"><ol>${each(n => `<li><a href="text/c${n}.xhtml">Part ${n}</a></li>`)}</ol></nav></body></html>`),
    "style.css": strToU8(css),
  };
  chapters.forEach((body, i) => {
    zip[`text/c${i + 1}.xhtml`] = strToU8(/^<(\?xml|!doctype)/i.test(body) ? body
      : `<?xml version="1.0" encoding="UTF-8"?><html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><head><title>Not text</title><link rel="stylesheet" href="../style.css"/>${head}</head><body>${body}</body></html>`);
  });
  for (const [path, data] of Object.entries(files)) zip[path] = typeof data === "string" ? strToU8(data) : data;
  return zipSync(zip, { mtime: new Date(2026, 0, 1) });
}

/** As long as a long novel: about 1.2 million characters in 60 chapters. */
export function longNovel(): Uint8Array {
  const next = random(7);
  return makeEpub({
    chapters: Array.from({ length: 60 }, (_, c) => `<h2>Chapter ${c + 1}</h2>` + Array.from({ length: 55 }, (_, p) =>
      `<p>Paragraph ${p + 1} of chapter ${c + 1}. ${paragraph(next, 5).replace("the", "<i>the</i>")}</p>`).join("\n")),
    css: "p { margin: 0; text-indent: 1.5em; text-align: justify }",
  });
}

/** Markup that splits its text in every way. */
export const TANGLED = [
  `<p id="a]b,c;d=e^f(g)">One<!-- a comment -->two<![CDATA[ three < four & ]]>five &amp; six&#x20;&#8217;seven&#8217; <b>eight<!--x--><i>nine</i></b><br/>ten</p>`
    + `<div>loose <p>inner</p> tail<span/>more<?pi x?> after</div><p></p><p> </p>`
    + `<ul><li>a</li><li>b<ol><li>c</li></ol></li></ul><script>dropped()</script><p>e\u0301a\u0308 𝒳 😀 fin</p>`,
  `loose from the start <em>in</em> the body<hr/>and on<table><tr><td>x</td><td>y</td></tr></table>`,
  // Not XML: names of characters without a definition.
  `<!doctype html><html xmlns="http://www.w3.org/1999/xhtml"><head><title>t</title></head><body><p>Caf&eacute;&nbsp;&mdash; closed &amp; shut</p></body></html>`,
  // Not XML at all.
  `<!doctype html><html xmlns="http://www.w3.org/1999/xhtml"><head><title/></head><body><p><a id="x"/>An open paragraph <b>with <i>crossed</b> tags</i><p>and <br>another &copy; one</body></html>`,
  `<p>The last part.</p>`,
];

/** Spoils a file in an EPUB, from this many bytes into its compressed data, so that it can't be unpacked. */
export function damage(epub: Uint8Array, path: string, from = 0): Uint8Array {
  const damaged = Uint8Array.from(epub);
  const at = Buffer.from(damaged.buffer).indexOf(path) + path.length;
  if (at < path.length) throw new Error(path + " isn't in the book");
  damaged.fill(0xff, at + from, at + from + 40);
  return damaged;
}

/** Makes a chapter, counted from 1, refer to a file that the package doesn't list. */
export function withoutFile(epub: Uint8Array, chapter: number): Uint8Array {
  const files = unzipSync(epub);
  files["book.opf"] = strToU8(strFromU8(files["book.opf"]!).replace(`idref="c${chapter}"`, 'idref="nowhere"'));
  return zipSync(files);
}
