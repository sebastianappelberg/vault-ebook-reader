// The chapters of an open book as text, and finding places in them, without showing anything.
import { findQuote, indexText, sameText, type TextIndex } from "../anchor";
import type { Anchor, BookInfo, Highlight, Placement } from "../contract";
import type { Contributor, LocalizedText } from "../../vendor/foliate-js/epub.js";
import { parse } from "../../vendor/foliate-js/epubcfi.js";
import { parseChapter, resolvePath, type Archive } from "./archive";
import { pieceAt, readContent, type Content } from "./content";
import { logError } from "../ui";
import { chapterStep, fromCfi, toCfi } from "./position";
import { hiddenBy, Styles, type StyleSet } from "./styles";

/** A place as the number of the chapter and an offset in its text. */
export interface Spot { chapter: number; offset: number }
export interface Span { start: Spot; end: Spot }

/** A chapter as it is in the file. */
export interface Source { doc: Document; content: Content; hidden: Set<Element>; styles: StyleSet }

interface Found extends Span { state: "exact" | "moved"; at: Anchor; pos: number }

/** Joins the texts for the search. */
const BETWEEN = "\n";
/** Stands for a chapter that can't be read. No quote has it, so none is found from the one before into the one after. */
const UNREADABLE = "\0";
const UNREAD = "this part of the book can't be read";

/** Documents take much memory, so only the last few are kept. Texts are small enough to keep them all. */
const KEPT = 3;

export class Library {
  readonly sections: Archive["chapters"];
  private readonly archive: Archive;
  private readonly styles: Styles;
  private readonly sources = new Map<number, Promise<Source>>();
  /** The files of the chapters read so far. They are kept, so a chapter that could be read once always can. */
  private readonly files = new Map<number, Promise<string>>();
  /** Once known, a chapter's text stays the same: the places of highlights are offsets in it. */
  private readonly texts: (string | undefined)[] = [];
  /** Chapters that couldn't be read so far. */
  private readonly unread = new Set<number>();
  /** Bytes before each chapter, and in all. */
  private readonly before: number[] = [];
  private readonly total: number;
  private readonly byStep = new Map<number, number>();
  private readonly toc: { chapter: number; id: string; label: string }[] = [];
  private index: { text: TextIndex; starts: number[]; lengths: number[] } | null = null;
  /** What was found before, by all that decides about it. Not for highlights in a chapter that can't be read. */
  private readonly found = new Map<string, Found | null>();

  constructor(archive: Archive) {
    this.archive = archive;
    this.sections = archive.chapters;
    const urls = new Map<string, Promise<string | null>>();
    this.styles = new Styles({
      text: path => archive.text(path),
      url: path => {
        let url = urls.get(path);
        if (!url) urls.set(path, url = this.newUrl(path));
        return url;
      },
    });
    let total = 0;
    this.sections.forEach((section, i) => {
      this.before.push(total);
      total += this.size(i);
      const step = stepOf(section);
      if (step !== null) this.byStep.set(step, i);
    });
    this.total = total;
    const add = (items: typeof archive.epub.toc) => {
      for (const { label, href, subitems } of items ?? []) {
        const target = href ? resolvePath(encodeHref(href), "") : null;
        const chapter = target ? this.chapterAt(target.path) : -1;
        if (label?.trim() && chapter >= 0) this.toc.push({ chapter, id: target!.hash, label: label.replace(/\s+/g, " ").trim() });
        add(subitems);
      }
    };
    add(archive.epub.toc);
  }

  get metadata(): BookInfo {
    const { title, author, language } = this.archive.epub.metadata;
    return { title: plain(title), author: [author ?? []].flat().map(plain).filter(Boolean).join(", "), language: [language ?? []].flat()[0]?.trim() ?? "" };
  }

  /** Every blob URL made, to free them. */
  readonly urls = new Set<string>();
  private closed = false;

  async newUrl(path: string): Promise<string | null> {
    const blob = await this.archive.blob(path);
    if (!blob || this.closed) return null;
    const url = URL.createObjectURL(blob);
    this.urls.add(url);
    return url;
  }

  freeUrl(url: string) {
    URL.revokeObjectURL(url);
    this.urls.delete(url);
  }

  close() {
    this.closed = true;
    for (const url of [...this.urls]) this.freeUrl(url);
    this.sources.clear();
    this.files.clear();
    this.texts.length = 0;
    this.found.clear();
    this.index = null;
    this.archive.epub.destroy();
  }

  /** In bytes. It is known without reading the chapter. */
  size(chapter: number): number {
    return Math.max(1, this.sections[chapter]!.size);
  }

  chapterAt(path: string): number {
    return this.sections.findIndex(({ id }) => id === path);
  }

  /** Rejects if the chapter's file is missing or damaged. Tries again if it failed before. */
  source(chapter: number): Promise<Source> {
    let source = this.sources.get(chapter);
    this.sources.delete(chapter);
    if (!source) {
      const reading = source = this.read(chapter);
      reading.catch(() => { if (this.sources.get(chapter) === reading) this.sources.delete(chapter); }); // to be tried again
    }
    this.sources.set(chapter, source); // now the newest
    for (const old of this.sources.keys()) {
      if (this.sources.size <= KEPT) break;
      this.sources.delete(old);
    }
    return source;
  }

  /** The same, but doesn't try again: there can be hundreds of highlights in a chapter that failed. */
  private async sourceUnlessFailed(chapter: number): Promise<Source> {
    if (this.unread.has(chapter)) throw new Error(UNREAD);
    return this.source(chapter);
  }

  private file(chapter: number): Promise<string> {
    let file = this.files.get(chapter);
    if (!file) {
      const reading = file = this.archive.text(this.sections[chapter]!.id).then(text => {
        if (text === null) throw new Error("the file is missing");
        return text;
      });
      this.files.set(chapter, reading);
      reading.catch(() => { if (this.files.get(chapter) === reading) this.files.delete(chapter); });
    }
    return file;
  }

  private async read(chapter: number): Promise<Source> {
    const { id } = this.sections[chapter]!;
    let doc: Document;
    try {
      doc = parseChapter(await this.file(chapter), id);
    } catch (error) {
      if (!this.closed) this.unread.add(chapter);
      logError(`chapter ${chapter + 1} can't be read`, error);
      throw new Error(UNREAD);
    }
    // Nothing folds here (see content.ts), so the book's rules for what is open apply.
    for (const details of doc.querySelectorAll("details")) {
      details.removeAttribute("name"); // of those with the same name, opening one closes the others
      details.setAttribute("open", "");
    }
    const styles = await this.styles.of(doc, id);
    const hidden = hiddenBy(doc, styles.displays);
    const content = readContent(doc, hidden);
    if (!this.closed) {
      this.texts[chapter] = content.text;
      if (this.unread.delete(chapter)) this.forget();
    }
    return { doc, content, hidden, styles };
  }

  /** A chapter can be read after all: what was searched for may be in it. */
  private forget() {
    this.index = null;
    for (const [key, found] of this.found) if (found?.state !== "exact") this.found.delete(key);
  }

  /** Whether reading the chapter failed. */
  isUnread(chapter: number): boolean {
    return this.unread.has(chapter);
  }

  /** The text, if the chapter has been read. */
  knownText(chapter: number): string | undefined {
    return this.texts[chapter];
  }

  async text(chapter: number): Promise<string> {
    return this.texts[chapter] ?? (await this.sourceUnlessFailed(chapter)).content.text;
  }

  /** From 0 to 1 through the book. By the sizes of the files, so that it doesn't need the whole text. */
  pos({ chapter, offset }: Spot): number {
    const length = this.texts[chapter]?.length || 1;
    return (this.before[chapter]! + this.size(chapter) * Math.min(1, offset / length)) / this.total;
  }

  /** The label in the table of contents that a place comes under. */
  heading({ chapter, offset }: Spot, ids: ReadonlyMap<string, number>): string | null {
    let label: string | null = null;
    for (const entry of this.toc) {
      if (entry.chapter < chapter || entry.chapter === chapter && (ids.get(entry.id) ?? 0) <= offset) label = entry.label;
    }
    return label;
  }

  async anchor(span: Span): Promise<Anchor> {
    return this.anchorIn(span, await this.source(span.start.chapter), await this.source(span.end.chapter));
  }

  /** The two ends of a span as positions, given the chapters they are in. */
  anchorIn({ start, end }: Span, first: Source, last: Source): Anchor {
    return {
      start: toCfi(this.sections[start.chapter]!.cfi, first.content, start.offset),
      end: toCfi(this.sections[end.chapter]!.cfi, last.content, end.offset, true),
    };
  }

  /** Where a position is, or null if the book has no such place. Rejects if its chapter couldn't be read. */
  async spot(cfi: string, atEnd = false): Promise<Spot | null> {
    const chapter = this.byStep.get(chapterStep(cfi) ?? -1);
    if (chapter === undefined) return null;
    const { doc, content } = await this.sourceUnlessFailed(chapter);
    const offset = fromCfi(doc, content, cfi, atEnd);
    return offset === null ? null : { chapter, offset };
  }

  /** Finds the places of highlights: at their positions, or else by searching the book for their quotes. */
  async place(highlights: readonly Highlight[]): Promise<{ placement: Placement; span: Span | null }[]> {
    const keyOf = ({ at, quote, before, after, pos }: Highlight) => JSON.stringify([at?.start, at?.end, quote, before, after, pos]);
    if (this.closed) return [];
    for (const chapter of [...this.unread]) await this.source(chapter).catch(() => {}); // another try

    const results = new Map<string, Found | null>();
    const missing = new Map<string, Highlight>();
    for (const highlight of highlights) {
      const key = keyOf(highlight);
      const known = this.found.get(key);
      if (known !== undefined) results.set(key, known);
      else missing.set(key, highlight);
    }

    // Chapter by chapter, so that each is read only once.
    const chapterOf = ({ at }: Highlight) => this.byStep.get(chapterStep(at?.start ?? "") ?? -1) ?? Infinity;
    const wanted: [string, Highlight][] = [];
    for (const [key, highlight] of inOrder([...missing], ([, highlight]) => chapterOf(highlight))) {
      let span: Span | null;
      try {
        span = highlight.at && await this.exact(highlight.at, highlight.quote);
      } catch {
        // Its chapter can't be read, so it isn't placed. The same words elsewhere would be the wrong place.
        continue;
      }
      if (this.closed) return [];
      if (span) {
        const found: Found = { ...span, state: "exact", at: highlight.at!, pos: this.pos(span.start) };
        results.set(key, found);
        this.found.set(key, found);
      } else wanted.push([key, highlight]);
    }

    if (wanted.length) {
      await this.search(wanted, results);
      if (this.closed) return [];
    }
    return highlights.map(highlight => {
      const { id } = highlight;
      const found = results.get(keyOf(highlight));
      if (!found) return { placement: { id, state: "unplaced" }, span: null };
      const { state, at, pos } = found;
      return { placement: state === "exact" ? { id, state } : { id, state, at, pos }, span: found };
    });
  }

  /** Rejects if a chapter that the position is in can't be read. */
  private async exact(at: Anchor, quote: string): Promise<Span | null> {
    const start = await this.spot(at.start);
    const end = start && await this.spot(at.end, true);
    if (!end || end.chapter < start.chapter) return null;
    let text = "";
    for (let i = start.chapter; i <= end.chapter; i++) {
      const whole = await this.text(i);
      text += whole.slice(i === start.chapter ? start.offset : 0, i === end.chapter ? end.offset : whole.length);
      if (text.length > 20 * quote.length + 10000) return null; // a wrong position can span the whole book
    }
    return text.trim() && sameText(text, quote) ? { start, end } : null;
  }

  private async search(wanted: [string, Highlight][], results: Map<string, Found | null>) {
    if (!this.index) {
      for (let i = 0; i < this.sections.length && !this.closed; i++) {
        await this.text(i).catch(() => {});
      }
      if (this.closed) return;
      const texts = this.sections.map((_, i) => this.texts[i] ?? UNREADABLE);
      const starts: number[] = [];
      let length = 0;
      for (const text of texts) {
        starts.push(length);
        length += text.length + BETWEEN.length;
      }
      this.index = { text: indexText(texts.join(BETWEEN)), starts, lengths: texts.map(({ length }) => length) };
    }
    const { index } = this;
    const { text, starts, lengths } = index;
    const keep = (key: string, found: Found | null) => {
      results.set(key, found);
      // Not if a chapter can be read since then: it wasn't searched.
      if (this.index === index) this.found.set(key, found);
    };
    const spotAt = (offset: number): Spot => {
      const chapter = pieceAt(starts, offset);
      return { chapter, offset: offset - starts[chapter]! };
    };
    /** A share of the book in bytes, as a share of its text. */
    const hintFor = (pos: number) => {
      const bytes = Math.min(Math.max(pos, 0), 1) * this.total;
      const chapter = pieceAt(this.before, bytes);
      const share = (bytes - this.before[chapter]!) / this.size(chapter);
      return (starts[chapter]! + share * lengths[chapter]!) / (text.text.length || 1);
    };
    const spans: { key: string; span: Span }[] = [];
    for (const [key, { quote, before, after, pos }] of wanted) {
      const match = findQuote(text, quote, { before, after, hint: pos === null ? null : hintFor(pos) });
      if (!match) {
        keep(key, null);
        continue;
      }
      const last = spotAt(match.end - 1);
      spans.push({ key, span: { start: spotAt(match.start), end: { ...last, offset: last.offset + 1 } } });
    }
    for (const { key, span } of inOrder(spans, ({ span }) => span.start.chapter)) {
      const at = await this.anchor(span).catch(() => null);
      if (this.closed) return;
      if (at) keep(key, { ...span, state: "moved", at, pos: this.pos(span.start) });
    }
  }
}

function inOrder<T>(items: T[], by: (item: T) => number): T[] {
  return items.map(item => ({ item, by: by(item) }))
    .sort((a, b) => (a.by === b.by ? 0 : a.by < b.by ? -1 : 1)).map(({ item }) => item);
}

function stepOf({ cfi }: { cfi: string }): number | null {
  const path = parse(cfi);
  return Array.isArray(path) ? path[0]?.at(-1)?.index ?? null : null;
}

/** foliate-js gives addresses decoded. Their # still separates the path from the id. */
function encodeHref(href: string): string {
  return href.split("#").map(part => part.replace(/[%?]/g, encodeURIComponent)).join("#");
}

/** A name in the metadata: a text, a text for each language, or a person with such a name. */
function plain(value: LocalizedText | Contributor | undefined): string {
  if (value === undefined || value === null) return "";
  if (typeof value === "string") return value;
  const first = "name" in value ? value.name : Object.values(value)[0];
  return plain(first as LocalizedText | undefined);
}
