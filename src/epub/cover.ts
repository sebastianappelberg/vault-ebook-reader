// Cover extraction and resizing for EPUB files, offline and without modifying the book.
import { logError } from "../ui";
import { parseChapter, resolvePath, type Archive } from "./archive";

const XLINK = "http://www.w3.org/1999/xlink";

/** Extracts the book's cover as a JPEG or PNG Blob at most `width` pixels wide, or null if there is none. */
export async function extractCover(archive: Archive, width: number): Promise<Blob | null> {
  const cover = archive.epub.resources.cover;
  if (!cover?.href) return null;
  const maxWidth = Math.max(1, Math.round(width));
  const raw = await loadCoverBlob(archive, cover.href, cover.mediaType);
  if (!raw || !raw.size) return null;

  const isSvg = raw.type === "image/svg+xml" || /\.svg$/i.test(cover.href);
  if (!isSvg && (raw.type === "image/png" || raw.type === "image/jpeg")) {
    const size = readImageDimensions(new Uint8Array(await raw.slice(0, Math.min(raw.size, 65536)).arrayBuffer()), raw.type);
    if (size && size.width > 0 && size.width <= maxWidth) return raw;
  }

  let sourceBlob = raw;
  if (isSvg) {
    const prepared = prepareSvg(await raw.text(), maxWidth);
    if (!prepared) return null;
    sourceBlob = prepared;
  }

  if (typeof document === "undefined") return null;
  return rasterize(sourceBlob, maxWidth, raw.type === "image/jpeg" ? "image/jpeg" : "image/png");
}

async function loadCoverBlob(archive: Archive, href: string, mediaType?: string): Promise<Blob | null> {
  if (/html/i.test(mediaType ?? "") || /\.x?html?$/i.test(href)) {
    const text = await archive.text(href).catch(() => null);
    if (!text) return null;
    const doc = parseChapter(text, href);
    const img = doc.querySelector("img[src]");
    const imgSrc = img?.getAttribute("src");
    if (imgSrc) {
      const target = resolvePath(imgSrc, href);
      return target ? archive.blob(target.path).catch(() => null) : null;
    }
    const svg = doc.querySelector("svg");
    if (svg) {
      const image = svg.querySelector("image");
      const imageHref = image?.getAttribute("href") ?? image?.getAttributeNS(XLINK, "href");
      if (imageHref && !imageHref.startsWith("data:")) {
        const target = resolvePath(imageHref, href);
        if (target) return archive.blob(target.path).catch(() => null);
      }
      return new Blob([new XMLSerializer().serializeToString(svg)], { type: "image/svg+xml" });
    }
    return null;
  }
  const blob = await archive.blob(href).catch(() => null);
  if (!blob) return null;
  return blob.type ? blob : new Blob([blob], { type: mediaType || "" });
}

function readImageDimensions(bytes: Uint8Array, type: string): { width: number; height: number } | null {
  if (bytes.length < 24) return null;
  if (type === "image/png") {
    if (bytes[0] !== 0x89 || bytes[1] !== 0x50 || bytes[2] !== 0x4e || bytes[3] !== 0x47) return null;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    return { width: view.getUint32(16), height: view.getUint32(20) };
  }
  if (type === "image/jpeg") {
    if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
    let i = 2;
    while (i + 9 < bytes.length) {
      if (bytes[i] !== 0xff) break;
      const marker = bytes[i + 1]!;
      i += 2;
      if (marker === 0xd8 || marker === 0xd9) continue;
      if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
        const height = (bytes[i + 3]! << 8) | bytes[i + 4]!;
        const width = (bytes[i + 5]! << 8) | bytes[i + 6]!;
        return { width, height };
      }
      const len = (bytes[i]! << 8) | bytes[i + 1]!;
      if (len < 2) break;
      i += len;
    }
  }
  return null;
}

function prepareSvg(source: string, maxWidth: number): Blob | null {
  const parser = new DOMParser();
  const doc = parser.parseFromString(source, "image/svg+xml");
  const svg = doc.documentElement;
  if (!svg || svg.localName !== "svg" || doc.querySelector("parsererror")) return null;
  // Strip scripts, event handlers, and external references before decoding into an Image.
  for (const bad of [...doc.querySelectorAll("script, foreignObject, iframe, object, embed")]) bad.remove();
  for (const el of [svg, ...doc.querySelectorAll("*")]) {
    for (const attr of [...el.attributes]) {
      if (/^on/i.test(attr.name)) el.removeAttribute(attr.name);
      else if (/^(href|xlink:href|src)$/i.test(attr.name) && /^\s*(?:https?:|\/\/|javascript:)/i.test(attr.value)) {
        el.removeAttribute(attr.name);
      } else if (/url\s*\(\s*["']?(?:https?:|\/\/)/i.test(attr.value)) {
        el.removeAttribute(attr.name);
      }
    }
  }

  const rawW = parseSvgLength(svg.getAttribute("width"));
  const rawH = parseSvgLength(svg.getAttribute("height"));
  const viewBox = svg.getAttribute("viewBox")?.trim().split(/[\s,]+/).map(Number);
  const validViewBox = !!viewBox && viewBox.length === 4 && viewBox.every(Number.isFinite) && viewBox[2]! > 0 && viewBox[3]! > 0;
  let w: number;
  let h: number;
  if (rawW && rawH) {
    w = rawW;
    h = rawH;
  } else if (validViewBox) {
    const vbW = viewBox![2]!;
    const vbH = viewBox![3]!;
    if (rawW) {
      w = rawW;
      h = rawW * vbH / vbW;
    } else if (rawH) {
      h = rawH;
      w = rawH * vbW / vbH;
    } else {
      w = vbW;
      h = vbH;
    }
  } else if (rawW) {
    w = rawW;
    h = Math.round(rawW * 1.5);
  } else if (rawH) {
    h = rawH;
    w = Math.round(rawH / 1.5);
  } else {
    w = maxWidth;
    h = Math.round(maxWidth * 1.5);
  }
  if (!validViewBox && (rawW > 0 || rawH > 0)) {
    svg.setAttribute("viewBox", `0 0 ${w} ${h}`);
  }
  const scale = Math.min(1, maxWidth / w);
  svg.setAttribute("width", String(Math.max(1, Math.round(w * scale))));
  svg.setAttribute("height", String(Math.max(1, Math.round(h * scale))));
  return new Blob([new XMLSerializer().serializeToString(svg)], { type: "image/svg+xml" });
}

function parseSvgLength(raw: string | null): number {
  if (!raw) return 0;
  const match = /^\s*([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)\s*(px|pt|pc|in|cm|mm|q)?\s*$/i.exec(raw);
  if (!match) return 0;
  const value = Number(match[1]);
  if (!Number.isFinite(value) || value <= 0) return 0;
  const unit = (match[2] ?? "px").toLowerCase();
  const factor: Record<string, number> = { px: 1, pt: 96 / 72, pc: 16, in: 96, cm: 96 / 2.54, mm: 96 / 25.4, q: 96 / 101.6 };
  return value * (factor[unit] ?? 1);
}

async function rasterize(blob: Blob, maxWidth: number, mime: "image/jpeg" | "image/png"): Promise<Blob | null> {
  const url = URL.createObjectURL(blob);
  const canvas = document.createElement("canvas");
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const image = new Image();
      image.onload = () => resolve(image);
      image.onerror = () => reject(new Error("the cover image can't be decoded"));
      image.src = url;
    });
    const srcW = img.naturalWidth;
    const srcH = img.naturalHeight;
    if (!srcW || !srcH) return null;
    if (srcW <= maxWidth && (blob.type === "image/jpeg" || blob.type === "image/png")) return blob;
    const scale = Math.min(1, maxWidth / srcW);
    const targetW = Math.max(1, Math.round(srcW * scale));
    const targetH = Math.max(1, Math.round(srcH * scale));
    canvas.width = targetW;
    canvas.height = targetH;
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    if (mime === "image/jpeg") {
      ctx.fillStyle = "#fff";
      ctx.fillRect(0, 0, targetW, targetH);
    }
    ctx.drawImage(img, 0, 0, targetW, targetH);
    return await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, mime, 0.85));
  } catch (error) {
    logError("the cover of the EPUB can't be drawn", error);
    return null;
  } finally {
    canvas.width = 0;
    canvas.height = 0;
    URL.revokeObjectURL(url);
  }
}
