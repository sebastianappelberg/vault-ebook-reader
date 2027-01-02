// The library, its quotes and the move from ReadEra, as the owner goes through them with the reader in between.
import { renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { zipSync, strToU8, strFromU8, unzipSync } from "fflate";
import { afterEach, expect, it } from "vitest";
import { png } from "../fixtures/epub.ts";
import { paragraph, random } from "../fixtures/text.ts";
import { makeEpub } from "../epub-books.ts";
import { makePdf, scan, text } from "../pdf-files.ts";
import { openApp, type App, type AppOptions } from "./app.ts";

type Device = "desktop" | "phone" | "tablet";
let device: Device;
const SERVICES = `app.plugins.plugins["vault-ebook-reader"].services`;
let app: App;
afterEach(() => {
  expect(app.errors).toEqual([]);
  expect(app.requests).toEqual([]);
});

interface Made { title: string; author: string; cover?: [number, number, number]; chapters?: string[]; paragraphs?: number; size?: number }
const only = (title: string) => `Only the book called ${title} has this sentence in it.`;
function epub({ title, author, cover, chapters, paragraphs = 8, size }: Made): Uint8Array {
  const next = random(title.length);
  const body = (n: number) => `<h2>Chapter ${n}</h2>${n === 2 ? `<p>${only(title)}</p>` : ""}` + Array.from({ length: paragraphs }, () => `<p>${paragraph(next, 6)}</p>`).join("");
  const files = unzipSync(makeEpub({ chapters: chapters ?? [1, 2, 3, 4].map(body), files: cover ? { "cover.png": png(200, 300, cover) } : {}, metadata: `<dc:creator>${author}</dc:creator>` }));
  files["book.opf"] = strToU8(strFromU8(files["book.opf"]!).replace("Made for a test", title)
    .replace("</manifest>", cover ? `<item id="cover" href="cover.png" media-type="image/png" properties="cover-image"/></manifest>` : "</manifest>"));
  return zipSync({ ...files, ...size && { "filler.bin": [new Uint8Array(size), { level: 0 }] } });
}
function pdf({ title, author }: Made): Uint8Array {
  return makePdf([1, 2, 3].map(n => ({ content: text(n === 2 ? only(title) : `Page ${n} of ${title}`, 72, 700) + scan(200, 200) })), { title, author });
}
/** For a person to look at. The colours change slowly. */
async function look(name: string) {
  if (!process.env["LOOK"]) return;
  for (const theme of ["light", "dark"]) {
    await app.run(`document.body.classList.toggle("theme-dark", ${theme === "dark"}); document.body.classList.toggle("theme-light", ${theme === "light"})`);
    await sleep(500);
    await app.screenshot([device, name, theme].join(" "));
  }
}
/** `LOOK=1 DEVICE=phone npm run test:obsidian -- collection` takes pictures of every step, with all journeys on a phone. */
async function start(on: Device, options: AppOptions) {
  device = (process.env["DEVICE"] as Device | undefined) ?? on;
  app = await openApp(options);
  if (device !== "desktop") await app.emulateMobile(device);
}
const AUTHORS = ["Mara Ilves", "Zoë Ångström", "Nobody in Particular", "Oskar Fell", "J. R. Quill", "Émile Côté", ""];
const NOUNS = ["Harbour", "Lantern", "Orchard", "Glacier", "Railway", "Archive", "Comet", "Meadow", "Ferry"];
function shelfOfBooks(count: number): Record<string, Uint8Array> {
  return Object.fromEntries(Array.from({ length: count }, (_, i) => {
    const title = `The ${NOUNS[i % NOUNS.length]} ${i + 1}`;
    const made: Made = { title, author: AUTHORS[i % AUTHORS.length]!, ...(i % 3 ? { cover: [40 + i * 3, 220 - i * 3, 60 + (i * 53) % 190] as [number, number, number] } : {}) };
    return i % 5 === 4 ? [`Books/${title}.pdf`, pdf(made)] : [`Books/${title}.epub`, epub(made)];
  }));
}

/** What the visible books or quotes say, in their order. */
const shown = () => app.run<string[]>(`return [...document.querySelectorAll(".ver-book-card, .ver-book-row, .ver-quote-card")].filter(e => e.offsetParent).map(e => e.innerText.replace(/\\s*\\n\\s*/g, " | "))`);
/** The books and quotes with something cut off, by their tile or by Obsidian's styles for buttons. */
const cut = () => app.run<string[]>(`return [...document.querySelectorAll(".ver-book-card, .ver-book-row, .ver-quote-card")].filter(card => card.offsetParent
  && [card, ...card.querySelectorAll("button, .ver-book-meta")].some(e => e.scrollHeight > e.clientHeight + 1 || e.scrollWidth > e.clientWidth + 1)).map(e => e.innerText)`);
const titles = () => app.run<string[]>(`return [...document.querySelectorAll(".ver-book-title")].filter(e => e.offsetParent).map(e => e.textContent)`);
const heading = () => app.run<string[]>(`return [...document.querySelectorAll(".ver-group-heading")].map(e => e.textContent)`);
const known = () => app.until("every book to be read", `const books = ${SERVICES}.library.books(); return books.length && books.every(book => book.sha256 || book.problem)`);
async function openLibrary() {
  if (device !== "desktop") await app.command("open-library"); // its icon is in a menu there
  else await app.press("Open library");
  await app.until("the library", `return document.querySelector(".ver-library")?.offsetParent`);
}
/** Chooses from a drop-down list, whose choices the system draws, so that no click of a test reaches them. */
async function choose(label: string, choice: string) {
  await app.until(label, `
    const select = document.querySelector('select[aria-label=${JSON.stringify(label)}]');
    const option = select && [...select.options].find(({ text }) => text.startsWith(${JSON.stringify(choice)}));
    if (!option) return false;
    select.value = option.value;
    select.dispatchEvent(new Event("change", { bubbles: true }));
    return true;`);
}
async function typeInto(label: string, text: string) {
  await app.press(label);
  await app.type(text);
}
/** Opens a book with a click on it, having scrolled there, once the order no longer changes: the book just read moves up. */
async function openFrom(title: string) {
  let last = "";
  await expect.poll(async () => {
    const now = await app.run<string>(`
      await new Promise(resolve => setTimeout(resolve, 100));
      const cards = [...document.querySelectorAll(".ver-book-card, .ver-book-row")].filter(e => e.offsetParent);
      cards.find(e => e.querySelector(".ver-book-title").textContent === ${JSON.stringify(title)})?.scrollIntoView({ block: "center" });
      return JSON.stringify(cards.map(e => [e.innerText, e.getBoundingClientRect().top]));`);
    return now.includes(title) && now === last || !(last = now);
  }).toBe(true);
  await app.press(title);
}
/** Waits until a book is where it was left, and says so: scrolling before that is not yet reading on. */
const opened = () => app.until("the book to be open", `
  const place = [...document.querySelectorAll(".ver-chapter, .ver-page")].filter(e => e.offsetParent);
  return place.some(e => e.textContent)`);
/** Opens a menu and taps a choice, once the menu no longer moves in: it slides on a phone. */
async function pick(button: string, choice: string, during?: () => Promise<void>) {
  await app.press(button);
  let last = "";
  await expect.poll(async () => {
    await sleep(150); // it can stand still for a moment before it slides in
    const now = await app.run<string>(`return JSON.stringify([...document.querySelectorAll(".menu .menu-item")].map(e => e.getBoundingClientRect().top))`);
    return now !== "[]" && now === last || !(last = now);
  }).toBe(true);
  await during?.();
  await app.press(choice);
  await app.until("the menu to go", `return !document.querySelector(".menu")`);
}
async function press(selector: string) {
  const place = await app.until<{ x: number; y: number }>(selector, `
    const { left, top, width, height } = document.querySelector(${JSON.stringify(selector)})?.getBoundingClientRect() ?? {};
    return width && { x: left + width / 2, y: top + height / 2 };`);
  await (device !== "desktop" ? app.tap(place) : app.click(place));
}
async function select(quote: string) {
  if (device === "desktop") return app.select(quote);
  await app.locate(quote);
  await app.run(`testing.selectByScript(${JSON.stringify(quote)})`); // touch can't be tried here
}
/** Whether a highlight lies on this text, and both are on screen. */
const isOn = (quote: string) => expect.poll(() => app.run<boolean>(`
  const edges = boxes => [Math.min(...boxes.map(b => b.left)), Math.min(...boxes.map(b => b.top)), Math.max(...boxes.map(b => b.right)), Math.max(...boxes.map(b => b.bottom))];
  const text = edges(testing.textRects(${JSON.stringify(quote)}).filter(b => b.right > b.left));
  return text[1] > 0 && text[3] < innerHeight && Object.values(testing.highlights()).some(boxes => edges(boxes).every((edge, i) => Math.abs(edge - text[i]) < 3));`)).toBe(true);
const note = (title: string) => app.read(`Book notes/${title}.md`) ?? "";

it("goes from the library to a book and back, and has everything again after a restart", async () => {
  await start("desktop", { files: {
    "Books/Covered.epub": epub({ title: "The Harbour", author: "Mara Ilves", cover: [40, 160, 200] }),
    "Books/Plain.epub": epub({ title: "The Lantern", author: "Zoë Ångström" }),
    "Books/Paper.pdf": pdf({ title: "The Orchard", author: "Oskar Fell" }),
    "Books/Broken.epub": "not a zip",
  } });
  await openLibrary();
  await known();
  await app.until("the covers", `return [...document.querySelectorAll(".ver-cover-frame img")].filter(img => img.naturalWidth && img.offsetHeight > 100).length === 2`);
  await expect.poll(shown).toEqual(expect.arrayContaining([
    "The Harbour | Mara Ilves | EPUB", expect.stringMatching(/The Lantern | Zoë Ångström | EPUB$/), "The Orchard | Oskar Fell | PDF",
    expect.stringMatching(/Broken | EPUB | the file isn't an EPUB, or it is damaged$/)]));
  expect(await cut()).toEqual([]);
  await look("1 library");

  await openFrom("The Lantern");
  await opened();
  await app.locate(only("The Lantern"));
  await look("1 book");
  const percent = () => app.run<string>(`return document.querySelector(".ver-percent").textContent`);
  await expect.poll(percent).toMatch(/^[1-9]\d %$/);
  await app.press("Library");
  await expect.poll(async () => (await shown())[0]!.includes(`EPUB · ${await percent()}`)).toBe(true);
  expect((await titles())[0]).toBe("The Lantern");

  await openFrom("The Orchard");
  await opened();
  await sleep(1000); // reading places know whole seconds, and nobody reads two books in one
  await app.locate(only("The Orchard"));
  await app.press("Library");
  await expect.poll(async () => (await titles()).slice(0, 2)).toEqual(["The Orchard", "The Lantern"]);
  expect((await shown())[0]).toMatch(/PDF · [23]\d %/); // although it was left as soon as it had been scrolled
  await openFrom("Broken");
  await app.until("the message", `return document.querySelector(".ver-message.is-error")?.textContent.startsWith("This book couldn't be opened")`);
  await look("1 broken");
  await app.press("Library");
  await app.press("List view");
  await app.until("the list", `return document.querySelector(".ver-books-list")`);
  expect(await cut()).toEqual([]);
  await look("1 list");

  const before = await shown();
  expect(before.filter(row => row.endsWith(" | Reading Now"))).toHaveLength(2);
  await app.restart();
  if (device !== "desktop") await app.emulateMobile(device); // which the screen has forgotten
  await openLibrary();
  await expect.poll(shown).toEqual(before);
  await openFrom("The Lantern");
  await app.until("the place where it was", `return testing.textRects(${JSON.stringify(only("The Lantern"))}).some(({ top, bottom }) => top > 0 && bottom < innerHeight)`);
  app.errors.length = 0; // the damaged book's
});

it("finds, sorts and shelves sixty books", async () => {
  const long = "On the Many and Various Ways of Counting Lighthouses, With Remarks on Their Keepers, Volume the Second";
  await start("desktop", { files: { ...shelfOfBooks(58),
    "Books/Deep/Long.epub": epub({ title: long, author: "Hieronymus Bartholomäus von und zu Langenschwalbach the Younger" }),
    "Books/Deep/Arabic.epub": epub({ title: "مدينة هادئة", author: "كاتب مجهول", chapters: [`<p dir="rtl">${only("مدينة هادئة")}</p>`] }),
    "Books/The Comet 7.epub": epub({ title: "The Comet 7", author: "", paragraphs: 80 }) } });
  await openLibrary();
  await known();
  await expect.poll(async () => (await titles()).length).toBe(60);
  await pick("Sort and group", "Title", () => look("2 sort and group"));
  await expect.poll(async () => (await titles()).slice(0, 4)).toEqual([long, "The Archive 6", "The Archive 15", "The Archive 24"]);
  expect(await cut()).toEqual([]);
  await look("2 by title");
  await pick("Sort and group", "By author");
  await expect.poll(heading).toEqual(["Émile Côté", "Hieronymus Bartholomäus von und zu Langenschwalbach the Younger", "J. R. Quill", "Mara Ilves", "Nobody in Particular", "Oskar Fell", "Zoë Ångström", "كاتب مجهول", "Unknown author"]);
  await look("2 by author");
  await pick("Sort and group", "By format");
  await expect.poll(heading).toEqual(["EPUB", "PDF"]);
  await pick("Sort and group", "No grouping");
  await typeInto("Search books", "ANGSTROM");
  await expect.poll(async () => new Set((await shown()).map(text => text.split(" | ").at(-2)))).toEqual(new Set(["Zoë Ångström"]));
  await look("2 search");
  await app.press("Clear book search");
  await typeInto("Search books", "nothing like it");
  await app.until("no book", `return document.querySelector(".ver-library-empty")?.offsetParent`);
  await look("2 no match");
  await app.press("Clear book search");

  const menu = async (title: string, ...choices: string[]) => {
    for (const choice of choices) {
      await app.until(title, `
        const card = [...document.querySelectorAll(".ver-book-card, .ver-book-row")].find(e => e.offsetParent && e.querySelector(".ver-book-title").textContent === ${JSON.stringify(title)});
        card?.scrollIntoView({ block: "center" });
        return !!card;`);
      await pick("Actions for " + title, choice, async () => {
        expect(await app.run(`return document.querySelector(".menu .is-label").textContent`)).toBe(title);
        if (choice === choices[0]) await look("2 menu " + choice);
      });
      await expect.poll(() => note(title)).toMatch(choice === "Favorite" ? /^favorite: true$/m : choice === "To Read" ? /^status: to-read$/m : /^status: have-read$/m);
      await expect.poll(async () => (await shown()).some(text => text.includes(title + " |") && text.includes(` | ${choice}`))).toBe(true);
    }
  };
  await menu("The Comet 7", "To Read");
  await app.run(`document.querySelector('[data-path="Books/Deep/Long.epub"]').scrollIntoView({ block: "center" })`);
  await pick("Actions for " + long, "Show in file list", async () => {
    expect(await app.run(`return document.querySelector(".menu .is-label").textContent`)).toBe(long.slice(0, 59).trimEnd() + "…");
    await look("2 menu long");
  });
  await openLibrary();
  await menu("The Archive 6", "Have Read", "Favorite");
  await menu("The Glacier 4", "Favorite");
  expect(note("The Archive 6")).toMatch(/^author: "Émile Côté"$/m);
  await app.press("To Read");
  await expect.poll(titles).toEqual(["The Comet 7"]);
  await app.press("Have Read");
  await expect.poll(shown).toEqual(["The Archive 6 | Émile Côté | EPUB | Have Read | Favorite"]);
  await look("2 have read");
  await app.press("Favorites");
  await expect.poll(titles).toEqual(["The Archive 6", "The Glacier 4"]);

  // The owner changes the notes by hand.
  app.write("Book notes/The Glacier 4.md", note("The Glacier 4").replace("favorite: true", "favorite: false\nstatus: to-read"));
  await expect.poll(titles).toEqual(["The Archive 6"]);
  await app.press("To Read");
  await expect.poll(titles).toEqual(["The Comet 7", "The Glacier 4"]);

  // Reads one to its end, and takes the offer.
  await openFrom("The Comet 7");
  await expect.poll(() => note("The Comet 7")).toMatch(/^status: reading-now$/m);
  await opened();
  await app.run(`await app.workspace.getLeavesOfType("vault-ebook-reader")[0].view.reader.view.goTo(1)`);
  await app.until("the offer", `return document.querySelector(".ver-banner.is-end")`);
  await look("2 end of book");
  await app.press("Have Read");
  await expect.poll(() => note("The Comet 7")).toMatch(/^status: have-read$/m);
  await app.press("Library");
  await expect.poll(titles).toEqual(["The Glacier 4"]);
  await app.press("Have Read");
  await expect.poll(titles).toEqual(["The Archive 6", "The Comet 7"]);
});

it("keeps what belongs to a book when it is added, renamed, moved and deleted", async () => {
  await start("tablet", { files: { ".obsidian/app.json": `{"alwaysUpdateLinks":true}`, "Books/One.epub": epub({ title: "The Harbour", author: "Mara Ilves", cover: [40, 160, 200] }) } });
  await openLibrary();
  await known();
  app.write("Books/Two.epub", epub({ title: "The Lantern", author: "Zoë Ångström" }));
  await expect.poll(titles).toEqual(expect.arrayContaining(["The Harbour", "The Lantern"]));
  await openFrom("The Lantern");
  await opened();
  await app.locate(only("The Lantern"));
  if (device !== "desktop") await app.run(`testing.selectByScript(${JSON.stringify(only("The Lantern"))})`);
  else await app.select(only("The Lantern"));
  await app.press("Green");
  await expect.poll(() => note("The Lantern")).toContain("> [!quote|green] " + only("The Lantern"));
  await pick("More", "To Read");
  await expect.poll(() => note("The Lantern")).toMatch(/^status: to-read$/m);
  await app.press("Library");
  await expect.poll(async () => (await shown())[0]).toMatch(/The Lantern \| Zoë Ångström \| EPUB · \d\d % · 1 quote \| To Read$/);
  const [before] = await shown();

  for (const path of ["Books/Two again.epub", "Read/Later/Two again.epub"]) {
    await app.run(`
      const file = app.vault.getFiles().find(({ name }) => name.startsWith("Two")), folder = ${JSON.stringify(path.slice(0, path.lastIndexOf("/")))};
      if (!app.vault.getFolderByPath(folder)) await app.vault.createFolder(folder);
      await app.fileManager.renameFile(file, ${JSON.stringify(path)});`);
    await expect.poll(async () => [(await shown())[0], await app.run(`return document.querySelector(".ver-book-card").dataset.path`)]).toEqual([before, path]);
    await expect.poll(() => note("The Lantern")).toMatch(/^book: .*Two again/m);
  }
  await app.press("To Read");
  await expect.poll(shown).toEqual([before]);
  await app.press("All");
  await openFrom("The Lantern"); // in the tab that it has, which went along
  await app.until("the highlight", `return Object.keys(testing.highlights()).length === 1`);
  expect(await app.run(`return app.workspace.getLeavesOfType("vault-ebook-reader").length`)).toBe(1);
  await app.press("Library");

  // Outside of Obsidian, as a sync does it: gone from one place, there in another.
  renameSync(join(app.vault, "Read/Later/Two again.epub"), join(app.vault, "Synced.epub"));
  await app.until("the book at its new place", `return document.querySelector('[data-path="Synced.epub"]')`);
  await expect.poll(async () => (await shown())[0]).toBe(before);
  await look("3 moved");

  rmSync(join(app.vault, "Synced.epub"));
  await expect.poll(titles).toEqual(["The Harbour"]);
  expect(note("The Lantern")).toContain(only("The Lantern"));
  await app.press("Quotes");
  await expect.poll(shown).toEqual([expect.stringContaining(only("The Lantern"))]);
  await look("3 quote of a deleted book");
  await app.press(only("The Lantern") + "The Lantern · Zoë Ångström · Part 2");
  await app.until("its note instead", `return app.workspace.activeLeaf.view.file?.path === "Book notes/The Lantern.md"`);
  await expect.poll(async () => (await app.notices()).join()).toContain("isn't in the vault");
  await look("3 note");
});

it("shows the quotes of all books, and what happens to them in the reader", async () => {
  const lines = ["The first line stands alone.", "The second line answers it."];
  const arabic = "كانت المدينة هادئة في ذلك الصباح البعيد.";
  await start("phone", { files: {
    "Books/Harbour.epub": epub({ title: "The Harbour", author: "Mara Ilves", chapters: [`<p>${lines.join("</p>\n<p>")}</p>\n<p>${only("The Harbour")}</p>`, "<p>Far away.</p>"] }),
    "Books/City.epub": epub({ title: "مدينة", author: "كاتب مجهول", chapters: [`<div dir="rtl"><p>${arabic}</p></div>`] }),
    "Books/Scan.pdf": makePdf([{ content: scan(612, 792) }], { title: "A Scanned Letter", author: "Oskar Fell" }),
  } });
  await openLibrary();
  await known();
  await openFrom("The Harbour");
  await app.until("the book", `return testing.has("Far away.")`);
  await select(lines.join(" "));
  await app.press("Blue");
  await expect.poll(() => note("The Harbour")).toContain("> [!quote|blue] " + lines.join("\n> "));
  await select(only("The Harbour"));
  await app.press("Comment");
  await app.sheet();
  await app.type("Ask *Mara* about this.\nAnd about the harbour.");
  await app.press("Save");
  await app.noSheet();
  await expect.poll(() => note("The Harbour")).toContain("> And about the harbour.");
  await app.press("Library");
  await openFrom("مدينة");
  await app.until("the book", `return testing.has(${JSON.stringify(arabic)})`);
  await select(arabic.slice(0, -1)); // a mouse can't tell which side of the full stop its end is
  await app.press("Purple");
  await expect.poll(() => note("مدينة")).toContain("> [!quote|purple] " + arabic.slice(0, -1));
  await app.press("Library");
  await openFrom("A Scanned Letter");
  await app.until("the page", `return [...document.querySelectorAll(".ver-book canvas")].some(e => e.offsetParent)`);
  await pick("More", "Highlight area");
  const page = await app.run<{ left: number; top: number }>(`const { left, top } = [...document.querySelectorAll(".ver-book canvas")].find(e => e.offsetParent).getBoundingClientRect(); return { left, top }`);
  const [from, to] = [{ x: page.left + 60, y: page.top + 90 }, { x: page.left + 260, y: page.top + 190 }];
  await (device !== "desktop" ? app.swipe(from, to, 10, 150) : app.drag(from, to));
  await expect.poll(() => note("A Scanned Letter")).toContain("Area on page 1");
  await look("4 area");
  await app.press("Library");
  await app.press("Quotes");

  const quotes = () => app.run<string[]>(`return [...document.querySelectorAll(".ver-quote-card")].map(e => e.dataset.color + " " + e.querySelector(".ver-quote-text").textContent)`);
  const all = ["Area on page 1", arabic.slice(0, -1), only("The Harbour"), lines.join("\n")];
  await expect.poll(async () => (await quotes()).map(quote => quote.slice(quote.indexOf(" ") + 1))).toEqual(expect.arrayContaining(all));
  expect(await quotes()).toHaveLength(4);
  expect(await app.run(`return [...document.querySelectorAll(".ver-quote-text")].map(e => getComputedStyle(e).direction).filter(way => way === "rtl").length`)).toBe(1);
  expect(await cut()).toEqual([]);
  await look("4 quotes");
  await app.press("Purple");
  await expect.poll(quotes).toContain("purple " + arabic.slice(0, -1));
  await app.press("All colours");
  await typeInto("Search quotes", "mara* about");
  await expect.poll(async () => (await quotes()).length).toBe(1);
  expect(await quotes()).toEqual([expect.stringContaining(only("The Harbour"))]);
  await look("4 search");
  await app.press("Clear quote search");
  await choose("Filter by book", "The Harbour");
  await expect.poll(async () => (await quotes()).length).toBe(2);
  await pick("Sort quotes", "By book");
  await expect.poll(quotes).toEqual(["blue " + lines.join("\n"), expect.stringContaining(only("The Harbour"))]);
  await choose("Filter by book", "All books");
  await expect.poll(async () => (await quotes()).length).toBe(4);
  await look("4 by book");

  // Back in the reader, by a tap on a quote, its colour changes, and then it goes.
  await press('.ver-quote-card[data-color="blue"]');
  await isOn(lines.join(" "));
  await look("4 opened");
  const { start: place } = await app.locate(lines[0]!);
  const inside = { x: place.x + 20, y: place.y };
  await (device !== "desktop" ? app.tap(inside) : app.click(inside));
  await app.press("Red");
  await app.press("Library");
  await expect.poll(quotes).toContain("red " + lines.join("\n"));
  await press('.ver-quote-card[data-color="red"]');
  await isOn(lines.join(" "));
  await (device !== "desktop" ? app.tap(inside) : app.click(inside));
  await app.press("Delete");
  await app.press("Library");
  await expect.poll(async () => (await quotes()).length).toBe(3);
  await choose("Filter by book", "A Scanned Letter");
  await press(".ver-quote-card");
  await app.until("the box", `return Object.values(testing.highlights()).some(([box]) => box.right > 0 && box.top > 0 && box.bottom < innerHeight)`);
});

it("moves over from ReadEra: what the owner chose, once, on its text, and with a book that comes later", async () => {
  const read = Date.UTC(2024, 4, 3, 10, 20, 30), made = Date.UTC(2023, 1, 14, 8, 0, 0);
  const cite = (note_body: string, more = {}) => ({ note_body, note_index: 0.3, note_insert_time: made, ...more });
  const fillers = Array.from({ length: 16 }, (_, i) => `Little Book ${i + 1}`);
  const lines = ["Chapter 3", "An answer in one paragraph."];
  const ferry = epub({ title: "The Ferry", author: "Émile Côté" });
  const docs = [
    // Certain, by title and author. One quote runs over a heading, one isn't in the book.
    { data: { doc_title: "The Harbour", doc_author: "Mara Ilves", doc_position: 0.6, doc_last_read_time: read }, citations: [
      cite(only("The Harbour"), { note_extra: "Ask Mara about this.\nSoon.", note_color: "#4caf50" }),
      cite(lines.join("\n"), { note_color: "blue" }), cite("These words are in no book here.", { note_extra: "Where was it?" })] },
    // Certain, by its file's name, finished and a favorite.
    { data: { doc_file_name_title: "lantern-v2.epub", doc_have_read_time: read, doc_favorite_time: read, doc_last_read_time: read, doc_position: 1 }, citations: [cite(only("The Lantern"))] },
    // Only like a book of the vault, but the owner knows the right one.
    { data: { doc_title: "The Glacier", doc_author: "O. Fell" }, citations: [cite(only("Eis"))] },
    // Not in the vault yet.
    { data: { doc_title: "The Ferry", doc_author: "Émile Côté", doc_position: 0.5, doc_last_read_time: read, doc_to_read_time: read, doc_favorite_time: read }, citations: [
      cite(only("The Ferry"), { note_extra: "For the crossing." }), cite("Not in this edition of the ferry.")] },
    // The same, but the owner reads it here before connecting it.
    { data: { doc_title: "The Meadow", doc_author: "Mara Ilves", doc_position: 0.9, doc_last_read_time: read }, citations: [cite(only("The Meadow"))] },
    // Not in the vault, and without a highlight.
    { data: { doc_title: "The Railway", doc_author: "Mara Ilves", doc_position: 0.9, doc_last_read_time: read }, citations: [] },
    // This reader has been in it since.
    { data: { doc_title: "The Comet", doc_author: "J. R. Quill", doc_position: 0.9, doc_last_read_time: read }, citations: [] },
    { data: { doc_title: "The Orchard", doc_author: "Oskar Fell", doc_to_read_time: read }, citations: [cite(only("The Orchard"), { note_page: 2 })] },
    { data: { doc_title: "Only Opened Once" }, citations: [] },
    ...fillers.map(title => ({ data: { doc_title: title, doc_author: "Nobody" }, citations: [cite(only(title))] })),
  ];
  const total = docs.reduce((sum, { citations }) => sum + citations.length, 0);
  await start("phone", { files: {
    "Books/Harbour.epub": epub({ title: "The Harbour", author: "Mara Ilves", chapters: ["", only("The Harbour"), `<h2>${lines[0]}</h2><p>${lines[1]}</p>`, ""].map((text, n) => `<p>${text}</p>` + `<p>Some more words of part ${n + 1}.</p>\n`.repeat(60)) }),
    "Books/lantern-v2.epub": epub({ title: "The Lantern", author: "Zoë Ångström" }),
    "Books/Eis.epub": epub({ title: "Eis", author: "Oskar Fell" }), "Books/Years.epub": epub({ title: "The Glacier Years", author: "Somebody Else" }),
    "Books/Comet.epub": epub({ title: "The Comet", author: "J. R. Quill" }), "Books/Orchard.pdf": pdf({ title: "The Orchard", author: "Oskar Fell" }),
    ...Object.fromEntries(fillers.map(title => [`Books/Little/${title}.epub`, epub({ title, author: "Nobody" })])),
    "Phone/ReadEra 2024-05-03.bak": zipSync({ "library.json": strToU8(JSON.stringify({ docs })) }),
  } });
  await openLibrary();
  await known();
  await openFrom("The Comet");
  await opened();
  await app.locate(only("The Comet"));
  await app.press("Library");
  await expect.poll(async () => (await shown())[0]).toMatch(/The Comet.* · \d\d %/);
  const comet = (await shown())[0]!;

  const preview = async () => {
    await pick("Library menu", "Import from ReadEra");
    await app.sheet();
    await press(".ver-import-vault-item");
    await app.until("the preview", `return document.querySelector(".ver-import-book-list")`);
  };
  const badges = () => app.run<string[]>(`return [...document.querySelectorAll(".ver-import-book")].filter(e => e.querySelector(".ver-import-badge")).map(e => e.querySelector(".ver-import-book-title").textContent + ": " + e.querySelector(".ver-import-badge").textContent)`);
  const report = async () => {
    await app.until("the report", `return document.querySelector(".ver-import-totals")`);
    return app.run<{ total: Record<string, number>; books: Record<string, string> }>(`return {
      total: Object.fromEntries([...document.querySelectorAll(".ver-import-stat")].map(e => [e.lastChild.textContent, Number(e.firstChild.textContent)])),
      books: Object.fromEntries([...document.querySelectorAll(".ver-import-book")].map(e => [e.querySelector(".ver-import-book-title").textContent, e.querySelector(".ver-import-book-meta").textContent])) }`);
  };

  await pick("Library menu", "Import from ReadEra");
  await app.sheet();
  await look("5 choose");
  await app.press("Close");
  await app.noSheet();
  await preview();
  const missing = ["The Ferry: Not in vault", "The Meadow: Not in vault", "The Railway: Not in vault"];
  expect(await badges()).toEqual(["The Glacier: Check match", ...missing]);
  expect(await app.run(`return document.querySelector(".ver-import-summary").innerText`)).toContain(`${docs.length - 1} books · ${total} highlights · 1 uncertain match · 1 empty skipped`);
  await look("5 preview");
  await choose("Vault book for The Glacier", "Eis");
  await look("5 chosen");
  const before = app.files();

  // Stops while the sixth book is being read, and says what it did.
  await app.run(`
    let opened = 0;
    const { services } = app.plugins.plugins["vault-ebook-reader"], { openBookFile } = services;
    services.openBookFile = async format => {
      if (++opened === 6) await new Promise(resolve => { window.goOn = resolve; });
      return openBookFile(format);
    };`);
  await app.press("Start import");
  await app.until("the sixth book", `return window.goOn`);
  await look("5 importing");
  await app.press("Cancel");
  await app.run(`window.goOn()`);
  const first = await report();
  await look("5 cancelled");
  expect(Object.keys(first.books).length).toBeLessThan(docs.length - 1);
  expect(first.total["Found"]).toBe(first.total["Placed"]! + first.total["Not placed"]!);
  await app.press("Done");
  await app.noSheet();

  // Only what is missing is added then, and the numbers are those of the backup.
  await preview();
  // It knows what the owner chose. Without a hash in the backup it asks about every book that has highlights from it.
  const again = docs.map(({ data }) => ("doc_title" in data && data.doc_title) || "lantern-v2").filter(title => title in first.books && title !== "The Comet");
  expect(await badges()).toEqual([...again.map(title => `${title}: Check match`), ...missing]);
  expect(again).toContain("The Glacier");
  expect(await app.run(`return document.querySelector('[aria-label="Vault book for The Glacier"]').value`)).toBe("Books/Eis.epub");
  expect(await app.run(`return document.querySelector(".ver-import-book-reason").textContent`)).toBe("Used last time, please check");
  await look("5 again");
  await app.press("Start import");
  const second = await report();
  await look("5 report");
  expect(second.total).toEqual({ Found: total, Placed: total - 4 - first.total["Placed"]!, "Not placed": 4 - first.total["Not placed"]!, "Already there": first.total["Found"] });
  expect(Object.keys(second.books)).toHaveLength(docs.length - 1);
  const said = await app.run<string>(`return document.querySelector(".ver-import-totals").parentElement.innerText`);
  expect(said).toContain("2 books aren't in the vault. The highlights are kept in notes all the same, with reading progress and shelf");
  expect(said).toContain("1 book without highlights isn't in the vault either, so its reading progress and shelf aren't saved.");
  await app.run(`[...document.querySelectorAll(".ver-import-book")].find(e => e.textContent.includes("The Ferry")).scrollIntoView()`);
  await look("5 report without a file");
  await app.run(`document.querySelector(".ver-import-totals").scrollIntoView({ block: "center" })`);
  await app.press("Done");
  await app.noSheet();
  const notes = () => Object.fromEntries(app.files().filter(path => path.endsWith(".md")).map(path => [path, app.read(path)]));
  const imported = notes();
  expect(app.files().filter(path => !before.includes(path)).length).toBe(docs.length - 3); // a note for each, but none for those without highlights

  await preview();
  await app.press("Start import");
  expect((await report()).total).toEqual({ Found: total, Placed: 0, "Not placed": 0, "Already there": total });
  await app.press("Done");
  await app.noSheet();
  expect(notes()).toEqual(imported);

  expect(note("The Harbour").match(/"created":"2023-02-14T08:00:00Z"/g)).toHaveLength(3);
  expect(note("The Harbour")).toContain(`> [!quote|green] ${only("The Harbour")}\n> Ask Mara about this.\n> Soon.`);
  expect(note("The Lantern")).toMatch(/^status: have-read$[^]*^favorite: true$/m);
  expect(note("The Orchard")).toMatch(/^status: to-read$/m);
  await expect.poll(async () => (await shown()).find(text => text.includes("The Comet"))).toBe(comet);

  expect(note("The Harbour")).not.toContain("status:");
  await openFrom("The Harbour");
  // ReadEra's 60 %, which comes to lie in the upper third of the screen: a few lines further down.
  await expect.poll(() => app.run(`return parseInt([...document.querySelectorAll(".ver-percent")].find(e => e.offsetParent)?.textContent)`)).toSatisfy((percent: number) => percent >= 56 && percent <= 60);
  await app.locate(only("The Harbour"));
  await isOn(only("The Harbour"));
  await app.locate(lines.join(" "));
  await isOn(lines.join(" "));
  await look("5 harbour");
  await app.press("Library");

  // The missing book arrives. The library offers to connect it, and the reader has its highlights.
  await app.press("Quotes");
  await choose("Filter by book", "The Ferry (not in vault)");
  await look("6 before");
  await app.press("Books");
  expect(note("The Ferry")).toMatch(/^status: to-read\nfavorite: true\nreadera-progress: "50 %, 2024-05-03T10:20:30Z"$/m);
  await app.restart();
  if (device !== "desktop") await app.emulateMobile(device);
  await openLibrary();
  app.write("Books/Ferry.epub", ferry);
  await app.until("the offer", `return document.querySelector(".ver-connect-card")?.offsetParent`);
  await app.run(`document.querySelector(".ver-connect-card").scrollIntoView()`); // above all books
  await look("6 offer");
  await app.press("Connect");
  await app.until("the offer to go", `return !document.querySelector(".ver-connect-card")`);
  await expect.poll(async () => (await app.notices()).join()).toContain("Connected The Ferry: 1 placed, 1 not placed. Reading progress: 50 %.");
  expect(note("The Ferry")).toMatch(/^book: .*Ferry/m);
  expect(note("The Ferry")).not.toContain("readera-progress");
  await expect.poll(async () => (await shown()).find(text => text.includes("The Ferry"))).toMatch(/EPUB · 50 % · 2 quotes \| To Read \| Favorite$/);
  await look("6 connected");
  await openFrom("The Ferry");
  await expect.poll(() => note("The Ferry")).toMatch(/^status: reading-now\nfavorite: true$/m);
  await expect.poll(() => app.run(`return parseInt([...document.querySelectorAll(".ver-percent")].find(e => e.offsetParent)?.textContent)`)).toSatisfy((percent: number) => percent >= 45 && percent <= 51);
  await app.locate(only("The Ferry"));
  await isOn(only("The Ferry"));
  await app.press("Contents");
  await app.sheet(); // which slides in
  await app.press("Highlights");
  await app.until("the one without a place", `return document.querySelector(".ver-highlight-item.is-unplaced")?.textContent.includes("Not in this edition")`);
  await look("6 panel");
  await app.press("Close");
  await app.noSheet();
  await app.press("Library");

  // This one is opened before it is connected. Where the owner is in it stays.
  app.write("Books/Meadow.epub", epub({ title: "The Meadow", author: "Mara Ilves" }));
  await expect.poll(titles).toContain("The Meadow");
  await openFrom("The Meadow");
  await opened();
  await app.locate(only("The Meadow"));
  await app.press("Library");
  const meadow = async () => (await shown()).find(text => text.includes("The Meadow"));
  await expect.poll(meadow).toMatch(/EPUB · [1-4]\d % \| Reading Now$/);
  const place = await meadow();
  await app.run(`document.querySelector(".ver-connect-card").scrollIntoView()`);
  await app.press("Connect");
  await expect.poll(async () => (await app.notices()).join()).toContain("Connected The Meadow: 1 highlight placed. Your reading place in it stays as it was.");
  await expect.poll(meadow).toBe(place!.replace(" | Reading Now", " · 1 quote | Reading Now"));
  expect(note("The Meadow")).not.toContain("readera-progress");

  // Importing once more changes nothing of all this.
  const connected = notes();
  await preview();
  await app.press("Start import");
  expect((await report()).total).toEqual({ Found: total, Placed: 0, "Not placed": 0, "Already there": total });
  await app.press("Done");
  await app.noSheet();
  expect(notes()).toEqual(connected);
}, 300_000);

it.skipIf(process.env["DEVICE"] === "desktop")("reads a large vault in without holding up the owner", async () => {
  await start("phone", { files: {
    ...shelfOfBooks(40),
    "Books/A Long Novel.epub": epub({ title: "A Long Novel", author: "Mara Ilves", paragraphs: 150 }),
    "Books/Atlas.epub": epub({ title: "The Great Atlas", author: "Oskar Fell", size: 61 * 1024 * 1024 }),
  } });
  await app.run(`
    window.reads = [];
    window.paused = 0;
    const { library } = ${SERVICES}, { pause } = library, { vault } = app, { readBinary } = vault;
    library.pause = () => {
      const release = pause();
      let isOver = false;
      window.paused++;
      return () => { if (!isOver) window.paused--; isOver = true; release(); };
    };
    vault.readBinary = async file => {
      if (/^(epub|pdf)$/i.test(file.extension)) {
        window.reads.push({ path: file.path, paused: window.paused > 0 });
        await new Promise(resolve => setTimeout(resolve, 200)); // a slow disk, so that there is still something to read in
      }
      return readBinary.call(vault, file);
    };`);
  await openLibrary();
  await openFrom("A Long Novel");
  await opened();
  const count = () => app.run<number>(`return ${SERVICES}.library.books().filter(({ sha256 }) => sha256).length`);
  const early = await count();
  const swipe = app.swipe({ x: 200, y: 600 }, { x: 200, y: 250 }, 80);
  await app.until("the scrolling", `return window.paused > 0`);
  await swipe;
  await app.until("the reading to go on", `return !window.paused`);
  await expect.poll(count).toBe(41);
  expect(early).toBeLessThan(41);
  expect(await app.run(`return window.reads.filter(({ paused }) => paused).map(({ path }) => path)`)).toEqual(["Books/A Long Novel.epub"]);

  // On a phone, what is larger than 60 MB is known by its file's name until it is opened.
  expect(await app.run(`return window.reads.some(({ path }) => path === "Books/Atlas.epub")`)).toBe(false);
  await app.press("Library");
  await openFrom("Atlas");
  await app.until("the book", `return [...document.querySelectorAll(".ver-title")].some(e => e.offsetParent && e.textContent === "The Great Atlas")`);
  await app.until("its text", `return testing.has("Chapter 1")`);
  await app.press("Library");
  await expect.poll(titles).toContain("The Great Atlas");
});

it("finds the vault's books for an import that comes before anything else", async () => {
  await start("phone", { files: {
    "Books/download (1).epub": epub({ title: "The Harbour", author: "Mara Ilves" }),
    "ReadEra.bak": zipSync({ "library.json": strToU8(JSON.stringify({ docs: [
      { data: { doc_title: "The Harbour", doc_author: "Mara Ilves" }, citations: [{ note_body: only("The Harbour") }] }] })) }),
  } });
  expect(await app.command("import-readera")).toBe(true);
  await app.sheet();
  await press(".ver-import-vault-item");
  await app.until("the match", `return document.querySelector(".ver-import-select")?.value === "Books/download (1).epub"`);
  await look("8 preview");
});
