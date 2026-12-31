import { describe, expect, it } from "vitest";
import { collapse, describeQuote, findQuote, hitContext, indexText, sameText } from "../src/anchor";
import { paragraph, random } from "./fixtures/text.ts";

const found = (text: string, ...rest: [string, Parameters<typeof findQuote>[2]?]) => {
  const match = findQuote(text, ...rest);
  return match && text.slice(match.start, match.end);
};

describe("findQuote", () => {
  it("returns offsets into the original text", () => {
    expect(findQuote("One two three.", "two")).toEqual({ start: 4, end: 7 });
    expect(findQuote("One two three.", "four")).toBeNull();
    expect(findQuote("One", " \n")).toBeNull();
    expect(findQuote("", "One")).toBeNull();
  });

  it("ignores whitespace on both sides", () => {
    expect(found("a  long\n\tway\u00a0home ", "long way home")).toBe("long\n\tway\u00a0home");
    expect(found("one line\nbreaks here", "line breaks")).toBe("line\nbreaks");
    expect(found("words run together", "wordsrun")).toBe("words run");
    expect(found("wordsrun", "words run")).toBe("wordsrun");
  });

  it("ignores soft hyphens on both sides, and leaves them out at the ends", () => {
    expect(found("an extra\u00adordinary\u00ad day", "extraordinary")).toBe("extra\u00adordinary");
    expect(found("an extraordinary day", "extra\u00adordi\u00adnary")).toBe("extraordinary");
  });

  it("finds composed text in decomposed text and the other way round", () => {
    const text = "Le café où Ångström s’assit, 각 day";
    const decomposed = text.normalize("NFD");
    for (const quote of ["café", "Ångström", "où Ångström s’assit", "각"]) {
      expect(found(decomposed, quote)).toBe(quote.normalize("NFD"));
      expect(found(text, quote.normalize("NFD"))).toBe(quote);
    }
    expect(found("\u212b is a unit", "\u00c5")).toBe("\u212b"); // the sign for the unit
    expect(found("q\u0307\u0323 x", "q\u0323\u0307")).toBe("q\u0307\u0323"); // marks in another order
    expect(found(decomposed, "ngstr")).toBe("ngstr"); // text around the marks
  });

  it("keeps offsets right after characters that change length", () => {
    const text = "e\u0301".repeat(3000) + " 吾輩は島である " + "\ud83d\ude00".repeat(10) + "end";
    expect(found(text, "島である")).toBe("島である");
    expect(found(text, "\ud83d\ude00end")).toBe("\ud83d\ude00end");
  });

  it("chooses between repeats by their surroundings", () => {
    const text = "A red door. He left. Then a blue door. He left. At last a green door. He left.";
    const at = (before: string, after = "") => findQuote(text, "He left.", { before, after })!.start;
    expect(at("Then a blue door.")).toBe(text.indexOf("He left.", 30));
    expect(at("At last a green door. ")).toBe(text.lastIndexOf("He left."));
    expect(at("", "Then a")).toBe(text.indexOf("He left."));
  });

  it("prefers full surroundings to the hint, and the hint to a chance likeness", () => {
    const text = `x He left. ${"filler ".repeat(200)}Then a blue door. He left. And so on.`;
    const last = text.lastIndexOf("He left.");
    expect(findQuote(text, "He left.", { before: "Then a blue door.", after: "And so on.", hint: 0 })!.start).toBe(last);
    expect(findQuote(text, "He left.", { before: "Something else altogether, x", hint: 1 })!.start).toBe(last);
  });

  it("chooses between identical places by the hint", () => {
    const text = "He left. ".repeat(100);
    const near = (hint?: number) => findQuote(text, "He left.", { hint })!.start / 9;
    expect(near(0.5)).toBe(50);
    expect(near(1)).toBe(99);
    expect(near()).toBe(0);
    expect(findQuote(text, "He left.", { hint: null })!.start).toBe(0);
  });

  it("takes the hint as a place in the original text, however uneven its whitespace", () => {
    const text = "word ".repeat(400) + "Same." + "x".repeat(90) + "Same." + "x".repeat(300);
    for (const start of [2000, 2095]) expect(findQuote(text, "Same.", { hint: start / text.length })!.start).toBe(start);
  });

  it("never finds a part of a character that composing changes", () => {
    const qa = "\u0958"; // composed form: \u0915\u093c
    expect(findQuote(`${qa}\u0932\u092e \u0915`, "\u0915", { hint: 0 })).toEqual({ start: 4, end: 5 });
    expect(findQuote(qa, "\u0915")).toBeNull();
    expect(findQuote(qa, "\u093c")).toBeNull();
    expect(findQuote(`a${qa}b`, "\u0915\u093c")).toEqual({ start: 1, end: 2 });
    expect(findQuote("\u0307\u0323 x", "\u0323\u0307")).toEqual({ start: 0, end: 2 });
  });

  it("only finds text that sameText accepts", () => {
    const next = random(5);
    const letters = ["a", "e", "\u0301", "\u0323", "\u0307", "\u0958", "\u0915", "\u093c", "\u212b", "\u1100", "\u1161", "\u11a8", "\uac00", "\ud834\udd5e", " ", "\u00ad"];
    const make = (length: number) => Array.from({ length }, () => letters[Math.floor(next() * letters.length)]).join("");
    let matches = 0;
    for (let i = 0; i < 5000; i++) {
      const text = make(12);
      const quote = make(2);
      const match = findQuote(text, quote, { hint: next() });
      if (!match) continue;
      matches++;
      expect(sameText(text.slice(match.start, match.end), quote), JSON.stringify([text, quote, match])).toBe(true);
    }
    expect(matches).toBeGreaterThan(500);
  });

  it("finds overlapping repeats", () => {
    expect(findQuote("aaaa", "aaa", { hint: 1 })).toEqual({ start: 1, end: 4 });
  });

  it("is fast on a whole book", () => {
    const next = random(9);
    const text = Array.from({ length: 6000 }, () => paragraph(next, 10)).join("\n\n");
    expect(text.length).toBeGreaterThan(3_000_000);
    const quote = text.slice(-3000, -2500);
    const started = performance.now();
    const index = indexText(text);
    const indexed = performance.now();
    for (let i = 0; i < 20; i++) expect(findQuote(index, quote, { hint: 0.5 })!.end).toBe(text.length - 2500);
    findQuote(index, "the", { before: "x", hint: 0.5 }); // very many places
    const done = performance.now();
    console.log(`${(text.length / 1e6).toFixed(1)} million characters: index ${(indexed - started).toFixed(0)} ms, 21 searches ${(done - indexed).toFixed(0)} ms`);
    expect(done - started).toBeLessThan(5000); // slow CI machines
  });
});

describe("what is around a search result", () => {
  it("has an ellipsis only where something was left out", () => {
    for (const length of [0, 1, 30, 31, 39, 40]) {
      const text = "abcdefghij".repeat(4).slice(0, length);
      expect(hitContext(text, text)).toEqual({ before: text, after: text });
    }
    expect(hitContext("x" + "a".repeat(40), "b".repeat(40) + "x")).toEqual({ before: "\u2026" + "a".repeat(40), after: "b".repeat(40) + "\u2026" });
    expect(hitContext(" \n\u00ad " + "a".repeat(40), "b".repeat(40) + " \n\u200b")).toEqual({ before: "a".repeat(40), after: "b".repeat(40) });
    expect(hitContext("x" + " ".repeat(500) + "near ", " near" + " ".repeat(500) + "x")).toEqual({ before: "\u2026near ", after: " near\u2026" });
  });
  it("keeps a space next to the match, and no half of a character", () => {
    expect(hitContext("one\n two ", ", three\n")).toEqual({ before: "one two ", after: ", three" });
    expect(hitContext("\u{1f600}" + "a".repeat(39), "b".repeat(39) + "\u{1f600}")).toEqual({ before: "\u2026" + "a".repeat(39), after: "b".repeat(39) + "\u2026" });
  });
});

describe("the parts of a capture", () => {
  it("collapses whitespace", () => {
    expect(collapse("  two\n\n words\u00a0here ")).toBe("two words here");
  });

  it("describes a quote with up to 40 characters around it", () => {
    const text = `${"before ".repeat(20)}\n  the   quote \n${"after ".repeat(20)}`;
    const start = text.indexOf("the");
    const { quote, before, after } = describeQuote(text, start, start + 12);
    expect(quote).toBe("the quote");
    expect(before).toBe("before ".repeat(20).trim().slice(-40).trim());
    expect(after).toBe("after ".repeat(20).slice(0, 40).trim());
    expect(describeQuote("all", 0, 3)).toEqual({ quote: "all", before: "", after: "" });
  });

  it("doesn't cut an emoji in half", () => {
    const text = "x" + "\ud83d\ude00".repeat(30) + "Q" + "a" + "\ud83d\ude00".repeat(30);
    const { before, after } = describeQuote(text, 61, 62);
    for (const part of [before, after]) {
      expect(part.length).toBeGreaterThan(30);
      expect(() => encodeURIComponent(part)).not.toThrow(); // throws for half an emoji
    }
  });

  it("compares quotes by the same rules", () => {
    expect(sameText("caf\u00e9  noir", "cafe\u0301 no\u00adir")).toBe(true);
    expect(sameText("cafe noir", "caf\u00e9 noir")).toBe(false);
  });
});
