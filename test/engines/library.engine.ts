// The Library UI with real layout in both Chromium and WebKit (no `obsidian` import).
import { describe, expect, it } from "vitest";
import { ENGINES, openPage } from "./harness.ts";

const PHONE = { viewport: { width: 390, height: 844 }, hasTouch: true };

async function openLibraryPage(engine: (typeof ENGINES)[number], options: object = {}) {
  const harness = await openPage(engine, options);
  await harness.load("library.page.ts");
  await harness.page.waitForFunction(() => !!window.libraryTest && document.querySelectorAll(".ver-book-card, .ver-book-row").length > 0);
  return harness;
}

describe.each(ENGINES)("%s library UI", engine => {
  it("renders cover grid with real cover, generated covers, progress, and badges", async () => {
    const h = await openLibraryPage(engine);
    const info = await h.page.evaluate(() => ({
      cards: document.querySelectorAll(".ver-book-card").length,
      imgCount: document.querySelectorAll(".ver-cover-frame img").length,
      generatedCount: document.querySelectorAll(".ver-cover-generated").length,
      progressBars: document.querySelectorAll(".ver-book-progress").length,
      text: document.querySelector("#book")!.textContent!,
      overflow: document.documentElement.scrollWidth > window.innerWidth,
    }));
    expect(info.cards).toBe(3);
    expect(info.imgCount).toBe(1);
    expect(info.generatedCount).toBe(2);
    expect(info.progressBars).toBe(2);
    expect(info.text).toContain("64 %");
    expect(info.text).toContain("To Read");
    expect(info.text).toContain("Have Read");
    expect(info.overflow).toBe(false);
    expect(h.errors).toEqual([]);
    expect(h.requests).toEqual([]);
  });

  it("fits on a phone with no horizontal overflow and >= 44px controls", async () => {
    const h = await openLibraryPage(engine, PHONE);
    const check = await h.page.evaluate(() => {
      const overflow = document.querySelector(".ver-library")!.scrollWidth > window.innerWidth;
      const small = [...document.querySelectorAll<HTMLElement>(".ver-library-header button, .ver-shelf-tabs button, .ver-library-toolbar select, .ver-library-toolbar input[type='search']")]
        .filter(el => {
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0 && (r.height < 44 || (el.tagName === "BUTTON" && r.width < 44));
        })
        .map(el => el.outerHTML);
      return { overflow, small };
    });
    expect(check.overflow).toBe(false);
    expect(check.small).toEqual([]);
    expect(h.errors).toEqual([]);
  });

  it("shows every colour of the quotes' filter on a phone, without a swipe", async () => {
    const h = await openLibraryPage(engine, PHONE);
    await h.press("Quotes");
    const filters = () => h.page.evaluate(() => [...document.querySelectorAll<HTMLElement>(".ver-color-filters button, .ver-library-toolbar button, .ver-library-toolbar select")]
      .map(e => e.getBoundingClientRect()).filter(({ width }) => width).map(({ left, right, top, width, height }) => ({ left, right, top, width, height })));
    const shown = await filters();
    expect(shown).toHaveLength(8);
    expect(shown.every(({ left, right, width, height }) => left >= 0 && right <= 390 && width >= 44 && height >= 44)).toBe(true);
    expect(new Set(shown.map(({ top }) => Math.round(top))).size).toBe(2);
    expect(h.errors).toEqual([]);
  });

  it("filters, toggles list/grid, and persists choices across remount", async () => {
    const h = await openLibraryPage(engine);
    await h.press("List view");
    await expect.poll(() => h.page.evaluate(() => document.querySelectorAll(".ver-book-row").length)).toBe(3);

    await h.press("Favorites");
    await expect.poll(() => h.page.evaluate(() => document.querySelectorAll(".ver-book-row").length)).toBe(1);

    await h.page.evaluate(() => window.libraryTest.remount());
    await expect.poll(() => h.page.evaluate(() => ({
      rows: document.querySelectorAll(".ver-book-row").length,
      pressed: document.querySelector('.ver-shelf-tabs button[aria-pressed="true"]')?.textContent,
    }))).toEqual({ rows: 1, pressed: "Favorites" });
    expect(h.errors).toEqual([]);
  });

  it("opens a book on tap, and opens menu on action button, right-click, and touch long press without opening the book", async () => {
    const h = await openLibraryPage(engine, { hasTouch: true });

    // Action button menu -> Open book note
    await h.press("Actions for Field Manual");
    await h.sheet();
    await h.press("Open book note");
    await h.noSheet();
    await expect.poll(() => h.page.evaluate(() => window.libraryTest.openedNotes)).toEqual(["Book notes/Manual.md"]);

    // Right click menu -> Show in file list
    const cardBox = await h.page.locator('.ver-book-card[data-path="Books/Lighthouse.epub"] .ver-book-card-open').boundingBox();
    await h.page.mouse.click(cardBox!.x + cardBox!.width / 2, cardBox!.y + cardBox!.height / 2, { button: "right" });
    await h.sheet();
    await h.press("Show in file list");
    await h.noSheet();
    await expect.poll(() => h.page.evaluate(() => window.libraryTest.revealed)).toEqual(["Books/Lighthouse.epub"]);

    // Touch long-press opens menu without calling openBook
    const voyageBox = await h.page.locator('.ver-book-card[data-path="Books/Voyage.epub"] .ver-book-card-open').boundingBox();
    await h.longPress({ x: voyageBox!.x + voyageBox!.width / 2, y: voyageBox!.y + voyageBox!.height / 2 }, 650);
    await h.sheet();
    await expect.poll(() => h.page.evaluate(() => window.libraryTest.services.opened)).toEqual([]);
    await h.press("Have Read");
    await h.noSheet();

    // Regular click opens book
    await h.page.mouse.click(cardBox!.x + cardBox!.width / 2, cardBox!.y + cardBox!.height / 2);
    await expect.poll(() => h.page.evaluate(() => window.libraryTest.services.opened)).toEqual([["book", "Books/Lighthouse.epub"]]);
    expect(h.errors).toEqual([]);
  });

  it("connects a detached imported note via the banner", async () => {
    const h = await openLibraryPage(engine);
    await expect.poll(() => h.page.evaluate(() => document.querySelectorAll(".ver-connect-card").length)).toBe(1);
    expect(await h.page.evaluate(() => document.querySelector(".ver-connect-path")?.textContent)).toBe("Books/Voyage.epub");
    await h.press("Connect");
    await expect.poll(() => h.page.evaluate(() => document.querySelectorAll(".ver-connect-card").length)).toBe(0);
    expect(await h.page.evaluate(() => window.libraryTest.notices.some(n => n.includes("Connected")))).toBe(true);
    expect(h.errors).toEqual([]);
  });

  it("scrolls multiple connect cards and edition selector cleanly on a phone", async () => {
    const h = await openLibraryPage(engine, PHONE);
    await h.page.evaluate(() => {
      const { library, highlights } = window.libraryTest;
      const books = [
        ...library.books(),
        {
          path: "Books/VoyageEdition2.epub",
          format: "epub" as const,
          size: 1_000_000,
          added: Date.UTC(2026, 0, 6),
          title: "Quiet Voyage",
          author: "Ben Sample",
          language: "en",
          sha256: "d".repeat(64),
          cover: null,
          problem: null,
        },
      ];
      library.set(books);
      for (let i = 0; i < 9; i++) {
        highlights.all.push({
          path: `Book notes/Extra${i}.md`,
          sha256: null,
          bookPath: null,
          title: "Field Manual",
          author: "Alice Example",
          shelf: null,
          favorite: false,
          highlights: [
            {
              id: `extra-${i}`,
              quote: "the lamp",
              comment: "",
              color: "yellow",
              at: null,
              pos: null,
              before: "",
              after: "",
              chapter: null,
              created: "2026-06-21T10:00:00Z",
            },
          ],
          problems: [],
        });
      }
      highlights.changed(null);
    });

    await expect.poll(() => h.page.evaluate(() => document.querySelectorAll(".ver-connect-card").length)).toBe(10);

    // Zero horizontal overflow, controls >= 44px, and connect list inside the scroll container
    const layout = await h.page.evaluate(() => {
      const scroll = document.querySelector<HTMLElement>(".ver-library-scroll")!;
      const overflow = document.querySelector(".ver-library")!.scrollWidth > window.innerWidth;
      const insideScroll = !!scroll.querySelector(".ver-connect-list");
      const canScroll = scroll.scrollHeight > scroll.clientHeight;
      const small = [...document.querySelectorAll<HTMLElement>(".ver-connect-select, .ver-connect-actions button")]
        .filter(el => {
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0 && r.height < 44;
        })
        .map(el => el.outerHTML);
      return { overflow, insideScroll, canScroll, small };
    });
    expect(layout.overflow).toBe(false);
    expect(layout.insideScroll).toBe(true);
    expect(layout.canScroll).toBe(true);
    expect(layout.small).toEqual([]);

    // Can scroll to the book list below all 10 connect cards
    const lastBookCard = h.page.locator('.ver-book-card[data-path="Books/VoyageEdition2.epub"]');
    await lastBookCard.scrollIntoViewIfNeeded();
    expect(await lastBookCard.isVisible()).toBe(true);

    // Pick second edition in the selector for Quiet Voyage and connect
    const select = h.page.locator('select[aria-label="Choose book for Quiet Voyage"]');
    await select.scrollIntoViewIfNeeded();
    await select.selectOption("Books/VoyageEdition2.epub");
    const voyageCard = h.page.locator(".ver-connect-card").filter({ hasText: "Quiet Voyage" });
    await voyageCard.getByRole("button", { name: "Connect" }).click();

    await expect.poll(() => h.page.evaluate(() => {
      const note = window.libraryTest.highlights.all.find(n => n.path === "Book notes/DetachedVoyage.md");
      return note?.bookPath ?? null;
    })).toBe("Books/VoyageEdition2.epub");
    expect(h.errors).toEqual([]);
  });

  it("displays and filters quotes, opens passages and detached notes, and triggers import", async () => {
    const h = await openLibraryPage(engine);
    await h.press("Quotes");
    await expect.poll(() => h.page.evaluate(() => document.querySelectorAll(".ver-quote-card").length)).toBe(4);

    const pdf = h.page.locator('[data-highlight-id="hl-red-1"]');
    expect(await pdf.locator(".ver-quote-footer").textContent()).toContain("Pages 4–5 · Basics");
    expect(await pdf.locator(".ver-quote-text").textContent()).toBe("Check the compass before setting out.");

    // Filter by Red
    await h.press("Red");
    await expect.poll(() => h.page.evaluate(() => document.querySelectorAll(".ver-quote-card").length)).toBe(1);
    await h.page.locator(".ver-quote-card").click();
    await expect.poll(() => h.page.evaluate(() => window.libraryTest.services.opened)).toEqual([["book", "Books/FieldManual.pdf", { highlight: "hl-red-1" }]]);

    // Filter by Yellow (detached book) -> opens note + notifies
    await h.press("Yellow");
    await expect.poll(() => h.page.evaluate(() => document.querySelectorAll(".ver-quote-card").length)).toBe(1);
    await h.page.locator(".ver-quote-card").click();
    await expect.poll(() => h.page.evaluate(() => window.libraryTest.openedNotes)).toEqual(["Book notes/MissingBook.md"]);
    expect(await h.page.evaluate(() => window.libraryTest.notices.some(n => n.includes("isn't in the vault")))).toBe(true);

    // Menu -> Import from ReadEra
    await h.press("Library menu");
    await h.sheet();
    await h.press("Import from ReadEra");
    await h.noSheet();
    await expect.poll(() => h.page.evaluate(() => window.libraryTest.services.opened)).toContainEqual(["import"]);
    expect(h.errors).toEqual([]);
    expect(h.requests).toEqual([]);
  });
});
