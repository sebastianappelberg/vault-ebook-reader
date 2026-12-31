// Finding a quote in a text again. Pure functions, used by both views.
//
// Whitespace, soft hyphens and Unicode composition (NFC) never matter when comparing. All offsets
// count UTF-16 units of the original text, as in String.slice.

/** Left out when comparing: whitespace, soft hyphens and invisible line-break opportunities. */
const IGNORED = /[\s\u00ad\u200b\u2060]+/g;
/** Code points that can combine with the one before them: marks, and Hangul vowels and finals. */
const JOINS = "\\p{M}\\u1160-\\u11ff";
const CLUSTER = new RegExp(`[^${JOINS}][${JOINS}]*|[${JOINS}]+`, "gu");
const CLUSTER_HERE = new RegExp(CLUSTER.source, "uy");
const CONTEXT = 40;

/** A text prepared for searching. Make it once when looking for many quotes in the same text. */
export interface TextIndex {
  readonly text: string;
  /** The text as it is compared. */
  readonly plain: string;
  /** For each unit of `plain`, where it comes from in `text`. Units of a character that composing changed share one. */
  readonly offsets: Uint32Array;
}

export interface Match { start: number; end: number }

export interface QuoteContext {
  /** Text right before and after the quote, for choosing between repeats. */
  before?: string;
  after?: string;
  /** Where to expect the quote, from 0 (start of the text) to 1 (its end). */
  hint?: number | null;
}

/** The text as it is compared: composed, and without anything that is ignored. */
function plainText(text: string): string {
  return text.normalize("NFC").replace(IGNORED, "");
}

export function indexText(text: string): TextIndex {
  const parts: string[] = [];
  const offsets = new Uint32Array(text.normalize("NFC").length);
  let length = 0;

  /** Text that is already composed: one unit in, one unit out. */
  const addComposed = (from: number, to: number) => {
    const piece = text.slice(from, to);
    let done = 0;
    const add = (end: number) => {
      if (end > done) parts.push(piece.slice(done, end));
      for (let i = done; i < end; i++) offsets[length++] = from + i;
    };
    for (const { index, 0: ignored } of piece.matchAll(IGNORED)) {
      add(index);
      done = index + ignored.length;
    }
    add(piece.length);
  };

  for (let from = 0; from < text.length;) {
    // Pieces end before an ASCII character, which never combines with what is before it.
    let to = Math.min(from + 4096, text.length);
    while (to < text.length && text.charCodeAt(to) > 0x7f) to++;
    const piece = text.slice(from, to);
    if (piece.normalize("NFC") === piece) addComposed(from, to);
    else {
      for (const { index, 0: cluster } of piece.matchAll(CLUSTER)) {
        const composed = cluster.normalize("NFC");
        const at = from + index;
        if (composed === cluster) addComposed(at, at + cluster.length);
        else {
          const plain = composed.replace(IGNORED, "");
          parts.push(plain);
          for (let i = 0; i < plain.length; i++) offsets[length++] = at;
        }
      }
    }
    from = to;
  }
  return { text, plain: parts.join(""), offsets: offsets.subarray(0, length) };
}

/** The end in the original text of the character that `plain[last]` belongs to. */
function endOf({ text, plain, offsets }: TextIndex, last: number): number {
  const start = offsets[last]!;
  if (text[start] === plain[last] && offsets[last - 1] !== start) return start + 1;
  CLUSTER_HERE.lastIndex = start; // composing changed this character
  return start + (CLUSTER_HERE.exec(text)?.[0].length ?? 1);
}

function commonStart(a: string, b: string): number {
  let n = 0;
  while (n < a.length && n < b.length && a[n] === b[n]) n++;
  return n;
}

function commonEnd(a: string, b: string): number {
  let n = 0;
  while (n < a.length && n < b.length && a[a.length - 1 - n] === b[b.length - 1 - n]) n++;
  return n;
}

/**
 * Finds a quote. Of several places, one whose surroundings match completely wins; otherwise matching
 * surroundings and nearness to the hint both count. Returns null if the quote isn't there.
 */
export function findQuote(text: string | TextIndex, quote: string, { before = "", after = "", hint }: QuoteContext = {}): Match | null {
  const wanted = plainText(quote);
  if (!wanted) return null;
  const index = typeof text === "string" ? indexText(text) : text;
  const { plain, offsets } = index;
  const left = plainText(before);
  const right = plainText(after);
  const context = left.length + right.length;

  let best = -1;
  let bestScore = -Infinity;
  for (let at = plain.indexOf(wanted); at !== -1; at = plain.indexOf(wanted, at + 1)) {
    const end = at + wanted.length;
    // Only a part of a character that composing changed: there is no such place in the original text.
    if (offsets[at] === offsets[at - 1] || offsets[end] === offsets[end - 1]) continue;
    const same = commonEnd(left, plain.slice(Math.max(0, at - left.length), at))
      + commonStart(right, plain.slice(end, end + right.length));
    let score = context ? same / context : 0;
    if (context && same === context) score += 1;
    if (hint != null) score -= Math.abs(offsets[at]! / index.text.length - hint) / 4;
    if (score > bestScore) {
      best = at;
      bestScore = score;
    }
  }
  return best === -1 ? null : { start: offsets[best]!, end: endOf(index, best + wanted.length - 1) };
}

/** Whether two texts are the same quote. For checking the text at a stored position. */
export function sameText(a: string, b: string): boolean {
  return plainText(a) === plainText(b);
}

/** Whitespace collapsed to single spaces, and trimmed: the form of `quote`, `before` and `after`. */
export function collapse(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** Enough to have CONTEXT characters left once the whitespace is collapsed. */
const NEARBY = CONTEXT * 8;
const HAS_TEXT = /[^\s\u00ad\u200b\u2060]/;
const readable = (text: string) => text.replace(/[\u00ad\u200b\u2060]+/g, "").replace(/\s+/g, " ");

/**
 * What a search result shows around its match, from all the text before and after it: a chapter's or a page's. Only here
 * is it known whether some was left out, so "\u2026" says it here. A space next to the match stays.
 */
export function hitContext(before: string, after: string): { before: string; after: string } {
  const [left, right] = [readable(before.slice(-NEARBY)), readable(after.slice(0, NEARBY))];
  const isCutBefore = HAS_TEXT.test(left.slice(0, -CONTEXT)) || HAS_TEXT.test(before.slice(0, -NEARBY));
  const isCutAfter = HAS_TEXT.test(right.slice(CONTEXT)) || HAS_TEXT.test(after.slice(NEARBY));
  return {
    before: (isCutBefore ? "\u2026" : "") + left.slice(-CONTEXT).replace(/^[\udc00-\udfff]/, "").trimStart(),
    after: right.slice(0, CONTEXT).replace(/[\ud800-\udbff]$/, "").trimEnd() + (isCutAfter ? "\u2026" : ""),
  };
}

/** The quote and its surroundings, as a Capture holds them, for a stretch of a text. */
export function describeQuote(text: string, start: number, end: number): { quote: string; before: string; after: string } {
  const far = CONTEXT * 8; // enough to fill the context even with much whitespace
  return {
    quote: collapse(text.slice(start, end)),
    // An emoji cut in half would not survive being saved.
    before: collapse(text.slice(Math.max(0, start - far), start)).slice(-CONTEXT).replace(/^[\udc00-\udfff]/, "").trim(),
    after: collapse(text.slice(end, end + far)).slice(0, CONTEXT).replace(/[\ud800-\udbff]$/, "").trim(),
  };
}
