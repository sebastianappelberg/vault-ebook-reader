// How wide characters are: in the fonts of the file, and in those the browser shows instead.
import type { Widths } from "./layout";

const UNKNOWN: Widths = () => undefined;
const known = new WeakMap<object, Widths>();

/**
 * The widths in a font as PDF.js has loaded it with `fontExtraProperties`. That option isn't documented, so
 * anything may be missing. Then the browser's font, stretched to each piece of text, has to do.
 */
export function printedWidths(font: any): Widths {
  if (!font || typeof font !== "object" || !font.widths || !font.toUnicode) return UNKNOWN;
  const cached = known.get(font);
  if (cached) return cached;
  const { widths, toUnicode, cMap, defaultWidth } = font;
  const unit = font.fontMatrix?.[0] || 0.001;
  const found = new Map<string, number>();
  const composed = new Map<string, number>();
  const add = (code: number, unicode: unknown) => {
    const text = typeof unicode === "string" ? unicode : String.fromCodePoint(code);
    const width = widths[cMap?._map?.[code] ?? code] ?? defaultWidth;
    if (typeof width !== "number") return;
    if (!found.has(text)) found.set(text, width * unit);
    // PDF.js writes the ligature U+FB01 as "fi", for one.
    const plain = text.normalize("NFKC");
    if (plain !== text && !composed.has(plain)) composed.set(plain, width * unit);
  };
  if (toUnicode._map) for (const code of Object.keys(toUnicode._map)) add(Number(code), toUnicode._map[code]);
  else if (toUnicode.lastChar <= 0x10ffff) for (let code = toUnicode.firstChar; code <= toUnicode.lastChar; code++) add(code, null);
  const result: Widths = found.size ? text => found.get(text) ?? composed.get(text) : UNKNOWN;
  known.set(font, result);
  return result;
}

const MEASURED = 100;

/** Measures characters in the browser's fonts. */
export function createMeasure(doc: Document): (family: string) => (text: string) => number {
  const context = doc.createElement("canvas").getContext("2d");
  const families = new Map<string, (text: string) => number>();
  return family => {
    let measure = families.get(family);
    if (!measure) {
      const widths = new Map<string, number>();
      measure = text => {
        let width = widths.get(text);
        if (width === undefined) {
          if (context) context.font = `${MEASURED}px ${family}`;
          width = context ? context.measureText(text).width / MEASURED : text.length / 2;
          if (text.length < 3) widths.set(text, width);
        }
        return width;
      };
      families.set(family, measure);
    }
    return measure;
  };
}
