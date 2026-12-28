import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";

/** SHA-256 in hexadecimal. The browser's own is missing where the page isn't a secure context. */
export async function sha256Hex(data: ArrayBuffer): Promise<string> {
  const subtle = globalThis.crypto?.subtle as SubtleCrypto | undefined;
  if (subtle) {
    try {
      return bytesToHex(new Uint8Array(await subtle.digest("SHA-256", data)));
    } catch { /* the one below always works */ }
  }
  return bytesToHex(sha256(new Uint8Array(data)));
}
