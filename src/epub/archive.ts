// The EPUB as a file: its archive, its package, and the bytes and texts in it.
import { sha1 } from "@noble/hashes/legacy.js";
import { utf8ToBytes } from "@noble/hashes/utils.js";
import { EPUB, type Section } from "../../vendor/foliate-js/epub.js";
import { logError } from "../ui";
import { BlobReader, BlobWriter, configure, TextWriter, ZipReader } from "../../vendor/foliate-js/zip.js";

// Its workers would have to be loaded from separate files, which a plugin doesn't have.
configure({ useWebWorkers: false });

const IDPF_FONTS = "http://www.idpf.org/2008/embedding";
const ADOBE_FONTS = "http://ns.adobe.com/pdf/enc#RC";
const FONT = /\.(otf|ttf|ttc|woff2?|eot|dfont)$/i;
const TYPES: Record<string, string> = {
  svg: "image/svg+xml", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", avif: "image/avif",
};

export interface Archive {
  epub: EPUB;
  /** All that the book lists as its chapters. foliate-js leaves out those that lead to no file. */
  chapters: Pick<Section, "id" | "size" | "cfi">[];
  /** Null for a file that isn't there. */
  text(path: string): Promise<string | null>;
  /** With obfuscated fonts made readable. */
  blob(path: string): Promise<Blob | null>;
}

const PROTECTED = "it is protected by DRM, so only the shop's own app can open it";

export const openEpub = async (data: ArrayBuffer): Promise<EPUB> => (await openArchive(data)).epub;

/** Opens the archive of an EPUB and reads its package. Rejects with a readable message. */
export async function openArchive(data: ArrayBuffer): Promise<Archive> {
  const entries = await new ZipReader(new BlobReader(new Blob([data]))).getEntries()
    .catch(() => { throw new Error("the file isn't an EPUB, or it is damaged"); });
  const files = new Map(entries.map(entry => [entry.filename, entry]));
  const text = async (path: string) => await files.get(path)?.getData(new TextWriter()) ?? null;
  const rawBlob = async (path: string, type?: string) => await files.get(path)?.getData(new BlobWriter(type)) ?? null;

  if (!files.has("META-INF/container.xml")) throw new Error("the file isn't an EPUB, or it is damaged");
  if (files.get("META-INF/container.xml")!.encrypted) throw new Error("the file is locked with a password");
  const fonts = fontsToRestore(await text("META-INF/encryption.xml"));

  const epub = await new EPUB({
    loadText: text,
    loadBlob: rawBlob,
    getSize: path => files.get(path)?.uncompressedSize ?? 0,
    sha1: async value => sha1(utf8ToBytes(value)),
  }).init().catch((error: unknown) => {
    logError("the package of the EPUB can't be read", error);
    throw new Error("the EPUB is damaged: its table of files can't be read");
  });
  if (!epub.sections.length) throw new Error("the EPUB has no chapters");
  const { spine, cfis } = epub.resources;
  if (epub.rendition.layout === "pre-paginated"
    || spine.every(({ properties }) => properties?.includes("rendition:layout-pre-paginated"))) {
    throw new Error("its pages have a fixed layout, as in comics and picture books, which this reader can't show");
  }

  const known = new Map(epub.sections.map(section => [section.cfi, section]));
  return {
    epub,
    // No file has such a name, so these can't be read, as any other chapter whose file is missing.
    chapters: spine.map(({ idref }, i) => known.get(cfis[i]!) ?? { id: `(no file for "${idref}")`, size: 0, cfi: cfis[i]! }),
    text,
    async blob(path) {
      const blob = await rawBlob(path, TYPES[path.split(".").pop()!.toLowerCase()]);
      const algorithm = fonts.get(path);
      return blob && algorithm ? restoreFont(blob, algorithm, epub.resources.opf) : blob;
    },
  };
}

/** Fonts that are only obfuscated, with how. Anything else that is encrypted can't be read at all. */
function fontsToRestore(xml: string | null): Map<string, string> {
  const fonts = new Map<string, string>();
  if (!xml) return fonts;
  const doc = new DOMParser().parseFromString(xml, "application/xml");
  for (const item of doc.getElementsByTagNameNS("*", "EncryptedData")) {
    const algorithm = item.getElementsByTagNameNS("*", "EncryptionMethod")[0]?.getAttribute("Algorithm") ?? "";
    const uri = item.getElementsByTagNameNS("*", "CipherReference")[0]?.getAttribute("URI") ?? "";
    const path = decode(uri);
    if (algorithm === IDPF_FONTS || algorithm === ADOBE_FONTS) fonts.set(path, algorithm);
    else if (!FONT.test(path)) throw new Error(PROTECTED);
  }
  return fonts;
}

async function restoreFont(blob: Blob, algorithm: string, opf: Document): Promise<Blob> {
  const ids = [...opf.getElementsByTagNameNS("http://purl.org/dc/elements/1.1/", "identifier")];
  let key: Uint8Array;
  let length: number;
  if (algorithm === IDPF_FONTS) {
    const name = opf.documentElement.getAttribute("unique-identifier");
    const id = ids.find(element => element.getAttribute("id") === name) ?? ids[0];
    key = sha1(utf8ToBytes((id?.textContent ?? "").replace(/[ \t\r\n]/g, "")));
    length = 1040;
  } else {
    const uuid = ids.map(id => /[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/i.exec(id.textContent)?.[0]).find(Boolean) ?? "";
    key = Uint8Array.from(uuid.replaceAll("-", "").match(/../g) ?? [], byte => parseInt(byte, 16));
    length = 1024;
  }
  if (!key.length) return blob;
  const start = new Uint8Array(await blob.slice(0, length).arrayBuffer());
  for (let i = 0; i < start.length; i++) start[i]! ^= key[i % key.length]!;
  return new Blob([start, blob.slice(length)], { type: blob.type });
}

function decode(path: string): string {
  try { return decodeURIComponent(path); } catch { return path; }
}

const ROOT = "https://book.invalid";

/** Where a link in a file of the book leads, or null if that is outside the book. */
export function resolvePath(href: string, from: string): { path: string; hash: string } | null {
  try {
    const url = new URL(href, `${ROOT}/${from.split("/").map(encodeURIComponent).join("/")}`);
    if (url.origin !== ROOT) return null;
    return { path: decode(url.pathname.slice(1)), hash: decode(url.hash.slice(1)) };
  } catch {
    return null;
  }
}

/**
 * A chapter as it is in the file: positions are computed against this. Many books aren't valid XHTML. Those
 * are read as HTML, as other readers do.
 */
export function parseChapter(source: string, path: string): Document {
  const parser = new DOMParser();
  const parse = (text: string, type: DOMParserSupportedType) => {
    const doc = parser.parseFromString(text, type);
    return doc.querySelector("parsererror") ? null : doc;
  };
  const text = source.replace(/^\ufeff/, "").trimStart();
  if (/\.svg$/i.test(path)) {
    const svg = parse(text, "image/svg+xml");
    if (svg) return svg;
  }
  const xhtml = (value: string) => {
    const doc = parse(value, "application/xhtml+xml");
    return doc?.documentElement.namespaceURI === "http://www.w3.org/1999/xhtml" ? doc : null;
  };
  // Often the only mistake is a name such as &nbsp;, which XML doesn't know by itself.
  const named = () => text.replace(/&(?!(?:amp|lt|gt|quot|apos);)[a-z][a-z0-9]*;/gi, name =>
    parser.parseFromString(name, "text/html").body.textContent.replace(/[&<]/g, c => (c === "&" ? "&amp;" : "&lt;")));
  return xhtml(text) ?? xhtml(named()) ?? parser.parseFromString(closeEmpty(text), "text/html");
}

/** HTML doesn't know <a id="x"/> and would put all that follows inside the link. */
function closeEmpty(text: string): string {
  return text.replace(/<(?!(?:area|base|br|col|embed|hr|img|input|link|meta|param|source|track|wbr)\b)([a-z][\w:-]*)((?:"[^"]*"|'[^']*'|[^"'<>])*)\/>/gi, "<$1$2></$1>");
}
