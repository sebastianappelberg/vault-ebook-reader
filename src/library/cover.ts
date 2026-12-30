// Deterministic generated book covers for books without an embedded cover image.
import type { Format } from "../contract";

const PALETTES: readonly { bg: string; accent: string }[] = [
  { bg: "#214e55", accent: "#397a82" }, // deep teal
  { bg: "#5d2a37", accent: "#8c4558" }, // burgundy
  { bg: "#2c4260", accent: "#4a6c99" }, // slate blue
  { bg: "#2d4c3b", accent: "#4b795e" }, // forest green
  { bg: "#7a442d", accent: "#ab6647" }, // terracotta
  { bg: "#3a3461", accent: "#605796" }, // indigo
  { bg: "#523254", accent: "#7c507f" }, // plum
  { bg: "#6c5324", accent: "#9a7938" }, // ochre
  { bg: "#393e44", accent: "#5a626b" }, // charcoal
  { bg: "#49542e", accent: "#708048" }, // olive
];

function hashKey(key: string): number {
  let hash = 2166136261;
  for (let i = 0; i < key.length; i++) {
    hash ^= key.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

export function coverPalette(book: { title: string; author: string; path: string }): { bg: string; accent: string } {
  const index = hashKey(`${book.title}\0${book.author}\0${book.path}`) % PALETTES.length;
  return PALETTES[index]!;
}

export function renderFallbackCover(
  doc: Document,
  book: { title: string; author: string; format: Format; path: string },
): HTMLElement {
  const { bg, accent } = coverPalette(book);
  const el = doc.createElement("div");
  el.className = "ver-cover-generated";
  el.style.setProperty("--ver-cover-bg", bg);
  el.style.setProperty("--ver-cover-accent", accent);
  el.setAttribute("aria-hidden", "true");

  const title = doc.createElement("div");
  title.className = "ver-cover-title";
  title.textContent = book.title;
  el.append(title);

  if (book.author) {
    const author = doc.createElement("div");
    author.className = "ver-cover-author";
    author.textContent = book.author;
    el.append(author);
  }

  const format = doc.createElement("div");
  format.className = "ver-cover-format";
  format.textContent = book.format.toUpperCase();
  el.append(format);

  return el;
}
