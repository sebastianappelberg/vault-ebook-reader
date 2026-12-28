import { strToU8, zlibSync } from "fflate";
import { LARGE_PDF, PDF, REPEATED, UNIQUE } from "./books.ts";
import { paragraph, random, sentence } from "./text.ts";

const WIDTH = 612;
const HEIGHT = 792;

/** Widths of the characters from space to ~ in Helvetica, in thousandths of the font size. */
const HELVETICA = [278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556,
  556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556, 1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556,
  833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556, 333, 556, 556, 500, 556,
  556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556, 556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584];
const FI = "\x01";
const FL = "\x02";

const widthOf = (text: string, size: number) =>
  [...text].reduce((sum, c) => sum + (c === FI || c === FL ? 500 : HELVETICA[c.charCodeAt(0) - 32]!), 0) * size / 1000;

function wrap(text: string, size: number, width: number): string[] {
  const lines: string[] = [];
  let line = "";
  for (const word of text.split(" ")) {
    const longer = line ? line + " " + word : word;
    if (line && widthOf(longer, size) > width) {
      lines.push(line);
      line = word;
    } else line = longer;
  }
  return [...lines, line];
}

/** The drawing commands of one page. Positions are measured from the top left. */
class Page {
  rotate = 0;
  images: string[] = [];
  content = "";

  text(text: string, x: number, y: number, size = 11, font = "F1", turned = false) {
    const escaped = text.replace(/[\\()]/g, "\\$&").replaceAll(FI, "\\001").replaceAll(FL, "\\002");
    const matrix = turned ? `0 -1 1 0 ${x} ${HEIGHT - y}` : `1 0 0 1 ${x} ${HEIGHT - y}`;
    this.content += `BT /${font} ${size} Tf ${matrix} Tm (${escaped}) Tj ET\n`;
  }

  /** Wrapped text. Returns where the next line would be. */
  block(text: string, x: number, y: number, width: number, size = 11): number {
    for (const line of wrap(text, size, width)) {
      this.text(line, x, y, size);
      y += size * 1.35;
    }
    return y;
  }

  image(name: string, x: number, y: number, width: number, height: number) {
    this.images.push(name);
    this.content += `q ${width} 0 0 ${height} ${x} ${HEIGHT - y - height} cm /${name} Do Q\n`;
  }
}

/** Puts a PDF file together. Images are RGB pixels. */
function build(title: string, author: string, pages: Page[], images: Record<string, { width: number; height: number; pixels: Uint8Array }> = {}): Uint8Array {
  const parts: Uint8Array[] = [];
  const offsets: number[] = [];
  let length = 0;
  const write = (data: string | Uint8Array) => {
    const bytes = typeof data === "string" ? strToU8(data, true) : data;
    parts.push(bytes);
    length += bytes.length;
  };
  const object = (id: number, dictionary: string, stream?: Uint8Array) => {
    offsets[id] = length;
    write(`${id} 0 obj\n${dictionary}\n`);
    if (stream) {
      write("stream\n");
      write(stream);
      write("\nendstream\n");
    }
    write("endobj\n");
  };
  const compressed = (id: number, dictionary: string, data: Uint8Array) => {
    const stream = zlibSync(data);
    object(id, `<< ${dictionary} /Filter /FlateDecode /Length ${stream.length} >>`, stream);
  };

  const names = Object.keys(images);
  const firstImage = 6;
  const firstPage = firstImage + names.length;
  write("%PDF-1.7\n%\xe2\xe3\xcf\xd3\n");
  object(1, "<< /Type /Catalog /Pages 2 0 R >>");
  object(2, `<< /Type /Pages /Count ${pages.length} /Kids [${pages.map((_, i) => `${firstPage + i * 2} 0 R`).join(" ")}] >>`);
  object(3, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /FirstChar 1 /LastChar 126 "
    + `/Widths [500 500 ${"0 ".repeat(29)}${HELVETICA.join(" ")}] `
    + "/Encoding << /Type /Encoding /BaseEncoding /WinAnsiEncoding /Differences [1 /fi /fl] >> >>");
  object(4, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>");
  object(5, `<< /Title (${title}) /Author (${author}) /CreationDate (D:20260101000000Z) >>`);
  names.forEach((name, i) => {
    const { width, height, pixels } = images[name]!;
    compressed(firstImage + i, `/Type /XObject /Subtype /Image /Width ${width} /Height ${height} /ColorSpace /DeviceRGB /BitsPerComponent 8`, pixels);
  });
  pages.forEach((page, i) => {
    const used = page.images.map(name => `/${name} ${firstImage + names.indexOf(name)} 0 R`).join(" ");
    object(firstPage + i * 2, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${WIDTH} ${HEIGHT}] /Rotate ${page.rotate} `
      + `/Resources << /Font << /F1 3 0 R /F2 4 0 R >> /XObject << ${used} >> >> /Contents ${firstPage + i * 2 + 1} 0 R >>`);
    compressed(firstPage + i * 2 + 1, "", strToU8(page.content, true));
  });
  const xref = length;
  const count = firstPage + pages.length * 2;
  write(`xref\n0 ${count}\n0000000000 65535 f \n`);
  for (let id = 1; id < count; id++) write(String(offsets[id]).padStart(10, "0") + " 00000 n \n");
  write(`trailer\n<< /Size ${count} /Root 1 0 R /Info 5 0 R >>\nstartxref\n${xref}\n%%EOF\n`);

  const file = new Uint8Array(length);
  let at = 0;
  for (const part of parts) {
    file.set(part, at);
    at += part.length;
  }
  return file;
}

export function samplePdf(): Uint8Array {
  const next = random(2);
  const pages = Array.from({ length: PDF.pages }, () => new Page());
  const [one, two, three, four, five, six, seven, eight] = pages as [Page, Page, Page, Page, Page, Page, Page, Page];

  one.text("Pages for Testing", 72, 90, 24, "F2");
  one.text("1. The Harbour", 72, 130, 16, "F2");
  let y = one.block(`${paragraph(next, 4)} ${UNIQUE} ${paragraph(next, 4)}`, 72, 156, 468);
  y = one.block(`${paragraph(next, 2)} ${REPEATED} ${paragraph(next, 6)}`, 72, y + 10, 468);
  while (y < 640) y = one.block(paragraph(next, 5), 72, y + 10, 468);
  one.text(PDF.acrossPages.from, 72, 720);
  one.text("Page 1", 290, 765, 9);

  two.text(PDF.acrossPages.to, 72, 80);
  two.text("2. The Road Inland", 72, 116, 16, "F2");
  for (y = 132; y < 660;) y = two.block(paragraph(next, 7), 72, y + 10, 468);
  two.text("Page 2", 290, 765, 9);

  three.text("3. Two Columns", 72, 90, 16, "F2");
  // The right column's lines sit 4 points lower, as in books whose columns don't share a grid.
  for (const [x, top, first, last] of [[72, 116, "", PDF.columns.leftEnd], [318, 120, PDF.columns.rightStart + " ", ""]] as const) {
    const lines = wrap(first + paragraph(next, 40), 10, 222).slice(0, 45);
    lines.forEach((line, i) => three.text(line, x, top + i * 13, 10));
    if (last) three.text(last, x, top + lines.length * 13, 10);
  }

  // Turned back by the page's own rotation. Its width is the height of the others.
  four.rotate = 90;
  const turnedLines = [PDF.rotated.text, ...wrap(paragraph(next, 12), 11, 600)];
  turnedLines.forEach((line, i) => {
    const escaped = line.replace(/[\\()]/g, "\\$&");
    four.content += `BT /F1 11 Tf 0 1 -1 0 ${90 + i * 15} 72 Tm (${escaped}) Tj ET\n`;
  });

  five.text("5. A Line down the Page", 72, 90, 16, "F2");
  five.block(paragraph(next, 8), 72, 116, 380);
  five.text(PDF.sideways.text, 520, 120, 14, "F1", true);

  six.text("6. Joined Letters", 72, 90, 16, "F2");
  const joined = PDF.ligatures.text.replaceAll("fi", FI).replaceAll("fl", FL);
  six.text(joined, 72, 120, 14);
  six.block(`${paragraph(next, 3)} ${REPEATED} ${paragraph(next, 3)}`, 72, 150, 468);

  seven.text("7. An Empty Space", 72, 90, 16, "F2");
  seven.block(`${REPEATED} ${paragraph(next, 3)}`, 72, 116, 468);
  seven.text(PDF.gap.above, 72, 220);
  seven.text(PDF.gap.below, 72, 560);
  // Words placed one by one, as in justified text.
  let x = 72;
  for (const word of "These words were each placed on their own.".split(" ")) {
    seven.text(word, x, 600);
    x += widthOf(word, 11) + 7;
  }

  eight.text("8. The End", 72, 90, 16, "F2");
  eight.block(paragraph(next, 6), 72, 116, 468);

  return build(PDF.title, PDF.author, pages);
}

/** Tens of megabytes: every page has a picture of its own that hardly compresses. */
export function largePdfBytes(): Uint8Array {
  const next = random(3);
  const images: Record<string, { width: number; height: number; pixels: Uint8Array }> = {};
  const pages = Array.from({ length: LARGE_PDF.pages }, (_, i) => {
    const page = new Page();
    page.text(`Chapter ${Math.floor(i / 20) + 1}`, 72, 80, 16, "F2");
    page.text(LARGE_PDF.line(i + 1), 72, 110);
    page.block(Array.from({ length: 14 }, () => sentence(next)).join(" "), 72, 130, 468);
    const width = 240, height = 160;
    const pixels = new Uint8Array(width * height * 3);
    for (let at = 0; at < pixels.length; at++) pixels[at] = (at / pixels.length) * 128 + next() * 127;
    images["I" + i] = { width, height, pixels };
    page.image("I" + i, 72, 360, 468, 312);
    page.text(String(i + 1), 300, 760, 9);
    return page;
  });
  return build("A Large Book", PDF.author, pages, images);
}
