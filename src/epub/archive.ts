import { sha1 } from "@noble/hashes/legacy.js";
import { utf8ToBytes } from "@noble/hashes/utils.js";
import { EPUB } from "../../vendor/foliate-js/epub.js";
import { BlobReader, BlobWriter, configure, TextWriter, ZipReader } from "../../vendor/foliate-js/zip.js";

// Its workers would have to be loaded from separate files, which a plugin doesn't have.
configure({ useWebWorkers: false });

/** Opens the archive of an EPUB and reads its package. Rejects with a readable message. */
export async function openEpub(data: ArrayBuffer): Promise<EPUB> {
  const entries = await new ZipReader(new BlobReader(new Blob([data]))).getEntries()
    .catch(() => { throw new Error("the file isn't an EPUB, or it is damaged"); });
  const files = new Map(entries.map(entry => [entry.filename, entry]));
  return new EPUB({
    loadText: async path => await files.get(path)?.getData(new TextWriter()) ?? null,
    loadBlob: async (path, type) => await files.get(path)?.getData(new BlobWriter(type)) ?? null,
    getSize: path => files.get(path)?.uncompressedSize ?? 0,
    sha1: async text => sha1(utf8ToBytes(text)),
  }).init();
}
