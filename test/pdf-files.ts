// Small PDFs for one purpose each, made when a test needs them.
import { createHash } from "node:crypto";

export interface LinkSpec {
  /** Rectangle in PDF user space [x1, y1, x2, y2]. */
  rect: [number, number, number, number];
  /** 1-based page number (explicit XYZ dest), explicit XYZ coordinates, or named destination string. */
  dest?: number | string | { page: number; x?: number | null; y?: number | null };
  /** External URI link. */
  url?: string;
}

export interface OutlineSpec {
  title: string;
  /** 1-based target page number. */
  page?: number;
  /** Named destination string. */
  dest?: string;
  children?: OutlineSpec[];
}

export interface PageSpec {
  /** Text with its place from the bottom left, or drawing commands. */
  content: string;
  size?: [number, number];
  rotate?: number;
  links?: LinkSpec[];
}

export interface PdfOptions {
  password?: string;
  hebrew?: boolean;
  greek?: boolean;
  title?: string;
  author?: string;
  language?: string;
  namedDests?: Record<string, { page: number; y?: number }>;
  outline?: OutlineSpec[];
}

const FONT = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>";

const pdfString = (value: string) => `(${value.replace(/[\\()]/g, "\\$&")})`;

/** Text at a place. `matrix` turns and stretches it. */
export const text = (words: string, x: number, y: number, size = 12, matrix = "1 0 0 1") =>
  `BT /F1 ${size} Tf ${matrix} ${x} ${y} Tm ${pdfString(words)} Tj ET\n`;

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

/** Maps O->Ο, S->Σ, c->σ, o->ο, s->ς for Greek case-folding tests. */
const GREEK = "/CIDInit /ProcSet findresource begin 12 dict begin begincmap /CMapName /G def /CMapType 2 def\n"
  + "1 begincodespacerange <00> <FF> endcodespacerange\n"
  + "6 beginbfchar <20> <0020> <4F> <039F> <53> <03A3> <63> <03C3> <6F> <03BF> <73> <03C2> endbfchar\nendcmap end end";

export function makePdf(pages: PageSpec[], options: PdfOptions = {}): Uint8Array {
  const { password, hebrew, greek, title, author, language, namedDests, outline } = options;
  const id = Buffer.from("00112233445566778899aabbccddeeff", "hex");
  const pageObjNum = (page: number) => 4 + (page - 1) * 2;
  const objects = [
    "", // Catalog filled after optional objects are allocated.
    `<< /Type /Pages /Count ${pages.length} /Kids [${pages.map((_, i) => `${pageObjNum(i + 1)} 0 R`).join(" ")}] >>`,
    FONT,
  ];
  const push = (body: string) => {
    objects.push(body);
    return objects.length;
  };

  const pageAnnots: number[][] = pages.map(() => []);
  pages.forEach(({ content, size = [612, 792], rotate = 0 }, i) => {
    objects.push(""); // placeholder for page dict
    objects.push(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
    void size;
    void rotate;
    void i;
  });

  // Allocate link annotations.
  pages.forEach((page, i) => {
    for (const link of page.links ?? []) {
      let action = "";
      if (link.url) {
        action = `/A << /S /URI /URI ${pdfString(link.url)} >>`;
      } else if (typeof link.dest === "number") {
        action = `/Dest [${pageObjNum(link.dest)} 0 R /XYZ 0 700 null]`;
      } else if (link.dest && typeof link.dest === "object") {
        const dx = link.dest.x ?? "null";
        const dy = link.dest.y ?? "null";
        action = `/Dest [${pageObjNum(link.dest.page)} 0 R /XYZ ${dx} ${dy} null]`;
      } else if (typeof link.dest === "string") {
        action = `/Dest ${pdfString(link.dest)}`;
      }
      pageAnnots[i]!.push(push(`<< /Type /Annot /Subtype /Link /Rect [${link.rect.join(" ")}] /Border [0 0 0] ${action} >>`));
    }
  });

  // Fill page dicts now that annotation object numbers are known.
  pages.forEach(({ size = [612, 792], rotate = 0 }, i) => {
    const annots = pageAnnots[i]!;
    const annotEntry = annots.length ? ` /Annots [${annots.map(n => `${n} 0 R`).join(" ")}]` : "";
    objects[pageObjNum(i + 1) - 1] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${size.join(" ")}] /Rotate ${rotate} `
      + `/Resources << /Font << /F1 3 0 R >> >>${annotEntry} /Contents ${pageObjNum(i + 1) + 1} 0 R >>`;
  });

  if (hebrew) {
    const cmap = push(`<< /Length ${HEBREW.length} >>\nstream\n${HEBREW}\nendstream`);
    objects[2] = FONT.replace(">>", `/ToUnicode ${cmap} 0 R >>`);
  } else if (greek) {
    const cmap = push(`<< /Length ${GREEK.length} >>\nstream\n${GREEK}\nendstream`);
    objects[2] = FONT.replace(">>", `/ToUnicode ${cmap} 0 R >>`);
  }

  let catalogExtras = "";
  if (language) catalogExtras += ` /Lang ${pdfString(language)}`;

  if (namedDests && Object.keys(namedDests).length) {
    const entries = Object.entries(namedDests)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([name, target]) => `${pdfString(name)} [${pageObjNum(target.page)} 0 R /XYZ 0 ${target.y ?? 700} null]`);
    const namesDict = push(`<< /Names [${entries.join(" ")}] >>`);
    const destsRoot = push(`<< /Dests ${namesDict} 0 R >>`);
    catalogExtras += ` /Names ${destsRoot} 0 R`;
  }

  if (outline?.length) {
    const rootId = push("");
    const countAll = (items: OutlineSpec[]): number =>
      items.reduce((sum, item) => sum + 1 + (item.children ? countAll(item.children) : 0), 0);
    const buildLevel = (items: OutlineSpec[], parentId: number): { first: number; last: number } => {
      const ids = items.map(() => push(""));
      items.forEach((item, i) => {
        const self = ids[i]!;
        const prev = i > 0 ? ` /Prev ${ids[i - 1]} 0 R` : "";
        const next = i + 1 < ids.length ? ` /Next ${ids[i + 1]} 0 R` : "";
        let dest = "";
        if (typeof item.page === "number") dest = ` /Dest [${pageObjNum(item.page)} 0 R /XYZ 0 700 null]`;
        else if (typeof item.dest === "string") dest = ` /Dest ${pdfString(item.dest)}`;
        let kids = "";
        if (item.children?.length) {
          const child = buildLevel(item.children, self);
          kids = ` /First ${child.first} 0 R /Last ${child.last} 0 R /Count ${countAll(item.children)}`;
        }
        objects[self - 1] = `<< /Title ${pdfString(item.title)} /Parent ${parentId} 0 R${prev}${next}${dest}${kids} >>`;
      });
      return { first: ids[0]!, last: ids.at(-1)! };
    };
    const top = buildLevel(outline, rootId);
    objects[rootId - 1] = `<< /Type /Outlines /First ${top.first} 0 R /Last ${top.last} 0 R /Count ${countAll(outline)} >>`;
    catalogExtras += ` /Outlines ${rootId} 0 R`;
  }

  objects[0] = `<< /Type /Catalog /Pages 2 0 R${catalogExtras} >>`;

  let infoId: number | null = null;
  if (title !== undefined || author !== undefined) {
    const parts: string[] = [];
    if (title !== undefined) parts.push(`/Title ${pdfString(title)}`);
    if (author !== undefined) parts.push(`/Author ${pdfString(author)}`);
    infoId = push(`<< ${parts.join(" ")} >>`);
  }

  let encryptId: number | null = null;
  if (password) encryptId = push(encryption(password, id));

  let file = "%PDF-1.4\n";
  const offsets = objects.map((object, i) => {
    const at = file.length;
    file += `${i + 1} 0 obj\n${object}\nendobj\n`;
    return at;
  });
  const xref = file.length;
  file += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map(at => String(at).padStart(10, "0") + " 00000 n \n").join("")}`
    + `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R${infoId ? ` /Info ${infoId} 0 R` : ""} /ID [<${id.toString("hex")}> <${id.toString("hex")}>]`
    + `${encryptId ? ` /Encrypt ${encryptId} 0 R` : ""} >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(file, "latin1");
}
