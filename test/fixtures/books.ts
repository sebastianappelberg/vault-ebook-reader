// The test books and what is in them, for tests to look for. Change this together with epub.ts and pdf.ts.
import { readFileSync } from "node:fs";
import { join } from "node:path";

export const FIXTURES = import.meta.dirname;
export const fixture = (name: string) => readFileSync(join(FIXTURES, name));

/** In both generated books, once each. */
export const UNIQUE = "A single blue heron stood on the harbour wall and watched the fog lift.";
/** Several times in each generated book. */
export const REPEATED = "Nothing on the island ever happened twice.";

export const EPUB = {
  file: "sample.epub",
  title: "The Island of Test Pages",
  author: "Nobody in Particular",
  /** Chapters in reading order, by heading. */
  chapters: ["Plain Beginnings", "Nested Words", "Lists and Tables", "Pictures", "Footnotes", "Long Paragraphs",
    "Nothing Twice", "Other Scripts", "A Hostile Chapter", "Short Chapter 10", "Short Chapter 11", "Short Chapter 12",
    "Short Chapter 13", "Short Chapter 14", "Short Chapter 15", "Short Chapter 16", "Short Chapter 17",
    "Short Chapter 18", "Short Chapter 19", "Short Chapter 20"],
  /** Runs through nested bold, italic, a link and code. */
  nested: "The storm bent every tree along the northern shore before midnight.",
  /** Has a superscript in the middle. */
  footnoted: "The tower was finished in the spring1 and has leaned ever since.",
  /** The last words of "Plain Beginnings" and the first of "Nested Words" after its heading. */
  acrossChapters: { from: "So the first chapter ends here.", to: "Words can sit inside other words." },
  /** Written with combining marks (NFD), and with soft hyphens. Searching for these forms must find them. */
  composed: "Ångström and café were typed on an old machine.",
  hyphenated: "An extraordinarily uncharacteristic misunderstanding followed.",
  arabic: "كانت المدينة هادئة في ذلك الصباح البعيد.",
  /** Right-to-left, with Latin text and digits within the line. */
  mixed: "وصلت السفينة Aurora في عام 1912 إلى الميناء.",
  japanese: "吾輩は島である。名前はまだ無い。",
  greek: "Το νησί κοιμάται κάτω από τον ήλιο.",
  /** Set by the hostile chapter's script and event handlers, if they ever run. */
  hostileGlobal: "__hostile",
  /** The hostile chapter tries to load from here. */
  hostileHost: "tracker.invalid",
  hostileText: "This chapter tries to run a script and to load a picture from the network.",
};

export const PDF = {
  file: "sample.pdf",
  title: "Pages for Testing",
  author: "Nobody in Particular",
  pages: 8,
  /** Starts at the bottom of page 1 and ends at the top of page 2. */
  acrossPages: { from: "The road turned inland and", to: "did not meet the sea again." },
  /** Page 3 has two columns. The left one ends, and the right one starts, with these. */
  columns: { page: 3, leftEnd: "Here the left column ends.", rightStart: "Here the right column starts." },
  /** Page 4 has /Rotate 90, with text that reads upright once it is rotated. */
  rotated: { page: 4, text: "This page is stored sideways and shown upright." },
  /** Page 5 has text that runs down the screen, on a page that isn't rotated. */
  sideways: { page: 5, text: "This line runs down the page." },
  /** Page 6 is set with the fi and fl ligatures as single characters. */
  ligatures: { page: 6, text: "The first official flew off to find a fluent waffle." },
  /** On pages 1, 6 and 7. */
  repeatedPages: [1, 6, 7],
  /** Page 7 has a wide empty space between two paragraphs. */
  gap: { page: 7, above: "This line is above the empty space.", below: "This line is below the empty space." },
};

export const LARGE_PDF = {
  pages: 320,
  /** On every page, with its number. */
  line: (page: number) => `Marker sentence for page ${page} of the large book.`,
};

/** Real books. README.md says where they come from. */
export const REAL_EPUB = { file: "jekyll-and-hyde.epub", text: "Mr. Utterson the lawyer was a man of a rugged countenance" };
export const REAL_PDF = { file: "federal-register.pdf", pages: 7, columns: 3 };
