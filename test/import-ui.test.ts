// @vitest-environment jsdom
// UI tests for the ReadEra import sheet.
import { strToU8, zipSync } from "fflate";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openImportSheet } from "../src/import/sheet";
import { sha256Hex } from "../src/shared";
import { BOOK, fakeServices, libraryBook } from "./fakes";

const toArrayBuffer = (bytes: Uint8Array): ArrayBuffer =>
  bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;

const FAKE_BYTES = toArrayBuffer(strToU8("ui-test-book"));
const FAKE_SHA = await sha256Hex(FAKE_BYTES);

const makeBak = (json: unknown): ArrayBuffer =>
  toArrayBuffer(zipSync({ "library.json": strToU8(JSON.stringify(json)) }));

const buttonByText = (text: string) =>
  [...document.querySelectorAll<HTMLButtonElement>(".ver-sheet button")].find(b => b.textContent?.trim() === text);

afterEach(() => {
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

describe("openImportSheet", () => {
  it("walks through choose, preview (uncertain first + copy structure), and report", async () => {
    const services = fakeServices();
    const vaultBook = libraryBook({ path: "Books/lighthouse.epub", title: BOOK.title, author: BOOK.author, sha256: FAKE_SHA });
    const otherBook = libraryBook({ path: "Books/uncertain.epub", title: "Mystery", author: "Different", sha256: "b".repeat(64) });
    services.library.set([vaultBook, otherBook]);

    const bak = makeBak({
      docs: [
        {
          data: { doc_title: BOOK.title, doc_author: BOOK.author, doc_position: 0.3 },
          citations: [{ note_body: "The boat put in at dusk.", note_extra: "SECRET_COMMENT" }],
        },
        {
          data: { doc_title: "Mystery", doc_author: "Unknown" },
          citations: [{ note_body: "SECRET_QUOTE" }],
        },
      ],
    });

    const copied: string[] = [];
    const notices: string[] = [];
    const sheet = openImportSheet({
      container: document.body,
      services,
      listVaultBackups: () => [{ path: "Backups/readera.bak", name: "readera.bak", size: bak.byteLength }],
      readVaultFile: async () => bak,
      readBook: async () => FAKE_BYTES,
      copyText: async text => { copied.push(text); },
      notify: message => { notices.push(message); },
    });

    // Choose stage lists the vault backup.
    const vaultItem = [...document.querySelectorAll<HTMLButtonElement>(".ver-import-vault-item")][0]!;
    expect(vaultItem.textContent).toContain("readera.bak");
    vaultItem.click();

    await vi.waitFor(() => expect(buttonByText("Start import")).toBeTruthy());

    // Uncertain match is listed first and clearly marked.
    const titles = [...document.querySelectorAll(".ver-import-book-title")].map(e => e.textContent);
    expect(titles).toEqual(["Mystery", BOOK.title]);
    expect(document.querySelector(".ver-import-badge.is-uncertain")?.textContent).toBe("Check match");

    // Change the uncertain match to "Not in vault".
    const firstSelect = document.querySelector<HTMLSelectElement>(".ver-import-select")!;
    firstSelect.value = "";
    firstSelect.dispatchEvent(new Event("change"));

    // Copy backup structure copies only field names and types, zero actual values.
    buttonByText("Copy backup structure")!.click();
    await vi.waitFor(() => expect(copied).toHaveLength(1));
    expect(copied[0]).not.toContain("SECRET_QUOTE");
    expect(copied[0]).not.toContain("SECRET_COMMENT");
    expect(copied[0]).toContain("note_body");
    expect(notices.at(-1)).toContain("Copied backup structure");

    // Run the import and verify report totals.
    buttonByText("Start import")!.click();
    await vi.waitFor(() => expect(buttonByText("Done")).toBeTruthy());
    const stats = [...document.querySelectorAll(".ver-import-stat")].map(s => [
      s.querySelector(".ver-import-stat-label")?.textContent,
      s.querySelector(".ver-import-stat-value")?.textContent,
    ]);
    expect(stats).toEqual([
      ["Found", "2"],
      ["Placed", "1"],
      ["Not placed", "1"],
      ["Already there", "0"],
    ]);
    expect(services.highlights.all).toHaveLength(2);
    expect(services.highlights.all.some(note => note.sha256 === null)).toBe(true);

    sheet.destroy();
  });

  it("cancels safely between books when Cancel or close is pressed during import", async () => {
    const services = fakeServices();
    let resolveFirst!: (ids: string[]) => void;
    vi.spyOn(services.highlights, "addDetached").mockImplementationOnce(
      () => new Promise(resolve => { resolveFirst = resolve; }),
    );
    const bak = makeBak({
      docs: [
        { data: { doc_title: "First" }, citations: [{ note_body: "One" }] },
        { data: { doc_title: "Second" }, citations: [{ note_body: "Two" }] },
      ],
    });
    const sheet = openImportSheet({
      container: document.body,
      services,
      listVaultBackups: () => [{ path: "b.bak", name: "b.bak", size: bak.byteLength }],
      readVaultFile: async () => bak,
      readBook: async () => new ArrayBuffer(0),
      copyText: async () => {},
      notify: () => {},
    });

    document.querySelector<HTMLButtonElement>(".ver-import-vault-item")!.click();
    await vi.waitFor(() => expect(buttonByText("Start import")).toBeTruthy());
    buttonByText("Start import")!.click();
    await vi.waitFor(() => expect(resolveFirst).toBeTypeOf("function"));

    // Closing while importing cancels and keeps sheet open so the report is shown.
    expect(await sheet.close()).toBe(false);
    resolveFirst(["id1"]);
    await vi.waitFor(() => expect(buttonByText("Done")).toBeTruthy());
    expect(document.querySelector(".ver-import-intro")?.textContent).toContain("cancelled");
    expect(services.highlights.all).toHaveLength(0);
    sheet.destroy();
  });

  it("F1: keeps independent match selectors for distinct numeric doc_ids sharing a filename", async () => {
    const services = fakeServices();
    const vaultBook = libraryBook({ path: "Books/shared.epub", title: BOOK.title, author: BOOK.author, sha256: FAKE_SHA });
    services.library.set([vaultBook]);

    const bak = makeBak({
      docs: [
        { data: { doc_id: 1, doc_title: "First Copy", doc_file_name: "shared.epub" }, citations: [{ note_body: "Quote A", note_extra: "A" }] },
        { data: { doc_id: 2, doc_title: "Second Copy", doc_file_name: "shared.epub" }, citations: [{ note_body: "Quote B", note_extra: "B" }] },
      ],
    });
    const sheet = openImportSheet({
      container: document.body,
      services,
      listVaultBackups: () => [{ path: "shared.bak", name: "shared.bak", size: bak.byteLength }],
      readVaultFile: async () => bak,
      readBook: async () => FAKE_BYTES,
      copyText: async () => {},
      notify: () => {},
    });

    document.querySelector<HTMLButtonElement>(".ver-import-vault-item")!.click();
    await vi.waitFor(() => expect(buttonByText("Start import")).toBeTruthy());

    const selects = [...document.querySelectorAll<HTMLSelectElement>(".ver-import-select")];
    expect(selects).toHaveLength(2);
    selects[0]!.value = "";
    selects[0]!.dispatchEvent(new Event("change"));

    buttonByText("Start import")!.click();
    await vi.waitFor(() => expect(buttonByText("Done")).toBeTruthy());
    expect(services.highlights.all).toHaveLength(2);
    expect(services.highlights.all.filter(n => n.sha256 === null)).toHaveLength(1);
    expect(services.highlights.all.filter(n => n.sha256 === FAKE_SHA)).toHaveLength(1);
    sheet.destroy();
  });

  it("F9: does not claim detached highlights were saved when addDetached fails", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const services = fakeServices();
    vi.spyOn(services.highlights, "addDetached").mockRejectedValueOnce(new Error("Adding a book without a file isn't built yet."));
    const bak = makeBak({
      docs: [{ data: { doc_title: "Missing Book" }, citations: [{ note_body: "Quote" }] }],
    });
    const sheet = openImportSheet({
      container: document.body,
      services,
      listVaultBackups: () => [{ path: "missing.bak", name: "missing.bak", size: bak.byteLength }],
      readVaultFile: async () => bak,
      readBook: async () => FAKE_BYTES,
      copyText: async () => {},
      notify: () => {},
    });

    document.querySelector<HTMLButtonElement>(".ver-import-vault-item")!.click();
    await vi.waitFor(() => expect(buttonByText("Start import")).toBeTruthy());
    buttonByText("Start import")!.click();
    await vi.waitFor(() => expect(buttonByText("Done")).toBeTruthy());

    expect(document.querySelector(".ver-import-note")).toBeNull();
    expect(document.querySelector(".ver-import-error")?.textContent).toContain("isn't built yet");
    sheet.destroy();
  });

  it("F22: updates preview in place on background library changes without losing selector focus or manual choices", async () => {
    const services = fakeServices();
    const uncertainBook = libraryBook({ path: "Books/mystery.epub", title: "Mystery", author: "Different", sha256: "a".repeat(64) });
    const indexedLaterUnindexed = libraryBook({ path: "Books/later.epub", title: "", author: "", sha256: null });
    const earlierUnrelatedBook = libraryBook({ path: "Books/aaa-unrelated.epub", title: "Earlier Unrelated", author: "Other", sha256: "e".repeat(64) });
    const unrelatedBook = libraryBook({ path: "Books/unrelated.epub", title: "Unrelated", author: "Someone", sha256: "c".repeat(64) });
    const indexedLater = libraryBook({ path: "Books/later.epub", title: "Indexed Later", author: "Later Author", sha256: "d".repeat(64) });
    services.library.set([uncertainBook, indexedLaterUnindexed]);

    const bak = makeBak({
      docs: [
        { data: { doc_title: "Mystery", doc_author: "Unknown" }, citations: [{ note_body: "Quote 1" }] },
        { data: { doc_title: "Indexed Later", doc_author: "Later Author" }, citations: [{ note_body: "Quote 2" }] },
      ],
    });

    const sheet = openImportSheet({
      container: document.body,
      services,
      listVaultBackups: () => [{ path: "f22.bak", name: "f22.bak", size: bak.byteLength }],
      readVaultFile: async () => bak,
      readBook: async () => FAKE_BYTES,
      copyText: async () => {},
      notify: () => {},
    });

    document.querySelector<HTMLButtonElement>(".ver-import-vault-item")!.click();
    await vi.waitFor(() => expect(buttonByText("Start import")).toBeTruthy());

    const cards = [...document.querySelectorAll<HTMLElement>(".ver-import-book")];
    const selects = [...document.querySelectorAll<HTMLSelectElement>(".ver-import-select")];
    expect(selects).toHaveLength(2);
    const [select0, select1] = [selects[0]!, selects[1]!];
    const card1 = cards[1]!;

    select0.focus();
    expect(document.activeElement).toBe(select0);
    expect(select0.value).toBe(uncertainBook.path);
    expect(card1.querySelector(".ver-import-badge")?.textContent).toBe("Not in vault");

    // Background library indexing adds unrelated books, including one sorting before the selected option.
    services.library.set([earlierUnrelatedBook, uncertainBook, indexedLaterUnindexed, unrelatedBook]);
    expect(select0.isConnected).toBe(true);
    expect(select1.isConnected).toBe(true);
    expect(document.activeElement).toBe(select0);
    expect(select0.value).toBe(uncertainBook.path);
    expect([...select0.options].map(o => o.value)).toContain(earlierUnrelatedBook.path);
    expect([...select0.options].map(o => o.value)).toContain(unrelatedBook.path);

    // Manually change select0 while keeping focus on it, then finish indexing book 2.
    select0.value = "";
    select0.dispatchEvent(new Event("change"));
    services.library.set([earlierUnrelatedBook, uncertainBook, indexedLater, unrelatedBook]);

    expect(select0.isConnected).toBe(true);
    expect(document.activeElement).toBe(select0);
    expect(select0.value).toBe("");
    expect(select1.isConnected).toBe(true);
    expect(select1.value).toBe(indexedLater.path);
    expect(card1.querySelector(".ver-import-badge")).toBeNull();

    sheet.destroy();
  });

  it("F22: keeps focused row badge and reason consistent while holding its selection", async () => {
    const services = fakeServices();
    const unmatchedBook = libraryBook({ path: "Books/target.epub", title: "", author: "", sha256: null });
    const matchedBook = libraryBook({ path: "Books/target.epub", title: "Target Book", author: "Target Author", sha256: "f".repeat(64) });
    services.library.set([unmatchedBook]);

    const bak = makeBak({
      docs: [
        { data: { doc_title: "Target Book", doc_author: "Target Author" }, citations: [{ note_body: "Quote" }] },
      ],
    });

    const sheet = openImportSheet({
      container: document.body,
      services,
      listVaultBackups: () => [{ path: "f22-consistent.bak", name: "f22-consistent.bak", size: bak.byteLength }],
      readVaultFile: async () => bak,
      readBook: async () => FAKE_BYTES,
      copyText: async () => {},
      notify: () => {},
    });

    document.querySelector<HTMLButtonElement>(".ver-import-vault-item")!.click();
    await vi.waitFor(() => expect(buttonByText("Start import")).toBeTruthy());

    const card = document.querySelector<HTMLElement>(".ver-import-book")!;
    const select = document.querySelector<HTMLSelectElement>(".ver-import-select")!;
    expect(select.value).toBe("");
    expect(card.className).toContain("is-none");
    expect(card.querySelector(".ver-import-badge")?.textContent).toBe("Not in vault");

    // Focus the selector before background indexing finds a certain match.
    select.focus();
    services.library.set([matchedBook]);

    expect(select.isConnected).toBe(true);
    expect(document.activeElement).toBe(select);
    expect(select.value).toBe("");
    expect([...select.options].some(o => o.value === matchedBook.path && o.textContent?.includes("Target Book"))).toBe(true);
    expect(card.className).toContain("is-none");
    expect(card.querySelector(".ver-import-badge")?.textContent).toBe("Not in vault");
    expect(card.querySelector(".ver-import-book-reason")?.textContent).toBe("Not found in vault");

    // Once focus moves away, the next library update adopts the certain match and updates the card.
    buttonByText("Copy backup structure")!.focus();
    services.library.set([matchedBook]);

    expect(select.value).toBe(matchedBook.path);
    expect(card.className).toContain("is-certain");
    expect(card.querySelector(".ver-import-badge")).toBeNull();
    expect(card.querySelector(".ver-import-book-reason")?.textContent).toBe("Matched by title and author");

    sheet.destroy();
  });

  it("F23: keeps initial match ordering path-sorted and never switches an ambiguous target on unrelated updates", async () => {
    const services = fakeServices();
    const zBook = libraryBook({ path: "Z/same.epub", title: "Same", author: "Author", sha256: "1".repeat(64) });
    const aBook = libraryBook({ path: "A/same.epub", title: "Same", author: "Author", sha256: "2".repeat(64) });
    const otherPdf = libraryBook({ path: "other.pdf", format: "pdf", title: "Other", author: "Someone", sha256: "3".repeat(64) });
    services.library.set([zBook, aBook]);

    const bak = makeBak({
      docs: [
        { data: { doc_title: "Same", doc_author: "Author", doc_file_name: "same.epub" }, citations: [{ note_body: "Quote" }] },
      ],
    });

    const sheet = openImportSheet({
      container: document.body,
      services,
      listVaultBackups: () => [{ path: "f23.bak", name: "f23.bak", size: bak.byteLength }],
      readVaultFile: async () => bak,
      readBook: async () => FAKE_BYTES,
      copyText: async () => {},
      notify: () => {},
    });

    document.querySelector<HTMLButtonElement>(".ver-import-vault-item")!.click();
    await vi.waitFor(() => expect(buttonByText("Start import")).toBeTruthy());

    const select = document.querySelector<HTMLSelectElement>(".ver-import-select")!;
    expect(select.value).toBe(aBook.path);

    // Adding an unrelated file must keep the connected selector on the exact same target path.
    services.library.set([zBook, aBook, otherPdf]);
    expect(select.isConnected).toBe(true);
    expect(select.value).toBe(aBook.path);

    sheet.destroy();
  });

  it("F23: never silently switches a valid target when an earlier-sorting duplicate arrives, and clears it if removed", async () => {
    const services = fakeServices();
    const zBook = libraryBook({ path: "Z/same.epub", title: "Same", author: "Author", sha256: "1".repeat(64) });
    const aBook = libraryBook({ path: "A/same.epub", title: "Same", author: "Author", sha256: "2".repeat(64) });
    services.library.set([zBook]);

    const bak = makeBak({
      docs: [
        { data: { doc_title: "Same", doc_author: "Author", doc_file_name: "same.epub" }, citations: [{ note_body: "Quote" }] },
      ],
    });

    const sheet = openImportSheet({
      container: document.body,
      services,
      listVaultBackups: () => [{ path: "f23-dup.bak", name: "f23-dup.bak", size: bak.byteLength }],
      readVaultFile: async () => bak,
      readBook: async () => FAKE_BYTES,
      copyText: async () => {},
      notify: () => {},
    });

    document.querySelector<HTMLButtonElement>(".ver-import-vault-item")!.click();
    await vi.waitFor(() => expect(buttonByText("Start import")).toBeTruthy());

    const card = document.querySelector<HTMLElement>(".ver-import-book")!;
    const select = document.querySelector<HTMLSelectElement>(".ver-import-select")!;
    expect(select.value).toBe(zBook.path);

    // Adding an earlier-sorting duplicate must keep Z/same.epub selected and flag the match as uncertain.
    services.library.set([zBook, aBook]);
    expect(select.isConnected).toBe(true);
    expect(select.value).toBe(zBook.path);
    expect([...select.options].map(o => o.value)).toContain(aBook.path);
    expect(card.querySelector(".ver-import-badge")?.textContent).toBe("Check match");

    // Removing the previously selected file clears selection instead of jumping to A/same.epub.
    services.library.set([aBook]);
    expect(select.isConnected).toBe(true);
    expect(select.value).toBe("");
    expect(card.querySelector(".ver-import-badge")?.textContent).toBe("Not in vault");
    expect(card.querySelector(".ver-import-book-reason")?.textContent).toBe("Previously selected file is no longer in vault");

    sheet.destroy();
  });

  it("F25: downgrades a previously certain match when updated library metadata no longer matches", async () => {
    const services = fakeServices();
    const initialTarget = libraryBook({ path: "target.epub", title: "First", author: "Writer", sha256: "1".repeat(64) });
    const changedTarget = libraryBook({ path: "target.epub", title: "Unrelated", author: "Someone", sha256: "1".repeat(64) });
    const realBook = libraryBook({ path: "real.epub", title: "First", author: "Writer", sha256: "2".repeat(64) });
    services.library.set([initialTarget]);

    const bak = makeBak({
      docs: [
        { data: { doc_title: "First", doc_author: "Writer" }, citations: [{ note_body: "Quote" }] },
      ],
    });

    const sheet = openImportSheet({
      container: document.body,
      services,
      listVaultBackups: () => [{ path: "f25.bak", name: "f25.bak", size: bak.byteLength }],
      readVaultFile: async () => bak,
      readBook: async () => FAKE_BYTES,
      copyText: async () => {},
      notify: () => {},
    });

    document.querySelector<HTMLButtonElement>(".ver-import-vault-item")!.click();
    await vi.waitFor(() => expect(buttonByText("Start import")).toBeTruthy());

    const card = document.querySelector<HTMLElement>(".ver-import-book")!;
    const select = document.querySelector<HTMLSelectElement>(".ver-import-select")!;
    expect(select.value).toBe("target.epub");
    expect(card.className).toContain("is-certain");
    expect(card.querySelector(".ver-import-badge")).toBeNull();
    expect(card.querySelector(".ver-import-book-reason")?.textContent).toBe("Matched by title and author");

    // Updating target.epub to unrelated metadata must downgrade the retained match.
    services.library.set([changedTarget]);
    expect(select.isConnected).toBe(true);
    expect(select.value).toBe("target.epub");
    expect(card.className).not.toContain("is-certain");
    expect(card.className).toContain("is-uncertain");
    expect(card.querySelector(".ver-import-badge")?.textContent).toBe("Check match");
    expect(card.querySelector(".ver-import-book-reason")?.textContent).toBe("Selected file no longer matches; please verify");
    expect(document.querySelector(".ver-import-summary .ver-import-muted")?.textContent).toContain("1 uncertain match");

    // Adding a matching real.epub must not silently switch target.epub or restore is-certain.
    services.library.set([changedTarget, realBook]);
    expect(select.isConnected).toBe(true);
    expect(select.value).toBe("target.epub");
    expect(card.className).not.toContain("is-certain");
    expect(card.className).toContain("is-uncertain");
    expect(card.querySelector(".ver-import-book-reason")?.textContent).toBe("Selected file no longer matches; please verify");

    sheet.destroy();
  });

  it("F26: keeps a row cleared after its selected file disappears even on subsequent unrelated library updates", async () => {
    const services = fakeServices();
    const zBook = libraryBook({ path: "Z/same.epub", title: "Same", author: "Author", sha256: "1".repeat(64) });
    const aBook = libraryBook({ path: "A/same.epub", title: "Same", author: "Author", sha256: "2".repeat(64) });
    const otherPdf = libraryBook({ path: "other.pdf", format: "pdf", title: "Other", author: "Someone", sha256: "3".repeat(64) });
    services.library.set([zBook]);

    const bak = makeBak({
      docs: [
        { data: { doc_title: "Same", doc_author: "Author", doc_file_name: "same.epub" }, citations: [{ note_body: "Quote" }] },
      ],
    });

    const sheet = openImportSheet({
      container: document.body,
      services,
      listVaultBackups: () => [{ path: "f26.bak", name: "f26.bak", size: bak.byteLength }],
      readVaultFile: async () => bak,
      readBook: async () => FAKE_BYTES,
      copyText: async () => {},
      notify: () => {},
    });

    document.querySelector<HTMLButtonElement>(".ver-import-vault-item")!.click();
    await vi.waitFor(() => expect(buttonByText("Start import")).toBeTruthy());

    const card = document.querySelector<HTMLElement>(".ver-import-book")!;
    const select = document.querySelector<HTMLSelectElement>(".ver-import-select")!;
    expect(select.value).toBe(zBook.path);

    services.library.set([zBook, aBook]);
    expect(select.value).toBe(zBook.path);
    expect(card.querySelector(".ver-import-badge")?.textContent).toBe("Check match");

    services.library.set([aBook]);
    expect(select.value).toBe("");
    expect(card.querySelector(".ver-import-badge")?.textContent).toBe("Not in vault");

    // Subsequent unrelated update must NOT auto-select A/same.epub.
    services.library.set([aBook, otherPdf]);
    expect(select.isConnected).toBe(true);
    expect(select.value).toBe("");
    expect(card.querySelector(".ver-import-badge")?.textContent).toBe("Not in vault");
    expect(card.querySelector(".ver-import-book-reason")?.textContent).toBe("Previously selected file is no longer in vault");

    sheet.destroy();
  });
});
