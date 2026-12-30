// The import from ReadEra. Backups here are made up: a real one is never committed.
import { strToU8, zipSync } from "fflate";
import { describe, expect, it, vi } from "vitest";
import { describeStructure, mapColor, parseBackup, parseTimestamp, readBackupZip } from "../src/import/backup";
import { matchBooks } from "../src/import/match";
import { runImport } from "../src/import/run";
import { sha256Hex } from "../src/shared";
import { BOOK, FakeBookFile, fakeServices, libraryBook } from "./fakes";

vi.mock("obsidian", () => ({
  Notice: class { message: string; constructor(message: string) { this.message = message; } },
  TFile: class { path = ""; name = ""; extension = ""; stat = { size: 0 }; },
}));
const { registerImport } = await import("../src/import");

it("touches nothing until started and registers the import-readera command", () => {
  const services = fakeServices();
  const addCommand = vi.fn();
  const register = vi.fn();
  registerImport({ addCommand, register, app: { workspace: {}, vault: { getFiles: () => [] } } } as never, services);
  expect(addCommand).toHaveBeenCalledWith(expect.objectContaining({ id: "import-readera", name: "Import from ReadEra backup" }));
  expect(register).toHaveBeenCalledOnce();
  expect(services.highlights.all).toEqual([]);
  expect(services.opened).toEqual([]);
});

const toArrayBuffer = (bytes: Uint8Array): ArrayBuffer =>
  bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;

const makeBak = (json: unknown, entryPath = "library.json"): ArrayBuffer =>
  toArrayBuffer(zipSync({ [entryPath]: strToU8(typeof json === "string" ? json : JSON.stringify(json)) }));

const BOOK_SHA = await sha256Hex(strToU8("synthetic-book-bytes").buffer as ArrayBuffer);
const BOOK_BYTES = toArrayBuffer(strToU8("synthetic-book-bytes"));

describe("readBackupZip", () => {
  it("reads library.json from the root or a nested folder", async () => {
    const payload = { docs: [{ data: { doc_file_name_title: "Test.epub" }, citations: [] }] };
    expect(await readBackupZip(makeBak(payload))).toEqual(payload);
    expect(await readBackupZip(makeBak(payload, "backup/nested/Library.JSON"))).toEqual(payload);
  });

  it("handles a UTF-8 BOM in library.json", async () => {
    const payload = { docs: [] };
    expect(await readBackupZip(makeBak("\ufeff" + JSON.stringify(payload)))).toEqual(payload);
  });

  it("rejects empty, invalid zip, missing library.json, and invalid JSON", async () => {
    await expect(readBackupZip(new ArrayBuffer(0))).rejects.toThrow(/empty/i);
    await expect(readBackupZip(toArrayBuffer(strToU8("not a zip")))).rejects.toThrow(/zip/i);
    await expect(readBackupZip(toArrayBuffer(zipSync({ "other.txt": strToU8("hi") })))).rejects.toThrow(/library\.json/i);
    await expect(readBackupZip(makeBak("{bad json"))).rejects.toThrow(/JSON/i);
  });
});

describe("describeStructure", () => {
  it("outputs only recursive field names and value types with zero actual values", () => {
    const sentinelHash = "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90";
    const sample = {
      version: 42,
      docs: [
        {
          data: {
            doc_file_name_title: "SECRET_TITLE_XYZ.epub",
            doc_authors: "SECRET_AUTHOR_XYZ",
            doc_last_read_time: 1735400000000,
            doc_have_read_time: 0,
            doc_sha256: sentinelHash,
            favorite: true,
            extra: null,
          },
          citations: [
            {
              note_body: "SECRET_QUOTE_TEXT_XYZ",
              note_extra: "SECRET_COMMENT_TEXT_XYZ",
              note_page: 17,
              note_index: 0.35,
              note_color: "#3ecf5e",
            },
            {
              note_body: "ANOTHER_SECRET_QUOTE",
              note_page: null,
              note_color: 123456,
              optional_flag: false,
            },
          ],
          uris: [{ path: "/storage/emulated/0/Download/SECRET_FILE.epub" }],
        },
        {
          data: {
            doc_file_name_title: "SECOND_SECRET_TITLE",
            doc_have_read_time: null,
          },
          citations: [],
        },
      ],
      lookup: {
        "/private/path/to/secret.pdf": { opened: true },
        "Secret.epub": 1,
        "secret.pdf": 2,
        "MySecretTitle": 3,
        "my-secret-slug": 4,
        [sentinelHash]: 999,
      },
      emptyArray: [],
    };

    const output = describeStructure(sample);
    const schema = JSON.parse(output);

    expect(schema).toEqual({
      "<key>": "array | object",
      docs: [
        {
          citations: [
            {
              "<key>": "boolean",
              note_body: "string",
              note_color: "number | string",
              note_extra: "string",
              note_index: "number",
              note_page: "null | number",
            },
          ],
          data: {
            doc_authors: "string",
            doc_file_name_title: "string",
            doc_have_read_time: "null | number",
            doc_last_read_time: "number",
            doc_sha256: "string",
            extra: "null",
            favorite: "boolean",
          },
          uris: [{ path: "string" }],
        },
      ],
      version: "number",
    });

    for (const secret of [
      "SECRET_TITLE_XYZ",
      "SECOND_SECRET_TITLE",
      "SECRET_AUTHOR_XYZ",
      "SECRET_QUOTE_TEXT_XYZ",
      "ANOTHER_SECRET_QUOTE",
      "SECRET_COMMENT_TEXT_XYZ",
      "SECRET_FILE",
      "Secret.epub",
      "secret.pdf",
      "MySecretTitle",
      "my-secret-slug",
      "lookup",
      "emptyArray",
      "optional_flag",
      "/private/path",
      sentinelHash,
      "1735400000000",
      "42",
      "17",
      "0.35",
      "#3ecf5e",
      "123456",
      "999",
      "true",
      "false",
    ]) {
      expect(output).not.toContain(secret);
    }
  });

  it("F6: collapses non-allowlisted snake_case and camelCase lookup keys to <key>", () => {
    const output = describeStructure({ lookup: { privateDiary: 1, my_secret_title: 2 } });
    expect(output).not.toContain("privateDiary");
    expect(output).not.toContain("my_secret_title");
    expect(output).not.toContain("lookup");
    expect(JSON.parse(output)).toEqual({ "<key>": { "<key>": "number" } });
  });

  it("F6: collapses keys matching loose English prefixes while preserving schema fields", () => {
    const leaked = [
      "sharon",
      "colin_smith",
      "markTwain",
      "haven",
      "lastWill",
      "dateOfBirth",
      "favorite_secret_book",
      "book_secret_diary",
      "tagPrivate",
    ];
    const allowed = {
      lastReadTime: 1,
      pageCount: 2,
      is_favorite: true,
      file_name: "x",
      doc_custom_field: "y",
      note_cfi: "z",
      sha256: "h",
    };
    const input = Object.fromEntries([
      ...leaked.map(key => [key, "secret-value"]),
      ...Object.entries(allowed),
    ]);
    const output = describeStructure(input);
    for (const key of leaked) expect(output).not.toContain(key);
    expect(JSON.parse(output)).toEqual({
      "<key>": "string",
      doc_custom_field: "string",
      file_name: "string",
      is_favorite: "boolean",
      lastReadTime: "number",
      note_cfi: "string",
      pageCount: "number",
      sha256: "string",
    });
  });
});

describe("mapColor & parseTimestamp", () => {
  it("maps named, hex, rgb, and Android 32-bit ARGB colours to the nearest reader colour", () => {
    expect(mapColor("yellow")).toBe("yellow");
    expect(mapColor("amber")).toBe("yellow");
    expect(mapColor("mint")).toBe("green");
    expect(mapColor("cyan")).toBe("blue");
    expect(mapColor("pink")).toBe("red");
    expect(mapColor("violet")).toBe("purple");
    expect(mapColor("#3ecf5e")).toBe("green");
    expect(mapColor("#ff3da5ff")).toBe("blue");
    expect(mapColor("0xFFFF5C5C")).toBe("red");
    expect(mapColor("rgb(176, 115, 255)")).toBe("purple");
    expect(mapColor("rgba(255, 208, 0, 0.4)")).toBe("yellow");
    // Signed Android ARGB for #3ecf5e (0xFF3ECF5E | 0)
    expect(mapColor(0xff3ecf5e | 0)).toBe("green");
    // Unsigned small ints are not treated as ARGB colours
    expect(mapColor(3)).toBe("yellow");
    expect(mapColor("unknown-colour")).toBe("yellow");
    expect(mapColor("constructor")).toBe("yellow");
    expect(mapColor("toString")).toBe("yellow");
    expect(mapColor("__proto__")).toBe("yellow");
    expect(mapColor(null)).toBe("yellow");
  });

  it("parses valid timestamps and rejects zero/invalid ones", () => {
    expect(parseTimestamp(1735400000000)).toBe("2024-12-28T15:33:20Z");
    expect(parseTimestamp(1735400000)).toBe("2024-12-28T15:33:20Z");
    expect(parseTimestamp("2025-05-01T12:30:45.123Z")).toBe("2025-05-01T12:30:45Z");
    expect(parseTimestamp(0)).toBeNull();
    expect(parseTimestamp(-100)).toBeNull();
    expect(parseTimestamp("")).toBeNull();
    expect(parseTimestamp("not-a-date")).toBeNull();
    expect(parseTimestamp(true)).toBeNull();
  });
});

describe("parseBackup", () => {
  it("parses known ReadEra fields and plausible optional fields defensively", async () => {
    const raw = {
      docs: [
        {
          data: {
            doc_file_name_title: "The Lighthouse That Wasn't.epub",
            doc_authors: ["Nobody at All"],
            doc_last_read_time: 1735400000000,
            doc_have_read_time: 1735403600000,
            doc_position: 0.65,
            doc_sha256: BOOK_SHA.toUpperCase(),
            favorite: true,
          },
          uris: [{ path: "/books/lighthouse.epub" }],
          citations: [
            {
              note_body: "First line.\r\n\r\n   Second   line.  ",
              note_extra: "  My comment  ",
              note_page: 12,
              note_index: 0.42,
              note_color: "green",
              note_chapter: "Arrival",
              note_insert_time: 1735390000,
            },
            {
              note_body: "",
              note_extra: "Comment without quote",
              note_page: 5,
              note_index: 25, // percentage 0..100 normalized to 0.25
            },
            null,
            "unexpected",
          ],
        },
        // Empty book with nothing to import
        {
          data: {
            doc_file_name_title: "Untouched.pdf",
            doc_last_read_time: 0,
            doc_have_read_time: 0,
            doc_position: 0,
          },
          citations: [],
        },
      ],
    };

    const parsed = await parseBackup(raw);
    expect(parsed.skippedEmpty).toBe(1);
    expect(parsed.books).toHaveLength(1);
    const book = parsed.books[0]!;
    expect(book).toMatchObject({
      title: "The Lighthouse That Wasn't",
      author: "Nobody at All",
      filename: "lighthouse.epub",
      format: "epub",
      sha256: BOOK_SHA,
      lastReadTime: "2024-12-28T15:33:20Z",
      finishedTime: "2024-12-28T16:33:20Z",
      finished: true,
      shelf: "have-read",
      favorite: true,
      progress: 0.65,
    });
    expect(book.citations).toHaveLength(2);
    expect(book.citations[0]).toMatchObject({
      quote: "First line.\nSecond line.",
      comment: "My comment",
      page: 12,
      pos: 0.42,
      color: "green",
      chapter: "Arrival",
      created: "2024-12-28T12:46:40Z",
    });
    expect(book.citations[1]).toMatchObject({
      quote: "Note on page 5",
      comment: "Comment without quote",
      page: 5,
      pos: 0.25,
      color: "yellow",
    });
  });

  it("produces deterministic citation IDs independent of editable comment and colour", async () => {
    const first = await parseBackup({
      docs: [{
        data: { doc_file_name_title: "Same Book.epub" },
        citations: [
          { note_body: "Repeated line", note_extra: "Original", note_color: "yellow", note_index: 0.2, note_page: 2 },
          { note_body: "Repeated line", note_extra: "Second", note_color: "blue", note_index: 0.2, note_page: 2 },
        ],
      }],
    });
    const second = await parseBackup({
      docs: [{
        data: { doc_file_name_title: "Same Book.epub" },
        citations: [
          { note_body: "Repeated line", note_extra: "EDITED COMMENT", note_color: "red", note_index: 0.2, note_page: 2 },
          { note_body: "Repeated line", note_extra: "Also edited", note_color: "purple", note_index: 0.2, note_page: 2 },
        ],
      }],
    });

    const ids1 = first.books[0]!.citations.map(c => c.sourceId);
    const ids2 = second.books[0]!.citations.map(c => c.sourceId);
    expect(ids1).toEqual(ids2);
    expect(ids1[0]).not.toBe(ids1[1]);
  });

  it("handles alternative top-level shapes and rejects completely unrecognizable ones", async () => {
    const arr = await parseBackup([{ title: "Direct Array Book", citations: [{ quote: "Hi" }] }]);
    expect(arr.books).toHaveLength(1);
    expect(arr.books[0]!.title).toBe("Direct Array Book");
    await expect(parseBackup({ something: "else" })).rejects.toThrow(/books/i);
  });
});

describe("matchBooks", () => {
  it("matches by hash, filename, title+author, flags ambiguity as uncertain, and sorts uncertain first", async () => {
    const vault = [
      libraryBook({ path: "Books/by-hash.epub", title: "Completely Different", author: "X", sha256: BOOK_SHA }),
      libraryBook({ path: "Books/ExactName.pdf", title: "Other", author: "Y" }),
      libraryBook({ path: "Books/AuthorMatch.epub", title: "Shared Title", author: "Real Author" }),
      libraryBook({ path: "Books/TitleOnly.epub", title: "Only Title Matches", author: "Someone Else" }),
      libraryBook({ path: "Books/dup-1.epub", title: "Dup", author: "A" }),
      libraryBook({ path: "Books/dup-2.epub", title: "Dup", author: "A" }),
    ];

    const parsed = await parseBackup({
      docs: [
        { data: { doc_file_name_title: "Hash Book", doc_sha256: BOOK_SHA }, citations: [{ note_body: "q" }] },
        { data: { doc_file_name_title: "ExactName.pdf" }, citations: [{ note_body: "q" }] },
        { data: { doc_title: "Shared Title", doc_author: "Real Author" }, citations: [{ note_body: "q" }] },
        { data: { doc_title: "Only Title Matches", doc_author: "Different" }, citations: [{ note_body: "q" }] },
        { data: { doc_title: "Dup", doc_author: "A" }, citations: [{ note_body: "q" }] },
        { data: { doc_title: "Missing Entirely", doc_author: "Ghost" }, citations: [{ note_body: "q" }] },
      ],
    });

    const matches = matchBooks(parsed.books, vault);
    expect(matches.map(m => [m.book.title, m.confidence, m.target?.path ?? null])).toEqual([
      ["Only Title Matches", "uncertain", "Books/TitleOnly.epub"],
      ["Dup", "uncertain", "Books/dup-1.epub"],
      ["Hash Book", "certain", "Books/by-hash.epub"],
      ["ExactName", "certain", "Books/ExactName.pdf"],
      ["Shared Title", "certain", "Books/AuthorMatch.epub"],
      ["Missing Entirely", "none", null],
    ]);
  });
});

describe("runImport", () => {
  it("places matched highlights, preserves unplaced, saves progress/shelf, and is idempotent on re-run", async () => {
    const bookFile = new FakeBookFile(BOOK);
    const destroySpy = vi.spyOn(bookFile, "destroy");
    const services = fakeServices({ openFile: async () => bookFile });
    const vaultBook = libraryBook({ path: "Books/lighthouse.epub", title: BOOK.title, author: BOOK.author, sha256: null });
    services.library.set([vaultBook]);

    const parsed = await parseBackup({
      docs: [{
        data: {
          doc_title: BOOK.title,
          doc_author: BOOK.author,
          doc_position: 0.5,
          doc_last_read_time: 1735400000000,
          doc_have_read_time: 1735403600000,
          favorite: true,
        },
        citations: [
          { note_body: "The boat put in at dusk.", note_extra: "Original comment", note_color: "blue", note_index: 0.05 },
          { note_body: "Sentence that does not exist anywhere in the book.", note_extra: "Keep me", note_color: "red", note_index: 0.7 },
        ],
      }],
    });

    const report1 = await runImport(
      [{ book: parsed.books[0]!, target: vaultBook }],
      { services, readBook: async () => BOOK_BYTES },
    );

    expect(destroySpy).toHaveBeenCalledTimes(1);
    expect(report1).toMatchObject({
      found: 2,
      placed: 1,
      unplaced: 1,
      alreadyThere: 0,
      failed: 0,
      detachedCount: 0,
      cancelled: false,
    });
    expect(report1.books[0]!.progressSaved).toBe(true);
    expect(report1.books[0]!.shelfSet).toBe("have-read");
    expect(report1.books[0]!.favoriteSet).toBe(true);

    const note = services.highlights.all[0]!;
    expect(note.sha256).toBe(BOOK_SHA);
    expect(note.shelf).toBe("have-read");
    expect(note.favorite).toBe(true);
    expect(note.highlights).toHaveLength(2);
    expect(note.highlights[0]!.at).not.toBeNull();
    expect(note.highlights[0]!.color).toBe("blue");
    expect(note.highlights[1]!.at).toBeNull();
    expect(note.highlights[1]!.color).toBe("red");

    const savedPlace = await services.places.load(BOOK_SHA);
    expect(savedPlace.own).toMatchObject({ pos: 0.5, time: "2024-12-28T15:33:20Z" });
    expect(savedPlace.own!.at).not.toBeNull();

    // Owner edits the comment on the first highlight before re-running import.
    note.highlights[0]!.comment = "Owner edited comment";
    // Add one new citation to the backup for the second run.
    const parsed2 = await parseBackup({
      docs: [{
        data: {
          doc_title: BOOK.title,
          doc_author: BOOK.author,
          doc_position: 0.9,
          doc_last_read_time: 1735500000000,
        },
        citations: [
          { note_body: "The boat put in at dusk.", note_extra: "Original comment", note_color: "blue", note_index: 0.05 },
          { note_body: "Sentence that does not exist anywhere in the book.", note_extra: "Keep me", note_color: "red", note_index: 0.7 },
          { note_body: "The numbers never agreed.", note_extra: "New one", note_color: "green", note_index: 0.6 },
        ],
      }],
    });

    const report2 = await runImport(
      [{ book: parsed2.books[0]!, target: vaultBook }],
      { services, readBook: async () => BOOK_BYTES },
    );
    expect(report2).toMatchObject({ found: 3, placed: 1, unplaced: 0, alreadyThere: 2, failed: 0 });
    expect(report2.books[0]!.progressSaved).toBe(false); // Never overwrite existing place!
    expect(note.highlights).toHaveLength(3);
    expect(note.highlights[0]!.comment).toBe("Owner edited comment");
    expect((await services.places.load(BOOK_SHA)).own!.pos).toBe(0.5);
  });

  it("never overwrites another device's saved reading place or an existing shelf", async () => {
    const services = fakeServices();
    const vaultBook = libraryBook({ path: "Books/b.epub", title: BOOK.title, author: BOOK.author, sha256: BOOK_SHA });
    services.library.set([vaultBook]);
    services.places.saveFrom("iPhone a1b2", { path: vaultBook.path, sha256: BOOK_SHA, title: BOOK.title, author: BOOK.author }, { at: "10", pos: 0.8 });
    await services.highlights.setShelf({ path: vaultBook.path, sha256: BOOK_SHA, title: BOOK.title, author: BOOK.author }, { shelf: "to-read" });

    const parsed = await parseBackup({
      docs: [{
        data: { doc_title: BOOK.title, doc_author: BOOK.author, doc_position: 0.2, doc_have_read_time: 1735400000000 },
        citations: [],
      }],
    });

    const report = await runImport(
      [{ book: parsed.books[0]!, target: vaultBook }],
      { services, readBook: async () => BOOK_BYTES },
    );
    expect(report.books[0]!.progressSaved).toBe(false);
    expect(report.books[0]!.shelfSet).toBeNull();
    expect((await services.places.load(BOOK_SHA)).other!.pos).toBe(0.8);
    expect((await services.places.load(BOOK_SHA)).own).toBeNull();
    expect(services.highlights.all[0]!.shelf).toBe("to-read");
  });

  it("saves detached books and attaches them on re-run without duplicating highlights", async () => {
    const services = fakeServices();
    const parsed = await parseBackup({
      docs: [{
        data: {
          doc_title: BOOK.title,
          doc_author: BOOK.author,
          doc_position: 0.4,
          doc_last_read_time: 1735400000000,
          doc_have_read_time: 1735403600000,
        },
        citations: [{ note_body: "The boat put in at dusk.", note_extra: "Saved while detached", note_index: 0.05 }],
      }],
    });

    const detachedReport = await runImport(
      [{ book: parsed.books[0]!, target: null }],
      { services, readBook: async () => BOOK_BYTES },
    );
    expect(detachedReport).toMatchObject({ found: 1, placed: 0, unplaced: 1, alreadyThere: 0, detachedCount: 1 });
    expect(detachedReport.books[0]!.notes.join(" ")).toMatch(/progress|shelf/i);
    expect(services.highlights.all).toHaveLength(1);
    expect(services.highlights.all[0]!.sha256).toBeNull();
    expect((await services.places.load(BOOK_SHA)).own).toBeNull();

    // Now the user adds the book file and re-runs the import.
    const vaultBook = libraryBook({ path: "Books/lighthouse.epub", title: BOOK.title, author: BOOK.author, sha256: BOOK_SHA });
    services.library.set([vaultBook]);

    const attachedReport = await runImport(
      [{ book: parsed.books[0]!, target: vaultBook }],
      { services, readBook: async () => BOOK_BYTES },
    );
    expect(attachedReport).toMatchObject({ found: 1, placed: 0, unplaced: 0, alreadyThere: 1, detachedCount: 0 });
    expect(attachedReport.books[0]!.attached).toBe(true);
    expect(attachedReport.books[0]!.progressSaved).toBe(true);
    expect(attachedReport.books[0]!.shelfSet).toBe("have-read");
    expect(services.highlights.all).toHaveLength(1);
    expect(services.highlights.all[0]!.sha256).toBe(BOOK_SHA);
    expect(services.highlights.all[0]!.highlights).toHaveLength(1);
    expect(services.highlights.all[0]!.highlights[0]!.at).not.toBeNull();
  });

  it("stops cleanly between books when cancelled", async () => {
    const services = fakeServices();
    const parsed = await parseBackup({
      docs: [
        { data: { doc_title: "Book One" }, citations: [{ note_body: "One" }] },
        { data: { doc_title: "Book Two" }, citations: [{ note_body: "Two" }] },
      ],
    });
    const controller = new AbortController();
    const report = await runImport(
      parsed.books.map(book => ({ book, target: null })),
      {
        services,
        readBook: async () => BOOK_BYTES,
        signal: controller.signal,
        onProgress({ current }) {
          if (current === 1) controller.abort();
        },
      },
    );

    expect(report.cancelled).toBe(true);
    expect(report.books).toHaveLength(1);
    expect(report.found).toBe(1);
    expect(services.highlights.all).toHaveLength(1);
  });

  it("handles stand-in notBuilt errors gracefully without crashing", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const services = fakeServices();
    vi.spyOn(services.highlights, "addDetached").mockRejectedValueOnce(new Error("Adding a book without a file isn't built yet."));
    const parsed = await parseBackup({
      docs: [{ data: { doc_title: "Stand-in Test" }, citations: [{ note_body: "Quote" }] }],
    });

    const report = await runImport([{ book: parsed.books[0]!, target: null }], { services, readBook: async () => BOOK_BYTES });
    expect(report).toMatchObject({ found: 1, placed: 0, unplaced: 0, alreadyThere: 0, failed: 1, detachedCount: 0 });
    expect(report.books[0]!.error).toContain("isn't built yet");
    vi.restoreAllMocks();
  });

  // ---- Regression tests for review blockers F1–F9 ----

  it("F1: keeps distinct book IDs for numeric doc_id or differing titles sharing a filename", async () => {
    const parsed = await parseBackup({
      docs: [
        { data: { doc_id: 101, doc_title: "First Edition", doc_file_name: "shared.epub" }, citations: [{ note_body: "Shared quote", note_extra: "Comment A" }] },
        { data: { doc_id: 102, doc_title: "Second Edition", doc_file_name: "shared.epub" }, citations: [{ note_body: "Shared quote", note_extra: "Comment B" }] },
        { data: { doc_title: "Fallback One", doc_file_name: "same.epub" }, citations: [{ note_body: "Quote 1" }] },
        { data: { doc_title: "Fallback Two", doc_file_name: "same.epub" }, citations: [{ note_body: "Quote 2" }] },
      ],
    });
    const ids = parsed.books.map(b => b.sourceId);
    expect(new Set(ids).size).toBe(4);
    expect(ids[0]).toBe("101");
    expect(ids[1]).toBe("102");

    const services = fakeServices();
    const report = await runImport(
      parsed.books.slice(0, 2).map(book => ({ book, target: null })),
      { services, readBook: async () => BOOK_BYTES },
    );
    expect(report).toMatchObject({ found: 2, placed: 0, unplaced: 2, alreadyThere: 0, failed: 0, detachedCount: 2 });
    const comments = services.highlights.all.flatMap(n => n.highlights.map(h => h.comment)).sort();
    expect(comments).toEqual(["Comment A", "Comment B"]);
  });

  it("F2: avoids duplicate citation ID collisions when explicit IDs include #1 suffixes", async () => {
    for (const order of [["a", "a", "a#1"], ["a#1", "a", "a"]]) {
      const parsed = await parseBackup({
        docs: [{
          data: { doc_title: "Suffix Book" },
          citations: order.map((id, i) => ({ note_id: id, note_body: `Quote ${i}`, note_extra: `Comment ${i}` })),
        }],
      });
      const ids = parsed.books[0]!.citations.map(c => c.sourceId);
      expect(new Set(ids).size).toBe(3);

      const services = fakeServices();
      const report = await runImport([{ book: parsed.books[0]!, target: null }], { services, readBook: async () => BOOK_BYTES });
      expect(report).toMatchObject({ found: 3, unplaced: 3, alreadyThere: 0, failed: 0 });
      expect(services.highlights.all[0]!.highlights.map(h => h.comment).sort()).toEqual(["Comment 0", "Comment 1", "Comment 2"]);
    }
  });

  it("F3: never overwrites an existing shelf if notes() fails or another note for the hash holds one", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const services = fakeServices();
    const vaultBook = libraryBook({ path: "Books/shelf.epub", title: BOOK.title, author: BOOK.author, sha256: BOOK_SHA });
    const ref = { path: vaultBook.path, sha256: BOOK_SHA, title: BOOK.title, author: BOOK.author };
    await services.highlights.setShelf(ref, { shelf: "to-read" });

    // (a) notes() rejects on lookup: fails closed and leaves existing shelf untouched.
    vi.spyOn(services.highlights, "notes").mockRejectedValueOnce(new Error("notes unavailable"));
    const parsed = await parseBackup({
      docs: [{ data: { doc_title: BOOK.title, doc_author: BOOK.author, doc_have_read_time: 1735403600000 }, citations: [] }],
    });
    const failedReport = await runImport([{ book: parsed.books[0]!, target: vaultBook }], { services, readBook: async () => BOOK_BYTES });
    expect(failedReport.books[0]!.error).toContain("notes unavailable");
    expect(failedReport.books[0]!.shelfSet).toBeNull();
    expect(services.highlights.all[0]!.shelf).toBe("to-read");

    // (b) An attached note has shelf: null while another note for the same hash has shelf: "to-read".
    const detachedBackup = await parseBackup({
      docs: [{ data: { doc_id: "det-shelf", doc_title: BOOK.title, doc_author: BOOK.author, doc_have_read_time: 1735403600000 }, citations: [{ note_body: "The boat put in at dusk." }] }],
    });
    await runImport([{ book: detachedBackup.books[0]!, target: null }], { services, readBook: async () => BOOK_BYTES });
    expect(services.highlights.all.some(n => n.sha256 === null && n.shelf === null)).toBe(true);

    const attachedReport = await runImport([{ book: detachedBackup.books[0]!, target: vaultBook }], { services, readBook: async () => BOOK_BYTES });
    expect(attachedReport.books[0]!.attached).toBe(true);
    expect(attachedReport.books[0]!.shelfSet).toBeNull();
    expect(services.highlights.all.some(n => n.sha256 === BOOK_SHA && n.shelf === "to-read")).toBe(true);
    expect(services.highlights.all.some(n => n.shelf === "have-read")).toBe(false);
    vi.restoreAllMocks();
  });

  it("F4: re-checks reading place after pointAt so a concurrent reader save is never overwritten", async () => {
    const services = fakeServices({
      openFile: async () => {
        const file = new FakeBookFile(BOOK);
        vi.spyOn(file, "pointAt").mockImplementationOnce(async () => {
          services.places.saveFrom("Computer k3f9", { path: "Books/race.epub", sha256: BOOK_SHA, title: BOOK.title, author: BOOK.author }, { at: "42", pos: 0.83 });
          return "12";
        });
        return file;
      },
    });
    const vaultBook = libraryBook({ path: "Books/race.epub", title: BOOK.title, author: BOOK.author, sha256: BOOK_SHA });
    const parsed = await parseBackup({
      docs: [{ data: { doc_title: BOOK.title, doc_author: BOOK.author, doc_position: 0.12, doc_last_read_time: 1735400000000 }, citations: [] }],
    });

    const report = await runImport([{ book: parsed.books[0]!, target: vaultBook }], { services, readBook: async () => BOOK_BYTES });
    expect(report.books[0]!.progressSaved).toBe(false);
    expect((await services.places.load(BOOK_SHA)).own!.pos).toBe(0.83);
  });

  it("F5: fails closed when attach rejects so a retry does not create duplicate highlights", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const services = fakeServices();
    const vaultBook = libraryBook({ path: "Books/attach.epub", title: BOOK.title, author: BOOK.author, sha256: BOOK_SHA });
    const parsed = await parseBackup({
      docs: [{
        data: { doc_id: "det-retry", doc_title: BOOK.title, doc_author: BOOK.author },
        citations: [{ note_body: "The boat put in at dusk.", note_extra: "Original" }],
      }],
    });

    await runImport([{ book: parsed.books[0]!, target: null }], { services, readBook: async () => BOOK_BYTES });
    services.highlights.all[0]!.highlights[0]!.comment = "Owner edit";

    vi.spyOn(services.highlights, "attach").mockRejectedValueOnce(new Error("attach failed"));
    const failedAttach = await runImport([{ book: parsed.books[0]!, target: vaultBook }], { services, readBook: async () => BOOK_BYTES });
    expect(failedAttach.books[0]!.error).toContain("attach failed");
    expect(failedAttach.books[0]!.failed).toBe(1);
    expect(services.highlights.all).toHaveLength(1);

    const retry = await runImport([{ book: parsed.books[0]!, target: vaultBook }], { services, readBook: async () => BOOK_BYTES });
    expect(retry.books[0]!.attached).toBe(true);
    expect(retry.books[0]!.alreadyThere).toBe(1);
    const loaded = await services.highlights.load({ path: vaultBook.path, sha256: BOOK_SHA, title: BOOK.title, author: BOOK.author });
    expect(loaded.highlights).toHaveLength(1);
    expect(loaded.highlights[0]!.comment).toBe("Owner edit");
    vi.restoreAllMocks();
  });

  it("F7: fails cleanly when disk bytes disagree with cached hash or readBook fails", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const services = fakeServices();
    const vaultBook = libraryBook({ path: "Books/stale.epub", title: BOOK.title, author: BOOK.author, sha256: BOOK_SHA });
    const parsed = await parseBackup({
      docs: [{ data: { doc_title: BOOK.title, doc_author: BOOK.author, doc_position: 0.3 }, citations: [{ note_body: "The boat put in at dusk." }] }],
    });

    const otherBytes = toArrayBuffer(strToU8("different-book-bytes"));
    const mismatch = await runImport([{ book: parsed.books[0]!, target: vaultBook }], { services, readBook: async () => otherBytes });
    expect(mismatch.books[0]!.failed).toBe(1);
    expect(mismatch.books[0]!.error).toMatch(/changed since preview/i);
    expect(services.highlights.all).toEqual([]);
    expect((await services.places.load(BOOK_SHA)).own).toBeNull();

    const unreadable = await runImport([{ book: parsed.books[0]!, target: vaultBook }], {
      services,
      readBook: async () => { throw new Error("read failed"); },
    });
    expect(unreadable.books[0]!.failed).toBe(1);
    expect(unreadable.books[0]!.error).toContain("read failed");
    expect(services.highlights.all).toEqual([]);
    vi.restoreAllMocks();
  });

  it("F8: interprets explicit percent fields as percentages even when value is <= 1", async () => {
    const parsed = await parseBackup({
      docs: [
        { data: { doc_title: "One Percent", doc_percent: 1 }, citations: [] },
        { data: { doc_title: "Half Percent", percent: 0.5 }, citations: [] },
        { data: { doc_title: "Nested Percent", doc_position: { percent: 1 } }, citations: [] },
        { data: { doc_title: "Full Ratio", doc_position: 1 }, citations: [] },
      ],
    });
    expect(parsed.books.map(b => [b.title, b.progress])).toEqual([
      ["One Percent", 0.01],
      ["Half Percent", 0.005],
      ["Nested Percent", 0.01],
      ["Full Ratio", 1],
    ]);
  });

  it("F9: does not report progress saved when PlaceStore does not persist it", async () => {
    const services = fakeServices({
      places: {
        load: async () => ({ own: null, other: null }),
        save: async () => {},
        all: async () => new Map(),
        onChange: () => () => {},
      } as never,
    });
    const vaultBook = libraryBook({ path: "Books/noop.epub", title: BOOK.title, author: BOOK.author, sha256: BOOK_SHA });
    const parsed = await parseBackup({
      docs: [{ data: { doc_title: BOOK.title, doc_author: BOOK.author, doc_position: 0.4, doc_last_read_time: 1735400000000 }, citations: [] }],
    });

    const report = await runImport([{ book: parsed.books[0]!, target: vaultBook }], { services, readBook: async () => BOOK_BYTES });
    expect(report.books[0]!.progressSaved).toBe(false);
    expect(report.books[0]!.notes.join(" ")).toMatch(/wasn't saved/i);
  });

  // ---- Regression tests for review round 2 (F2, F3, F4, F13, F14) ----

  it("F2: keeps citation IDs stable across backups when a later backup adds an explicit #1 id", async () => {
    const services = fakeServices();
    const first = await parseBackup({
      docs: [{
        data: { doc_id: "doc-f2", doc_title: "Stable Suffix Book" },
        citations: [
          { note_id: "a", note_body: "Quote 10", note_extra: "comment10" },
          { note_id: "a", note_body: "Quote 11", note_extra: "comment11" },
        ],
      }],
    });
    const firstReport = await runImport([{ book: first.books[0]!, target: null }], { services, readBook: async () => BOOK_BYTES });
    expect(firstReport).toMatchObject({ found: 2, unplaced: 2, alreadyThere: 0, failed: 0 });

    const second = await parseBackup({
      docs: [{
        data: { doc_id: "doc-f2", doc_title: "Stable Suffix Book" },
        citations: [
          { note_id: "a", note_body: "Quote 10", note_extra: "comment10" },
          { note_id: "a", note_body: "Quote 11", note_extra: "comment11" },
          { note_id: "a#1", note_body: "Quote 12", note_extra: "comment12" },
        ],
      }],
    });
    const secondReport = await runImport([{ book: second.books[0]!, target: null }], { services, readBook: async () => BOOK_BYTES });
    expect(secondReport).toMatchObject({ found: 3, unplaced: 1, alreadyThere: 2, failed: 0 });
    expect(services.highlights.all).toHaveLength(1);
    expect(services.highlights.all[0]!.highlights.map(h => h.comment).sort()).toEqual(["comment10", "comment11", "comment12"]);
    expect(first.books[0]!.citations.map(c => c.sourceId)).toEqual(second.books[0]!.citations.slice(0, 2).map(c => c.sourceId));
  });

  it("F13: scopes citation IDs by document so two ReadEra docs mapped to the same vault file never collide", async () => {
    const services = fakeServices();
    const vaultBook = libraryBook({ path: "Books/same.epub", title: BOOK.title, author: BOOK.author, sha256: BOOK_SHA });
    const parsed = await parseBackup({
      docs: [
        { data: { doc_id: 1, doc_title: "First Doc", doc_file_name: "same.epub" }, citations: [{ note_id: 1, note_body: "The boat put in at dusk.", note_extra: "comment10" }] },
        { data: { doc_id: 2, doc_title: "Second Doc", doc_file_name: "same.epub" }, citations: [{ note_id: 1, note_body: "The numbers never agreed.", note_extra: "comment20" }] },
      ],
    });
    expect(parsed.books[0]!.citations[0]!.sourceId).not.toBe(parsed.books[1]!.citations[0]!.sourceId);

    const report = await runImport(
      parsed.books.map(book => ({ book, target: vaultBook })),
      { services, readBook: async () => BOOK_BYTES },
    );
    expect(report).toMatchObject({ found: 2, placed: 2, unplaced: 0, alreadyThere: 0, failed: 0 });
    const loaded = await services.highlights.load({ path: vaultBook.path, sha256: BOOK_SHA, title: BOOK.title, author: BOOK.author });
    expect(loaded.highlights.map(h => h.comment).sort()).toEqual(["comment10", "comment20"]);
  });

  it("F3/F16: re-reads notes() when a concurrent shelf edit fires during the subscribed final shelf lookup", async () => {
    const services = fakeServices();
    const vaultBook = libraryBook({ path: "Books/shelf-race.epub", title: BOOK.title, author: BOOK.author, sha256: BOOK_SHA });
    const ref = { path: vaultBook.path, sha256: BOOK_SHA, title: BOOK.title, author: BOOK.author };
    const origNotes = services.highlights.notes.bind(services.highlights);
    let notesCalls = 0;
    vi.spyOn(services.highlights, "notes").mockImplementation(async () => {
      notesCalls++;
      const snapshot = await origNotes();
      if (notesCalls === 2) {
        // Inject during the second notes() call (the final shelf lookup, after onChange/onAnyChange subscriptions are installed).
        await services.highlights.setShelf(ref, { shelf: "to-read" });
      }
      return snapshot;
    });

    const parsed = await parseBackup({
      docs: [{ data: { doc_title: BOOK.title, doc_author: BOOK.author, doc_have_read_time: 1735403600000 }, citations: [] }],
    });
    const report = await runImport([{ book: parsed.books[0]!, target: vaultBook }], { services, readBook: async () => BOOK_BYTES });
    expect(notesCalls).toBeGreaterThanOrEqual(3);
    expect(report.books[0]!.shelfSet).toBeNull();
    expect(services.highlights.all[0]!.shelf).toBe("to-read");
  });

  it("F4: re-reads places.load() when a concurrent reader save fires before the post-pointAt load resolves", async () => {
    const services = fakeServices();
    const vaultBook = libraryBook({ path: "Books/place-race.epub", title: BOOK.title, author: BOOK.author, sha256: BOOK_SHA });
    const ref = { path: vaultBook.path, sha256: BOOK_SHA, title: BOOK.title, author: BOOK.author };
    const origLoad = services.places.load.bind(services.places);
    let calls = 0;
    vi.spyOn(services.places, "load").mockImplementation(async sha => {
      calls++;
      const snapshot = await origLoad(sha);
      if (calls === 2) {
        // Post-pointAt load: save 0.83 after capturing empty snapshot but before returning.
        services.places.saveFrom("Computer k3f9", ref, { at: "42", pos: 0.83 });
      }
      return snapshot;
    });

    const parsed = await parseBackup({
      docs: [{ data: { doc_title: BOOK.title, doc_author: BOOK.author, doc_position: 0.12, doc_last_read_time: 1735400000000 }, citations: [] }],
    });
    const report = await runImport([{ book: parsed.books[0]!, target: vaultBook }], { services, readBook: async () => BOOK_BYTES });
    expect(report.books[0]!.progressSaved).toBe(false);
    expect((await origLoad(BOOK_SHA)).own!.pos).toBe(0.83);
  });

  it("F14: avoids duplicate detached notes and reconciles duplicates when attaching a detached note", async () => {
    // (a) Import matched -> import detached (file unavailable) -> import matched again.
    const servicesA = fakeServices();
    const vaultBook = libraryBook({ path: "Books/rematch.epub", title: BOOK.title, author: BOOK.author, sha256: BOOK_SHA });
    const ref = { path: vaultBook.path, sha256: BOOK_SHA, title: BOOK.title, author: BOOK.author };
    const parsedA = await parseBackup({
      docs: [{ data: { doc_id: "f14-a", doc_title: BOOK.title, doc_author: BOOK.author }, citations: [{ note_id: "c1", note_body: "The boat put in at dusk.", note_extra: "Only once" }] }],
    });

    await runImport([{ book: parsedA.books[0]!, target: vaultBook }], { services: servicesA, readBook: async () => BOOK_BYTES });
    const midReport = await runImport([{ book: parsedA.books[0]!, target: null }], { services: servicesA, readBook: async () => BOOK_BYTES });
    expect(midReport).toMatchObject({ found: 1, unplaced: 0, alreadyThere: 1, detachedCount: 0 });
    expect(servicesA.highlights.all).toHaveLength(1);

    const finalReport = await runImport([{ book: parsedA.books[0]!, target: vaultBook }], { services: servicesA, readBook: async () => BOOK_BYTES });
    expect(finalReport).toMatchObject({ found: 1, placed: 0, unplaced: 0, alreadyThere: 1, failed: 0 });
    expect(servicesA.highlights.all).toHaveLength(1);
    expect((await servicesA.highlights.load(ref)).highlights).toHaveLength(1);

    // (b) Pre-existing matched note + pre-existing detached note: attaches cleanly, never calls remove(), keeps all highlights.
    const servicesB = fakeServices();
    const removeSpyB = vi.spyOn(servicesB.highlights, "remove");
    const parsedB1 = await parseBackup({
      docs: [{
        data: { doc_id: "f14-b", doc_title: BOOK.title, doc_author: BOOK.author },
        citations: [
          { note_id: "dup", note_body: "The boat put in at dusk.", note_extra: "Same comment" },
          { note_id: "extra", note_body: "The numbers never agreed.", note_extra: "Extra comment" },
        ],
      }],
    });
    await runImport([{ book: parsedB1.books[0]!, target: null }], { services: servicesB, readBook: async () => BOOK_BYTES });
    await servicesB.highlights.addMany(ref, [{
      id: "matcheddup",
      quote: "The boat put in at dusk.",
      comment: "Same comment",
      color: "yellow",
      at: { start: "0", end: "10" },
      pos: 0.05,
      before: "",
      after: "",
      chapter: "Arrival",
      created: "2026-12-28T20:00:00Z",
      source: { from: "readera", id: parsedB1.books[0]!.citations[0]!.sourceId },
    }]);

    const attachReport = await runImport([{ book: parsedB1.books[0]!, target: vaultBook }], { services: servicesB, readBook: async () => BOOK_BYTES });
    expect(attachReport.books[0]!.attached).toBe(true);
    expect(attachReport).toMatchObject({ found: 2, placed: 0, unplaced: 0, alreadyThere: 2, failed: 0 });
    expect(removeSpyB).not.toHaveBeenCalled();
    const loadedB = await servicesB.highlights.load(ref);
    expect(loadedB.highlights.map(h => h.comment).sort()).toEqual(["Extra comment", "Same comment", "Same comment"]);
  });

  it("F14: does not duplicate detached citations into an existing attached note when target is null", async () => {
    const vaultBook = libraryBook({ path: "Books/coexist.epub", title: BOOK.title, author: BOOK.author, sha256: BOOK_SHA });
    const ref = { path: vaultBook.path, sha256: BOOK_SHA, title: BOOK.title, author: BOOK.author };

    // (a) Exact probe: detached holds [A, B], attached holds [A], import with target null, then reconnect.
    const servicesA = fakeServices();
    const removeSpyA = vi.spyOn(servicesA.highlights, "remove");
    const parsedA = await parseBackup({
      docs: [{
        data: { doc_id: "f14-coexist-a", doc_title: BOOK.title, doc_author: BOOK.author },
        citations: [
          { note_id: "a", note_body: "The boat put in at dusk.", note_extra: "Comment A" },
          { note_id: "b", note_body: "The numbers never agreed.", note_extra: "Comment B" },
        ],
      }],
    });
    await runImport([{ book: parsedA.books[0]!, target: null }], { services: servicesA, readBook: async () => BOOK_BYTES });
    await servicesA.highlights.addMany(ref, [{
      id: "attachea",
      quote: "The boat put in at dusk.",
      comment: "Comment A",
      color: "yellow",
      at: { start: "0", end: "10" },
      pos: 0.05,
      before: "",
      after: "",
      chapter: "Arrival",
      created: "2026-12-28T20:00:00Z",
      source: { from: "readera", id: parsedA.books[0]!.citations[0]!.sourceId },
    }]);

    const unavailableReportA = await runImport([{ book: parsedA.books[0]!, target: null }], { services: servicesA, readBook: async () => BOOK_BYTES });
    expect(unavailableReportA).toMatchObject({ found: 2, placed: 0, unplaced: 0, alreadyThere: 2, failed: 0 });
    expect(servicesA.highlights.all.find(n => n.sha256 === BOOK_SHA)!.highlights).toHaveLength(1);
    expect(servicesA.highlights.all.find(n => n.sha256 === null)!.highlights).toHaveLength(2);

    const reconnectReportA = await runImport([{ book: parsedA.books[0]!, target: vaultBook }], { services: servicesA, readBook: async () => BOOK_BYTES });
    expect(reconnectReportA.books[0]!.attached).toBe(true);
    expect(reconnectReportA).toMatchObject({ found: 2, placed: 0, unplaced: 0, alreadyThere: 2, failed: 0 });
    expect(removeSpyA).not.toHaveBeenCalled();
    const loadedA = await servicesA.highlights.load(ref);
    expect(loadedA.highlights.filter(h => h.comment === "Comment B")).toHaveLength(1);
    expect(loadedA.highlights.map(h => h.comment).sort()).toEqual(["Comment A", "Comment A", "Comment B"]);

    // (b) New citation C added while detached [A, B] and attached [A] coexist adds only C.
    const servicesB = fakeServices();
    const removeSpyB = vi.spyOn(servicesB.highlights, "remove");
    const parsedBInitial = await parseBackup({
      docs: [{
        data: { doc_id: "f14-coexist-b", doc_title: BOOK.title, doc_author: BOOK.author },
        citations: [
          { note_id: "a", note_body: "The boat put in at dusk.", note_extra: "Comment A" },
          { note_id: "b", note_body: "The numbers never agreed.", note_extra: "Comment B" },
        ],
      }],
    });
    await runImport([{ book: parsedBInitial.books[0]!, target: null }], { services: servicesB, readBook: async () => BOOK_BYTES });
    await servicesB.highlights.addMany(ref, [{
      id: "attacheb",
      quote: "The boat put in at dusk.",
      comment: "Comment A",
      color: "yellow",
      at: { start: "0", end: "10" },
      pos: 0.05,
      before: "",
      after: "",
      chapter: "Arrival",
      created: "2026-12-28T20:00:00Z",
      source: { from: "readera", id: parsedBInitial.books[0]!.citations[0]!.sourceId },
    }]);

    const parsedBWithC = await parseBackup({
      docs: [{
        data: { doc_id: "f14-coexist-b", doc_title: BOOK.title, doc_author: BOOK.author },
        citations: [
          { note_id: "a", note_body: "The boat put in at dusk.", note_extra: "Comment A" },
          { note_id: "b", note_body: "The numbers never agreed.", note_extra: "Comment B" },
          { note_id: "c", note_body: "A third quote to add.", note_extra: "Comment C" },
        ],
      }],
    });
    const unavailableReportB = await runImport([{ book: parsedBWithC.books[0]!, target: null }], { services: servicesB, readBook: async () => BOOK_BYTES });
    expect(unavailableReportB).toMatchObject({ found: 3, placed: 0, unplaced: 1, alreadyThere: 2, failed: 0 });
    expect(servicesB.highlights.all.find(n => n.sha256 === BOOK_SHA)!.highlights.map(h => h.comment).sort()).toEqual(["Comment A", "Comment C"]);
    expect(servicesB.highlights.all.find(n => n.sha256 === null)!.highlights.map(h => h.comment).sort()).toEqual(["Comment A", "Comment B"]);

    const reconnectReportB = await runImport([{ book: parsedBWithC.books[0]!, target: vaultBook }], { services: servicesB, readBook: async () => BOOK_BYTES });
    expect(reconnectReportB.books[0]!.attached).toBe(true);
    expect(reconnectReportB).toMatchObject({ found: 3, placed: 0, unplaced: 0, alreadyThere: 3, failed: 0 });
    expect(removeSpyB).not.toHaveBeenCalled();
    const loadedB = await servicesB.highlights.load(ref);
    expect(loadedB.highlights.filter(h => h.comment === "Comment B")).toHaveLength(1);
    expect(loadedB.highlights.filter(h => h.comment === "Comment C")).toHaveLength(1);
    expect(loadedB.highlights.map(h => h.comment).sort()).toEqual(["Comment A", "Comment A", "Comment B", "Comment C"]);
  });

  it("F14/F15: retry after lost attach adds zero new duplicates, never calls remove(), and loses zero owner edits", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const services = fakeServices();
    const removeSpy = vi.spyOn(services.highlights, "remove");
    const vaultBook = libraryBook({ path: "Books/lost-attach.epub", title: BOOK.title, author: BOOK.author, sha256: BOOK_SHA });
    const ref = { path: vaultBook.path, sha256: BOOK_SHA, title: BOOK.title, author: BOOK.author };
    const parsed = await parseBackup({
      docs: [{
        data: { doc_id: "f14-lost", doc_title: BOOK.title, doc_author: BOOK.author },
        citations: [{ note_id: "c1", note_body: "The boat put in at dusk.", note_extra: "Identical comment", note_color: "yellow" }],
      }],
    });

    await runImport([{ book: parsed.books[0]!, target: null }], { services, readBook: async () => BOOK_BYTES });
    await services.highlights.addMany(ref, [{
      id: "attachedc1",
      quote: "The boat put in at dusk.",
      comment: "Owner edit",
      color: "yellow",
      at: { start: "0", end: "10" },
      pos: 0.05,
      before: "",
      after: "",
      chapter: "Arrival",
      created: "2026-12-28T20:00:00Z",
      source: { from: "readera", id: parsed.books[0]!.citations[0]!.sourceId },
    }]);

    const origAttach = services.highlights.attach.bind(services.highlights);
    vi.spyOn(services.highlights, "attach").mockImplementationOnce(async (note, book, placements) => {
      await origAttach(note, book, placements);
      throw new Error("attach response lost");
    });

    const firstAttempt = await runImport([{ book: parsed.books[0]!, target: vaultBook }], { services, readBook: async () => BOOK_BYTES });
    expect(firstAttempt.books[0]!.error).toContain("attach response lost");
    expect(services.highlights.all.filter(n => n.sha256 === BOOK_SHA)).toHaveLength(2);
    expect((await services.highlights.load(ref)).highlights).toHaveLength(2);

    const retry = await runImport([{ book: parsed.books[0]!, target: vaultBook }], { services, readBook: async () => BOOK_BYTES });
    expect(retry).toMatchObject({ found: 1, placed: 0, unplaced: 0, alreadyThere: 1, failed: 0 });
    expect(removeSpy).not.toHaveBeenCalled();
    expect((await services.highlights.load(ref)).highlights.map(h => h.comment).sort()).toEqual([
      "Identical comment",
      "Owner edit",
    ]);
    vi.restoreAllMocks();
  });

  it("F15: never calls remove() and preserves all owner edits across attached/detached notes and concurrent updates", async () => {
    const vaultBook = libraryBook({ path: "Books/edited-dup.epub", title: BOOK.title, author: BOOK.author, sha256: BOOK_SHA });
    const ref = { path: vaultBook.path, sha256: BOOK_SHA, title: BOOK.title, author: BOOK.author };

    // (a) Detached comment edited, attached comment original, plus a colour-differing pair.
    const servicesA = fakeServices();
    const removeSpyA = vi.spyOn(servicesA.highlights, "remove");
    const parsedA = await parseBackup({
      docs: [{
        data: { doc_id: "f15-a", doc_title: BOOK.title, doc_author: BOOK.author },
        citations: [
          { note_id: "edited", note_body: "The boat put in at dusk.", note_extra: "Original comment", note_color: "yellow" },
          { note_id: "recolored", note_body: "The numbers never agreed.", note_extra: "Same text", note_color: "yellow" },
        ],
      }],
    });
    await runImport([{ book: parsedA.books[0]!, target: null }], { services: servicesA, readBook: async () => BOOK_BYTES });
    servicesA.highlights.all[0]!.highlights[0]!.comment = "Detached owner edit";
    servicesA.highlights.all[0]!.highlights[1]!.color = "blue";
    await servicesA.highlights.addMany(ref, [
      {
        id: "matcheded1",
        quote: "The boat put in at dusk.",
        comment: "Original comment",
        color: "yellow",
        at: { start: "0", end: "10" },
        pos: 0.05,
        before: "",
        after: "",
        chapter: "Arrival",
        created: "2026-12-28T20:00:00Z",
        source: { from: "readera", id: parsedA.books[0]!.citations[0]!.sourceId },
      },
      {
        id: "matchedcol",
        quote: "The numbers never agreed.",
        comment: "Same text",
        color: "yellow",
        at: { start: "20", end: "30" },
        pos: 0.6,
        before: "",
        after: "",
        chapter: "Ledger",
        created: "2026-12-28T20:00:00Z",
        source: { from: "readera", id: parsedA.books[0]!.citations[1]!.sourceId },
      },
    ]);

    const reportA = await runImport([{ book: parsedA.books[0]!, target: vaultBook }], { services: servicesA, readBook: async () => BOOK_BYTES });
    expect(reportA.books[0]!.attached).toBe(true);
    expect(removeSpyA).not.toHaveBeenCalled();
    const loadedA = await servicesA.highlights.load(ref);
    expect(loadedA.highlights.filter(h => h.quote === "The boat put in at dusk.").map(h => h.comment).sort()).toEqual([
      "Detached owner edit",
      "Original comment",
    ]);
    expect(loadedA.highlights.filter(h => h.quote === "The numbers never agreed.").map(h => h.color).sort()).toEqual([
      "blue",
      "yellow",
    ]);

    // (b) Attached comment edited concurrently during import while two notes share the same source IDs.
    const servicesB = fakeServices();
    const removeSpyB = vi.spyOn(servicesB.highlights, "remove");
    const parsedB = await parseBackup({
      docs: [{
        data: { doc_id: "f15-b", doc_title: BOOK.title, doc_author: BOOK.author },
        citations: [{ note_id: "edited", note_body: "The boat put in at dusk.", note_extra: "Original comment", note_color: "yellow" }],
      }],
    });
    await runImport([{ book: parsedB.books[0]!, target: null }], { services: servicesB, readBook: async () => BOOK_BYTES });
    await servicesB.highlights.addMany(ref, [{
      id: "matcheded2",
      quote: "The boat put in at dusk.",
      comment: "Original comment",
      color: "yellow",
      at: { start: "0", end: "10" },
      pos: 0.05,
      before: "",
      after: "",
      chapter: "Arrival",
      created: "2026-12-28T20:00:00Z",
      source: { from: "readera", id: parsedB.books[0]!.citations[0]!.sourceId },
    }]);

    const origLoad = servicesB.highlights.load.bind(servicesB.highlights);
    let mutated = false;
    vi.spyOn(servicesB.highlights, "load").mockImplementation(async book => {
      const result = await origLoad(book);
      if (!mutated) {
        mutated = true;
        const shown = result.highlights.find(h => h.id === "matcheded2");
        if (shown) await servicesB.highlights.update(ref, shown, { comment: "Concurrent owner edit" });
      }
      return result;
    });

    const reportB = await runImport([{ book: parsedB.books[0]!, target: vaultBook }], { services: servicesB, readBook: async () => BOOK_BYTES });
    expect(reportB.books[0]!.attached).toBe(true);
    expect(removeSpyB).not.toHaveBeenCalled();
    const loadedB = await origLoad(ref);
    expect(loadedB.highlights.map(h => h.comment).sort()).toEqual([
      "Concurrent owner edit",
      "Original comment",
    ]);
  });
});
