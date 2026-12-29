// The book's own styles, made to work and to be safe in a page that holds many chapters at once.
//
// The browser parses them, so only what it understands gets through. Each chapter's rules then apply to that
// chapter only, sizes follow the reader's scale, and nothing is loaded except files of the book.
import { resolvePath } from "./archive";

const EPUB_TYPES = ["", "text/css"];

export interface Display { selector: string; hides: boolean; important: boolean; weight: number }

export interface StyleSet {
  /** Class of the chapters that these styles are for. */
  name: string;
  css: string;
  /** Loads late, as fonts can be large. */
  fonts(): Promise<string>;
  /** The rules that hide elements or show them, the strongest last. */
  displays: Display[];
}

/** A file that isn't there gives null. One that is there but can't be read makes these reject. */
export interface Files {
  text(path: string): Promise<string | null>;
  /** A blob URL for a file of the book, or null. */
  url(path: string): Promise<string | null>;
}

export const NO_STYLES: StyleSet = { name: "", css: "", fonts: async () => "", displays: [] };

interface Sheet { css: string; path: string; media: string }

export class Styles {
  private readonly files: Files;
  private readonly sets = new Map<string, Promise<StyleSet>>();

  constructor(files: Files) {
    this.files = files;
  }

  /** The styles that a chapter asks for. Chapters that ask for the same ones share a set. */
  async of(doc: Document, path: string): Promise<StyleSet> {
    const asked: { path: string | null; css: string; media: string }[] = [];
    for (const element of doc.querySelectorAll("link, style")) {
      if (!EPUB_TYPES.includes((element.getAttribute("type") ?? "").trim().toLowerCase())) continue;
      const media = element.getAttribute("media") ?? "";
      if (element.localName === "style") asked.push({ path: null, css: element.textContent, media });
      else {
        const rel = (element.getAttribute("rel") ?? "").toLowerCase().split(/\s+/);
        const target = resolvePath(element.getAttribute("href") ?? "", path);
        if (target && rel.includes("stylesheet") && !rel.includes("alternate")) asked.push({ path: target.path, css: "", media });
      }
    }
    // A chapter's own styles can point to files, relative to the chapter.
    const own = asked.some(sheet => sheet.path === null) ? path.slice(0, path.lastIndexOf("/") + 1) : "";
    const key = JSON.stringify([own, asked]);
    let set = this.sets.get(key);
    if (!set) this.sets.set(key, set = this.make(`ver-styles-${this.sets.size}`, asked, path));
    return set;
  }

  /**
   * Never rejects: a chapter without its styles can still be read. What failed isn't tried again while the book is
   * open, as the styles decide what is in the text, and that mustn't change.
   */
  private async make(name: string, asked: { path: string | null; css: string; media: string }[], path: string): Promise<StyleSet> {
    const attempt = <T>(reading: Promise<T | null>): Promise<T | null> => reading.catch((error: unknown) => {
      console.warn("Vault Ebook Reader: a file that the styles need can't be read.", error);
      return null;
    });
    try {
      const sheets = await Promise.all(asked.map(async (sheet): Promise<Sheet> => (
        { css: sheet.path === null ? sheet.css : await attempt(this.files.text(sheet.path)) ?? "", path: sheet.path ?? path, media: sheet.media })));
      return await build(name, sheets, url => attempt(this.files.url(url)));
    } catch (error) {
      console.warn("Vault Ebook Reader: a chapter's styles can't be used.", error);
      return { ...NO_STYLES, name };
    }
  }
}

/**
 * What the book hides in a chapter, such as page numbers in the middle of a sentence. It is left out of the text and
 * of the copy. A rule that depends on the size of the screen hides nothing: the text can't change with that.
 */
export function hiddenBy(doc: Document, displays: readonly Display[]): Set<Element> {
  const hidden = new Set<Element>();
  const set = (element: Element, hides: boolean) => { if (hides) hidden.add(element); else hidden.delete(element); };
  const styled = [...doc.querySelectorAll<HTMLElement>("[style]")];
  for (const important of [false, true]) {
    for (const { selector, hides, ...rule } of displays) {
      if (rule.important !== important || !hides && !hidden.size) continue;
      try {
        for (const element of doc.querySelectorAll(selector)) set(element, hides);
      } catch { /* one that only styles can have */ }
    }
    for (const element of styled) {
      const display = element.style?.getPropertyValue("display"); // an unknown kind of element has no style
      if (display && (element.style.getPropertyPriority("display") === "important") === important) set(element, display === "none");
    }
  }
  return hidden;
}

/** Rules for a medium. Those for another one are left out, so that nothing is hidden or shown by them. */
function within(media: string, rules: (conditional: boolean) => string): string {
  const conditional = media.includes("(");
  if (!conditional) return matchMedia(media).matches ? rules(false) : "";
  return `@media ${media} {\n${rules(true)}}\n`;
}

async function build(name: string, sheets: Sheet[], urlOf: (path: string) => Promise<string | null>): Promise<StyleSet> {
  /** Addresses in the styles, replaced by a number while the browser parses them. */
  const paths: (string | null)[] = [];
  const parsed = sheets.map(({ css, path, media }) => {
    const sheet = new CSSStyleSheet();
    // @import has no effect in a sheet made this way.
    sheet.replaceSync(css.replace(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^"')]*?))\s*\)/gi, (_, a, b, c) =>
      `url("ver:${paths.push(resolvePath((a ?? b ?? c ?? "").trim(), path)?.path ?? null) - 1}")`));
    return { rules: sheet.cssRules, media };
  });

  const rem = rootSize(parsed.map(({ rules }) => rules));
  const displays: Display[] = [];
  const namespaces: string[] = [];
  const faces: string[] = [];

  const rule = (rule: CSSRule, always: boolean): string => {
    if (rule instanceof CSSStyleRule) {
      const { selectorText, style } = rule;
      if (/::(-\w+-)?selection/i.test(selectorText)) return ""; // the owner must see what is selected
      const display = style.getPropertyValue("display");
      const hides = display === "none";
      const important = style.getPropertyPriority("display") === "important";
      if (hides ? always : display) {
        for (const { selector, weight } of selectorsOf(selectorText)) displays.push({ selector, hides, important, weight });
      }
      tame(style, rem);
      // What a style itself adds, such as a bullet, isn't text of the book. It may stay hidden.
      if (hides && selectorsOf(selectorText).every(({ selector }) => selector.includes("::"))) style.setProperty("display", "none");
      return style.length ? `${scope(selectorText, name)} { ${style.cssText} }\n` : "";
    }
    if (rule instanceof CSSMediaRule) {
      const { mediaText } = rule.media;
      // The look follows Obsidian, not the system.
      if (/prefers-color-scheme/i.test(mediaText)) return "";
      return within(mediaText, conditional => all(rule.cssRules, always && !conditional));
    }
    if (rule instanceof CSSSupportsRule) return CSS.supports(rule.conditionText) ? all(rule.cssRules, always) : "";
    if (rule instanceof CSSFontFaceRule) faces.push(rule.cssText);
    else if (rule instanceof CSSNamespaceRule) namespaces.push(rule.cssText);
    return ""; // pages, animations and so on
  };
  const all = (rules: CSSRuleList, always: boolean) => [...rules].map(each => rule(each, always)).join("");
  const text = parsed.map(({ rules, media }) => {
    return within(media.replace(/[{};@]/g, ""), conditional => all(rules, !conditional));
  }).join("");

  const load = async (css: string, missing: string) => {
    const urls = new Map<string, string | null>();
    for (const [, n] of css.matchAll(/url\("?ver:(\d+)"?\)/g)) {
      const path = paths[Number(n)];
      if (!urls.has(n!)) urls.set(n!, path ? await urlOf(path) : null);
    }
    // For a font, the format that may follow goes along.
    return css.replace(/url\("?ver:(\d+)"?\)((?:\s*(?:format|tech)\([^)]*\))*)/g, (_, n, format) => {
      const url = urls.get(n);
      return url ? `url("${url}")${format}` : missing;
    });
  };
  return {
    name, displays: displays.sort((a, b) => a.weight - b.weight),
    css: [...new Set(namespaces)].join("\n") + "\n" + await load(text, "none"),
    fonts: async () => (await Promise.all(faces.map(face => load(face, 'local("")')))).join("\n"),
  };
}

/** The parts of a selector: names with what is before them, strings, attributes, and single characters. */
const TOKENS = /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\[(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\]"'])*\]|(?:::?|[.#])?(?:[-\w\u0080-\uffff]|\\[\da-fA-F]{1,6}\s?|\\.)+|[^]/g;

/** The selectors in a list, each with how much it weighs against others. */
export function selectorsOf(list: string): { selector: string; weight: number }[] {
  // querySelectorAll knows no prefixes, as in [epub|type~="pagebreak"].
  const tokens = list.replace(/[-\w]+\|(?=[-\w])/g, "*|").match(TOKENS) ?? [];
  return split(tokens).map(selector => ({ selector: selector.join("").trim(), weight: weigh(selector) }));
}

function split(tokens: string[]): string[][] {
  const lists: string[][] = [[]];
  let depth = 0;
  for (const token of tokens) {
    if (token === "(") depth++;
    else if (token === ")") depth--;
    if (token === "," && !depth) lists.push([]);
    else lists.at(-1)!.push(token);
  }
  return lists;
}

/** The specificity of one selector, as a number: ids, then classes and the like, then names of elements. */
function weigh(tokens: string[]): number {
  /** A list in brackets weighs as much as the strongest in it, whichever of them matches. */
  const strongest = (list: string[]) => Math.max(...split(list).map(weigh));
  let weight = 0;
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    let inside: string[] = [];
    if (tokens[i + 1] === "(") {
      const from = i + 2;
      let depth = 1;
      for (i = from; i < tokens.length; i++) {
        if (tokens[i] === "(") depth++;
        else if (tokens[i] === ")" && !--depth) break;
      }
      inside = tokens.slice(from, i);
    }
    if (/^:where$/i.test(token)) continue;
    if (/^:(is|not|has)$/i.test(token)) weight += strongest(inside);
    else if (/^#./.test(token)) weight += 1e6;
    else if (/^(\.|\[|:(?!:))./.test(token)) weight += 1e3;
    else if (/^(::)?[-\w\u0080-\uffff\\]/.test(token)) weight += 1;
    // :nth-child(2n of .a) weighs as much as its list on top.
    const of = /^:nth-/i.test(token) ? inside.findIndex(part => /^of$/i.test(part)) : -1;
    if (of >= 0) weight += strongest(inside.slice(of + 1));
  }
  return weight;
}

/** Rules for a chapter's html, body, details and summary apply to the elements that stand in for them, with the same weight. */
export function scope(selector: string, name: string): string {
  let depth = 0;
  const tokens = selector.match(TOKENS) ?? [];
  const parts = tokens.map(token => {
    if (token === "(") depth++;
    else if (token === ")") depth--;
    else if (token === "," && !depth) return `, :where(.${name})`;
    if (/^(html|body|details|summary)$/i.test(token)) return "ver-" + token.toLowerCase();
    if (/^:root$/i.test(token)) return ".ver-root";
    if (/^:open$/i.test(token)) return "[open]";
    // Links in the copy have no address of their own.
    if (/^:(any-)?link$/i.test(token)) return "[data-href]";
    if (/^:visited$/i.test(token)) return ":not(*)";
    return token;
  });
  return `:where(.${name}) ${parts.join("")}`.replaceAll(/\) {2,}/g, ") ");
}

const UNITS: Record<string, number> = { px: 1, pt: 4 / 3, pc: 16, in: 96, cm: 96 / 2.54, mm: 96 / 25.4, q: 96 / 101.6 };
const KEYWORDS: Record<string, number> = {
  "xx-small": 0.6, "x-small": 0.75, small: 0.89, medium: 1, large: 1.2, "x-large": 1.5, "xx-large": 2, "xxx-large": 3,
};

/** What one rem is in the book, relative to the usual 16 pixels. */
function rootSize(sheets: CSSRuleList[]): number {
  let size = 1;
  for (const rules of sheets) {
    for (const rule of rules) {
      if (!(rule instanceof CSSStyleRule) || !rule.selectorText.split(",").some(part => /^\s*(html|:root)\s*$/i.test(part))) continue;
      const [, number, unit] = /^([\d.]+)(%|[a-z]+)$/i.exec(rule.style.getPropertyValue("font-size")) ?? [];
      if (!number) continue;
      if (unit === "%") size = Number(number) / 100;
      else if (/^r?em$/i.test(unit!)) size = Number(number);
      else if (UNITS[unit!.toLowerCase()]) size = Number(number) * UNITS[unit!.toLowerCase()]! / 16;
    }
  }
  return size > 0 ? size : 1;
}

/**
 * The same for an element's own style, which gives the new one. Without !important: there it would be stronger than
 * every rule of the page.
 */
export function tameInline(css: string, doc: Document): string {
  const { style } = doc.createElement("i");
  style.cssText = css;
  tame(style);
  return style.cssText.replace(/\s*!\s*important\b/gi, "");
}

/** What would show text at another size or place than it is laid out at. All measuring relies on that being the same. */
const TRANSFORMS = /^(-webkit-)?(transform|scale|rotate|translate|perspective|offset|zoom)(-|$)/;

/** Changes what would load something, get in the way of selecting, or break one long scroll. */
export function tame(style: CSSStyleDeclaration, rem = 1): void {
  const set = (name: string, value: string) => style.setProperty(name, value, style.getPropertyPriority(name));
  for (const name of [...style]) {
    const value = style.getPropertyValue(name);
    const custom = name.startsWith("--");
    if (TRANSFORMS.test(name) || /image-set\(|\bsrc\(/i.test(value) || /url\((?!\s*"?ver:\d)/i.test(value) || custom && /url|\\/i.test(value)
      || /^(-webkit-)?(user-select|user-drag|touch-callout|animation|transition|text-size-adjust)|^(pointer-events|touch-action|content-visibility|visibility|contain|container|container-type|(-webkit-)?line-clamp|max-lines|block-ellipsis|continue)$/.test(name)) {
      style.removeProperty(name);
    }
  }
  // What is hidden isn't in the copy at all (see hiddenBy). All that is there can be selected, so it must be seen.
  if (/^none$|\bvar\(/i.test(style.getPropertyValue("display"))) style.removeProperty("display");
  const absolute = (value: string) => {
    const [, number, unit] = /^([\d.]+)([a-z]+)$/i.exec(value) ?? [];
    if (!number) return null;
    if (unit!.toLowerCase() === "rem") return Number(number) * rem;
    const pixels = UNITS[unit!.toLowerCase()];
    return pixels ? Number(number) * pixels / 16 : null;
  };
  for (const name of ["font-size", "line-height"]) {
    const value = style.getPropertyValue(name);
    const size = absolute(value) ?? (name === "font-size" ? KEYWORDS[value] : null);
    if (size != null) set(name, `${+size.toFixed(4)}rem`);
  }
  if (/^(fixed|sticky|-webkit-sticky)$|\bvar\(/.test(style.getPropertyValue("position"))) set("position", "static");
  // Lines that can't wrap would be cut off at the edge of a phone.
  const space = style.getPropertyValue("white-space") || style.getPropertyValue("white-space-collapse");
  if (/nowrap/.test(space) || style.getPropertyValue("text-wrap-mode") === "nowrap") {
    set("white-space", /^pre|preserve/.test(space) ? "pre-wrap" : "normal");
  } else if (space === "pre") set("white-space", "pre-wrap");
  // Only a picture keeps its height (see page.ts). Text gets at least that, so it can grow when it is larger.
  const height = style.getPropertyValue("height");
  if (height && height !== "auto") style.setProperty("--ver-height", height, style.getPropertyPriority("height"));
}
