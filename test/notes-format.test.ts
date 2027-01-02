import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Highlight } from "../src/contract";
import {
  attachNote, bookOf, escapeMarkdown, insertHighlight, insertHighlights, newDetachedNote, newNote, noteName, parseBookNote, parseNote,
  removeHighlight, setShelfProperties, replaceProgress, fillIn, sourceOf, unescapeMarkdown, updateHighlight, yieldShelf,
} from "../src/notes/format";

const SHA = "3b1f".repeat(16);
const BOOK = { path: "Books/Example.epub", sha256: SHA, title: "Example", author: "" };
const EMPTY = newNote(BOOK);

function make(id: string, pos: number | null, more: Partial<Highlight> = {}): Highlight {
  return {
    id, quote: `The quote of ${id.toUpperCase()}.`, comment: "", color: "yellow", at: { start: `a${id}`, end: `b${id}` }, pos,
    before: "before", after: "after", chapter: "One", created: "2026-12-28T20:00:00Z", ...more,
  };
}
const add = (text: string, ...highlights: Highlight[]) => highlights.reduce((text, h) => insertHighlight(text, SHA, h), text);
const read = (text: string) => parseNote(text).entries.map(entry => entry.highlight);
const ids = (text: string) => read(text).map(h => h.id);
/** Removes a highlight that is shown as the note has it. */
const tryRemove = (text: string, id: string) => removeHighlight(text, SHA, read(text).find(h => h.id === id) ?? make(id, null));
const remove = (text: string, id: string) => {
  const left = tryRemove(text, id);
  if (left === null) throw new Error("more than once");
  return left;
};
const split = (text: string) => text.split(/\r\n|\r|\n/);
const hasFence = (text: string) => /```|~~~/.test(text);
const CODE_ABOVE = "the note has a code block above this highlight. Delete the highlight in the note by hand";
/** Whether there is any fence above an entry that is as the plugin wrote it. */
const isBelowFence = (text: string, id: string) => {
  const above = text.slice(0, text.indexOf(`%% {"id":"${id}"`));
  return hasFence(above.slice(0, above.search(/(?:^|[\r\n])> \[!quote(?![^]*[\r\n]> \[!quote)/)));
};
/** Removing leaves the headings that adding wrote. This takes them out, to compare the rest byte for byte. */
const withoutHeadings = (text: string) => text.replace(/^## .*\r?\n(\r?\n)?/gm, "").replace(/\s+$/, "");
const headings = (text: string) => text.match(/^#+ .*/gm) ?? [];
const A = make("aaaaaaaaaa", 0.1);
const B = make("bbbbbbbbbb", 0.5);
const C = make("cccccccccc", 0.9, { chapter: "Two" });
const NOTE = add(EMPTY, A, B, C);

describe("the format", () => {
  it("is the one in the design", () => {
    expect(add(EMPTY, make("h7k2m9x0qa", 0.4213, { chapter: "Chapter 3", comment: "My comment on it.", quote: "The highlighted sentence." }))).toBe(`---
book: "[[Books/Example.epub]]"
book-sha256: ${SHA}
title: "Example"
---

## Chapter 3

> [!quote|yellow] The highlighted sentence.
> My comment on it.

[Open in book](obsidian://vault-ebook-reader?book=${SHA}&highlight=h7k2m9x0qa)
%% {"id":"h7k2m9x0qa","at":["ah7k2m9x0qa","bh7k2m9x0qa"],"pos":0.4213,"before":"before","after":"after","created":"2026-12-28T20:00:00Z","sum":"12jg6w1","self":"19m9kh0"} %%
`);
  });

  const HOSTILE = [
    "*a* **b** _c_ `d` ~~e~~ ==f== $g$ #tag", "%% hidden %% 100% 50%%", "[[link]] ]] [a](b) ![[c]] ^block [^1]", "<b>x</b> <!-- y --> &amp; &#65; &",
    "\\ \\\\ \\* ends in \\", "- item", "1. item", "12) item", "> quote", "# heading", "+ x", "--- ", "```", "[!quote|red] x", "| a | b |",
    "😀 👨‍👩‍👧 é e\u0301", "كانت المدينة Aurora 1912", "https://a.b/c_d_e?x=1#y", '{"id":"x"} %%', '%% {"id":"zzzzzzzzzz","at":null} %%', "---", "a == b = c",
    "\u2028x\u2029y", "$1 $& $$", "\u0000\u0001",
  ];
  it.each(HOSTILE)("keeps %j in a quote, comment, chapter and context", text => {
    const comment = `${text}\n\n${text}\n> [!note] nested\n> > ${text}\n\t- list\n  ${text}\n`;
    const collapsed = text.replace(/\s+/g, " ").trim();
    const h = make("hhhhhhhhhh", 0.3, { quote: collapsed, comment, chapter: collapsed, before: text, after: text });
    const note = add(NOTE, h);
    expect(read(note).find(other => other.id === h.id)).toEqual(h);
    expect(parseNote(note).problems).toEqual([]);
    expect(withoutHeadings(remove(note, h.id))).toBe(withoutHeadings(NOTE));
    // The JSON line is one comment, and has nothing that Obsidian indexes.
    const line = note.split("\n").find(line => line.startsWith(`%% {"id":"hhhhhhhhhh"`))!;
    expect(line.split("%%")).toHaveLength(3);
    expect(line).not.toMatch(/\[\[|#/);
  });

  it("puts half an emoji and other line endings in a form that can be saved", () => {
    const [h] = read(add(EMPTY, make("a", 0, { quote: "x\ud83d y", comment: "a\r\nb\rc\udc00" })));
    expect(h).toMatchObject({ quote: "x\ufffd y", comment: "a\nb\nc\ufffd" });
  });

  it("reads a quote that was marked up by hand as the text it shows", () => {
    const note = NOTE.replace("The quote of AAAAAAAAAA.", "The **quote** ==of *some*== [[Person|person]] and [[place]], 2 * 3 * 4.");
    expect(read(note)[0]!.quote).toBe("The quote of some person and place, 2 * 3 * 4.");
    expect(unescapeMarkdown(escapeMarkdown("**a** \\*b\\*"))).toBe("**a** \\*b\\*");
  });

  it("keeps what an import needs, and keys it doesn't know", () => {
    const h = make("iiiiiiiiii", null, { at: null, chapter: "Lost", created: "2019-01-02T03:04:05Z", source: { from: "readera", id: "42%" } });
    const extra = { future: { a: ["%%", "[[x]]", 1] }, note: "x" };
    const note = insertHighlight(NOTE, SHA, h, extra);
    expect(parseNote(note).entries.at(-1)).toEqual({ highlight: h, extra });
    expect(note).toContain("\n## Not placed in the book\n");
    // Later ones: placed before it, unplaced after it.
    const more = add(note, make("dddddddddd", 0.95, { chapter: "Three" }), make("jjjjjjjjjj", 0.2, { at: null, chapter: null }));
    expect(ids(more)).toEqual([A.id, B.id, C.id, "dddddddddd", "iiiiiiiiii", "jjjjjjjjjj"]);
    expect(more.match(/## Not placed/g)).toHaveLength(1);
    expect(read(more).map(h => h.chapter)).toEqual(["One", "One", "Two", "Three", "Lost", null]);
    const left = remove(remove(remove(more, "iiiiiiiiii"), "jjjjjjjjjj"), "dddddddddd");
    expect(left).toBe(NOTE + "\n## Three\n\n## Not placed in the book\n");
    // The headings that are left are used again, and what is placed stays above what isn't.
    expect(headings(add(left, make("e", 0.96, { chapter: "Three" }), make("f", 0.99, { chapter: "Four" }), h)))
      .toEqual(["## One", "## Two", "## Three", "## Four", "## Not placed in the book"]);
  });
});

describe("order and headings", () => {
  it("sorts by position, whatever the order of adding", () => {
    const all = [A, B, C, make("dddddddddd", 0.95, { chapter: "Two" }), make("eeeeeeeeee", 0.3), make("ffffffffff", 0.05, { chapter: "Zero" })];
    const expected = ["ffffffffff", A.id, "eeeeeeeeee", B.id, C.id, "dddddddddd"];
    for (const order of [all, [...all].reverse(), [all[3]!, all[0]!, all[5]!, all[1]!, all[4]!, all[2]!]]) {
      const note = add(EMPTY, ...order);
      expect(ids(note)).toEqual(expected);
      expect(note.match(/^## .*/gm)).toEqual(["## Zero", "## One", "## Two"]);
      const empty = order.reduce((text, h) => remove(text, h.id), note);
      expect(empty).toBe(EMPTY + "\n## Zero\n\n## One\n\n## Two\n");
      // Later highlights use the empty headings.
      expect(add(empty, ...all)).toBe(note);
    }
  });

  it("writes no heading without a chapter", () => {
    const note = add(EMPTY, make("aaaaaaaaaa", 0.1, { chapter: null }), make("bbbbbbbbbb", 0.2, { chapter: null }));
    expect(note).not.toContain("##");
    expect(note).not.toContain('"chapter"');
    expect(remove(remove(note, "aaaaaaaaaa"), "bbbbbbbbbb")).toBe(EMPTY);
  });

  /** The heading that a reader of the note sees above each highlight. */
  const seen = (text: string) => {
    let heading = "";
    return text.split("\n").flatMap(line => {
      if (line.startsWith("## ")) heading = line.slice(3);
      const id = /^%% \{"id":"(\w+)"/.exec(line)?.[1];
      return id ? [`${id.slice(0, 2)}: ${heading}`] : [];
    });
  };

  it("adds unplaced highlights at the end, not under an empty heading above placed ones", () => { // F2 of the last review
    const heading = "## Not placed in the book\n\n";
    const text = EMPTY + "\n" + heading + NOTE.slice(EMPTY.length + 1);
    const added = add(text, make("nnnnnnnnnn", null, { at: null }));
    expect(ids(added)).toEqual([A.id, B.id, C.id, "nnnnnnnnnn"]);
    expect(headings(added)).toEqual(["## Not placed in the book", "## One", "## Two", "## Not placed in the book"]);
    // One at the end is used again, also if there is another one above.
    const more = add(NOTE + "\n" + heading, make("nnnnnnnnnn", null, { at: null }));
    expect(headings(more)).toEqual(["## One", "## Two", "## Not placed in the book"]);
    expect(headings(add(text + "\n" + heading, make("nnnnnnnnnn", null, { at: null })))).toEqual(headings(added));
  });

  it("doesn't show a highlight under another chapter, and goes on with the one it splits", () => {
    const elsewhere = make("x1", 0.3, { chapter: "Elsewhere" });
    const without = make("y1", 0.4, { chapter: null });
    const last = make("z1", 0.95, { chapter: null });
    const note = add(NOTE, elsewhere, without, last);
    expect(seen(note)).toEqual(["aa: One", "x1: Elsewhere", "y1: No chapter", "bb: One", "cc: Two", "z1: No chapter"]);
    expect(read(note).map(h => h.chapter)).toEqual(["One", "Elsewhere", null, "One", "Two", null]);
    const left = remove(remove(remove(note, "z1"), "y1"), "x1");
    expect(headings(left)).toEqual(["## One", "## Elsewhere", "## No chapter", "## One", "## Two", "## No chapter"]);
    expect(withoutHeadings(left)).toBe(withoutHeadings(NOTE));
    expect(add(left, elsewhere, without, last)).toBe(note);
  });

  it("doesn't draw highlights without a chapter into one", () => {
    const plain = add(EMPTY, make("a1", 0.1, { chapter: null }), make("b1", 0.5, { chapter: null }));
    const note = add(plain, make("x1", 0.3));
    expect(seen(note)).toEqual(["a1: ", "x1: One", "b1: No chapter"]);
    expect(read(note).map(h => h.chapter)).toEqual([null, "One", null]);
    expect(read(remove(note, "x1"))).toEqual(read(plain));
  });

  it("uses a heading of the owner's, and leaves it", () => {
    const own = EMPTY + "\n## One\n";
    const note = add(own, A);
    expect(note.match(/## One/g)).toHaveLength(1);
    expect(remove(note, A.id)).toBe(own);
  });

  it("never removes a heading, whoever wrote it", () => {
    for (const edit of [
      (t: string) => t,
      (t: string) => t.replace("## One\n", "## One\n\nOwner\n\n## One\n"),
      (t: string) => t.replace("## Two\n", "## Two\n\nMine.\n"),
      (t: string) => t.replace("## Two", "## Two!") + "\n### Mine\n",
    ]) {
      const text = edit(NOTE);
      expect(headings([A, B, C].reduce((text, h) => remove(text, h.id), text))).toEqual(headings(text));
    }
  });

  it("keeps the owner's text below a highlight with that highlight", () => {
    const note = add(NOTE.replace("\n## Two", "\nAbout b.\n\n## Two"), make("x", 0.6), make("y", 0.7, { chapter: "Middle" }));
    expect(note.indexOf("About b.")).toBeLessThan(note.indexOf("quote of X"));
    expect(ids(note)).toEqual([A.id, B.id, "x", "y", C.id]);
  });
});

describe("notes edited by hand", () => {
  const edits: [string, (text: string) => string][] = [
    ["nothing", t => t],
    ["CRLF", t => t.replace(/\n/g, "\r\n")],
    ["lone CR", t => t.replace(/\n/g, "\r")],
    ["lone CR, and no final newline", t => t.replace(/\n$/, "").replace(/\n/g, "\r")],
    ["no final newline", t => t.replace(/\n$/, "")],
    ["CRLF, and no final newline", t => t.replace(/\n$/, "").replace(/\n/g, "\r\n")],
    ["empty lines at the end", t => t + "\n\n\n"],
    ["a byte order mark", t => "\ufeff" + t],
    ["text everywhere outside of entries", t => t.replace(/\n\n(?!\[Open)/g, "\n\nMine.\n\n").replace(/ %%\n/g, " %%\nMine, close.\n") + "\nMine."],
    ["properties", t => t.replace("---\n\n", "tags: [a, b]\nnote: |\n  ## One\n  %% {\"x\":\"q\"} %%\nstatus: to-read\n---\n\n")],
    ["broken properties", t => t.replace("---\n\n", "a: b: c: [\n---\n\n")],
    ["text above the properties", t => "Mine.\n\n" + t],
    ["no end of the properties", t => t.replace("---\n\n", "\n")],
    ["a title and an introduction", t => t.replace("---\n\n", "---\n# Title\nIntroduction\n\n")],
    ["a closed code block with a heading", t => t.replace("\n## Two", "\n```md\n## Two\n> [!quote|red] x\n```\n\n## Two")],
    ["a code block that isn't closed, at the end", t => t + "\nMine.\n- ```\n  code\n  ## Two\n"],
    ["a duplicate end of the properties", t => t.replace("---\n\n", "---\n---\n\n")],
    ["no start of the properties", t => t.replace("---\n", "")],
    ["the properties at the end", t => t.slice(EMPTY.length + 1) + EMPTY],
    ["a quote right above an entry", t => t.replace(/> \[!quote\|yellow\]/g, "> Mine\n$&")],
    ["the owner's own comment with a heading", t => t.replace("\n## Two", "\n%%\n## Draft\n%%\n\n## Two") + "\n%%\n## Draft\n%%\n"],
    ["own callouts", t => t.replace(/\n## /g, "\n> [!quote] Seneca\n> Mine\n\n> plain\n\n## ") + "\n> [!note] Mine\n"],
    ["other levels of headings", t => t.replace("## One", "# Part\n\n## One\n\n### Sub").replace("## Two", "# Part 2\n\n## Two")],
    ["conflict markers", t => t.replace("\n## Two", "\n<<<<<<< a\n=======\n>>>>>>> b\n## Two")],
    ["reordered entries", t => { const [head, one, two] = t.split("\n## "); return `${head}\n## ${two}\n## ${one}`; }],
    ["spaces on empty lines", t => t.replace(/\n\n/g, "\n  \n")],
    ["a table and rules", t => t.replace(/\n## /g, "\n| a |\n| - |\n\n---\n\n***\n\n## ")],
  ];

  it.each(edits)("%s: everything stays, whatever is added and removed", (_name, edit) => {
    const text = edit(NOTE);
    expect(bookOf(text)).toBe(SHA);
    expect(ids(text).sort()).toEqual([A.id, B.id, C.id]);
    expect(parseNote(text).problems).toEqual([]);
    for (const pos of [0, 0.3, 0.5, 0.7, 1, null]) {
      for (const chapter of ["One", "Two", "New", null]) {
        for (const at of [{ start: "s", end: "e" }, null]) {
          const h = make("nnnnnnnnnn", pos, { chapter, at, comment: "a\n\nb" });
          const added = add(text, h);
          expect(read(added).find(other => other.id === h.id)).toEqual(h);
          for (const old of read(text)) expect(read(added)).toContainEqual(old);
          if (text.includes("\r\n")) expect(added).not.toMatch(/[^\r]\n/);
          if (!text.includes("\n")) expect(added).not.toContain("\n");
          if (isBelowFence(added, h.id)) {
            expect(() => remove(added, h.id)).toThrow(CODE_ABOVE);
            continue;
          }
          const left = remove(added, h.id);
          if (headings(added).length === headings(text).length) expect(left).toBe(text);
          else expect(split(left).filter(line => line && !line.startsWith("## "))).toEqual(split(text).filter(line => line && !line.startsWith("## ")));
        }
      }
    }
    for (const h of [A, B, C]) {
      if (isBelowFence(text, h.id)) {
        expect(() => remove(text, h.id)).toThrow(CODE_ABOVE);
        continue;
      }
      const result = remove(text, h.id);
      expect(ids(result)).not.toContain(h.id);
      const words = (text: string) => text.match(/Mine[^\r\n]*|Seneca|Draft|Introduction|code|status: to-read|# (Part|Title|Sub)|\| - \||\*\*\*/g) ?? [];
      expect(words(result)).toEqual(words(text));
      expect(headings(result)).toEqual(headings(text));
    }
  });

  const line = (text: string, start: string) => text.split("\n").find(line => line.startsWith(start))!;
  const QUOTE = "> [!quote|yellow] The quote of AAAAAAAAAA.";
  const LINK = NOTE.split("\n").find(line => line.endsWith("highlight=aaaaaaaaaa)"))!;
  const DATA = line(NOTE, '%% {"id":"aaaaaaaaaa"');
  const own = "> [!quote] My own quote\n> My own comment";

  /**
   * Edits around and inside the first highlight, and whether it can still be read. `gone` has the lines of
   * its callout as it reads now, of its link and of its data. Null if removing is refused: what can't be read was never
   * shown, and a link that was edited has the id and would have to stay.
   */
  const inside: [string, (t: string) => string, reads: boolean, gone: string[] | null][] = [
    ["nothing", t => t, true, [QUOTE, LINK, DATA]],
    ["a quote above the link", t => t.replace(LINK, `${own}\n\n${LINK}`), true, [...own.split("\n"), LINK, DATA]],
    ["a coloured quote above the link", t => t.replace(LINK, `${own.replace("quote]", "quote|blue]")}\n\n${LINK}`), true, ["> [!quote|blue] My own quote", "> My own comment", LINK, DATA]],
    ["a quote above the data", t => t.replace(DATA, `\n${own}\n\n${DATA}`), true, [QUOTE, LINK, DATA]],
    ["a quote above the highlight", t => t.replace(QUOTE, `${own}\n\n${QUOTE}`), true, [QUOTE, LINK, DATA]],
    ["a quote right above the highlight", t => t.replace(QUOTE, `${own}\n${QUOTE}`), true, [QUOTE, LINK, DATA]],
    // F1 of the reviews: the callout is gone, and there is another one, with text between.
    ["another quote in its place, and text", t => t.replace(QUOTE, "> [!quote|blue] My own quote\n> My comment\n\nOrdinary paragraph"), false, null],
    ["another quote in its place", t => t.replace(QUOTE, "> [!quote|blue] My own quote\n> My comment"), true, ["> [!quote|blue] My own quote", "> My comment", LINK, DATA]],
    ["no callout", t => t.replace(QUOTE + "\n", ""), false, null],
    ["another quote", t => t.replace(QUOTE, "> [!quote|yellow] Mine, edited."), true, ["> [!quote|yellow] Mine, edited.", LINK, DATA]],
    ["a comment", t => t.replace(QUOTE, `${QUOTE}\n> My comment`), true, [QUOTE, "> My comment", LINK, DATA]],
    ["another colour", t => t.replace(QUOTE, QUOTE.replace("yellow", "red")), true, [QUOTE.replace("yellow", "red"), LINK, DATA]],
    ["a space behind the quote", t => t.replace(QUOTE, QUOTE + " "), true, [QUOTE + " ", LINK, DATA]],
    ["text below the quote", t => t.replace(QUOTE, `${QUOTE}\nlazy\n\n> Mine`), false, null],
    // F11: an unfinished bracket right before the link.
    ["text before the link", t => t.replace(LINK, `My [unfinished ${LINK}`), true, null],
    ["text behind the link", t => t.replace(LINK, `${LINK} Mine`), true, null],
    ["another label", t => t.replace(LINK, LINK.replace("Open in book", "Mine")), false, null],
    // F16: the link of another book.
    ["another book in the link", t => t.replace(LINK, LINK.replace(SHA, "0".repeat(64))), true, null],
    ["a space before the link", t => t.replace(LINK, " " + LINK), true, null],
    ["no link", t => t.replace(LINK + "\n", ""), false, null],
    ["text between link and data", t => t.replace(DATA, `Mine\n${DATA}`), true, [QUOTE, LINK, DATA]],
    ["an empty line between link and data", t => t.replace(DATA, `\n${DATA}`), true, [QUOTE, LINK, DATA]],
    ["no empty line above the link", t => t.replace(`\n\n${LINK}`, `\n${LINK}`), true, [QUOTE, LINK, DATA]],
    // F9: two callouts without a line between, the second one edited.
    ["a quote right above, and another quote", t => t.replace(QUOTE, `> [!quote] Unrelated\n> [!quote|yellow] Edited quote`), true, ["> [!quote|yellow] Edited quote", LINK, DATA]],
    ["the next quote right below", t => t.replace(`${DATA}\n\n`, `${DATA}\n`), true, [QUOTE, LINK, DATA]],
    ["a heading inside", t => t.replace(LINK, `## Mine\n\n${LINK}`), false, null],
  ];
  it.each(inside)("%s inside an entry: only the entry as it reads is removed", (_name, edit, reads, gone) => {
    for (const end of ["\n", "\r\n"]) {
      const text = edit(NOTE).replace(/\n/g, end);
      expect(ids(text).includes(A.id)).toBe(reads);
      expect(parseNote(text).problems).toHaveLength(reads ? 0 : 1);
      if (!gone) {
        expect(() => remove(text, A.id)).toThrow(reads ? "more than once" : "damaged");
        continue;
      }
      const left = remove(text, A.id);
      const lines = text.split(end);
      for (const line of gone) lines.splice(lines.indexOf(line), 1);
      expect(left.split(end).filter(Boolean)).toEqual(lines.filter(Boolean));
      expect(ids(left)).toEqual([B.id, C.id]);
      expect(read(left)).toEqual(read(text).filter(h => h.id !== A.id));
      expect(left).not.toContain(A.id);
      // Highlights go on being added, also right below what is left.
      const added = add(left, make("nnnnnnnnnn", 0.2));
      expect(read(added).map(h => h.quote)).toContain("The quote of NNNNNNNNNN.");
      expect(ids(remove(added, "nnnnnnnnnn"))).toEqual([B.id, C.id]);
    }
  });

  it("reads quote and comment from the callout directly above the link", () => {
    const quotes = Object.fromEntries(inside.map(([name, edit]) => [name, read(edit(NOTE)).find(h => h.id === A.id)]));
    expect(quotes["a quote above the link"]).toMatchObject({ quote: "My own quote", comment: "My own comment" });
    expect(quotes["a quote right above, and another quote"]).toMatchObject({ quote: "Edited quote", comment: "" });
    for (const name of ["a quote above the data", "a quote above the highlight", "a quote right above the highlight", "text between link and data"]) {
      expect(quotes[name]).toEqual(A);
    }
  });

  it("keeps text behind the data byte for byte", () => {
    for (const mine of ["    indented code    ", "  two spaces  ", "\ttab\t", " ", "\t  "]) {
      for (const end of ["\n", "\r\n", "\r"]) {
        const text = NOTE.replace(DATA, DATA + mine).replace(/\n/g, end);
        expect(remove(text, A.id)).toContain(end + mine + end);
      }
    }
  });

  it("takes out exactly the bytes that adding wrote", () => {
    const h = make("nnnnnnnnnn", 0.5, { chapter: null, comment: "Two\n\nlines" });
    const texts = ["", "Mine", "Mine\n", "Mine\n\n", "Mine\n\n\n", "Mine  \n \t\n", " ", "\n", "\n\nMine", "- a\n- b", "> Mine", "> Mine\n", "%% a\nb %%"];
    for (const mark of ["", "\ufeff"]) for (const head of ["", EMPTY, EMPTY + "\n"]) for (const mine of texts) for (const end of ["\n", "\r\n", "\r"]) {
      const text = mark + (head + mine).replace(/\n/g, end);
      const added = add(text, h);
      expect(added.lastIndexOf("\ufeff")).toBe(mark ? 0 : -1);
      expect(read(added), JSON.stringify(text)).toEqual([h]);
      expect(remove(added, h.id), JSON.stringify(text)).toBe(text);
    }
  });

  it("gives back the same bytes with line endings of any kind, mixed ones and a lone CR too", () => { // F1 of the last review
    const h = make("nnnnnnnnnn", 0.5, { chapter: null });
    let texts = [""];
    for (let length = 0; length < 5; length++) texts = [...new Set(texts.flatMap(text => ["", "\n", "\r", "Mine", " ", "> x"].map(piece => text + piece)))];
    expect(texts.length).toBeGreaterThan(3000);
    for (const text of texts) for (const head of ["", EMPTY, EMPTY.replace(/\n/g, "\r\n"), EMPTY.replace(/\n/g, "\r")]) {
      const added = add(head + text, h);
      if (remove(added, h.id) !== head + text) expect(JSON.stringify(remove(added, h.id))).toBe(JSON.stringify(head + text));
    }
    // Also below another highlight, and in a chapter that is there already.
    for (const end of ["\r", "\n\r", "\r\n\r", "Mine\r"]) for (const other of [C, { ...C, pos: 0.95 }]) {
      const text = NOTE + end;
      expect(remove(add(text, { ...other, id: h.id }), h.id)).toBe(text);
    }
  }, 30000);

  it("keeps the owner's spaces and empty lines around the data", () => {
    expect(remove(NOTE.replace(DATA, `  ${DATA}`), A.id)).toContain("\n  \n");
    const text = NOTE.replace(DATA, `Mine\n\n${DATA}`);
    expect(remove(text, A.id)).toBe(text.replace(`${QUOTE}\n`, "").replace(`${LINK}\n`, "").replace(`${DATA}\n`, ""));
  });

  it("doesn't join two paragraphs by removing what was between them", () => {
    const note = EMPTY + "\nMine 1\n" + add("", { ...A, chapter: null }).replace(/^/, "\n").replace(/\n+$/, "\n") + "Mine 2\n";
    expect(remove(note, A.id)).toBe(EMPTY + "\nMine 1\n\nMine 2\n");
    // Edited: then no empty line goes along, and none is put in either.
    const close = NOTE.replace(`${QUOTE}\n\n${LINK}\n${DATA}\n`, `${QUOTE}\n> Mine\n${LINK}\n${DATA}\nMine 2\n`);
    expect(remove(close, A.id)).toBe(close.replace(`${QUOTE}\n> Mine\n${LINK}\n${DATA}\n`, ""));
  });

  it("cuts only its own lines out of an edited entry, whatever line endings are around them", () => { // F3 of the last review
    const h = make("nnnnnnnnnn", 0.5, { chapter: null });
    const replaceLink = (text: string, by = "") => {
      const [link] = /\[Open in book\].*highlight=nnnnnnnnnn\)(?:\r\n|\r|\n)/.exec(text)!;
      return text.replace(link, by);
    };
    const withoutQuote = (text: string) => text.replace(/> \[!quote.*(?:\r\n|\r|\n)/, "");
    let count = 0;
    for (const start of ["Text", "Text\n", "Text\r\n", "Text\r", ""]) for (const end of ["\n", "\r\n", "\r"]) {
      const added = add(EMPTY.replace(/\n/g, end) + start, h).trimEnd();
      const at = added.indexOf("%% {");
      const [above, data] = [added.slice(0, at), added.slice(at)];
      const edited = above.replace("The quote", "My quote");
      for (const mine of ["", "Mine\n", "Mine\r\n", "Mine\r", "Mine\r\r\n", "\r", "\n", "\r\n", "\r\n\n", " \n", "Mine\n\r\n"]) {
        for (const [last, own] of [["", ""], ["\n", "\n"], ["\r\n", "\r\n"], ["\r", "\r"], ["\r\r", "\r"], ["\rMine", "\r"], ["\n\n", "\n"], ["\r\n\r", "\r\n"], ["\nMine", "\n"], ["\r\nMine\r\n", "\r\n"], [" mine\n", ""]]) {
          // The lines of callout, link and data go, and never with what is before them.
          for (const [before, left] of [
            [edited + mine, withoutQuote(replaceLink(edited + mine))],
            // An LF right behind a CR is no line of its own, so that entry is untouched.
            ...mine && !(mine === "\n" && above.endsWith("\r")) ? [[above + mine, withoutQuote(replaceLink(above + mine))]] : [],
          ] as [string, string][]) {
            const text = before + data + last;
            expect(JSON.stringify(remove(text, h.id))).toBe(JSON.stringify(left + last!.slice(own!.length)));
            count++;
          }
          // Text instead of the link: without one it isn't an entry that can be read, so it was never shown.
          const text = replaceLink(above, mine) + data + last;
          expect(() => remove(text, h.id)).toThrow("damaged");
        }
      }
    }
    expect(count).toBeGreaterThan(1000);
  });

  it("reads and changes a note with lone CR throughout, and an edited quote", () => { // F1 of the last review
    const text = NOTE.replace("The quote of A", "My quote of A").replace(/\n/g, "\r");
    expect(bookOf(text)).toBe(SHA);
    expect(parseNote(text)).toMatchObject({ entries: [{ highlight: { ...A, quote: A.quote.replace("The", "My") } }, { highlight: B }, { highlight: C }], problems: [] });
    expect(remove(text, A.id)).toBe(text.replace(`${QUOTE.replace("The", "My")}\r`, "").replace(`${LINK}\r`, "").replace(`${DATA}\r`, ""));
  });

  it("cuts only its own lines out if anything in the data was edited", () => { // F2 of the last review
    const h = make("nnnnnnnnnn", 0.1, { chapter: null });
    const changes: [string, (data: string) => string][] = [
      ["the position", d => d.replace('"pos":0.1', '"pos":0.2')],
      ["the text before", d => d.replace('"before":"before"', '"before":"mine"')],
      ["a key more", d => d.replace(',"sum"', ',"mine":1,"sum"')],
      ["a key more at the end", d => d.replace("} %%", ',"mine":1} %%')],
      ["a key less", d => d.replace('"after":"after",', "")],
      ["a space", d => d.replace('"pos":', '"pos": ')],
      ["no checksum of itself", d => d.replace(/,"self":"\w+"/, "")],
      ["another checksum of itself", d => d.replace(/"self":"\w+"/, '"self":"mine"')],
      ["a space at the end of the line", d => d + " "],
    ];
    for (const end of ["\n", "\r\n", "\r"]) for (const last of ["", end, end + end + "Mine"]) for (const [name, change] of changes) {
      const added = add(EMPTY + "Text", h).replace("> [!quote", "Owner paragraph\n\n> [!quote").replace(/\n/g, end);
      const at = [added.indexOf("> [!quote"), added.indexOf("%% {")] as const;
      const [data, changed] = [added.slice(at[1]), change(added.slice(at[1]))];
      expect(changed, name).not.toBe(data);
      const text = added.slice(0, at[1]) + changed + last;
      expect(read(text), name).toHaveLength(1);
      const rest = changed.endsWith(" ") ? " " + last : last.slice(end.length);
      expect(JSON.stringify(remove(text, h.id)), name).toBe(JSON.stringify(added.slice(0, at[0]) + rest));
    }
  });

  it("never lets an empty line vanish between a lone CR and an LF when an untouched entry goes", () => {
    const entry = add("", { ...A, chapter: null }).replace(/\n+$/, "\n");
    for (const above of ["Mine 1\r", "Mine 1\r\r"]) {
      expect(split(remove(above + entry + "\nMine 2\n", A.id))).toEqual(["Mine 1", "", "Mine 2", ""]);
    }
  });

  it("lets the callout win over what was there", () => {
    const note = NOTE.replace("> [!quote|yellow] The quote of AAAAAAAAAA.", "> [!QUOTE|wide|Blue]- Changed \\* text\n>no space\n>\n>   three");
    expect(read(note)[0]).toMatchObject({ quote: "Changed * text", color: "blue", comment: "no space\n\n  three" });
    expect(read(NOTE.replace("[!quote|yellow]", "[!quote]"))[0]!.color).toBe("yellow");
    expect(read(NOTE.replace("[!quote|yellow]", "[!quote|pink]"))[0]!.color).toBe("yellow");
  });
});

describe("damaged entries", () => {
  const line = NOTE.split("\n").find(line => line.startsWith('%% {"id":"bbbbbbbbbb"'))!;
  const link = NOTE.split("\n").find(line => line.endsWith("highlight=bbbbbbbbbb)"))!;
  const DATA_A = NOTE.split("\n").find(line => line.startsWith('%% {"id":"aaaaaaaaaa"'))!;
  const quote = "> [!quote|yellow] The quote of BBBBBBBBBB.\n";
  it.each([
    ["cut JSON", (t: string) => t.replace(line, line.slice(0, 40))],
    ["bad JSON", (t: string) => t.replace(line, line.replace('"pos":', '"pos":,'))],
    ["JSON over two lines", (t: string) => t.replace(line, line.replace(',"pos"', ',\n"pos"'))],
    ["no id", (t: string) => t.replace(line, line.replace('"id":"bbbbbbbbbb",', ""))],
    ["no closing marks", (t: string) => t.replace(line, line.slice(0, -3))],
    ["no JSON line", (t: string) => t.replace(line + "\n", "")],
    ["no callout", (t: string) => t.replace(quote, "")],
    ["no quote", (t: string) => t.replace("The quote of BBBBBBBBBB.", "")],
    ["a broken callout", (t: string) => t.replace(quote, quote.replace("[!", "["))],
    ["no callout, below another callout", (t: string) => t.replace(quote, "> [!quote] Seneca\n\nMine\n")],
    ["a code block around it", (t: string) => t.replace(quote, "```\n" + quote).replace(line, line + "\n```")],
    ["a quote around it", (t: string) => t.replace(`${quote}\n${link}\n${line}`, s => s.replace(/^/gm, "> "))],
    ["an indented JSON line", (t: string) => t.replace(line, "\t" + line)],
  ])("%s: reported once, and left alone", (_name, damage) => {
    const text = damage(NOTE);
    expect(text).not.toBe(NOTE);
    expect(ids(text)).toEqual([A.id, C.id]);
    expect(parseNote(text).problems).toHaveLength(1);
    expect(parseNote(text).problems[0]).toMatch(/^line \d+: /);
    expect(() => remove(text, B.id)).toThrow("damaged");
    const h = make("nnnnnnnnnn", 0.6);
    if (hasFence(text)) return;
    expect(remove(add(text, h), h.id)).toBe(text);
    // Taking out a neighbour leaves every line of it.
    const damaged = text.slice(text.indexOf(DATA_A) + DATA_A.length, text.indexOf("## Two")).split("\n");
    expect(remove(remove(text, A.id), C.id)).toContain(damaged.join("\n").trim());
  });

  it("reads and changes everything if the end of the properties was deleted and there is a rule further down", () => {
    const text = NOTE.replace('title: "Example"\n---\n', 'title: "Example"\n').replace(line, `${line}\n\n---\n`);
    expect(text.match(/^---$/gm)).toHaveLength(2);
    for (const end of ["\n", "\r\n", "\r"]) {
      const note = text.replace(/\n/g, end);
      expect(bookOf(note)).toBe(SHA);
      expect(parseNote(note)).toMatchObject({ entries: [A, B, C].map(highlight => ({ highlight })), problems: [] });
      expect(ids(remove(note, A.id))).toEqual([B.id, C.id]);
      expect(ids(add(note, make("nnnnnnnnnn", 0.3)))).toEqual([A.id, "nnnnnnnnnn", B.id, C.id]);
    }
    // One that lost its data, or its callout, is reported.
    expect(parseNote(text.replace(DATA_A + "\n", "")).problems).toHaveLength(1);
    // Properties aren't read in another way than the rest.
    const inside = parseNote(NOTE.replace("\n---\n", `\nnote: |\n  ${line}\n---\n`));
    expect(inside.entries).toEqual(parseNote(NOTE).entries);
    expect(inside.problems).toEqual(["line 6: the link that belongs to this highlight is missing"]);
  });

  it.each([
    ["behind text", "This is how it looks:\n\n```markdown\n", "```\n"],
    ["behind text that looks like a property", "Example: this\n\n```\n", "```\n"],
    ["at once", "```\n", "```\n"],
    ["with tildes", "~~~ title: x\n", "~~~\n"],
    ["indented", "  ```\n", "  ```\n"],
    ["behind a colon, indented", "Example:\n\n  ```markdown\n", "  ```\n"], // F1
    ["in a list", "- ```\n", "  ```\n"],
    ["with a longer fence", "````\n```\n", "```\n````\n"],
    ["below a heading and a list", "# Mine\n- item:\n- item\n ```\n", " ```\n"],
  ])("leaves an example in code alone if the end of the properties was deleted: %s", (_name, open, close) => {
    const example = open + NOTE + close;
    const text = EMPTY.slice(0, -4) + example;
    expect(bookOf(text)).toBe(SHA);
    expect(parseNote(text)).toMatchObject({ entries: [] });
    expect(tryRemove(text, "gone")).toBe(text);
    expect(() => tryRemove(text, A.id)).toThrow("by hand");
    const h = make("nnnnnnnnnn", 0.5);
    expect(ids(add(text, h))).toEqual([h.id]);
    expect(add(text, h)).toContain(example);
    expect(() => remove(add(text, h), h.id)).toThrow(CODE_ABOVE);
  });

  it("leaves an example in a quote alone", () => {
    const example = "> ```\n" + NOTE.replace(/^(?=.)/gm, "> ").replace(/^$/gm, ">").replace(/>$/, "") + "> ```\n";
    expect(ids(NOTE + "\n" + example)).toEqual([A.id, B.id, C.id]);
    expect(ids(EMPTY + "\n" + example + "\n" + add("", make("nnnnnnnnnn", 0.5)))).toEqual(["nnnnnnnnnn"]);
    expect(tryRemove(NOTE + "\n" + example, A.id)).toBeNull();
  });

  it("reports what a code block hides that is never closed, and adds above it", () => {
    for (const open of ["```", "~~~~ x", "- ```js", "   ```", "\t1. ```", "2. ```", "> ```", "> Mine\n> - ```"]) {
      const text = NOTE.replace("\n## Two", `\n${open}\ncode\n\n## Two`);
      expect(ids(text), open).toEqual([A.id, B.id]);
      expect(parseNote(text).problems).toEqual([expect.stringContaining("in a code block that is never closed")]);
      expect(() => remove(text, C.id)).toThrow("by hand");
      for (const h of [make("nnnnnnnnnn", 1), make("nnnnnnnnnn", 1, { chapter: "New" }), make("nnnnnnnnnn", null, { at: null })]) {
        const added = add(text, h);
        expect(ids(added)).toEqual([A.id, B.id, h.id]);
        expect(added.endsWith(text.slice(text.indexOf(open)))).toBe(true);
      }
    }
    // Damaged data is reported there as well.
    expect(parseNote(NOTE.replace("## One", "```").replace(line, line.slice(0, 40))).problems).toHaveLength(3);
  });

  it("closes code only with a fence that is long enough, alike, and with nothing behind it", () => {
    for (const [open, inside, close] of [["```", "~~~", "```"], ["````", "```", "`````"], ["~~~", "~~~ x", "~~~"], ["> - ```", "> ```x", "  ```  "], ["      ```", "```x", "12) ```"]]) {
      const text = `${EMPTY}${open}\n${inside}\n${NOTE.slice(EMPTY.length)}\n${close}\n`;
      expect(ids(text), open).toEqual([]);
      const below = make("nnnnnnnnnn", 0.5);
      expect(ids(text + "\n" + add("", below)), open).toEqual([below.id]);
    }
  });

  describe("nothing below a fence is ever removed, whether or not it seems to be in code", () => {
    const example = add("", make("eeeeeeeeee", 0.5));
    it.each([ // The first ones are from reviews.
      "<!-- note -->\n2. item\n   ```\n   code\n     ```\n\n```\n", "Example:\n2. ```\n", "- item\n  ```\n  code\n    ```\n\n```\n", "- ```\ncode\n```\n",
      "Example:\n\n  ```markdown\n", "      ```\n\n```\n", "```\n     ```\n", "<!--\n```\n-->\n\n```\n", "```\n", "~~~\n", "> ```\n\n", "```\ncode\n```\n", "Mine, with ```code``` in it\n",
      "Mine ~~~\n", "%% ``` %%\n", "\\```\n", add("", make("oooooooooo", 0.5, { comment: "```\ncode\n```" })),
    ])("%j", above => {
      for (const start of [EMPTY, NOTE, "\ufeff", EMPTY.slice(0, -4)]) for (const end of ["\n", "\r\n", "\r"]) {
        const text = (start + "\n" + above + "\n" + example + "\n```\n").replace(/\n/g, end);
        expect(() => remove(text, "eeeeeeeeee")).toThrow(ids(text).includes("eeeeeeeeee") ? CODE_ABOVE : "by hand");
        // What is above it can be removed.
        if (start === NOTE) expect(remove(text, A.id)).toContain((above + "\n" + example).replace(/\n/g, end));
      }
    });

    it("but code in its own comment or below it doesn't matter", () => {
      const h = make("nnnnnnnnnn", 0.5, { comment: "```\ncode\n```", before: "~~~ ```", quote: "``` ~~~", chapter: "~~~" });
      const text = add(NOTE, h);
      expect(read(text)).toContainEqual(h);
      expect(withoutHeadings(remove(text, h.id))).toBe(withoutHeadings(NOTE));
      expect(() => remove(text, C.id)).toThrow(CODE_ABOVE);
      const below = add(EMPTY, { ...C, before: "~~~", after: "```" }, { ...B, before: "~~~", chapter: "~~~" });
      expect(ids(remove(below, C.id))).toEqual([B.id]); // text from the book isn't a fence
      // Edited, it can't be told from the owner's.
      expect(() => remove(text.replace("> code", "> my code"), h.id)).toThrow(CODE_ABOVE);
    });
  });

  it("isn't stopped by other data between a link and its own", () => { // F5
    for (const mine of ['```\n%% {"id":"example"} %%\n```', '%% {"id":"example"} %%', DATA_A]) {
      const text = NOTE.replace(line, `${mine}\n${line}`);
      expect(read(text).find(({ id }) => id === B.id), mine).toEqual(B);
      if (hasFence(mine)) {
        expect(() => remove(text, B.id)).toThrow(CODE_ABOVE);
        continue;
      }
      const left = remove(text, B.id);
      expect(left).toContain(mine);
      expect(ids(left)).not.toContain(B.id);
    }
  });

  it("adds below properties of every form", () => {
    for (const property of ["tags:\n- a\n- b", "tags:\n  - a", "# comment", '"my key": 1', "a b/c: [x,\n  y\n]", "tags: [\n  a\n]", "empty:", "ключ: 1", "url: https://a.b"]) {
      const text = NOTE.replace("\n---\n", `\n${property}\n---\n`).replace("---\n\n", "---\n\n```\nmine\n```\n\n");
      expect(parseNote(text), property).toEqual(parseNote(NOTE));
      expect(bookOf(text)).toBe(SHA);
      const bare = EMPTY.replace("\n---\n", `\n${property}\n---\n`);
      expect(add(bare + "\nMine\n\n# Part\n", make("nnnnnnnnnn", 0.5)).startsWith(bare + "\nMine\n")).toBe(true);
      const own = make("nnnnnnnnnn", 0.05, { chapter: null });
      expect(add(text, own).startsWith(bare)).toBe(true);
    }
  });

  it("finds the link above whatever the owner wrote before the data", () => {
    const quote = "> [!quote|yellow] The quote of BBBBBBBBBB.\n";
    for (const mine of ["## My thoughts", "# Mine\n\nText", "%% {todo} %%", `See [Open in book](obsidian://vault-ebook-reader?book=${SHA}&highlight=${A.id})`]) {
      const text = NOTE.replace(line, `${mine}\n${line}`);
      expect(read(text), mine).toEqual([A, B, C]);
      // Right below a link, such a comment may as well be its damaged data.
      expect(parseNote(text).problems).toHaveLength(mine.startsWith("%%") ? 1 : 0);
      const left = remove(text, B.id);
      expect(ids(left)).toEqual([A.id, C.id]);
      expect(left).not.toContain(quote);
      expect(left).toContain(mine);
    }
  });

  it("isn't confused by the owner's own comments and code", () => {
    const text = NOTE + '\n%% {todo} %%\n%% plain %%\n\n```\n%% {"a":1} %%\n```\n\nSee [Open in book](obsidian://vault-ebook-reader?book=1&highlight=gone).\n';
    expect(parseNote(text).problems).toEqual([]);
    expect(ids(text)).toEqual([A.id, B.id, C.id]);
  });

  it("reads the others whatever an id or a value is", () => {
    const values = ["null", "true", "0", "-1", "1e999", '""', '" "', '"\\ud800"', '"%"', '"a b&c)"', '"__proto__"', "[]", "[null,null]", '["",""]', "{}", '{"from":1}', '{"from":"x","id":{}}', "[".repeat(5000) + "]".repeat(5000)];
    const h = make("nnnnnnnnnn", 0.6);
    for (const key of ["id", "at", "pos", "before", "after", "created", "source", "chapter", "lines", "area", "sum", "__proto__", "toString"]) for (const value of values) {
      const data = key === "id" ? line.replace('"id":"bbbbbbbbbb"', () => `"id":${value}`) : line.replace(/ %%$/, () => "").replace(/\}$/, () => `,"${key}":${value}} %%`);
      const text = NOTE.replace(line, () => data);
      expect(text).not.toBe(NOTE);
      const { entries, problems } = parseNote(text);
      const others = entries.filter(({ highlight: { id } }) => id === A.id || id === C.id).map(({ highlight }) => highlight);
      expect(others, data.slice(0, 300)).toEqual([A, C]);
      expect(entries.length + problems.length).toBeGreaterThanOrEqual(3); // nothing goes unsaid
      expect(entries.every(({ highlight: { pos } }) => pos === null || Number.isFinite(pos))).toBe(true);
      const added = add(text, h);
      expect(ids(added)).toContain(h.id);
      expect(remove(added, h.id)).toBe(text);
    }
  });

  it("reads an entry whose position is damaged as one that isn't placed", () => {
    expect(read(NOTE.replace('"at":["aaaaaaaaaaa","baaaaaaaaaa"]', '"at":[1]'))[0]).toMatchObject({ id: A.id, at: null });
  });
});

describe("removing what was shown", () => {
  const edited = NOTE.replace("The quote of BBBBBBBBBB.\n", "My quote.\n> My *comment*\n");
  const shown = { ...B, quote: "My quote.", comment: "My *comment*" };

  it("takes out a callout that was edited by hand, and nothing around it", () => {
    for (const end of ["\n", "\r\n", "\r"]) {
      const text = edited.replace("> [!quote|yellow] My quote.", "Mine.\n\n> Mine\n$&").replace(/\n/g, end);
      const [from, to] = [text.indexOf("> [!quote|yellow] My"), text.indexOf(`${end}[Open in book]`, text.indexOf("My *comment*"))];
      const left = removeHighlight(text, SHA, shown)!;
      expect(left.startsWith(text.slice(0, from) + end)).toBe(true);
      expect(left.length).toBeLessThan(text.length - (to - from));
      expect(read(left)).toEqual([A, C]);
      expect(left).toContain(`Mine.${end}${end}> Mine${end}`);
      expect(left).not.toMatch(/My (quote|\*)/);
    }
  });

  it("refuses if any of it reads otherwise by now", () => {
    expect(() => removeHighlight(edited, SHA, B)).toThrow("it has changed in the note meanwhile");
    for (const change of [
      { quote: "x" }, { comment: "x" }, { color: "red" }, { at: null }, { at: { start: "x", end: B.at!.end } }, { pos: 0.6 }, { before: "x" }, { after: "x" },
      { chapter: "x" }, { created: "x" }, { source: { from: "readera", id: "1" } },
    ] satisfies Partial<Highlight>[]) {
      expect(() => removeHighlight(NOTE, SHA, { ...B, ...change }), JSON.stringify(change)).toThrow("it has changed");
    }
    // The order of the keys says nothing, nor does one without a value.
    const { id, ...rest } = B;
    expect(ids(removeHighlight(NOTE, SHA, { ...rest, at: { end: B.at!.end, start: B.at!.start }, source: undefined, id } as Highlight)!)).toEqual([A.id, C.id]);
  });
});

it("removes only a highlight whose id is nowhere else in the note", () => {
  const start = NOTE.indexOf("\n> ");
  const DATA = NOTE.split("\n").find(line => line.startsWith("%%"))!;
  const LINK = NOTE.split("\n").find(line => line.startsWith("[Open"))!;
  const copy = NOTE.slice(start, NOTE.indexOf(DATA) + DATA.length + 1);
  for (const [name, text] of Object.entries({
    "as it is": NOTE + copy,
    "damaged": NOTE + copy.replace('"pos":', '"pos"'),
    "without an id": NOTE + copy.replace('"id":"aaaaaaaaaa",', ""),
    "without its data": NOTE + copy.replace(DATA + "\n", ""),
    "in a quote": NOTE + copy.replace(/^/gm, "> "),
    "indented": NOTE + copy.replace(/^/gm, "\t"),
    "in code": NOTE + "\n```" + copy + "```\n",
    "in a property": NOTE.replace("---\n\n", `mine: |\n  ${DATA}\n---\n\n`),
    "in a quoted property": NOTE.replace("---\n\n", `mine: ${JSON.stringify(DATA)}\n---\n\n`),
    "split behind the brace": NOTE + copy.replace("{", "{\n"),
    "cut right behind the id": NOTE + '\n%% {"id":"aaaaaaaaaa', // F4
    "cut right behind the id, above": NOTE.replace("## One", '%% {"id":"aaaaaaaaaa\n\n## One'),
    "only a link": `${NOTE}\nSee ${LINK}\n`,
  })) {
    expect(tryRemove(text, A.id), name).toBeNull();
    expect(ids(remove(text, C.id)), name).toContain(A.id);
  }
  expect(remove(NOTE, "gone")).toBe(NOTE);
  // A single one that is split is damaged, not doubled.
  expect(() => remove(NOTE.replace("{", "{\n"), A.id)).toThrow("damaged");
});

describe("merging two devices line by line", () => {
  function merge(base: string, a: string, b: string) {
    const dir = mkdtempSync(join(tmpdir(), "reader-merge-"));
    try {
      const paths = [["a", a], ["base", base], ["b", b]].map(([name, text]) => {
        writeFileSync(join(dir, name!), text!);
        return join(dir, name!);
      });
      const { status, stdout } = spawnSync("git", ["merge-file", "-p", ...paths], { encoding: "utf8" });
      return { conflict: status !== 0, text: stdout };
    } finally {
      rmSync(dir, { recursive: true });
    }
  }
  execFileSync("git", ["--version"]);

  const places: [string, Partial<Highlight> & { pos: number }][] = [
    ["first", { pos: 0.01 }], ["between", { pos: 0.3 }], ["after b", { pos: 0.6 }], ["a new chapter between", { pos: 0.7, chapter: "Middle" }],
    ["before chapter two's", { pos: 0.8, chapter: "Two" }], ["last", { pos: 0.95, chapter: "Two" }], ["a new last chapter", { pos: 0.99, chapter: "Three" }],
    ["not placed", { pos: 0.5, at: null }],
  ];
  const conflicts: string[] = [];
  for (const [nameA, a] of places) {
    for (const [nameB, b] of places) {
      it(`${nameA} + ${nameB}`, () => {
        const x = make("xxxxxxxxxx", a.pos, a);
        const y = make("yyyyyyyyyy", b.pos, b);
        const { conflict, text } = merge(NOTE, add(NOTE, x), add(NOTE, y));
        if (conflict) conflicts.push(`${nameA} + ${nameB}`);
        if (nameA === nameB) expect(conflict).toBe(true);
        // Both are there in any case, and with conflict markers left in the note too.
        expect(ids(text).sort()).toEqual([A.id, B.id, C.id, x.id, y.id]);
        for (const h of [A, B, C, x, y]) {
          const { chapter: _, ...rest } = h;
          expect(read(text)).toContainEqual(expect.objectContaining(rest));
        }
        expect(parseNote(text).problems).toEqual([]);
      });
    }
  }
  it("conflicts only at the same spot", () => {
    expect(conflicts.filter(name => name.split(" + ")[0] !== name.split(" + ")[1])).toMatchInlineSnapshot(`
      [
        "after b + a new chapter between",
        "a new chapter between + after b",
        "last + a new last chapter",
        "last + not placed",
        "a new last chapter + last",
        "a new last chapter + not placed",
        "not placed + last",
        "not placed + a new last chapter",
      ]
    `);
  });

  it("one adds and the other removes, or writes a comment", () => {
    const added = add(NOTE, make("xxxxxxxxxx", 0.95, { chapter: "Two" }));
    expect(merge(NOTE, added, remove(NOTE, A.id))).toMatchObject({ conflict: false });
    expect(ids(merge(NOTE, added, remove(NOTE, A.id)).text)).toEqual([B.id, C.id, "xxxxxxxxxx"]);
    const { conflict, text } = merge(NOTE, added, NOTE.replace("quote of AAAAAAAAAA.\n", "quote of AAAAAAAAAA.\n> New\n"));
    expect(conflict).toBe(false);
    expect(read(text)[0]!.comment).toBe("New");
  });
});

describe("the note", () => {
  it("knows its book by the first line that is exactly the property, wherever it is", () => {
    const line = `book-sha256: ${SHA}`;
    for (const same of [line, `book-sha256: "${SHA}"`, `"book-sha256": '${SHA}'`, `  book-sha256 :  ${SHA}  `, `book-sha256: ${SHA.toUpperCase()}`]) {
      for (const text of [`---\na: 1\n${same}\n---\n`, `Mine\n\n${same}`, `${same}\r\nMine`, `\ufeff${same}`, `${same}\n\`\`\`\n`]) expect(bookOf(text), text).toBe(SHA);
    }
    for (const other of [`${line}0`, `- ${line}`, `> ${line}`, `my ${line}`, `${line} mine`, `book-sha256: "${SHA}`, `book-sha256: [${SHA}]`, "book-sha256:", `book: ${SHA}`]) {
      expect(bookOf(`---\n${other}\n---\n${other}\n`), other).toBeNull();
      expect(bookOf(`${other}\n${line}\n`), other).toBe(SHA);
    }
    // A byte order mark isn't part of the first line.
    for (const text of [`\`\`\`\n${NOTE}\`\`\`\n`, `~~~yaml\r\n${NOTE}~~~`]) {
      expect(bookOf("\ufeff" + text)).toBeNull();
      expect(parseNote("\ufeff" + text)).toEqual({ ...parseNote(text), entries: [] });
    }
    expect(bookOf(`Example:\n\n\`\`\`yaml\n${NOTE}\`\`\`\n`)).toBeNull();
    expect(bookOf(`\`\`\`yaml\n${EMPTY}\`\`\`\nbook-sha256: ${"0".repeat(64)}\n${line}\n`)).toBe("0".repeat(64));
    // Code is code, closed or not, and wherever it starts.
    expect(bookOf(`\`\`\`\n${line}\n`)).toBeNull();
    expect(bookOf(`---\nnote: |\n  \`\`\`\n${line}\n---\n`)).toBeNull();
    expect(bookOf(newNote({ ...BOOK, path: 'a "b" \\ %.epub' }))).toBe(SHA);
    expect(bookOf([A, B, C].reduce((text, h) => remove(text, h.id), `Mine\n${NOTE}`))).toBe(SHA);
  });

  it.each([
    ["The Island: A/B Test?", "The Island A B Test"], ["  ..hidden. ", "hidden"], ["CON", "_CON"], ["nul.txt", "_nul.txt"], ["Console", "Console"],
    ["#1 [x] ^y | z", "1 x y z"], ["???", "Example"], ["كتاب 😀", "كتاب 😀"], ["e\u0301", "é"], ["\u202eabc\u0000", "abc"],
  ])("names the note of %j %j", (title, name) => {
    expect(noteName({ ...BOOK, title })).toBe(name);
  });
  it("limits the name's length in bytes, without cutting an emoji", () => {
    const name = noteName({ ...BOOK, title: "x" + "😀".repeat(100) });
    expect(Buffer.byteLength(name)).toBeLessThanOrEqual(150);
    expect(name).toMatch(/^x(😀)+$/u);
  });
});

describe("whatever the owner writes, wherever", () => {
  let seed = 7;
  const random = () => ((seed = (seed * 48271) % 2147483647) / 2147483647);
  const pick = <T>(list: readonly T[]) => list[Math.floor(random() * list.length)]!;
  const own = ["", "", "Mine.", "- item", "\t- nested", "> mine", "> [!note] mine", "> [!quote] mine", "> [!quote|yellow] mine", "```", "~~~", "   ```", "> ```", "2. ```", "- ~~~", "x ```", "%%", "%% x %%",
    "## One", "## Not placed in the book", "### Sub", "# Part", "---", "  ", "<!-- x", "-->", "| a |", "$$", "[[x]]", '%% {"id":', "<<<<<<< a", "=======",
    ">>>>>>> b", "كتاب", "#tag", "    code", "1. x", "**b**", "\\", "[Open in book](mine)", "Mine:", "# Mine:"];
  const plain = own.filter(line => !hasFence(line));
  /** An example of a note, in code of every kind. Only one that is never closed can hide something. */
  function example(): { text: string; open: boolean } {
    const inside = add(EMPTY, make(pick(["id1", "id2", "x1"]), 0.5, { comment: "Mine\n\nToo" })).trimEnd().split("\n");
    const within = (first: string, other: string, fence: string, last = fence) =>
      [first + fence, ...inside.map(line => (other + line).trimEnd()), ...last ? [other + last] : []].join("\n");
    return pick([
      () => ({ text: within("", "", "```"), open: false }),
      () => ({ text: within("", "", "~~~ markdown", "~~~"), open: false }),
      () => ({ text: "Mine:\n\n" + within("  ", "  ", "```markdown", "```"), open: false }),
      () => ({ text: within("- ", "  ", "```"), open: false }),
      () => ({ text: within("1. ", "   ", "~~~~"), open: false }),
      () => ({ text: within("- item\n  ", "  ", "```", "  ```"), open: false }),
      () => ({ text: "- item\n  ```\n  code\n    ```\n\n" + within("", "", "```"), open: false }),
      () => ({ text: within("> ", "> ", "```"), open: false }),
      () => ({ text: within("> ", "> ", "`````", "") + "\n", open: true }),
      () => ({ text: within("", "", "`````", ""), open: true }), // which no other one here closes
    ])();
  }
  const pieces = ["a", " ", "*", "%", "%%", "[", "]]", "<", ">", "\\", "`", "$", "#", "&amp;", "😀", "ש", "=", "~", "_", "|", "^", "-", "1.", "\u00ad", "{", "}", '"', "://"];
  const words = (n: number) => Array.from({ length: Math.floor(random() * n) }, () => pick(pieces)).join("");
  const place = () => (random() < 0.8 ? { start: "s", end: "e" } : null);

  /** Only a comment that opens code and doesn't close it can prevent adding, as the highlight couldn't be read then. */
  function isAddable(text: string, h: Highlight): boolean {
    try {
      add(text, h);
      return true;
    } catch (error) {
      expect(String(error)).toContain("nothing can be added to safely");
      expect(hasFence(h.comment), text).toBe(true);
      return false;
    }
  }

  /** A note with some highlights, and the lines that the plugin wrote for each. */
  function build(isTidy: boolean): { lines: string[]; written: Map<string, string[]> } {
    let text = EMPTY;
    const written = new Map<string, string[]>();
    for (let i = Math.floor(random() * 6); i > 0; i--) {
      const h = make(`id${i}`, random(), {
        chapter: pick(["One", "Two", null]), quote: "q" + words(8).replace(/\s+/g, " ").trim(), at: place(),
        comment: random() < 0.5 ? "" : Array.from({ length: 3 }, () => pick([pick(isTidy ? plain : own), words(6)])).join("\n"),
      });
      text = add(text, isAddable(text, h) ? h : { ...h, comment: "" });
      const lines = split(text);
      const end = lines.findIndex(line => line.startsWith(`%% {"id":"id${i}"`));
      const start = lines.findLastIndex((line: string, j: number) => j < end && line.startsWith("> [!quote|yellow] q"));
      written.set(h.id, lines.slice(start, end + 1));
    }
    return { lines: text.split("\n"), written };
  }
  /** The lines that one text has more than the other, which must have its lines in the same order. Empty ones don't count. */
  function missing(from: string[], left: string[]): string[] {
    const rest = left.filter(line => line.trim());
    let i = 0;
    for (const line of from) if (line.trim() && line === rest[i]) i++;
    expect(i, "nothing new, and the same order").toBe(rest.length);
    const gone = from.filter(line => line.trim());
    for (const line of rest) gone.splice(gone.indexOf(line), 1);
    return gone;
  }
  const isOf = (data: string, id: string) => new RegExp(`"id"\\s*:\\s*"${id}"`).test(data);
  /** Takes a line out of a list, and says whether it was there. */
  const take = (list: string[], line: string | undefined) => {
    const at = line === undefined ? -1 : list.indexOf(line);
    if (at !== -1) list.splice(at, 1);
    return at !== -1;
  };

  it("adding takes nothing away, and removing takes away only the lines of the entry", () => {
    let exact = 0, examples = 0, hidden = 0, removed = 0, edited = 0, refused = 0, below = 0, editedData = 0;
    for (let round = 0; round < 1200; round++) {
      /** Without stray fences it is known what is code. */
      const isTidy = round % 2 === 0;
      const { lines, written } = build(isTidy);
      /** Edits at random places: lines put in, text put into lines, lines taken out, lines joined. */
      for (let i = Math.floor(random() * 6); i > 0; i--) {
        const at = Math.floor(random() * (lines.length + 1));
        const kind = random();
        const line = lines[at] ?? "";
        const column = pick([0, line.length, Math.floor(random() * line.length)]);
        if (kind < 0.4) lines.splice(at, 0, pick(isTidy ? plain : own));
        else if (at >= lines.length || line.includes("sha256")) continue;
        else if (kind < 0.8) lines[at] = line.slice(0, column) + pick([`mine${i}`, " ", `[mine${i} `, "%", ">"]) + line.slice(column);
        else if (kind < 0.9) lines.splice(at, 1);
        else if (at + 1 < lines.length) lines.splice(at, 2, line + lines[at + 1]);
      }
      // The data alone, so that the callout above it stays as it was.
      const data = random() < 0.3 ? lines.findIndex(line => line.startsWith("%% {")) : -1;
      if (data !== -1) lines[data] = lines[data]!.replace(/"created":"/, "$&mine ");
      // The ends of the properties, and all of them below the entries.
      const rule = lines.findIndex((line, i) => line === "---" && (i > 0 || random() < 0.5));
      const what = random();
      if (what < 0.15 && rule !== -1) lines.splice(rule, 1);
      else if (what < 0.3 && rule !== -1) lines.splice(rule, 0, "---");
      else if (what < 0.4) lines.push(...lines.splice(0, 5));
      // Examples go in last, and stay whole.
      const blocks: string[] = [];
      let from = -1;
      for (let i = pick([0, 0, 1, 2]); i > 0; i--) {
        const { text, open } = example();
        const at = Math.floor(random() * (lines.length + 1));
        if (open && from !== -1) continue;
        if (from !== -1 && at <= from) from++;
        if (open) from = at;
        lines.splice(at, 0, text);
        blocks.push(text);
      }
      const end = pick(["\n", "\n", "\r\n", "\r"]);
      let text = lines.join("\n").replace(/\n/g, end);
      if (random() < 0.3) text = text.replace(/\s+$/, "");
      const before = parseNote(text);
      const suffix = from === -1 ? "" : text.slice(lines.slice(0, from).map(line => line + "\n").join("").replace(/\n/g, end).length);
      /** Nothing inside code ever changes. */
      const keepsCode = (result: string) => {
        if (!isTidy) return;
        for (const block of blocks) expect(result.includes(block.trimEnd().replace(/\n/g, end)), `${block}\n----\n${text}\n----\n${result}`).toBe(true);
        expect(result.endsWith(suffix), result).toBe(true);
      };
      if (isTidy) { // Every entry outside code is read or reported, and also those that an open block hides.
        examples += blocks.length;
        let number = 1;
        lines.forEach((line, i) => {
          const id = /^ {0,3}%% \{"id":"(id\d)"/.exec(line)?.[1];
          if (id) {
            const isReported = before.problems.some(problem => problem.startsWith(`line ${number}:`));
            if (from !== -1 && i > from) { hidden++; expect(isReported, text).toBe(true); }
            else expect(isReported || before.entries.some(({ highlight }) => highlight.id === id), text).toBe(true);
          }
          number += line.split("\n").length;
        });
      }

      // Adding.
      let h = make("nnnnnnnnnn", random() < 0.1 ? null : random(), {
        quote: ("q" + words(12)).replace(/\s+/g, " ").trim(), comment: Array.from({ length: Math.floor(random() * 4) }, () => pick([pick(own), words(6)])).join("\n"),
        chapter: pick(["One", "Two", "New *x*", null]), at: place(), before: words(5), after: words(5),
      });
      if (!isAddable(text, h)) h = { ...h, comment: "" };
      const added = add(text, h);
      let same = 0;
      while (same < text.length && text[same] === added[same]) same++;
      expect(added.endsWith(text.slice(same)), "only inserts").toBe(true);
      const after = parseNote(added);
      expect(after.entries.find(entry => entry.highlight.id === h.id)!.highlight, added).toEqual(h);
      expect(after.entries.filter(entry => entry.highlight.id !== h.id), added).toEqual(before.entries);
      expect(after.problems.length, added).toBe(before.problems.length);
      expect(missing(split(added), split(text)).length).toBeGreaterThanOrEqual(4 - 1);
      keepsCode(added);
      if (isBelowFence(added, h.id)) {
        expect(() => remove(added, h.id), added).toThrow(CODE_ABOVE);
        below++;
      } else {
        const back = remove(added, h.id);
        keepsCode(back);
        expect(missing(split(back), split(text)).filter(line => !line.startsWith("## "))).toEqual([]);
        expect(headings(back)).toEqual(headings(added));
        if (headings(added).length === headings(text).length) {
          expect(back, added).toBe(text);
          exact++;
        }
      }

      // Removing.
      for (const [id, block] of written) {
        let left: string;
        try {
          left = remove(text, id);
        } catch (error) {
          expect(String(error)).toMatch(/damaged|more than once|can't be told apart|code block above/);
          if (String(error).includes("code block above")) expect(hasFence(text)).toBe(true);
          refused++;
          continue;
        }
        /** What is left if exactly the lines of the plugin's are cut out, and nothing else. */
        const cutOut = (isIntact: boolean) => {
          const raw = text.match(/[^\r\n]*(?:\r\n|\r|\n)|[^\r\n]+$/g)!;
          const at = raw.findIndex(line => /^ {0,3}%%/.test(line) && isOf(line, id));
          const [, indent, rest, ending] = /^( {0,3})%%[ \t]*\{(?:(?!%%)[^])*\}[ \t]*%%([^]*?)(\r\n|\r|\n|)$/.exec(raw[at]!)!;
          const own = raw.findIndex(line => line.replace(/(?:\r\n|\r|\n)$/, "") === block.at(-2));
          raw[at] = indent! + rest && indent! + rest + ending;
          // The callout as it reads now: the last one in the quotes above the link, to their end.
          const link = raw.findLastIndex((line: string, i: number) => i < at && line.includes(`&highlight=${id})`) && !/^ {0,3}>/.test(line));
          const last = raw.findLastIndex((line: string, i: number) => i < link && !!line.trim());
          const first = raw.findLastIndex((line: string, i: number) => i <= last && /^ {0,3}>[ \t]*\[!quote[|\]]/.test(line));
          const quote = raw.slice(first, last + 1);
          expect(quote.length > 0 && quote.every(line => /^ {0,3}>/.test(line)), text).toBe(true);
          if (!isIntact) raw.fill("", first, last + 1);
          if (own !== -1) raw[own] = "";
          if (isIntact) raw.fill("", at - block.length + 1, at);
          return { left: raw.join(""), hasRest: !!(indent! + rest), quote: quote.map(line => line.replace(/[\r\n]+$/, "")).filter(line => line.trim()) };
        };
        const [callout, link] = [block.slice(0, -2).filter(line => line.trim()), block.at(-2)!];
        // What stands before and behind the data is the owner's, and becomes a line of its own.
        const apart = split(text).flatMap(line => {
          const [, indent, start, rest] = /^( {0,3})(%%[ \t]*\{(?:(?!%%).)*\}[ \t]*%%)(.*)$/.exec(line) ?? [];
          return start && isOf(start, id) ? [start, indent! + rest!] : [line];
        });
        const gone = missing(apart, split(left));
        keepsCode(left);
        if (!gone.length) continue; // its data is gone already
        const dataLine = gone.find(line => /^ {0,3}%%/.test(line) && isOf(line, id));
        expect(take(gone, dataLine), "the data").toBe(true);
        const sumOf = (data: string) => /"sum" *: *"(\w+)"/.exec(data)?.[1]; // the owner can have edited that too
        const intact = sumOf(dataLine!) === sumOf(block.at(-1)!) && `\n${apart.join("\n")}\n`.includes(`\n${block.slice(0, -1).join("\n")}\n${dataLine}\n`);
        const above = apart.slice(0, apart.indexOf(dataLine!) - (intact ? block.length - 1 : 0));
        expect(hasFence(above.join("\n")), text).toBe(false);
        const cut = cutOut(intact);
        // Any change of the data makes the entry an edited one, though its callout is intact.
        if (!intact || dataLine !== block.at(-1) || cut.hasRest) expect(left).toBe(cut.left);
        if (intact && dataLine !== block.at(-1)) editedData++;
        const linkGone = take(gone, link);
        if (intact) expect(linkGone).toBe(true);
        expect(gone.sort(), text).toEqual([...intact ? callout : cut.quote].sort());
        expect(headings(left)).toEqual(headings(apart.join("\n")));
        expect(left).not.toContain(id);
        const others = (note: ReturnType<typeof parseNote>) => note.entries.filter(({ highlight }) => highlight.id !== id)
          // Without the chapter: a comment of the owner's that was never closed may now reach over a heading.
          .map(({ highlight: { chapter: _, ...rest }, extra }) => ({ rest, extra }));
        expect(others(parseNote(left)), text).toEqual(others(before));
        if (intact) removed++;
        else edited++;
      }
    }
    // Each of these really was tested.
    expect(exact).toBeGreaterThan(200);
    expect(examples).toBeGreaterThan(300);
    expect(hidden).toBeGreaterThan(50);
    expect(removed).toBeGreaterThan(500);
    expect(edited).toBeGreaterThan(150); // those that can still be read
    expect(editedData).toBeGreaterThan(100);
    expect(below).toBeGreaterThan(100);
    expect(refused).toBeLessThan(2 * removed); // with an edited link or in an open block, for example
  }, 60000);
});

describe("multi-line quotes, areas and metadata", () => {
  it("writes multi-line quotes with lines count and separator before comment", () => {
    const h = make("ml12345678", 0.25, {
      quote: "First paragraph.\n- Second item\n1. Third item",
      comment: "My comment, as Markdown.",
      color: "green",
      chapter: "One",
    });
    const text = add(EMPTY, h);
    expect(text).toContain("> [!quote|green] First paragraph.\n> \\- Second item\n> 1\\. Third item\n>\n> ---\n> My comment, as Markdown.");
    expect(text).toContain('"lines":3');
    expect(read(text)).toEqual([h]);
    expect(parseNote(text).problems).toEqual([]);
    expect(withoutHeadings(remove(text, h.id))).toBe(withoutHeadings(EMPTY));
  });

  it("keeps comments starting with --- intact after a multi-line quote", () => {
    const h = make("ml00000001", 0.3, {
      quote: "Line one\nLine two",
      comment: "---\nAfter rule",
    });
    const text = add(EMPTY, h);
    expect(read(text)).toEqual([h]);
  });

  it("reads multi-line quotes without comment and without separator if hand-edited", () => {
    const noComment = make("ml00000002", 0.3, { quote: "Alpha\nBeta", comment: "" });
    const text = add(EMPTY, noComment);
    expect(text).not.toContain("> ---");
    expect(read(text)).toEqual([noComment]);

    const handEdited = text.replace("> Beta\n", "> Beta\n> Hand comment\n");
    expect(read(handEdited)).toEqual([{ ...noComment, comment: "Hand comment" }]);
  });

  it("preserves consecutive blank lines in multi-line quotes (F4)", () => {
    for (const [quote, lines] of [
      ["a\n\nb", 3],
      ["a\n\n\nb", 4],
      ["\na", 2],
      ["a\n", 2],
    ] as const) {
      const h = make(`bl${lines}0000000`, 0.3, { quote, comment: "" });
      const text = add(EMPTY, h);
      expect(text).toContain(`"lines":${lines}`);
      expect(read(text)).toEqual([h]);
      expect(parseNote(text).problems).toEqual([]);
      expect(withoutHeadings(remove(text, h.id))).toBe(withoutHeadings(EMPTY));
    }

    const withComment = make("blc0000000", 0.4, { quote: "a\n\nb", comment: "My note" });
    const text = add(EMPTY, withComment);
    expect(text).toContain("> [!quote|yellow] a\n>\n> b\n>\n> ---\n> My note");
    expect(read(text)).toEqual([withComment]);

    const updated = updateHighlight(text, SHA, withComment, { quote: "x\n\n\ny" })!;
    expect(updated).toContain('"lines":4');
    expect(read(updated)).toEqual([{ ...withComment, quote: "x\n\n\ny" }]);
  });

  it("preserves 0.0.1 single-line quotes without lines key", () => {
    const v001 = `---\nbook: "[[Books/Example.epub]]"\nbook-sha256: ${SHA}\n---\n\n## Chapter 3\n\n> [!quote|yellow] Single line.\n> Comment here.\n\n[Open in book](obsidian://vault-ebook-reader?book=${SHA}&highlight=h7k2m9x0qa)\n%% {"id":"h7k2m9x0qa","at":["a","b"],"pos":0.4,"before":"","after":"","created":"2026-12-28T20:00:00Z","sum":"0","self":"0"} %%\n`;
    expect(read(v001)).toEqual([{
      id: "h7k2m9x0qa",
      quote: "Single line.",
      comment: "Comment here.",
      color: "yellow",
      at: { start: "a", end: "b" },
      pos: 0.4,
      before: "",
      after: "",
      chapter: "Chapter 3",
      created: "2026-12-28T20:00:00Z",
    }]);
  });

  it("persists and parses area: true", () => {
    const area = make("ar12345678", 0.5, { quote: "Area on page 12", area: true, color: "blue" });
    const text = add(EMPTY, area);
    expect(text).toContain('"area":true');
    expect(read(text)).toEqual([area]);
    expect(withoutHeadings(remove(text, area.id))).toBe(withoutHeadings(EMPTY));
  });

  it("writes title and author in newNote when provided", () => {
    const withBoth = newNote({ path: "Books/x.epub", sha256: SHA, title: 'My "Book": 1', author: "Jane Doe" });
    expect(withBoth).toBe(`---\nbook: "[[Books/x.epub]]"\nbook-sha256: ${SHA}\ntitle: "My \\"Book\\": 1"\nauthor: "Jane Doe"\n---\n`);
    expect(parseBookNote("Book notes/My Book 1.md", withBoth)).toMatchObject({
      sha256: SHA, bookPath: "Books/x.epub", title: 'My "Book": 1', author: "Jane Doe", shelf: null, favorite: false,
    });
  });

  it("creates, parses and identifies detached notes", () => {
    const detached = newDetachedNote({ title: "Orphan", author: "Author", language: "en" }, { from: "readera", id: "re-42" });
    expect(bookOf(detached)).toBeNull();
    expect(sourceOf(detached)).toEqual({ from: "readera", id: "re-42" });
    const h = make("dt12345678", null, { at: null, quote: "One\nTwo", comment: "Note", source: { from: "readera", id: "c1" } });
    const withH = insertHighlight(detached, null, h);
    expect(withH).not.toContain("Open in book");
    expect(parseNote(withH).problems).toEqual([]);
    const parsed = parseBookNote("Book notes/Orphan.md", withH);
    expect(parsed).toMatchObject({
      path: "Book notes/Orphan.md",
      sha256: null,
      bookPath: null,
      title: "Orphan",
      author: "Author",
      source: { from: "readera", id: "re-42" },
      highlights: [h],
      problems: [],
    });
  });
});

describe("updateHighlight", () => {
  it("rewrites callout, link and JSON in place without moving entry or losing unknown keys and surrounding bytes", () => {
    const extra = { future: 42, nested: { ok: true } };
    const start = insertHighlight(NOTE, SHA, make("uuuuuuuuuu", 0.3, { quote: "Old quote", comment: "Old", chapter: "One" }), extra);
    const wrapped = `\ufeffOwner intro\r\n\r\n${start.replace(/\n/g, "\r\n")}Owner tail\r\n`;
    const before = parseNote(wrapped).entries.find(e => e.highlight.id === "uuuuuuuuuu")!;
    const updated = updateHighlight(wrapped, SHA, before.highlight, {
      color: "purple",
      quote: "New line 1\nNew line 2",
      comment: "Updated **comment**",
      pos: 0.99, // must NOT move the entry
      at: { start: "newS", end: "newE" },
    })!;
    expect(updated.startsWith("\ufeffOwner intro\r\n\r\n")).toBe(true);
    expect(updated.endsWith("Owner tail\r\n")).toBe(true);
    expect(updated).not.toMatch(/[^\r]\n/);
    // Order stays the same (still before B and C even though pos is 0.99)
    expect(ids(updated)).toEqual([A.id, "uuuuuuuuuu", B.id, C.id]);
    const after = parseNote(updated).entries.find(e => e.highlight.id === "uuuuuuuuuu")!;
    expect(after.extra).toEqual(extra);
    expect(after.highlight).toMatchObject({
      id: "uuuuuuuuuu",
      color: "purple",
      quote: "New line 1\nNew line 2",
      comment: "Updated **comment**",
      pos: 0.99,
      at: { start: "newS", end: "newE" },
      chapter: "One",
    });
    expect(parseNote(updated).problems).toEqual([]);
  });

  it("rewrites a hand-edited callout from first to last line and preserves area", () => {
    const area = make("ar99999999", 0.4, { quote: "Area on page 3", area: true });
    const base = add(NOTE, area).replace("Area on page 3", "Hand edited area\n> Extra line");
    const shown = read(base).find(h => h.id === area.id)!;
    const updated = updateHighlight(base, SHA, shown, { color: "red", comment: "Changed" })!;
    const result = read(updated).find(h => h.id === area.id)!;
    expect(result).toMatchObject({ id: area.id, color: "red", comment: "Changed", area: true, quote: "Hand edited area" });
    expect(updated).not.toContain("> Extra line");
  });

  it("refuses stale shown values and returns null on duplicate id", () => {
    expect(() => updateHighlight(NOTE, SHA, { ...A, color: "red" }, { color: "blue" })).toThrow("changed in the note meanwhile");
    const copy = NOTE + NOTE.slice(NOTE.indexOf("\n> "));
    expect(updateHighlight(copy, SHA, A, { color: "blue" })).toBeNull();
    // Edited link keeps id -> returns null
    const editedLink = NOTE.replace(`highlight=${A.id})`, `highlight=${A.id}) Mine`);
    expect(updateHighlight(editedLink, SHA, A, { color: "blue" })).toBeNull();
  });

  it("rejects an update whose new comment would hide entries with an unclosed fence", () => {
    expect(() => updateHighlight(NOTE, SHA, A, { comment: "```\nnever closed" })).toThrow("couldn't be changed safely");
  });

  it("preserves unknown or missing hand-edited callout colours unless colour is changed (F7)", () => {
    const orangeNote = NOTE.replace(`> [!quote|yellow] ${A.quote}`, `> [!quote|orange] ${A.quote}`);
    const orangeShown = read(orangeNote).find(h => h.id === A.id)!;
    expect(orangeShown.color).toBe("yellow");
    const orangeUpdated = updateHighlight(orangeNote, SHA, orangeShown, { comment: "Keep colour" })!;
    expect(orangeUpdated).toContain(`> [!quote|orange] ${A.quote}`);
    expect(orangeUpdated).not.toContain(`> [!quote|yellow] ${A.quote}`);

    const bareNote = NOTE.replace(`> [!quote|yellow] ${A.quote}`, `> [!quote] ${A.quote}`);
    const bareShown = read(bareNote).find(h => h.id === A.id)!;
    expect(bareShown.color).toBe("yellow");
    const bareUpdated = updateHighlight(bareNote, SHA, bareShown, { comment: "Still bare" })!;
    expect(bareUpdated).toContain(`> [!quote] ${A.quote}`);
    expect(bareUpdated).not.toContain(`> [!quote|yellow] ${A.quote}`);

    const recolored = updateHighlight(orangeUpdated, SHA, read(orangeUpdated).find(h => h.id === A.id)!, { color: "green" })!;
    expect(recolored).toContain(`> [!quote|green] ${A.quote}`);
    const explicitYellow = updateHighlight(bareUpdated, SHA, read(bareUpdated).find(h => h.id === A.id)!, { color: "yellow" })!;
    expect(explicitYellow).toContain(`> [!quote|yellow] ${A.quote}`);
  });

  it("refuses to update below a fence and never lets a quoted fence close a top-level code block (F10)", () => {
    const copied = add(EMPTY, make("f100000000", 0.5, { quote: "Example quote", comment: "Orig" })).slice(EMPTY.length);
    const fenced = `${EMPTY}\`\`\`\`markdown\n> \`\`\`\`\n${copied}\`\`\`\`\n`;
    expect(parseNote(fenced).entries).toEqual([]);
    const shown = read(add(EMPTY, make("f100000000", 0.5, { quote: "Example quote", comment: "Orig" })))[0]!;
    expect(() => updateHighlight(fenced, SHA, shown, { comment: "Clobbered" })).toThrow("damaged");
    expect(fenced).toContain("> Orig");

    const belowClosed = `${EMPTY}\`\`\`\ncode\n\`\`\`\n\n${copied}`;
    expect(() => updateHighlight(belowClosed, SHA, shown, { comment: "Clobbered" })).toThrow("code block above");
    expect(belowClosed).toContain("> Orig");

    // A code block inside the highlight's own untouched comment does not block updating it.
    const selfCode = add(EMPTY, make("f10self000", 0.5, { quote: "Self", comment: "```\ncode\n```" }));
    const selfShown = read(selfCode)[0]!;
    const selfUpdated = updateHighlight(selfCode, SHA, selfShown, { color: "green" })!;
    expect(read(selfUpdated)[0]).toMatchObject({ color: "green", comment: "```\ncode\n```" });
  });

  it("never lets a 4-space indented fence close a top-level fence with 1-3 leading spaces (F10)", () => {
    const copied = add(EMPTY, make("f10ind0000", 0.5, { quote: "Example quote", comment: "Orig" })).slice(EMPTY.length);
    for (const lead of [" ", "  ", "   "]) {
      const fenced = `${EMPTY}${lead}\`\`\`\`markdown\n    \`\`\`\`\n${copied}${lead}\`\`\`\`\n`;
      expect(parseNote(fenced).entries, `lead=${lead.length}`).toEqual([]);
      const below = make("after10000", 0.8, { quote: "After" });
      expect(ids(fenced + "\n" + add("", below)), `lead=${lead.length}`).toEqual([below.id]);
    }
  });

  it("keeps bare [!quote] quote and full comment when comment contains [!quote] (F11)", () => {
    const bareNote = NOTE.replace(`> [!quote|yellow] ${A.quote}`, "> [!quote] Text");
    const shown = read(bareNote).find(h => h.id === A.id)!;
    const comment = "My thoughts\n[!quote] Another passage\nEnd";
    const updated = updateHighlight(bareNote, SHA, shown, { comment })!;
    expect(updated).toContain("> [!quote] Text\n> My thoughts\n> [!quote] Another passage\n> End");
    const reread = read(updated).find(h => h.id === A.id)!;
    expect(reread.quote).toBe("Text");
    expect(reread.comment).toBe(comment);
    expect(parseNote(updated).problems).toEqual([]);
  });

  it("computes checksum from preserved spacing before the link for [!quote] comments (F32)", () => {
    const base = add(EMPTY, make("f320000000", 0.4, { quote: "Original", comment: "" }));
    const comment = "note\n[!quote] Other\nafter";
    for (const gap of ["\n", "\n\n", "\n\n\n", "\n  \n"]) {
      const note = base.replace(/\n\n\[Open in book\]/, `${gap}[Open in book]`);
      const shown = read(note)[0]!;
      const updated = updateHighlight(note, SHA, shown, { comment })!;
      expect(parseNote(updated).problems).toEqual([]);
      expect(read(updated)[0]).toMatchObject({ quote: "Original", comment });
      expect(updated).toContain(`> after${gap}[Open in book]`);
    }

    // Changing the colour of the highlight attached by the F31 reproduction.
    const source = { from: "readera", id: "book-32" };
    const detached = newDetachedNote({ title: "Orphan", author: "", language: "" }, source);
    const h = make("f32att0000", null, { at: null, quote: "Original", comment });
    const twoBlankDetached = insertHighlight(detached, null, h).replace(/\n%% \{/, "\n\n\n%% {");
    const attached = attachNote(twoBlankDetached, BOOK, [], source);
    const attachedShown = read(attached)[0]!;
    const recolored = updateHighlight(attached, SHA, attachedShown, { color: "green" })!;
    expect(parseNote(recolored).problems).toEqual([]);
    expect(read(recolored)[0]).toMatchObject({ quote: "Original", comment, color: "green" });
    expect(recolored).toContain("> after\n\n\n[Open in book]");
  });
});

describe("fillIn and replaceProgress", () => {
  const progress = { pos: 0.5, time: "2024-05-03T10:20:30Z" }, kept = { shelf: "have-read", favorite: true, progress } as const;
  const note = (...lines: string[]) => ["---", `readera-id: "x"`, ...lines, "---", "", "Mine.", ""].join("\n");
  const line = `readera-progress: "50 %, 2024-05-03T10:20:30Z"`;

  it("changes nothing that the owner has set", () => {
    for (const status of ["status: to-read", "status: reading # slowly", "status: [a, b]", "status:\n  - a", '"status": reading']) {
      for (const favorite of ["favorite: true", "favorite: false", "favorite: perhaps"]) {
        expect(fillIn(note(status, favorite), kept)).toBe(note(status, favorite, line));
      }
    }
    for (const own of ["readera-progress: about half", "readera-progress:", "readera-progress: 50 %, yesterday", "readera-progress:\n  - 1", "readera-progress: 500 %"]) {
      expect(fillIn(note(own), { progress })).toBe(note(own));
      expect(replaceProgress(note(own), progress, null)).toBeNull();
    }
    expect(() => fillIn("Mine.\n", { progress })).toThrow("damaged");
  });

  it("counts quotes with nothing in them as set, but not a property without a value", () => {
    const brought = note("status: have-read", "favorite: true");
    for (const empty of [`""`, "''", `"" # not yet`, `" "`, "~", "null"]) {
      const own = note(`status: ${empty}`, `favorite: ${empty}`);
      expect(fillIn(own, kept)).toBe(note(`status: ${empty}`, `favorite: ${empty}`, line));
      expect(fillIn(note(), kept, [parseBookNote("a.md", own)])).toBe(note(line));
      expect(yieldShelf(brought, [parseBookNote("a.md", own)])).toBe(note());
    }
    for (const bare of ["", " ", " # not yet"]) {
      const own = note(`status:${bare}`, `favorite:${bare}`), comment = bare.trim() && bare;
      expect(fillIn(own, kept)).toBe(note(`status: have-read${comment}`, `favorite: true${comment}`, line));
      expect(yieldShelf(brought, [parseBookNote("a.md", own)])).toBe(brought);
    }
  });

  it("replaces only older progress, and takes out only what was saved, with the note's own line endings", () => {
    const old = `readera-progress: 20 %, 2023-01-01T00:00:00Z # from my phone`;
    for (const end of ["\n", "\r\n"]) {
      const on = (text: string) => text.replaceAll("\n", end);
      const newer = on(note(`${line} # from my phone`, "custom: 1"));
      expect(fillIn(on(note(old, "custom: 1")), { progress })).toBe(newer);
      expect(fillIn(newer, { progress: { pos: 0.2, time: "2023-01-01T00:00:00Z" } })).toBe(newer);
      expect(fillIn(newer, { progress: { pos: 0.2, time: null } })).toBe(newer);
      expect(replaceProgress(newer, { ...progress, pos: 0.4 }, null)).toBeNull();
      expect(replaceProgress(newer, progress, { pos: 0.7, time: null })).toBe(newer.replace(line, `readera-progress: "70 %"`));
      expect(replaceProgress(newer, progress, null)).toBe(on(note("# from my phone", "custom: 1")));
      expect(fillIn(on(note("readera-progress: 7 %")), { progress })).toBe(on(note(line)));
    }
  });

  it("reads back what it writes, rounded to what is readable", () => {
    for (const [pos, read] of [[0, 0], [1, 1], [0.07, 0.07], [1 / 3, 0.3333], [0.29, 0.29]] as const) {
      for (const time of [progress.time, null]) {
        const written = fillIn(note(), { progress: { pos, time } });
        const found = parseBookNote("a.md", written).progress!;
        expect(found.pos).toBeCloseTo(read, 10);
        expect(found.time).toBe(time);
        expect(replaceProgress(written, found, null)).toBe(note());
      }
    }
  });
});

describe("setShelfProperties and attachNote", () => {
  it("updates only status and favorite, preserving other frontmatter byte-for-byte", () => {
    const text = `\ufeff---\r\nbook: "[[Books/Example.epub]]"\r\nbook-sha256: ${SHA}\r\ntitle: "Example"\r\ntags:\r\n  - fiction\r\ncustom: 'keep: me'\r\n---\r\n\r\nOwner\r\n`;
    const s1 = setShelfProperties(text, { shelf: "to-read", favorite: true });
    expect(s1).toContain("status: to-read\r\nfavorite: true\r\n---\r\n\r\nOwner\r\n");
    expect(s1).toContain("tags:\r\n  - fiction\r\ncustom: 'keep: me'\r\n");
    expect(s1.startsWith("\ufeff")).toBe(true);

    const s2 = setShelfProperties(s1, { shelf: "have-read", favorite: false });
    expect(s2).toContain("status: have-read\r\n");
    expect(s2).not.toContain("favorite:");

    const s3 = setShelfProperties(s2, { shelf: null });
    expect(s3).not.toContain("status:");

    // Unknown owner status is left alone unless shelf is explicitly chosen.
    const unknown = text.replace("custom:", "status: reading-later\r\ncustom:");
    expect(setShelfProperties(unknown, { favorite: true })).toContain("status: reading-later\r\n");
    expect(setShelfProperties(unknown, { shelf: null })).toContain("status: reading-later\r\n");
    expect(setShelfProperties(unknown, { shelf: "have-read" })).toContain("status: have-read\r\n");
  });

  it("updates simple single-line status and favorite and refuses custom/multiline YAML untouched (F15, F9)", () => {
    const inlineComment = `---\nbook-sha256: ${SHA}\nstatus: to-read # owner reminder\nfavorite: true # star\n---\n`;
    expect(parseBookNote("Book notes/Book.md", inlineComment)).toMatchObject({ shelf: "to-read", favorite: true });
    expect(setShelfProperties(inlineComment, { shelf: "have-read" }))
      .toBe(`---\nbook-sha256: ${SHA}\nstatus: have-read # owner reminder\nfavorite: true # star\n---\n`);
    expect(setShelfProperties(inlineComment, { shelf: null, favorite: false }))
      .toBe(`---\nbook-sha256: ${SHA}\n# owner reminder\n# star\n---\n`);

    const original = inlineComment.replace("status:", "custom: [one, two]\nstatus:") + "\nMy text\n";
    const reading = setShelfProperties(original, { shelf: "reading-now" });
    expect(reading).toBe(original.replace("to-read", "reading-now"));
    expect(parseBookNote("Book.md", reading)).toMatchObject({ shelf: "reading-now", favorite: true });
    expect(fillIn(reading, { shelf: "have-read" })).toBe(reading);
    expect(setShelfProperties(reading, { shelf: null })).toBe(original.replace("status: to-read ", ""));
    const custom = original.replace("to-read", "reading");
    expect(parseBookNote("Book.md", custom).shelf).toBeNull();
    expect(fillIn(custom, { shelf: "reading-now" })).toBe(custom);

    const scalarWithIndentedComment = `---\nbook-sha256: ${SHA}\nstatus: to-read\n  # keep owner text\ncustom: ok\n---\n`;
    expect(setShelfProperties(scalarWithIndentedComment, { shelf: "have-read" }))
      .toBe(`---\nbook-sha256: ${SHA}\nstatus: have-read\n  # keep owner text\ncustom: ok\n---\n`);
    expect(setShelfProperties(scalarWithIndentedComment, { shelf: null }))
      .toBe(`---\nbook-sha256: ${SHA}\n  # keep owner text\ncustom: ok\n---\n`);
    expect(parseBookNote("Book notes/Book.md", scalarWithIndentedComment).shelf).toBe("to-read");
    expect(parseBookNote("Book notes/Book.md", `---\nbook-sha256: ${SHA}\nstatus: to-read\n  continued\n---\n`).shelf).toBeNull();

    const clearInlineReminders = `---\nbook-sha256: ${SHA}\nstatus: to-read # reminder\nfavorite: true # star\n---\n`;
    expect(setShelfProperties(clearInlineReminders, { shelf: null, favorite: false }))
      .toBe(`---\nbook-sha256: ${SHA}\n# reminder\n# star\n---\n`);

    const customFav = `---\nfavorite: keep me\ncustom: ok\n---\n`;
    expect(setShelfProperties(customFav, { favorite: false })).toBe(customFav);

    // Complex / multiline YAML cases: refuse with clear error (for both setting and clearing) and leave the entire note untouched.
    const complexStatusCases = [
      `---\nstatus: [Rock 'n Roll]\ntitle: Keep me\nauthor: Owner\n---\n`,
      `---\nstatus: ["first\n  [second"]\ntitle: Keep me\nauthor: Owner\n---\n`,
      `---\nstatus: |\n    planning\n  # keep owner text\ntitle: Keep me\n---\n`,
      `---\nstatus:\n  - planning\ntitle: Keep me\n---\n`,
      `---\nstatus:\n- planning\nnext: 1\n---\n`,
      `---\nstatus: # comment\n  - planning\ncustom: ok\n---\n`,
      `---\nstatus: "unclosed\ntitle: Keep me\n---\n`,
      `---\nstatus: to-read\n  continued\ntitle: Keep me\n---\n`,
    ];
    for (const note of complexStatusCases) {
      expect(() => setShelfProperties(note, { shelf: "have-read" }), note).toThrow("custom YAML formatting; edit it in the note");
      expect(() => setShelfProperties(note, { shelf: null }), note).toThrow("custom YAML formatting; edit it in the note");
      expect(() => setShelfProperties(note, { shelf: null, favorite: true }), note).toThrow("custom YAML formatting; edit it in the note");
    }

    const complexFavCases = [
      `---\nfavorite:\n  - yes\ncustom: ok\n---\n`,
      `---\nfavorite: [true]\ncustom: ok\n---\n`,
    ];
    for (const note of complexFavCases) {
      expect(() => setShelfProperties(note, { favorite: true }), note).toThrow("custom YAML formatting; edit it in the note");
      expect(() => setShelfProperties(note, { favorite: false }), note).toThrow("custom YAML formatting; edit it in the note");
      expect(() => setShelfProperties(note, { shelf: "have-read", favorite: false }), note).toThrow("custom YAML formatting; edit it in the note");
    }
  });

  it("matches frontmatter keys exact-case and unquoted without creating duplicate keys (F24)", () => {
    const mixedCase = `---\nbook-sha256: ${SHA}\nstatus: to-read\nStatus: customized\nfavorite: true\nFavorite: keep\n---\n`;
    expect(parseBookNote("Book notes/Book.md", mixedCase)).toMatchObject({ shelf: "to-read", favorite: true });
    expect(setShelfProperties(mixedCase, { shelf: "have-read", favorite: false }))
      .toBe(`---\nbook-sha256: ${SHA}\nstatus: have-read\nStatus: customized\nFavorite: keep\n---\n`);

    const quotedSpaced = `---\nbook-sha256: ${SHA}\n'status ': preserve\n'favorite ': keep\n---\n`;
    expect(parseBookNote("Book notes/Book.md", quotedSpaced)).toMatchObject({ shelf: null, favorite: false });
    expect(setShelfProperties(quotedSpaced, { shelf: "to-read", favorite: true }))
      .toBe(`---\nbook-sha256: ${SHA}\n'status ': preserve\n'favorite ': keep\nstatus: to-read\nfavorite: true\n---\n`);

    const quotedExact = `---\nbook-sha256: ${SHA}\n"status": to-read\n---\n`;
    expect(() => setShelfProperties(quotedExact, { shelf: "have-read" })).toThrow("custom YAML formatting; edit it in the note");

    const source = { from: "readera", id: "book-24" };
    const detachedBookKeys = `---\ntitle: "Orphan"\nreadera-id: "book-24"\nBook: custom\n'book ': preserve\n---\n`;
    const attached = attachNote(detachedBookKeys, BOOK, [], source);
    expect(attached).toContain("Book: custom\n");
    expect(attached).toContain("'book ': preserve\n");
    expect(attached).toContain(`book: "[[${BOOK.path}]]"\n`);
    expect(attached).toContain(`book-sha256: ${SHA}\n`);

    // Quoted, wrong-case, block-scalar, or non-scalar readera-id must not identify a detached note (F24).
    const nonSources = [
      `---\n"readera-id": "zz"\n---\n`,
      `---\n'readera-id': 'zz'\n---\n`,
      `---\nnotes: |\n  readera-id: zz\n---\n`,
      `---\nReadera-Id: "zz"\n---\n`,
      `---\nreadera-id:\n  - zz\n---\n`,
      `---\nreadera-id: [zz]\n---\n`,
    ];
    for (const note of nonSources) {
      expect(sourceOf(note), note).toBeNull();
      expect(parseBookNote("Book notes/Other.md", note).source, note).toBeUndefined();
      expect(() => attachNote(note, BOOK, [], { from: "readera", id: "zz" }), note).toThrow("isn't an imported book note");
    }
  });

  it("supports uniformly indented frontmatter and refuses mixed indentation (F25)", () => {
    const indented = `---\n  book-sha256: ${SHA}\n  status: to-read\n---\n`;
    expect(parseBookNote("Book notes/Book.md", indented)).toMatchObject({ sha256: SHA, shelf: "to-read", favorite: false });
    expect(setShelfProperties(indented, { shelf: "have-read", favorite: true }))
      .toBe(`---\n  book-sha256: ${SHA}\n  status: have-read\n  favorite: true\n---\n`);

    const source = { from: "readera", id: "book-25" };
    const indentedDetached = `---\n  title: "Orphan"\n  readera-id: "book-25"\n---\n`;
    const attached = attachNote(indentedDetached, BOOK, [], source);
    expect(attached).toBe(`---\n  title: "Orphan"\n  readera-id: "book-25"\n  book: "[[${BOOK.path}]]"\n  book-sha256: ${SHA}\n---\n`);

    const mixedIndent = `---\n  book-sha256: ${SHA}\nstatus: to-read\n---\n`;
    expect(() => setShelfProperties(mixedIndent, { shelf: "have-read" })).toThrow("custom YAML formatting; edit it in the note");
    const mixedDetached = `---\n  readera-id: "book-25"\ntitle: "Orphan"\n---\n`;
    expect(() => attachNote(mixedDetached, BOOK, [], source)).toThrow("custom YAML formatting");

    // More-indented properties after a scalar must also be refused (F25).
    const moreIndentedStatus = `---\nbook-sha256: ${SHA}\n  status: to-read\n---\n`;
    expect(() => setShelfProperties(moreIndentedStatus, { shelf: "have-read" })).toThrow("custom YAML formatting; edit it in the note");
    expect(() => setShelfProperties(moreIndentedStatus, { shelf: null })).toThrow("custom YAML formatting; edit it in the note");

    const moreIndentedFav = `---\nbook-sha256: ${SHA}\n  favorite: true\n---\n`;
    expect(() => setShelfProperties(moreIndentedFav, { favorite: false })).toThrow("custom YAML formatting; edit it in the note");
    expect(() => setShelfProperties(moreIndentedFav, { favorite: true })).toThrow("custom YAML formatting; edit it in the note");

    const nestedAfterIndentedScalar = `---\n  book-sha256: ${SHA}\n    status: to-read\n---\n`;
    expect(() => setShelfProperties(nestedAfterIndentedScalar, { shelf: "have-read" })).toThrow("custom YAML formatting; edit it in the note");

    const moreIndentedDetached = `---\nreadera-id: "book-25"\n  title: "Orphan"\n---\n`;
    expect(() => attachNote(moreIndentedDetached, BOOK, [], source)).toThrow("custom YAML formatting");

    // Valid nested mapping, list, and block-scalar frontmatter still updates cleanly.
    const validNested = `---\nmeta:\n  nested: 1\ntags:\n  - fiction\nnotes: |\n  body\nbook-sha256: ${SHA}\nstatus: to-read\n---\n`;
    expect(setShelfProperties(validNested, { shelf: "have-read" }))
      .toBe(`---\nmeta:\n  nested: 1\ntags:\n  - fiction\nnotes: |\n  body\nbook-sha256: ${SHA}\nstatus: have-read\n---\n`);
  });

  it("refuses to change shelves when frontmatter is below a code block (F17)", () => {
    const fencedFrontmatter = [
      "<!--",
      "```",
      "-->",
      "",
      "```",
      "---",
      `book-sha256: ${SHA}`,
      "status: to-read",
      "---",
      "```",
      "",
    ].join("\n");
    expect(() => setShelfProperties(fencedFrontmatter, { shelf: "have-read" })).toThrow("code block above");

    // Normal note with frontmatter at line 0 and a code block in the body still updates cleanly.
    const normal = `---\nbook-sha256: ${SHA}\nstatus: to-read\n---\n\n\`\`\`\ncode\n\`\`\`\n`;
    const updated = setShelfProperties(normal, { shelf: "have-read" });
    expect(updated).toContain("status: have-read\n");
    expect(updated).toContain("```\ncode\n```");
  });

  it("leaves multiline book properties intact and preserves inline comments on empty book properties during attachNote (F18)", () => {
    const source = { from: "readera", id: "book-18" };
    const multilineBook = `---\ntitle: "Orphan"\nreadera-id: "book-18"\nbook:\n  - owner\n---\n`;
    const attachedMulti = attachNote(multilineBook, BOOK, [], source);
    expect(bookOf(attachedMulti)).toBe(SHA);
    expect(attachedMulti).toContain("book:\n  - owner\n");
    expect(attachedMulti).not.toContain(`book: "[[${BOOK.path}]]"`);

    const emptyBookWithComment = `---\ntitle: "Orphan"\nreadera-id: "book-18"\nbook: # reminder\n---\n`;
    const attachedComment = attachNote(emptyBookWithComment, BOOK, [], source);
    expect(bookOf(attachedComment)).toBe(SHA);
    expect(attachedComment).toContain(`book: "[[${BOOK.path}]]" # reminder\n`);
  });

  it("preserves existing links pointing to other books during attachNote (F20)", () => {
    const otherHash = "b".repeat(64);
    const targetHash = "a".repeat(64);
    const source = { from: "readera", id: "book-20" };
    const detached = newDetachedNote({ title: "Orphan", author: "", language: "" }, source);
    const otherEntry = insertHighlight("", otherHash, make("otherbook1", 0.4, { quote: "From B" }));
    const ownEntry = insertHighlight(detached, null, make("ownentry01", null, { at: null, quote: "From A" }));
    const combined = `${ownEntry}\n${otherEntry}`;

    const attached = attachNote(combined, { ...BOOK, sha256: targetHash }, [], source);
    expect(bookOf(attached)).toBe(targetHash);
    expect(attached).toContain(otherEntry);
    expect(attached).toContain(`book=${otherHash}&highlight=otherbook1`);
    expect(attached).not.toContain(`book=${targetHash}&highlight=otherbook1`);
    expect(attached).toContain(`book=${targetHash}&highlight=ownentry01`);
  });

  it("ignores owner JSON comments that do not match the highlight schema on detached notes, even after a matching link (F21)", () => {
    const source = { from: "readera", id: "book-21" };
    const detached = newDetachedNote({ title: "Orphan", author: "", language: "" }, source);
    const ownerBlock = `> [!quote] Own quote\n%% {"id":"ref123","created":42,"source":"owner"} %%\n`;
    const note = `${detached}\n${ownerBlock}`;
    expect(parseNote(note)).toEqual({ entries: [], problems: [] });

    const attached = attachNote(note, BOOK, [], source);
    expect(bookOf(attached)).toBe(SHA);
    expect(attached).toContain(ownerBlock);
    expect(attached).not.toContain("Open in book");

    // Even when an earlier linked highlight shares the same id (target book or another book), owner JSON stays untouched.
    for (const linkHash of [SHA, "b".repeat(64)]) {
      const linked = insertHighlight("", linkHash, make("ref123", 0.3, { quote: "Linked quote" }));
      const withEarlierLink = `${detached}\n${linked}\n${ownerBlock}`;
      expect(parseNote(withEarlierLink).entries.map(e => e.highlight.quote)).toEqual(["Linked quote"]);
      const attachedWithLink = attachNote(withEarlierLink, BOOK, [], source);
      expect(attachedWithLink).toContain(ownerBlock);
      expect(attachedWithLink).toContain(`"created":42,"source":"owner"`);
    }
  });

  it("preserves unknown nested keys inside source across updateHighlight and attachNote (F23)", () => {
    const source = { from: "readera", id: "book-23" };
    const base = make("f23source1", 0.4, {
      quote: "Source quote",
      comment: "Keep",
      source: { from: "readera", id: "c1" },
    });
    const inserted = insertHighlight(EMPTY, SHA, base).replace(
      '"source":{"from":"readera","id":"c1"}',
      '"source":{"from":"readera","id":"c1","custom":"KEEP","nested":{"a":1}}',
    );
    const shown = read(inserted).find(h => h.id === base.id)!;
    const updated = updateHighlight(inserted, SHA, shown, { color: "green" })!;
    expect(updated).toContain('"custom":"KEEP"');
    expect(updated).toContain('"nested":{"a":1}');
    expect(read(updated)[0]).toMatchObject({ id: base.id, color: "green", source: { from: "readera", id: "c1" } });

    const detached = insertHighlight(
      newDetachedNote({ title: "Orphan", author: "", language: "" }, source),
      null,
      { ...base, at: null, pos: null },
    ).replace(
      '"source":{"from":"readera","id":"c1"}',
      '"source":{"from":"readera","id":"c1","custom":"KEEP","nested":{"a":1}}',
    );
    const attached = attachNote(detached, BOOK, [{ id: base.id, state: "moved", at: { start: "s", end: "e" }, pos: 0.5 }], source);
    expect(attached).toContain('"custom":"KEEP"');
    expect(attached).toContain('"nested":{"a":1}');
    expect(read(attached)[0]).toMatchObject({ id: base.id, at: { start: "s", end: "e" }, pos: 0.5, source: { from: "readera", id: "c1" } });
  });

  it("protects fenced examples and entries below code blocks during attachNote (F14)", () => {
    const source = { from: "readera", id: "book-14" };
    const detached = newDetachedNote({ title: "Orphan", author: "", language: "" }, source);
    const copied = insertHighlight(detached, null, make("f140000000", null, { at: null, quote: "Example", comment: "Orig" })).slice(detached.length);
    const fencedBlock = ` \`\`\`\`markdown\n    \`\`\`\`\n${copied} \`\`\`\`\n`;
    const withFencedExample = `${detached}\n${fencedBlock}`;
    const attached = attachNote(withFencedExample, BOOK, [], source);
    expect(bookOf(attached)).toBe(SHA);
    expect(attached).toContain(fencedBlock);
    expect(attached).not.toContain("Open in book");

    // Closed code block above a detached highlight -> refuses.
    const belowClosed = `${detached}\n\`\`\`\ncode\n\`\`\`\n\n${copied}`;
    expect(() => attachNote(belowClosed, BOOK, [], source)).toThrow("code block above");

    // Ambiguous fence construct (fence inside HTML comment closed by a real opening fence) -> refuses.
    const commentFence = `${detached}\n<!--\n\`\`\`\n-->\n\n\`\`\`\n${copied}`;
    expect(() => attachNote(commentFence, BOOK, [], source)).toThrow("code block above");

    // A code block inside a single untouched highlight's own comment still attaches cleanly.
    const selfCode = insertHighlight(detached, null, make("f14self000", null, { at: null, quote: "Self", comment: "```\ncode\n```" }));
    const attachedSelf = attachNote(selfCode, BOOK, [], source);
    expect(bookOf(attachedSelf)).toBe(SHA);
    expect(read(attachedSelf)[0]).toMatchObject({ id: "f14self000", comment: "```\ncode\n```" });
  });

  it("attaches a detached note preserving comments, owner text and applying placements", () => {
    const detached = newDetachedNote({ title: "Orphan", author: "Writer", language: "" }, { from: "readera", id: "book-7" });
    const h1 = make("h111111111", null, { at: null, quote: "Exact quote\nLine 2", comment: "Keep me" });
    const h2 = make("h222222222", null, { at: null, quote: "Moved quote", comment: "Also keep" });
    const h3 = make("h333333333", null, { at: null, quote: "Still lost", comment: "Still here" });
    const note = [h1, h2, h3].reduce((acc, h) => insertHighlight(acc, null, h), detached) + "\nOwner footer.\n";

    const attached = attachNote(note, BOOK, [
      { id: h1.id, state: "exact" },
      { id: h2.id, state: "moved", at: { start: "ms", end: "me" }, pos: 0.6 },
      { id: h3.id, state: "unplaced" },
    ]);
    expect(bookOf(attached)).toBe(SHA);
    expect(sourceOf(attached)).toEqual({ from: "readera", id: "book-7" });
    expect(attached).toContain('title: "Orphan"');
    expect(attached).toContain('author: "Writer"');
    expect(attached).toContain('book: "[[Books/Example.epub]]"');
    expect(attached).toContain("Owner footer.\n");
    expect(parseNote(attached).problems).toEqual([]);
    const parsed = parseBookNote("Book notes/Orphan.md", attached);
    expect(parsed.highlights.map(h => ({ id: h.id, at: h.at, pos: h.pos, comment: h.comment, quote: h.quote }))).toEqual([
      { id: h1.id, at: null, pos: null, comment: "Keep me", quote: "Exact quote\nLine 2" },
      { id: h2.id, at: { start: "ms", end: "me" }, pos: 0.6, comment: "Also keep", quote: "Moved quote" },
      { id: h3.id, at: null, pos: null, comment: "Still here", quote: "Still lost" },
    ]);
    expect(() => attachNote(attached, { ...BOOK, sha256: "0".repeat(64) }, [])).toThrow("another book already");
  });

  it("refuses to attach an unrelated note or a detached note with a different readera-id (F2)", () => {
    const unrelated = '---\ntitle: "Personal note"\n---\n\nKeep this text.\n';
    expect(() => attachNote(unrelated, BOOK, [], { from: "readera", id: "book-7" })).toThrow("isn't an imported book note");

    const otherDetached = newDetachedNote({ title: "Other", author: "", language: "" }, { from: "readera", id: "other-99" });
    expect(() => attachNote(otherDetached, BOOK, [], { from: "readera", id: "book-7" })).toThrow("another imported book");
  });

  it("verifies highlight quote before applying moved placements on attach (F13)", () => {
    const source = { from: "readera", id: "book-13" };
    const detached = newDetachedNote({ title: "Orphan", author: "", language: "" }, source);
    const original = make("f130000000", null, { at: null, quote: "Text" });
    const edited = { ...original, quote: "New quote" };
    const editedNote = insertHighlight(detached, null, edited);
    const attachedEdited = attachNote(
      editedNote,
      BOOK,
      [{ id: original.id, state: "moved", at: { start: "s1", end: "e1" }, pos: 0.42 }],
      source,
      [original],
    );
    expect(read(attachedEdited)[0]).toMatchObject({ id: original.id, quote: "New quote", at: null, pos: null });

    // Duplicate IDs with differing quotes: only the matching quote receives the moved placement.
    const dupOther = make("f130000000", null, { at: null, quote: "Other quote" });
    const dupNote = insertHighlight(insertHighlight(detached, null, original), null, dupOther);
    const attachedDup = attachNote(
      dupNote,
      BOOK,
      [{ id: original.id, state: "moved", at: { start: "s2", end: "e2" }, pos: 0.77 }],
      source,
      [original],
    );
    const dupRead = read(attachedDup);
    expect(dupRead.find(h => h.quote === "Text")).toMatchObject({ at: { start: "s2", end: "e2" }, pos: 0.77 });
    expect(dupRead.find(h => h.quote === "Other quote")).toMatchObject({ at: null, pos: null });

    // Without placedHighlights, ambiguous duplicate IDs with differing quotes are skipped.
    const attachedAmbiguous = attachNote(
      dupNote,
      BOOK,
      [{ id: original.id, state: "moved", at: { start: "s3", end: "e3" }, pos: 0.88 }],
      source,
    );
    for (const h of read(attachedAmbiguous)) expect(h).toMatchObject({ at: null, pos: null });
  });

  it("preserves blank-line checksums for [!quote] comments and validates entries on attach (F31)", () => {
    const source = { from: "readera", id: "book-31" };
    const detached = newDetachedNote({ title: "Orphan", author: "", language: "" }, source);
    const comment = "note\n[!quote] Other\nafter";
    const h = make("f310000000", null, { at: null, quote: "Original", comment });
    const base = insertHighlight(detached, null, h);

    // 1. Exact F31 reproduction: two blank lines, three blank lines, and a whitespace-only blank line before JSON.
    for (const gap of ["\n\n\n", "\n\n\n\n", "\n\n  \n"]) {
      const note = base.replace(/\n%% \{/, `${gap}%% {`);
      const before = parseNote(note);
      expect(before.problems).toEqual([]);
      expect(before.entries[0]!.highlight).toMatchObject({ quote: "Original", comment });

      const attached = attachNote(note, BOOK, [], source);
      const after = parseNote(attached);
      expect(after.problems).toEqual([]);
      expect(after.entries[0]!.highlight).toMatchObject({ quote: "Original", comment });
      expect(attached).toContain(`> after${gap}[Open in book]`);
    }

    // 2. Zero blank lines before JSON with LF, CRLF, and CR line endings.
    for (const eol of ["\n", "\r\n", "\r"]) {
      const packed = base.replace(/\n/g, eol);
      const before = parseNote(packed);
      expect(before.problems).toEqual([]);
      expect(before.entries[0]!.highlight).toMatchObject({ quote: "Original", comment });

      const attached = attachNote(packed, BOOK, [], source);
      const after = parseNote(attached);
      expect(after.problems).toEqual([]);
      expect(after.entries[0]!.highlight).toMatchObject({ quote: "Original", comment });
    }

    // 3. Already-linked entry (same book SHA) with two blank lines and with owner text on the link line.
    const twoBlankDetached = base.replace(/\n%% \{/, "\n\n\n%% {");
    const twoBlankLinked = attachNote(twoBlankDetached, BOOK, [], source);
    expect(read(twoBlankLinked)[0]).toMatchObject({ quote: "Original", comment });
    const afterTwoBlank = attachNote(twoBlankLinked, BOOK, [], source);
    expect(parseNote(afterTwoBlank).problems).toEqual([]);
    expect(read(afterTwoBlank)[0]).toMatchObject({ quote: "Original", comment });

    const plainLinked = insertHighlight(detached, SHA, { ...h, id: "f31plain00", comment: "Plain comment", pos: 0.25, at: { start: "s", end: "e" } });
    const ownerLinkLine = plainLinked.replace(/\[Open in book\]/, "See [Open in book]");
    expect(read(ownerLinkLine)[0]).toMatchObject({ quote: "Original", comment: "Plain comment" });
    const afterOwnerLink = attachNote(ownerLinkLine, BOOK, [], source);
    expect(parseNote(afterOwnerLink).problems).toEqual([]);
    expect(read(afterOwnerLink)[0]).toMatchObject({ quote: "Original", comment: "Plain comment" });
    expect(afterOwnerLink).toContain("See [Open in book]");

    // 4. Final validation rejects a moved placement that cannot round-trip cleanly.
    expect(() =>
      attachNote(
        base,
        BOOK,
        [{ id: h.id, state: "moved", at: { start: "", end: "e1" }, pos: 0.5 }],
        source,
      ),
    ).toThrow("the note couldn't be connected safely");
  });
});

describe("insertHighlights (F8)", () => {
  it("keeps ascending pos order even when empty chapter headings are reversed (F12)", () => {
    const note = `${EMPTY}\n## B\n\n## A\n`;
    const hA = make("f12a000000", 0.3, { chapter: "A" });
    const hB = make("f12b000000", 0.6, { chapter: "B" });
    for (const batch of [[hA, hB], [hB, hA]]) {
      const result = insertHighlights(note, SHA, batch);
      expect(parseNote(result).problems).toEqual([]);
      expect(read(result).map(h => h.pos)).toEqual([0.3, 0.6]);
      expect(read(result).map(h => h.chapter)).toEqual(["A", "B"]);
    }
  });
  it("inserts mixed chapters, no-chapter and unplaced highlights in order in one pass", () => {
    const batch = [
      make("u100000000", null, { at: null, chapter: "Two" }),
      make("c2b0000000", 0.8, { chapter: "Two" }),
      make("n100000000", 0.5, { chapter: null }),
      make("c1a0000000", 0.1, { chapter: "One" }),
      make("c2a0000000", 0.6, { chapter: "Two" }),
      make("c1b0000000", 0.3, { chapter: "One" }),
      make("pnull00000", null, { chapter: "Two" }),
    ];
    const batched = insertHighlights(NOTE, SHA, batch);
    expect(parseNote(batched).problems).toEqual([]);
    const parsedIds = ids(batched);
    expect(parsedIds).toHaveLength(3 + batch.length);
    expect(parsedIds.indexOf("c1a0000000")).toBeLessThan(parsedIds.indexOf("c1b0000000"));
    expect(parsedIds.indexOf("c2a0000000")).toBeLessThan(parsedIds.indexOf("c2b0000000"));
    expect(parsedIds.at(-1)).toBe("u100000000");

    // Existing entries preserved and chapter headings intact.
    for (const old of [A, B, C]) {
      expect(read(batched).find(h => h.id === old.id)).toEqual(old);
    }
    expect(batched).toContain("## Not placed in the book");
    expect(batched).toContain("## No chapter");
  });

  it("refuses a batch if any highlight comment opens an unclosed fence", () => {
    const bad = make("bad0000000", 0.4, { comment: "```\nnever closed" });
    expect(() => insertHighlights(NOTE, SHA, [make("ok00000000", 0.2), bad])).toThrow("nothing can be added to safely");
  });

  it("inserts 300 highlights quickly in one pass", () => {
    const batch = Array.from({ length: 300 }, (_, i) =>
      make(`b${String(i).padStart(9, "0")}`, i / 300, { chapter: `Chapter ${Math.floor(i / 30) + 1}` }));
    const start = performance.now();
    const result = insertHighlights(EMPTY, SHA, batch);
    const elapsed = performance.now() - start;
    expect(elapsed).toBeLessThan(500);
    const parsed = parseNote(result);
    expect(parsed.problems).toEqual([]);
    expect(parsed.entries).toHaveLength(300);
  });
});

describe("randomized multi-line, area and update preservation", () => {
  it("preserves surrounding bytes and other entries across random updates", () => {
    let seed = 99;
    const random = () => ((seed = (seed * 48271) % 2147483647) / 2147483647);
    const pick = <T>(list: readonly T[]) => list[Math.floor(random() * list.length)]!;
    const colors: Highlight["color"][] = ["yellow", "green", "blue", "red", "purple"];

    let text = EMPTY + "\nOwner top.\n";
    const list: Highlight[] = [];
    for (let i = 0; i < 6; i++) {
      const h = make(`up${i}0000000`, i * 0.15 + 0.05, {
        quote: random() < 0.5 ? `Single ${i}` : `Line A${i}\nLine B${i}`,
        comment: random() < 0.5 ? "" : `Comment ${i}`,
        color: pick(colors),
        chapter: pick(["One", "Two", null]),
        ...random() < 0.25 ? { area: true as const } : {},
      });
      list.push(h);
      text = insertHighlight(text, SHA, h, { keep: i });
    }
    text += "\nOwner bottom.\n";

    for (let round = 0; round < 60; round++) {
      const parsed = parseNote(text);
      expect(parsed.problems).toEqual([]);
      const target = pick(parsed.entries)!;
      const beforeIds = parsed.entries.map(e => e.highlight.id);
      const next = updateHighlight(text, SHA, target.highlight, {
        color: pick(colors),
        comment: pick(["", "New note", "Line 1\nLine 2", "---\nafter"]),
        quote: pick([`Updated ${round}`, `Multi ${round}a\nMulti ${round}b\nMulti ${round}c`]),
        pos: random(),
      })!;
      expect(next.startsWith(EMPTY + "\nOwner top.\n")).toBe(true);
      expect(next.endsWith("\nOwner bottom.\n")).toBe(true);
      const after = parseNote(next);
      expect(after.problems).toEqual([]);
      expect(after.entries.map(e => e.highlight.id)).toEqual(beforeIds);
      expect(after.entries.find(e => e.highlight.id === target.highlight.id)!.extra).toEqual(target.extra);
      for (const old of parsed.entries) {
        if (old.highlight.id === target.highlight.id) continue;
        expect(after.entries.find(e => e.highlight.id === old.highlight.id)).toEqual(old);
      }
      text = next;
    }
  });
});
