// Small PDFs for one purpose each, made when a test needs them.
import { createHash } from "node:crypto";

export interface PageSpec {
  /** Text with its place from the bottom left, or drawing commands. */
  content: string;
  size?: [number, number];
  rotate?: number;
}

const FONT = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>";

/** Text at a place. `matrix` turns and stretches it. */
export const text = (words: string, x: number, y: number, size = 12, matrix = "1 0 0 1") =>
  `BT /F1 ${size} Tf ${matrix} ${x} ${y} Tm (${words.replace(/[\\()]/g, "\\$&")}) Tj ET\n`;

/** A grey picture that fills the page, as a scanner makes it. */
export const scan = (width: number, height: number) =>
  `q ${width} 0 0 ${height} 0 0 cm BI /W 2 /H 2 /CS /G /BPC 8 /F /AHx ID 40A0C060> EI Q\n`;

function rc4(key: Uint8Array, data: Uint8Array): Uint8Array {
  const s = Uint8Array.from({ length: 256 }, (_, i) => i);
  for (let i = 0, j = 0; i < 256; i++) {
    j = (j + s[i]! + key[i % key.length]!) & 255;
    [s[i], s[j]] = [s[j]!, s[i]!];
  }
  let [i, j] = [0, 0];
  return data.map(byte => {
    i = (i + 1) & 255;
    j = (j + s[i]!) & 255;
    [s[i], s[j]] = [s[j]!, s[i]!];
    return byte ^ s[(s[i]! + s[j]!) & 255]!;
  });
}

/** What a file needs to ask for a password: the oldest scheme of the PDF standard. */
function encryption(password: string, id: Uint8Array): string {
  const padding = Buffer.from("28BF4E5E4E758A4164004E56FFFA01082E2E00B6D0683E802F0CA9FE6453697A", "hex");
  const padded = Buffer.concat([Buffer.from(password, "latin1"), padding]).subarray(0, 32);
  const md5 = (...parts: Uint8Array[]) => createHash("md5").update(Buffer.concat(parts)).digest();
  const owner = rc4(md5(padded).subarray(0, 5), padded);
  const key = md5(padded, owner, Uint8Array.of(0xfc, 0xff, 0xff, 0xff), id).subarray(0, 5);
  const hex = (data: Uint8Array) => `<${Buffer.from(data).toString("hex")}>`;
  return `<< /Filter /Standard /V 1 /R 2 /Length 40 /P -4 /O ${hex(owner)} /U ${hex(rc4(key, padding))} >>`;
}

/** Says that the letters a to z are Hebrew ones. */
const HEBREW = "/CIDInit /ProcSet findresource begin 12 dict begin begincmap /CMapName /H def /CMapType 2 def\n"
  + "1 begincodespacerange <00> <FF> endcodespacerange\n"
  + "2 beginbfrange <20> <20> <0020> <61> <7A> <05D0> endbfrange\nendcmap end end";

export function makePdf(pages: PageSpec[], { password, hebrew }: { password?: string; hebrew?: boolean } = {}): Uint8Array {
  const id = Buffer.from("00112233445566778899aabbccddeeff", "hex");
  const objects = ["<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Count ${pages.length} /Kids [${pages.map((_, i) => `${4 + i * 2} 0 R`).join(" ")}] >>`, FONT];
  pages.forEach(({ content, size = [612, 792], rotate = 0 }, i) => {
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${size.join(" ")}] /Rotate ${rotate} `
      + `/Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + i * 2} 0 R >>`);
    objects.push(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
  });
  if (hebrew) {
    objects.push(`<< /Length ${HEBREW.length} >>\nstream\n${HEBREW}\nendstream`);
    objects[2] = FONT.replace(">>", `/ToUnicode ${objects.length} 0 R >>`);
  }
  if (password) objects.push(encryption(password, id));
  let file = "%PDF-1.4\n";
  const offsets = objects.map((object, i) => {
    const at = file.length;
    file += `${i + 1} 0 obj\n${object}\nendobj\n`;
    return at;
  });
  const xref = file.length;
  file += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map(at => String(at).padStart(10, "0") + " 00000 n \n").join("")}`
    + `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R /ID [<${id.toString("hex")}> <${id.toString("hex")}>]`
    + `${password ? ` /Encrypt ${objects.length} 0 R` : ""} >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(file, "latin1");
}
