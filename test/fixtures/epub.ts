import { strToU8, zipSync, zlibSync, type Zippable } from "fflate";
import { EPUB, REPEATED, UNIQUE } from "./books.ts";
import { paragraph, random } from "./text.ts";

const p = (text: string) => `<p>${text}</p>`;
/** "Extraordinarily" with a soft hyphen after every fourth letter. */
const softHyphens = (text: string) => text.replace(/\p{L}{4}(?=\p{L}{3})/gu, "$&\u00ad");

/** A picture with a gradient, so that it is easy to see whether it is there. */
export function png(width: number, height: number, [red, green, blue]: [number, number, number]): Uint8Array {
  const rows = new Uint8Array((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const at = y * (width * 3 + 1) + 1 + x * 3;
      rows[at] = red * x / width;
      rows[at + 1] = green * y / height;
      rows[at + 2] = blue;
    }
  }
  const chunk = (type: string, data: Uint8Array) => {
    const bytes = new Uint8Array(12 + data.length);
    const view = new DataView(bytes.buffer);
    view.setUint32(0, data.length);
    bytes.set(strToU8(type), 4);
    bytes.set(data, 8);
    let crc = -1;
    for (const byte of bytes.subarray(4, 8 + data.length)) {
      crc ^= byte;
      for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
    view.setUint32(8 + data.length, ~crc >>> 0);
    return bytes;
  };
  const header = new Uint8Array(13);
  new DataView(header.buffer).setUint32(0, width);
  new DataView(header.buffer).setUint32(4, height);
  header.set([8, 2], 8);
  const parts = [new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", header), chunk("IDAT", zlibSync(rows)), chunk("IEND", new Uint8Array())];
  const file = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    file.set(part, at);
    at += part.length;
  }
  return file;
}

function chapterBodies(): string[] {
  const next = random(1);
  const text = (sentences: number) => p(paragraph(next, sentences));
  return [
    text(5) + p(`${paragraph(next, 1)} ${UNIQUE} ${paragraph(next, 2)}`) + text(6) + text(4)
      + p(`${EPUB.composed.normalize("NFD")} ${softHyphens(EPUB.hyphenated)}`) + p(EPUB.acrossChapters.from),

    p(EPUB.acrossChapters.to)
      + p(`${paragraph(next, 1)} The <b>storm <i>bent <a href="chapter1.xhtml">every <code>tree</code></a> along</i> the</b> `
        + `<span>northern <span class="small">shore</span></span> before <em>mid</em>night. ${paragraph(next, 1)}`)
      + `<blockquote>${text(3)}<blockquote>${text(2)}</blockquote></blockquote>`
      + `<p class="tight">${paragraph(next, 8)}</p>`
      + `<p><span class="initial">O</span>nce there was a large first letter. ${paragraph(next, 5)}</p>`,

    `<ul><li>A loaf of bread</li><li>A list within the list<ol><li>first of all</li><li>second of all</li></ol></li><li>${p("An item with a paragraph")}</li></ul>`
      + `<table><thead><tr><th>Harbour</th><th>Ships</th><th>Remarks</th></tr></thead><tbody>`
      + `<tr><td>North</td><td>12</td><td>${paragraph(next, 1)}</td></tr><tr><td>South</td><td>7</td><td>Closed in winter</td></tr></tbody></table>`
      + `<pre>one   space
  and an indent</pre>` + text(4),

    text(2) + `<figure><img src="images/wide.png" alt="A blue gradient"/><figcaption>A picture between paragraphs.</figcaption></figure>`
      + p(`A small picture <img class="inline" src="images/small.png" alt="a square"/> within a line. ${paragraph(next, 4)}`)
      + `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 60" width="200"><rect width="200" height="60" fill="#def"/><text x="10" y="35">Words in a drawing</text></svg>` + text(3),

    p(`The tower was finished in the spring<sup><a epub:type="noteref" href="#note1" id="ref1">1</a></sup> and has leaned ever since. ${paragraph(next, 4)}`)
      + p(`Water is H<sub>2</sub>O, and the area is 40&#160;m<sup>2</sup>. ${paragraph(next, 3)}`)
      + `<aside epub:type="footnote" id="note1"><p><a href="#ref1">1</a> Some say it was the autumn.</p></aside>`,

    text(40) + text(60) + text(30),

    [2, 3, 1, 4].map(n => p(`${paragraph(next, n)} ${REPEATED} ${paragraph(next, 1)}`)).join("") + p(REPEATED) + p(REPEATED),

    `<div dir="rtl" lang="ar">${p(EPUB.arabic)}${p(EPUB.mixed)}${p(`${EPUB.arabic} ${EPUB.mixed} `.repeat(6).trim())}</div>`
      + `<div lang="ja">${p(EPUB.japanese)}${p(EPUB.japanese.repeat(20))}</div><div lang="el">${p(EPUB.greek)}</div>`,

    `<script>window.top.${EPUB.hostileGlobal} = "script";</script><script src="https://${EPUB.hostileHost}/x.js"></script>`
      + p(EPUB.hostileText)
      + `<p onclick="window.top.${EPUB.hostileGlobal} = 'click'">Clicking this must do nothing.</p>`
      + `<img src="images/missing.png" alt="" onerror="window.top.${EPUB.hostileGlobal} = 'error'"/>`
      + `<img src="https://${EPUB.hostileHost}/pixel.png" alt="a picture from the network"/>`
      + `<div style="background-image: url(https://${EPUB.hostileHost}/style.png)">A background from the network.</div>`
      + `<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10" onload="window.top.${EPUB.hostileGlobal} = 'svg'"><script>window.top.${EPUB.hostileGlobal} = "svg script"</script></svg>`
      + `<a href="javascript:window.top.${EPUB.hostileGlobal}='link'">A link that runs a script</a>`
      + `<iframe src="https://${EPUB.hostileHost}/frame.html"></iframe>`
      + `<form action="https://${EPUB.hostileHost}/form"><input name="a"/><button>Send</button></form>` + text(3),

    ...EPUB.chapters.slice(9).map(() => text(6) + text(5) + text(7)),
  ];
}

export function sampleEpub(): Uint8Array {
  const chapters = chapterBodies().map((body, i) => {
    const hostile = EPUB.chapters[i] === "A Hostile Chapter"
      ? `<link rel="stylesheet" href="https://${EPUB.hostileHost}/style.css"/><meta http-equiv="refresh" content="1;url=https://${EPUB.hostileHost}/"/>` : "";
    return `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" lang="en">
<head><title>${EPUB.chapters[i]}</title><link rel="stylesheet" type="text/css" href="style.css"/>${hostile}</head>
<body><h2>${EPUB.chapters[i]}</h2>
${body.replaceAll("</p><p", "</p>\n<p")}
</body></html>`;
  });
  const each = (line: (n: number) => string) => chapters.map((_, i) => line(i + 1)).join("\n");

  const files: Zippable = {
    // Must come first, and uncompressed.
    mimetype: [strToU8("application/epub+zip"), { level: 0 }],
    "META-INF/container.xml": strToU8(`<?xml version="1.0"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/book.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`),
    "OEBPS/book.opf": strToU8(`<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="id">
<metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
<dc:identifier id="id">urn:uuid:00000000-0000-4000-8000-000000000001</dc:identifier>
<dc:title>${EPUB.title}</dc:title><dc:creator>${EPUB.author}</dc:creator><dc:language>en</dc:language>
<meta property="dcterms:modified">2026-01-01T00:00:00Z</meta>
</metadata>
<manifest>
<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
<item id="style" href="style.css" media-type="text/css"/>
<item id="wide" href="images/wide.png" media-type="image/png"/>
<item id="small" href="images/small.png" media-type="image/png"/>
${each(n => `<item id="c${n}" href="chapter${n}.xhtml" media-type="application/xhtml+xml"/>`)}
</manifest>
<spine>
${each(n => `<itemref idref="c${n}"/>`)}
</spine>
</package>`),
    "OEBPS/nav.xhtml": strToU8(`<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><head><title>Contents</title></head>
<body><nav epub:type="toc"><ol>
${each(n => `<li><a href="chapter${n}.xhtml">${EPUB.chapters[n - 1]}</a></li>`)}
</ol></nav></body></html>`),
    "OEBPS/style.css": strToU8(`body { font-family: serif; }
p { text-align: justify; margin: 0 0 1em; }
.small { font-size: 0.8em; }
.tight { line-height: 1; }
.initial { float: left; font-size: 3em; line-height: 1; padding-right: 0.1em; }
.inline { height: 1em; }
td, th { border: 1px solid; padding: 0.3em; }
`),
    "OEBPS/images/wide.png": [png(600, 300, [200, 200, 255]), { level: 0 }],
    "OEBPS/images/small.png": [png(32, 32, [255, 128, 0]), { level: 0 }],
  };
  chapters.forEach((chapter, i) => { files[`OEBPS/chapter${i + 1}.xhtml`] = strToU8(chapter); });
  // A zip stores local time, so this is the same in every time zone.
  return zipSync(files, { mtime: new Date(2026, 0, 1), level: 9 });
}
