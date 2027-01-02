// The import from ReadEra. Backups here are made up: a real one is never committed.
import { strToU8, zipSync } from "fflate";
import { afterEach, describe, expect, it, vi } from "vitest";
import { describeStructure, mapColor, parseBackup, parseTimestamp, readBackupZip } from "../src/import/backup";
import type { BackupBook } from "../src/import/backup";
import type { LibraryBook } from "../src/contract";
import { matchBooks } from "../src/import/match";
import { runImport } from "../src/import/run";
import { sha256Hex } from "../src/shared";
import { BOOK, FakeBookFile, FakeLibrary, fakeServices, libraryBook } from "./fakes";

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
      sha256: [BOOK_SHA],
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

  it("goes where an earlier import went, whatever else looks alike", async () => {
    const vault = [
      libraryBook({ path: "Books/years.epub", title: "The Glacier Years", sha256: "a".repeat(64) }),
      libraryBook({ path: "Books/eis.epub", title: "Eis", sha256: "b".repeat(64) }),
    ];
    const { books } = await parseBackup({ docs: [{ data: { doc_title: "The Glacier" }, citations: [{ note_body: "q" }] }] });
    expect(matchBooks(books, vault)[0]).toMatchObject({ confidence: "uncertain", target: { path: "Books/years.epub" } });

    const services = fakeServices({ library: new FakeLibrary(vault) });
    await services.highlights.addMany({ path: "Books/eis.epub", sha256: "b".repeat(64), title: "Eis", author: "" }, [
      { id: "h000000001", quote: "q", comment: "", color: "yellow", at: null, pos: null, before: "", after: "", chapter: null, created: "2026-01-01T00:00:00Z", source: { from: "readera", id: books[0]!.citations[0]!.sourceId } },
    ]);
    expect(matchBooks(books, vault, await services.highlights.notes())[0]).toMatchObject({ confidence: "uncertain", target: { path: "Books/eis.epub" }, reason: "Used last time, please check" });
  });

  it("tries a file's name as it is written, and reads it as a URI only if it is one", async () => {
    const match = async (written: string, ...paths: string[]) => {
      const { books } = await parseBackup({ docs: [{ data: { doc_file_name: written, doc_title: "?" }, citations: [{ note_body: "q" }] }] });
      const { target, confidence } = matchBooks(books, paths.map(path => libraryBook({ path, title: path })))[0]!;
      return [target?.path ?? null, confidence];
    };
    const names = ["Story #1.epub", "Story #2.epub", "50%.epub", "50%25.epub", "Why?.epub", "a\\b.epub", "b.epub"];
    for (const name of names) expect(await match(name, ...names)).toEqual([name, "certain"]);
    expect(await match("/sdcard/Books/Story #2.epub", ...names)).toEqual(["Story #2.epub", "certain"]);
    expect(await match("content://x/document/primary%3ABooks%2FStory%20%232.epub?a=1#b", ...names)).toEqual(["Story #2.epub", "certain"]);
    expect(await match("file:///Books/a%20b.epub", "a b.epub", "a%20b.epub")).toEqual(["a%20b.epub", "uncertain"]);
    expect(await match("My%20Book.epub", "My Book.epub")).toEqual(["My Book.epub", "uncertain"]);
    expect(await match("Story #2.epub", "Story #1.epub")).not.toContain("certain");
  });

  const OLD = "a".repeat(64), NEW = "b".repeat(64);

  it("asks if another file has the same title and author, also in another format or not read yet (F11)", async () => {
    const { books } = await parseBackup({ docs: [{ data: { doc_title: "Story", doc_author: "Writer", doc_file_name: "Story.epub" }, citations: [{ note_body: "Words" }] }] });
    const epub = libraryBook({ path: "Story.epub", title: "Story", author: "Writer", sha256: OLD });
    const pdf = libraryBook({ path: "Scan.pdf", title: "Story", author: "Writer", sha256: NEW });
    expect(matchBooks(books, [epub])[0]).toMatchObject({ confidence: "certain", target: { path: "Story.epub" } });
    for (const another of [pdf, { ...pdf, sha256: null }]) {
      // The format still decides what is suggested.
      for (const vault of [[epub, another], [another, epub]]) for (const exactNames of [books[0]!.exactNames, []]) {
        expect(matchBooks([{ ...books[0]!, exactNames }], vault)[0]).toMatchObject({ confidence: "uncertain", target: { path: "Story.epub" } });
      }
    }
  });

  // A name is any text that ends like a book's file, wherever it is.
  const TWO: Record<string, object> = {
    "a path": { uris: [{ path: "/a/One.epub" }, { path: "/b/Two.epub" }] },
    "a name": { uris: [{ path: "/a/One.epub" }, { name: "Two.epub" }] },
    "a title": { uris: [{ path: "/a/One.epub" }, { doc_file_name_title: "Two.epub" }] },
    "texts in a list": { uris: ["/b/Two.EPUB", ["/a/One.epub"]] },
    "an unknown field": { doc_file_name: "One.epub", whatever: { of: [{ any: ["Two.epub"] }] } },
    "spaces around it": { uris: [{ path: "/a/One.epub" }, { name: " Two.epub " }] },
    "a URI": { doc_file_name: "One.epub", data: { doc_id: 42, x: "content://y/document/primary%3ABooks%2FTwo.epub?a=1" } },
  };
  it.each(Object.entries(TWO))("asks if the backup names two files, read or not: with %s (F13)", async (_, fields) => {
    const [one, two] = [libraryBook({ path: "One.epub", title: "1", sha256: OLD }), libraryBook({ path: "Two.epub", title: "2", sha256: null })];
    const { books } = await parseBackup({ docs: [{ data: { doc_id: 42 }, ...fields, citations: [{ note_id: 1, note_body: "Words" }] }] });
    for (const vault of [[one, two], [two, one]]) expect(matchBooks(books, vault)[0]!.confidence).toBe("uncertain");
    for (const file of [one, two]) expect(matchBooks(books, [file])[0]).toMatchObject({ confidence: "certain", target: { path: file.path } });
    // Each name counts in the ids too.
    const { books: [other] } = await parseBackup(JSON.parse(JSON.stringify({ docs: [{ data: { doc_id: 42 }, ...fields, citations: [{ note_id: 1, note_body: "Words" }] }] }).replace(/Two(?=\.epub)/i, "Three")));
    expect([other!.sourceId, other!.citations[0]!.sourceId]).not.toEqual([books[0]!.sourceId, books[0]!.citations[0]!.sourceId]);
  });

  it("takes no name from the citations, or from what isn't a book's file", async () => {
    const { books } = await parseBackup({ docs: [{ data: { doc_title: "?", doc_format: "epub", ext: ".epub", cover: "Two.jpg", x: "/One.epub/" }, citations: [{ note_body: "Two.epub", x: { path: "/b/Two.epub" } }, "Two.epub"] }] });
    expect(books[0]).toMatchObject({ exactNames: [], possibleNames: [] });
  });

  describe("with an earlier import", () => {
    /** What a backup's book 42 left in the note of old.epub. */
    const imported = async () => {
      const services = fakeServices();
      const { books } = await parseBackup({ docs: [{ data: { doc_id: 42, doc_title: "Old" }, citations: [{ note_id: 1, note_body: "Old words", note_insert_time: 1_700_000_000_000 }] }] });
      const { sourceId, quote, created } = books[0]!.citations[0]!;
      await services.highlights.addMany({ path: "old.epub", sha256: OLD, title: "Old", author: "" }, [
        { id: "h000000001", quote, comment: "", color: "yellow", at: null, pos: null, before: "", after: "", chapter: null, created, source: { from: "readera", id: sourceId } },
      ]);
      return { services, book: books[0]!, notes: await services.highlights.notes() };
    };
    const old = libraryBook({ path: "old.epub", title: "Old", sha256: OLD });
    const other = libraryBook({ path: "new.epub", title: "New", sha256: NEW });

    it("asks if it went into two books, as one of them was a mistake", async () => {
      const { services, book } = await imported();
      const [highlight] = services.highlights.all[0]!.highlights;
      await services.highlights.addMany({ path: "new.epub", sha256: NEW, title: "New", author: "" }, [{ ...highlight!, id: "h000000002" }]);
      expect(matchBooks([book], [old, other], await services.highlights.notes())[0]).toMatchObject({ confidence: "uncertain", reason: "Imported into more than one book before; please verify" });
    });

    it("stays with the file the owner chose by hand, although another has the backup's hash (F1)", async () => {
      // The id has that hash too, so it shows that this is the same book of ReadEra's. Its highlights are in the chosen file, and in the other they would be there twice.
      const services = fakeServices();
      const { books } = await parseBackup({ docs: [{ data: { doc_id: 42, doc_title: "New", doc_file_name: "new.epub", doc_sha256: NEW }, citations: [{ note_id: 1, note_body: "Words" }] }] });
      expect(matchBooks(books, [old, other])[0]).toMatchObject({ confidence: "certain", target: { path: "new.epub" }, reason: "Matched by file hash" });
      await services.highlights.addMany({ path: "old.epub", sha256: OLD, title: "Old", author: "" }, [
        { id: "h000000001", quote: "Words", comment: "", color: "yellow", at: null, pos: null, before: "", after: "", chapter: null, created: "2026-01-01T00:00:00Z", source: { from: "readera", id: books[0]!.citations[0]!.sourceId } },
      ]);
      expect(matchBooks(books, [old, other], await services.highlights.notes())[0]).toMatchObject({ confidence: "certain", target: { path: "old.epub" }, reason: "Imported into this book before" });
    });

    it("asks if the backup has several titles or hashes, and each is another file's", async () => {
      const match = async (data: object) => matchBooks((await parseBackup({ docs: [{ data, citations: [{ note_body: "q" }] }] })).books, [
        libraryBook({ path: "1.epub", title: "One", author: "A, B", sha256: OLD }), libraryBook({ path: "2.epub", title: "Two", author: "B, A", sha256: NEW }),
      ])[0]!;
      expect(await match({ doc_title: "One", doc_authors: ["B", "A"] })).toMatchObject({ confidence: "certain", target: { path: "1.epub" } });
      expect(await match({ doc_title: "One", name: "Two", doc_authors: ["A", "B"] })).toMatchObject({ confidence: "uncertain", target: { path: "1.epub" } });
      expect(await match({ doc_title: "?", doc_sha256: NEW })).toMatchObject({ confidence: "certain", target: { path: "2.epub" } });
      expect(await match({ doc_title: "?", doc_sha256: [NEW, OLD] })).toMatchObject({ confidence: "uncertain" });
    });

    it("doesn't take a file for the earlier one by its path", async () => {
      const { services, book, notes } = await imported();
      const unread = { ...old, sha256: null };
      expect(matchBooks([book], [unread, other], notes)[0]).toMatchObject({ confidence: "uncertain", target: null, reason: "Imported before into old.epub; choose it if it's still the same book" });
      expect(matchBooks([book], [unread, { ...other, sha256: OLD }], notes)[0]).toMatchObject({ confidence: "uncertain", target: { path: "new.epub" }, reason: "Used last time, please check" }); // moved
      expect(matchBooks([{ ...book, exactNames: ["new.epub"] }], [other], notes)[0]).toMatchObject({ confidence: "uncertain", target: { path: "new.epub" }, reason: "Imported before into a file that can't be found now; please verify" });

      // Importing nevertheless reads no file, and adds what is new to the note there is.
      const more = { ...book, citations: [...book.citations, { ...book.citations[0]!, sourceId: "42/2/more", quote: "More old words" }] };
      const readBook = vi.fn(async () => BOOK_BYTES);
      expect(await runImport([{ book: more, target: null }], { services, readBook })).toMatchObject({ found: 2, unplaced: 1, alreadyThere: 1, failed: 0 });
      expect(readBook).not.toHaveBeenCalled();
      expect(services.highlights.all.map(({ sha256, highlights }) => [sha256, highlights.map(({ quote }) => quote)])).toEqual([[OLD, ["Old words", "More old words"]]]);
    });
  });
});

describe("the ids", () => {
  const idsOf = async (doc: object, ...citations: object[]) => (await parseBackup({ docs: [{ data: { doc_id: 42, doc_title: "Old", doc_file_name: "Old.epub", ...doc }, citations }] })).books[0]!;

  const HASHES = { doc_sha256: "a".repeat(64), doc_sha1: "b".repeat(40), doc_md5: "c".repeat(32) };

  it.each(Object.entries(HASHES))("say which file it is by its hash, whatever it is called (%s)", async (key, hash) => {
    const id = async (doc: object) => { const { sourceId, citations } = await idsOf(doc, { note_id: 1, note_body: "Words" }, { note_id: 2, note_page: 1 }); return [sourceId, ...citations.map(citation => citation.sourceId)]; };
    const ids = await id({ [key]: hash });
    expect(await id({ [key]: hash, doc_title: "Renamed", doc_author: "Someone", doc_file_name: "b.epub" })).toEqual(ids);
    for (const other of [await id({ [key]: hash.replace(/^./, "0") }), await id({}), await id({ [key]: "none" })]) expect(other.some(id => ids.includes(id))).toBe(false);
  });

  it("say which file it is by its names if there is no hash", async () => {
    const id = async (doc: object) => (await idsOf(doc, { note_id: 1, note_body: "Words" })).citations[0]!.sourceId;
    expect(new Set(await Promise.all([{}, { doc_title: "New" }, { doc_author: "Someone" }, { doc_file_name: "New.epub" }].map(id))).size).toBe(4);
  });

  it("hold what is written, exactly as it is, and take blank for missing", async () => {
    const id = async (doc: object, citation: object) => (await idsOf(doc, { note_id: 1, ...citation })).citations[0]!.sourceId;
    const different = [
      [{}, {}], [{ doc_id: "42" }, {}], [{}, { note_id: "1" }], [{ doc_file_name: "old.epub" }, {}], [{ doc_file_name: "Old%2Eepub" }, {}], [{ doc_file_name: "/sdcard/Old.epub" }, {}],
      [{ doc_file_name: "Old.epub#1" }, {}], [{ doc_file_name: "Old.epub#2" }, {}], [{ doc_title: "Old " }, {}], [{ doc_title: "Old.epub" }, {}], [{ doc_author: "\u00e9" }, {}], [{ doc_author: "e\u0301" }, {}],
      [{ doc_author: ["A", "B"] }, {}], [{ doc_author: "A, B" }, {}], [{ doc_file_name_title: "Old 1.epub" }, {}], [{ doc_format: "pdf" }, {}],
      [{}, { note_page: 1 }], [{}, { note_page: "1" }], [{}, { note_page: "1.0" }], [{}, { note_index: 1 }], [{}, { note_insert_time: 1 }],
      [{}, { note_body: "Some words" }], [{}, { note_body: "Some  words" }], [{}, { note_body: "Some words " }], [{}, { note_body: "some words" }],
    ];
    expect(new Set(await Promise.all(different.map(([doc, citation]) => id(doc!, citation!)))).size).toBe(different.length);
    for (const blank of [undefined, null, "", "  "]) expect(await id({ doc_author: blank }, { note_page: blank, note_body: blank })).toBe(await id({}, {}));
  });

  it("rest on what the backup says, and on nothing made up or changed later", async () => {
    const id = async (citation: object, doc = {}) => (await idsOf(doc, { note_id: 1, note_page: 1, ...citation })).citations[0]!.sourceId;
    const words = await id({ note_body: "Some words of it" });
    expect(words).toMatch(/^42\/1\/[0-9a-f]{16}$/);
    expect(await id({ note_body: "Some words of it", note_extra: "Mine", note_color: "red", note_page: 7, note_insert_time: 1_700_000_000 })).toBe(words);
    expect(await id({ note_body: "Other words" })).not.toBe(words);

    // The number of pages can change with the size of the text, and with it a position made from it.
    const place = await id({ note_extra: "Mine" });
    expect(await id({ note_extra: "Changed" }, { doc_pages: 300, doc_last_read_time: 1_700_000_000 })).toBe(place);
    const others = await Promise.all([{ note_page: 2 }, { note_index: 0.5 }, { note_insert_time: 1_700_000_000 }, { note_body: " … " }, { note_body: "Note on page 1" }].map(citation => id(citation)));
    expect(new Set([place, ...others]).size).toBe(6);
  });

  it("don't depend on the order of highlights that share one", async () => {
    const citations = [3, 1, 2].map(n => ({ note_id: 1, note_body: "Again", note_extra: `${n}`, note_insert_time: `2024-01-0${n}T12:00:00` }));
    const ids = async (list: object[]) => (await idsOf({}, ...list)).citations.map(({ comment, sourceId }) => `${comment} ${sourceId.replace(/^[^#]*/, "")}`).sort();
    expect(await ids(citations)).toEqual(["1 ", "2 #1", "3 #2"]);
    expect((await idsOf({}, ...citations)).citations.map(({ comment }) => comment)).toEqual(["3", "1", "2"]); // which stays the backup's
    expect(await ids(citations.toReversed())).toEqual(await ids(citations));
  });

  it("don't depend on that order either where numbers and text are mixed (F12)", async () => {
    const ids = async (...pages: unknown[]) => (await idsOf({}, ...pages.map(note_page => ({ note_id: 1, note_body: "Intro", note_page })))).citations.map(({ page, sourceId }) => `${page} ${sourceId}`).sort();
    const expected = await ids(2, 10, "15");
    for (const pages of [[10, "15", 2], ["15", 2, 10], [2, "15", 10]]) expect(await ids(...pages)).toEqual(expected);
  });

  it("don't depend on the order in lists or objects, at any depth (F14)", async () => {
    const ids = async (...docs: object[]) => Promise.all(docs.map(async doc => {
      const { sourceId, citations } = (await parseBackup({ docs: [{ data: { doc_id: 42, doc_title: "One" }, citations: [{ note_id: 1, note_body: "Words" }, { note_id: 2, note_page: { of: [1, 2] } }], ...doc }] })).books[0]!;
      return [sourceId, ...citations.map(citation => citation.sourceId)];
    }));
    const one = { path: "/a/One.epub" }, two = { path: "/b/Two.epub", uri: ["x.pdf", "y.pdf"] };
    const [first, ...others] = await ids(
      { uris: [one, two] }, { uris: [two, one] }, { uris: [one, two, one, null, ""] }, { uris: [{ uri: ["y.pdf", "x.pdf", "x.pdf"], path: "/b/Two.epub" }, one] },
      { uris: [{ ...one, opened: 1_700_000_000 }, two] }, // not a name
    );
    for (const other of others) expect(other).toEqual(first);
    for (const [other] of await ids({ uris: [one] }, { uris: [one, { ...two, uri: "x.pdf" }] })) expect(other).not.toBe(first![0]);
  });

  it("take what is neither a text nor a number for no id (F15)", async () => {
    const none = await idsOf({ doc_id: undefined }, { note_page: 1 });
    for (const text of ['{"toString":"id"}', '{"constructor":1,"__proto__":{"a":1}}', "[42]", "true", "[]", "1e400", '" "']) {
      const id: unknown = JSON.parse(text);
      const { sourceId, citations } = await idsOf({ doc_id: id }, { note_id: id, note_page: 1 });
      expect([sourceId, citations[0]!.sourceId], text).toEqual([none.sourceId, none.citations[0]!.sourceId]);
      expect((await idsOf({ doc_id: id, uid: 7 }, {})).sourceId, text).toMatch(/^7\//); // the next field that has one
    }
  });

  it("are short and plain, whatever ReadEra's are", async () => {
    const strange = ["a/1#2\\", "x\ud800", "two\nlines", "https://example.org/" + "long/".repeat(500), "-->", "日本", " "];
    const books = await Promise.all(strange.map(raw => idsOf({ doc_id: raw }, { note_id: raw, note_body: "q" }, { note_id: raw, note_body: "q", note_extra: "x" })));
    for (const { sourceId, citations } of books) {
      expect(sourceId).toMatch(/^[\w.-]{1,40}\/[0-9a-f]{16}$/);
      const [first, second] = citations.map(citation => citation.sourceId).sort();
      expect(first).toMatch(/^[\w.-]{1,40}\/[\w.-]{1,40}\/[0-9a-f]{16}$/);
      expect(second).toBe(`${first}#1`);
    }
    expect(new Set(books.map(({ sourceId }) => sourceId)).size).toBe(strange.length);
  });

  it("are the same for the entries of one book, which become one (F16)", async () => {
    const entry = (words: string, more = {}) => ({ data: { doc_id: 42, doc_file_name: "One.epub", ...more }, citations: [{ note_id: 1, note_body: "Common" }, { note_id: 2, note_body: words }] });
    const docs = [entry("AAA"), entry("BBB"), entry("AAA")];
    for (const list of [docs, docs.toReversed()]) {
      const { books } = await parseBackup({ docs: list });
      expect(books).toHaveLength(1);
      expect(books[0]!.citations.map(({ quote }) => quote).sort()).toEqual(["AAA", "BBB", "Common"]);
      for (const { sourceId } of books[0]!.citations) expect(sourceId).toMatch(/^42\/[12]\/[0-9a-f]{16}$/);
      expect(await runImport([{ book: books[0]!, target: null }], { services: fakeServices(), readBook: vi.fn() })).toMatchObject({ found: 3, unplaced: 3, alreadyThere: 0, failed: 0 });
    }

    const { books: [book], skippedEmpty } = await parseBackup({ docs: [
      entry("AAA", { doc_position: 0.9, doc_last_read_time: 1_600_000_000, doc_favorite_time: 1_600_000_000 }), entry("AAA", { doc_position: 0.4, doc_last_read_time: 1_700_000_000 }),
      entry("AAA", { doc_last_read_time: 1_800_000_000, doc_to_read_time: 1_500_000_000 }), { ...entry(""), citations: [] },
    ] });
    expect(book).toMatchObject({ progress: 0.4, lastReadTime: "2023-11-14T22:13:20Z", shelf: "to-read", favorite: true });
    expect(skippedEmpty).toBe(0);
  });

  it("don't depend on the order of books that share ReadEra's", async () => {
    const docs = ["Old", "New"].map(title => ({ data: { doc_id: 42, doc_title: title }, citations: [{ note_id: 1, note_body: `${title} words` }] }));
    const ids = async (list: object[]) => (await parseBackup({ docs: list })).books.flatMap(({ sourceId, citations }) => [sourceId, citations[0]!.sourceId]).sort();
    expect(new Set(await ids(docs)).size).toBe(4);
    expect(await ids(docs.toReversed())).toEqual(await ids(docs));
  });
});

describe("whatever a backup says", () => {
  /** The same numbers at every run, so that a failure can be repeated. */
  const randomFrom = (seed: number) => {
    const next = () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32; };
    const pick = <T>(list: readonly T[]): T => list[Math.floor(next() * list.length)]!;
    const shuffle = <T>(list: readonly T[]): T[] => list.map(value => [next(), value] as const).sort(([a], [b]) => a - b).map(([, value]) => value);
    return { next, pick, shuffle };
  };
  const PIECES = ["Story", "story", "caf\u00e9", "cafe\u0301", " ", "  ", "#1", "#2", "#", "%", "%23", "%25", "%2F", "?", "?a=1", "/", "\\", "1", "10", "2", "\"", "\",\"", "[", "null", ".epub", "\n", "\ud800", "://", "file://"];
  const BLANK = [undefined, null, "", " "];

  it("two entries that differ in what goes into the id never share one", async () => {
    const { next, pick } = randomFrom(1);
    const text = () => Array.from({ length: 1 + Math.floor(next() * 3) }, () => pick(PIECES)).join("");
    const value = () => (next() < 0.2 ? pick(BLANK) : next() < 0.3 ? pick([1, 2, 10, 0, 0.5, -1]) : text());
    const none = (raw: unknown) => (raw === undefined || (typeof raw === "string" && !raw.trim()) ? null : raw);

    const decoded = (text: string) => { try { return decodeURIComponent(text); } catch { return text; } };
    const isName = (raw: unknown) => typeof raw === "string"
      && [raw.split("/").at(-1)!, decoded(raw.trim().replace(/[?#][^]*/, "")).split(/[\\/]/).at(-1)!].some(name => /[^]\.epub$/.test(name.trim()));

    const ids = new Map<string, string>(), said = new Map<string, string>();
    let pairs = 0;
    for (let round = 0; round < 400; round++) {
      const first = {
        doc_id: value(), doc_sha256: next() < 0.2 ? pick(["a", "b"]).repeat(64) : undefined, doc_file_name: value(), doc_title: value(), doc_author: value(),
        note_id: value(), note_body: value(), note_insert_time: value(), note_index: value(), note_page: value(),
      };
      // The entry itself, and others that differ in one value.
      const entries = [first, ...Object.keys(first).filter(key => key !== "doc_sha256").map(key => ({ ...first, [key]: value() }))];
      for (const entry of entries) {
        const { doc_id, doc_sha256, doc_file_name, doc_title, doc_author, ...citation } = entry;
        const book = (await parseBackup({ docs: [{ data: { doc_id, doc_sha256, doc_file_name, doc_title, doc_author }, citations: [citation] }] })).books[0]!;
        const { note_id, note_body, note_insert_time, note_index, note_page } = citation;
        const names = [...new Set([doc_id, doc_file_name, doc_title, doc_author].filter(isName))].sort();
        const file = [none(doc_id), ...doc_sha256 ? [doc_sha256] : [names, none(doc_title), none(doc_author)]];
        const isKnownByWords = none(note_id) !== null && typeof note_body === "string" && /[a-z\d\ud800]/i.test(note_body);
        const highlight = [...file, none(note_id), none(note_body), ...isKnownByWords ? [] : [none(note_insert_time), none(note_index), none(note_page)]];
        for (const [id, what] of [[book.sourceId, JSON.stringify(file)], [book.citations[0]!.sourceId, JSON.stringify(highlight)]] as const) {
          expect(id).toMatch(/^[\w.-]{1,40}(\/[\w.-]{1,40})?\/[0-9a-f]{16}$/);
          expect(said.get(id) ?? what, id).toBe(what);
          expect(ids.get(what) ?? id, what).toBe(id);
          said.set(id, what);
          ids.set(what, id);
          pairs++;
        }
      }
    }
    expect(said.size).toBeGreaterThan(2000);
    expect(pairs).toBeGreaterThan(said.size); // so some did say the same
  }, 60_000);

  describe("of any shape", () => {
    type Json = unknown;
    const DOC_KEYS = ["doc_id", "uid", "doc_title", "name", "doc_file_name_title", "doc_authors", "author", "doc_file_name", "doc_uri", "path", "uris", "doc_format", "doc_sha256", "sha1", "doc_last_read_time", "favorite", "doc_pages", "status"];
    const NOTE_KEYS = ["note_id", "id", "note_body", "text", "note_page", "page", "note_index", "position", "note_insert_time", "date", "note_color", "note_chapter"];
    const ODD_KEYS = ["toString", "constructor", "__proto__", "valueOf", "length", "0", "title", "x"];
    const NAMES = ["One.epub", "/a/One.epub", "Two.epub", "/b/Two.epub", "file:///b/Two.epub", "file:///c/T%77o.epub", "Two%2Eepub"], WORDS = ["One", "Two", "one", "Writer", "Other", "Words", "", " ", "\ud800", "1", "2020-01-01"];
    const HASHES = ["a".repeat(64), "b".repeat(64), "c".repeat(40)];

    /** Makes JSON as text, as only parsing gives an object a `__proto__` of its own. */
    const make = (seed: number) => {
      const { next, pick, shuffle } = randomFrom(seed);
      const object = (entries: [string, string][]) => `{${entries.map(([key, text]) => `${JSON.stringify(key)}:${text}`).join(",")}}`;
      const list = (length: number, item: () => string) => `[${Array.from({ length: Math.floor(next() * (length + 1)) }, item).join(",")}]`;
      const scalar = () => (next() < 0.5 ? JSON.stringify(pick([...NAMES, ...WORDS])) : pick(["null", "true", "false", "0", "1", "2", "-1", "0.5", "1e400", "1600000000", JSON.stringify(pick(HASHES))]));
      const any = (depth = 3): string => (depth === 0 || next() < 0.4 ? scalar()
        : next() < 0.5 ? list(3, () => any(depth - 1))
        : object(Array.from({ length: Math.floor(next() * 4) }, () => [pick([...ODD_KEYS, "path", "uri", "sha256", "name", "text"]), any(depth - 1)])));
      /** Mostly what is expected there. */
      const likely = (key: string): string => (next() < 0.25 ? any()
        : /uris/.test(key) ? list(3, () => (next() < 0.3 ? any() : next() < 0.5 ? JSON.stringify(pick(NAMES)) : object([["path", JSON.stringify(pick(NAMES))], ["x", any(1)]])))
        : /path|uri|file_name/.test(key) ? JSON.stringify(pick(NAMES))
        : /sha/.test(key) ? JSON.stringify(pick(HASHES))
        : /authors/.test(key) ? pick(['["Writer","Other"]', '["Other","Writer","Writer"]', '[{"name":"Writer"},7]', '"Writer"'])
        : /author/.test(key) ? pick(['"Writer"', '"Other, Writer"']) : /title|name/.test(key) ? pick(['"One"', '"Two"'])
        : /id$/.test(key) ? pick(["1", "42", '"1"']) : scalar());
      const some = (keys: readonly string[], share: number): [string, string][] =>
        [...keys.filter(() => next() < share), ...ODD_KEYS.filter(() => next() < 0.05)].filter((key, i, all) => all.indexOf(key) === i).map(key => [key, likely(key)]);
      const shuffled = (value: Json): string => (Array.isArray(value) ? `[${shuffle(value).map(shuffled).join(",")}]`
        : typeof value === "object" && value !== null ? object(shuffle(Object.entries(value)).map(([key, child]) => [key, shuffled(child)]))
        : value === Infinity ? "1e400" : JSON.stringify(value));
      return { next, pick, object, list, any, some, shuffled };
    };
    /** Two values with the same text are the same but for order and what is missing. */
    const plain = (value: Json): string | null => (value === null || value === Infinity || (typeof value === "string" && !value.trim()) ? null
      : Array.isArray(value) ? `[${[...new Set(value.map(plain))].filter(text => text !== null).sort().join(",")}]`
      : typeof value === "object" ? `{${Object.entries(value).map(([key, child]) => [JSON.stringify(key), plain(child)]).filter(([, text]) => text !== null).map(pair => pair.join(":")).sort().join(",")}}`
      : JSON.stringify(value));

    it("a backup can be read if it is JSON with a list of books", async () => {
      const { any, list, object, pick } = make(4);
      for (let round = 0; round < 500; round++) {
        const raw: Json = JSON.parse(pick([() => object([["docs", list(4, any)], ["books", any()]]), () => list(4, any), () => object([["docs", list(2, () => object([["data", any()], ["citations", list(4, any)]]))]])])());
        const { books } = await parseBackup(raw);
        expect(() => describeStructure(raw)).not.toThrow();
        for (const book of books) for (const text of [book.title, book.author, ...book.citations.map(({ quote }) => quote)]) expect(typeof text).toBe("string");
        matchBooks(books, [libraryBook({ path: "One.epub" })]);
      }
      // As deep as JSON can be parsed.
      for (const deep of ["[".repeat(5_000) + "]".repeat(5_000), '{"path":'.repeat(5_000) + "1" + "}".repeat(5_000)]) {
        for (const key of [...DOC_KEYS, "data"]) await parseBackup(JSON.parse(`[{"citations":[{"text":"q"}],"${key}":${deep}}]`));
        for (const key of [...NOTE_KEYS, "note_extra"]) {
          const { books } = await parseBackup(JSON.parse(`[{"title":"One","citations":[{"${key}":${deep}},{"text":"Words"}]}]`));
          expect(books[0]!.citations.map(({ quote }) => quote)).toEqual(["(Empty quote)", "Words"]);
        }
      }
    }, 60_000);

    it("shuffling it changes nothing, no highlight is lost, nothing is certain that isn't, and importing it again adds nothing", async () => {
      const { next, pick, some, object, shuffled } = make(5);
      const bytesOf = (path: string) => new TextEncoder().encode(path).buffer as ArrayBuffer;
      const file = async (path: string, title: string, author: string, isRead = true) => ({ ...libraryBook({ path, title, author }), sha256: isRead ? await sha256Hex(bytesOf(path)) : null });
      const vault = await Promise.all([file("1/One.epub", "One", "Writer"), file("2/Two.epub", "Two", "Writer, Other", false), file("3/Three.epub", "Two", "Writer"), file("4/Four.epub", "Four", "Other, Writer")]);
      const ownHash = JSON.stringify(vault[0]!.sha256);
      const count = { certain: 0, "asked for several files": 0, "the same book twice": 0, "the same highlight twice": 0, numbered: 0, "earlier without a hash": 0, "earlier with a hash": 0 };
      const everything = (value: Json, except?: Json): string[] => (typeof value === "string" ? [value]
        : typeof value === "object" && value !== null ? Object.values(value).filter(child => child !== except).flatMap(child => everything(child, except)) : []);

      for (let round = 0; round < 500; round++) {
        // Few fields and values, and much that is there twice: books, highlights, or only some of what is said about them.
        const highlights = Array.from({ length: 5 }, () => object([...next() < 0.5 ? some(NOTE_KEYS, 0.3)
          : [["note_id", "1"], ["note_body", '"Words"'], ...some(["note_page", "note_index", "note_insert_time", "note_color", "x"], 0.3)] as [string, string][],
        ...next() < 0.6 ? [["note_extra", pick(['"Mine"', '"Mine "', '"Other"', '["Mine"]'])] as [string, string]] : []]));
        const known = Array.from({ length: 2 }, () => ({ data: some(DOC_KEYS.filter(key => !/time|favorite|status|pages/.test(key)), 0.3), item: some(["uris", "title", "path", "x"], 0.4) }));
        const docs = Array.from({ length: 1 + Math.floor(next() * 4) }, () => {
          const { data, item } = pick(known);
          const more = [["doc_position", pick(["0.2", "0.7", "null"])], ["doc_last_read_time", pick(["null", "1600000000", "1700000000"])], ["favorite", pick(["true", "false"])], ["status", pick(['"to-read"', '"reading-now"', '"finished"', "null"])]] as [string, string][];
          const hash = next() < 0.3 ? pick([ownHash, JSON.stringify("f".repeat(64))]) : null; // the same for books with other titles
          return object([
            ["data", object([...data.filter(([key]) => !hash || key !== "doc_sha256"), ...hash ? [["doc_sha256", hash] as [string, string]] : [], ...more])],
            ["citations", `[${Array.from({ length: Math.floor(next() * 5) }, () => (next() < 0.1 ? pick(["7", "null", '"Two.epub"', "[[]]"]) : pick(highlights))).join(",")}]`], ...item,
          ]);
        });
        const text = `{"docs":[${[...docs, ...next() < 0.3 ? [pick(["7", "null", '"x"', "[]", "true"])] : []].join(",")}]}`;
        const parse = async (text: string) => (await parseBackup(JSON.parse(text))).books;
        const books = await parse(text);

        // What each entry says by itself, and which are the same book.
        const said = new Map<string, Record<string, Json>[]>();
        for (const doc of docs) {
          const alone = JSON.parse(doc) as Record<string, Json>;
          const { books: [book] } = await parseBackup({ docs: [{ ...alone, citations: [{ text: "Words" }] }] });
          said.set(book!.sourceId, [...said.get(book!.sourceId) ?? [], alone]);
        }
        expect(new Set(books.map(({ sourceId }) => sourceId)).size, text).toBe(books.length);
        for (const [sourceId, entries] of said) {
          const book = books.find(book => book.sourceId === sourceId);
          const cited = entries.flatMap(({ citations }) => citations as Json[]).filter(value => typeof value === "object" && value !== null && !Array.isArray(value));
          const different = new Map(cited.map(value => [plain(value), value]));
          const data = entries.map(entry => entry["data"] as Record<string, number | string | boolean | null>);
          const places = data.filter(({ doc_position }) => doc_position !== null).map(({ doc_last_read_time, doc_position }) => [Number(doc_last_read_time), Number(doc_position)] as const).sort(([a, b], [c, d]) => c - a || d - b);
          const status = ["finished", "reading-now", "to-read"].find(status => data.some(one => one["status"] === status));
          const favorite = data.some(one => one["favorite"] === true);
          if (!different.size && !places.length && !status && !favorite) { expect(book, text).toBeUndefined(); continue; }
          expect(book, text).toMatchObject({ progress: places[0]?.[1] ?? null, shelf: status === "finished" ? "have-read" : status ?? null, favorite });
          expect(book!.citations.length, text).toBe(different.size);
          const wordsOf = (value: Json) => { const { note_extra } = value as Record<string, Json>; return typeof note_extra === "string" ? note_extra.trim() : ""; };
          expect(book!.citations.map(({ comment }) => comment).sort(), text).toEqual([...different.values()].map(wordsOf).sort());
          if (entries.length > 1) count["the same book twice"]++;
          if (cited.length > different.size) count["the same highlight twice"]++;
        }
        const ids = books.flatMap(({ sourceId, citations }) => [sourceId, ...citations.map(citation => citation.sourceId)]);
        expect(new Set(ids).size, text).toBe(ids.length);
        count.numbered += ids.filter(id => id.includes("#")).length;

        const services = fakeServices({ library: new FakeLibrary(vault) });
        const readBook = async (path: string) => bytesOf(path);
        const check = async (list: BackupBook[]) => {
          const notes = await services.highlights.notes();
          const matches = matchBooks(list, vault, notes);
          for (const { book, target, confidence } of matches) {
            const own = new Set(book.citations.map(({ sourceId }) => sourceId));
            const earlier = notes.filter(note => note.sha256 && note.highlights.some(({ source }) => own.has(source!.id!)));
            if (earlier.length) count[book.hasHash ? "earlier with a hash" : "earlier without a hash"]++;
            if (earlier.length && !book.hasHash) expect(confidence, text).not.toBe("certain");
            const names = new Set<string>(), titles = new Set<string>(), authors = new Set<string>();
            for (const entry of said.get(book.sourceId)!) {
              for (const name of everything(entry, entry["citations"])) for (const one of [name, ...name.startsWith("file:") ? [decodeURIComponent(name)] : []]) names.add(one.split("/").at(-1)!);
              for (const object of [entry["data"], entry] as Record<string, Json>[]) {
                for (const key of ["doc_title", "title", "name", "doc_file_name_title"]) for (const title of everything(object[key])) titles.add(title.toLowerCase());
                for (const key of ["doc_authors", "author"]) {
                  const field = object[key];
                  const list = typeof field === "string" ? field.split(", ") : Array.isArray(field) ? field.flatMap((item: Json) => (typeof item === "string" ? item.split(", ") : (item as { name?: Json } | null)?.name)).filter(name => typeof name === "string") : [];
                  authors.add([...new Set(list)].sort().join());
                }
              }
            }
            const exact = vault.filter(({ path, title, author }) => names.has(path.slice(2)) || (titles.has(title.toLowerCase()) && authors.has(author.split(", ").sort().join())));
            if (confidence === "certain") count.certain++;
            else if (exact.length > 1) count["asked for several files"]++;
            // Certain is what has its hash, or went there before with a hash, or is the only one.
            if (confidence !== "certain" || (book.hasHash && (book.sha256.includes(target!.sha256!) || earlier.length))) continue;
            expect(exact.map(({ path }) => path), text).toEqual([target!.path]);
          }
          return matches;
        };
        const outcome = async (list: BackupBook[]) => (await check(list)).map(({ book, target, confidence, reason }) => JSON.stringify([
          book.sourceId, target?.path, confidence, reason, book.progress, book.lastReadTime, book.shelf, book.favorite, ...book.citations.map(({ comment, sourceId }) => `${sourceId} ${comment}`).sort()])).sort();
        const others = await Promise.all([1, 2, 3].map(() => parse(shuffled(JSON.parse(text)))));
        for (const other of others) expect(await outcome(other), text).toEqual(await outcome(books));

        // The owner takes what is suggested, or another file.
        const found = books.reduce((sum, { citations }) => sum + citations.length, 0);
        const plan = (await check(books)).map(({ book, target }) => ({ book, target: next() < 0.3 ? pick([null, ...vault]) : target }));
        const all = () => services.highlights.all.flatMap(({ highlights }) => highlights.map(({ source }) => source!.id!)).sort();
        const report = await runImport(plan, { services, readBook });
        expect([report.found, report.placed + report.unplaced, report.alreadyThere, report.failed], text).toEqual([found, found, 0, 0]);
        const imported = all();
        expect(imported, text).toEqual(books.flatMap(({ citations }) => citations.map(({ sourceId }) => sourceId)).sort());
        for (const again of [books, others[0]!]) {
          expect(await outcome(again), text).toEqual(await outcome(books));
          expect(await runImport(await check(again), { services, readBook }), text).toMatchObject({ found, placed: 0, unplaced: 0, alreadyThere: found, failed: 0 });
          expect(all(), text).toEqual(imported);
        }
      }
      for (const [what, times] of Object.entries(count)) expect(times, what).toBeGreaterThan(50);
    }, 60_000);
  });

  it("no match is certain while another file has the book's exact name, or its title and author", async () => {
    const { next, pick } = randomFrom(3);
    const NAMES = ["Story #1.epub", "Story #2.epub", "story #1.epub", "Story%20%231.epub", "Story .epub", "Story.epub", "Story.pdf", "Story?.epub", "50%.epub", "50%25.epub", "caf\u00e9.epub", "cafe\u0301.epub", "a\\Story.epub", "1.pdf"];
    const TITLES = ["Story", "story", "Story  ", "Story #1", "caf\u00e9", "cafe\u0301", "1"], AUTHORS = ["Writer", "writer", "\u00c9mile", "E\u0301mile", ""];
    const same = (a: string, b: string) => a.normalize("NFC").toLowerCase() === b.normalize("NFC").toLowerCase();
    const sameText = (a: string, b: string) => a.trim() !== "" && same(a.trim(), b.trim());
    const count = { certain: 0, chosen: 0, byHash: 0, asked: 0, earlier: 0 };
    for (let round = 0; round < 3000; round++) {
      const vault = Array.from({ length: 1 + Math.floor(next() * 4) }, (_, i) => {
        const isRead = next() < 0.7, path = `${i}/${pick(NAMES)}`;
        return libraryBook({ path, format: path.endsWith("pdf") ? "pdf" : "epub", title: isRead ? pick(TITLES) : path.slice(2).replace(/\.\w+$/, ""), author: isRead ? pick(AUTHORS) : "", sha256: isRead ? `${i}`.repeat(64) : null });
      });
      const name = pick(NAMES), title = pick(TITLES), author = pick(AUTHORS);
      const hash = next() < 0.3 ? pick(["0", "1", "f"]).repeat(64) : undefined;
      const written = pick([name, `/sdcard/${name}`, `file:///sdcard/${name}`, `file:///sdcard/${encodeURIComponent(name)}`]);
      const book = (await parseBackup({ docs: [{ data: { doc_id: 42, doc_file_name: written, doc_title: title, doc_author: author, doc_sha256: hash, doc_format: pick([undefined, "epub", "pdf"]) }, citations: [{ note_id: 1, note_body: "Intro" }] }] })).books[0]!;

      // A URI can also mean the decoded name.
      const names = written.startsWith("file:") ? [written.split("/").at(-1)!, decodeURIComponent(/%(?![0-9a-f]{2})/i.test(written) ? "" : written.replace(/[?#].*/, "")).split(/[\\/]/).at(-1)!] : [name];
      const isNamed = (file: LibraryBook) => names.some(one => same(file.path.slice(2), one));

      const services = fakeServices();
      const chosen = next() < 0.5 ? pick(vault) : null;
      if (chosen?.sha256) {
        await services.highlights.addMany({ path: chosen.path, sha256: chosen.sha256, title: chosen.title, author: chosen.author }, [
          { id: "h000000001", quote: "Intro", comment: "", color: "yellow", at: null, pos: null, before: "", after: "", chapter: null, created: "2026-01-01T00:00:00Z", source: { from: "readera", id: book.citations[0]!.sourceId } },
        ]);
      }
      const { target, confidence } = matchBooks([book], vault, await services.highlights.notes())[0]!;
      const others = vault.filter(file => file !== target && (isNamed(file) || (sameText(file.title, title) && sameText(file.author, author))));
      const what = JSON.stringify({ written, title, author, hash, chosen: chosen?.path, target: target?.path, vault });
      if (chosen?.sha256 && !hash) {
        expect([target?.path, confidence], what).toEqual([chosen.path, "uncertain"]);
        count.earlier++;
        continue;
      }
      if (confidence !== "certain") {
        if (others.length) count.asked++;
        continue;
      }
      count.certain++;
      const isChosen = !!chosen?.sha256 && target === chosen;
      if (hash && isChosen) count.chosen++;
      else if (hash && target!.sha256 === hash && !chosen?.sha256) count.byHash++; // the very file
      else expect(others.map(({ path }) => path), what).toEqual([]);
      if (!isChosen && target!.sha256 !== hash) expect(isNamed(target!) || (sameText(target!.title, title) && sameText(target!.author, author)), what).toBe(true);
    }
    for (const [what, times] of Object.entries(count)) expect(times, what).toBeGreaterThan(50);
  }, 60_000);
});

/**
 * An import, then a later backup: of the same book, or of another one to which ReadEra has given the same ids. Whatever the
 * backup is like, no highlight may be lost or be there twice, none may go to another book's file as a certain match, and the
 * totals must add up.
 */
describe("importing again", () => {
  const TZ = process.env["TZ"];
  afterEach(() => {
    vi.useRealTimers();
    if (TZ === undefined) delete process.env["TZ"]; else process.env["TZ"] = TZ;
  });
  const bytesOf = (path: string) => new TextEncoder().encode(path).buffer as ArrayBuffer;
  const readBook = async (path: string) => bytesOf(path);
  const fileOf = async (path: string) => libraryBook({ path, title: path, sha256: await sha256Hex(bytesOf(path)) });

  const DATES: Record<string, readonly [old: unknown, other: unknown]> = {
    number: [1_600_000_000, 1_650_000_000_000],
    "with an offset": ["2024-01-02T12:00:00+02:00", "2024-03-02T12:00:00Z"],
    "without one": ["2024-01-02T12:00:00", "2024-03-02T12:00:00"],
    invalid: ["yesterday", "yesterday"],
    missing: [undefined, undefined],
  };
  interface Backup { hash?: boolean; words?: string; date?: unknown; comment?: string; reversed?: boolean }
  /** Two highlights of a book with the ids 42, 1 and 2, of which the first is the one to look at. */
  const backupOf = async (name: "Old" | "New", { hash = false, words = "", date, comment = `On ${name}`, reversed = false }: Backup) => {
    const citations = [{ note_id: 1, note_page: 1, note_extra: comment, note_body: words, note_insert_time: date }, { note_id: 2, note_page: 1, note_extra: `Also on ${name}`, note_body: words, note_insert_time: date }];
    return (await parseBackup({ docs: [{
      data: { doc_id: 42, doc_file_name: `${name}.epub`, doc_title: name, ...hash && { doc_sha256: (await fileOf(`${name}.epub`)).sha256 } },
      citations: reversed ? citations.toReversed() : citations,
    }] })).books[0]!;
  };

  const both = [true, false];
  const groups = [["the same book", "Shared words"], ["another book", "Its own words"], ["another book", "Shared words"], ["the same book", ""], ["another book", ""]]
    .flatMap(([which, words]) => both.flatMap(hash => Object.keys(DATES).map(date => ({ which, words, hash, date }))));

  it.each(groups)("$which, words '$words', hash $hash, date $date", async ({ which, words, hash, date }) => {
    const same = which === "the same book";
    const [old, other, mine] = await Promise.all(["Old.epub", "New.epub", "Mine.epub"].map(fileOf)) as [LibraryBook, LibraryBook, LibraryBook];
    const own = same ? old : other;
    let time = Date.UTC(2026, 0, 1); // what has no date gets the time of its import
    vi.useFakeTimers({ toFake: ["Date"], now: time });

    for (const adjusted of both) for (const recommented of both) for (const first of [old, mine, null]) for (const then of ["read", "unread", "missing"]) {
      const name = [adjusted && "adjusted", recommented && "other comment", `first ${first?.path ?? "without a file"}`, `then ${then}`].filter(Boolean).join(", ");
      const services = fakeServices();
      const run = async (book: BackupBook, target: LibraryBook | null) => {
        vi.setSystemTime(time += 86_400_000);
        const report = await runImport([{ book, target }], { services, readBook });
        expect(report, name).toMatchObject({ found: 2, failed: 0 });
        expect(report.placed + report.unplaced + report.alreadyThere, name).toBe(2);
        return report.alreadyThere;
      };
      const where = () => services.highlights.all.flatMap(({ sha256, highlights }) => highlights.map(({ comment }) => `${comment}: ${sha256}`)).sort();

      process.env["TZ"] = "UTC";
      const [dateOfOld, dateOfOther] = DATES[date]!;
      // The owner may have chosen a file that nothing points to.
      await run(await backupOf("Old", { hash, words: words === "Its own words" ? "Shared words" : words!, date: dateOfOld }), first);
      if (adjusted) services.highlights.all[0]!.highlights.forEach(highlight => { highlight.quote = "Adjusted"; });

      process.env["TZ"] = "America/New_York";
      const [name2, date2] = same ? ["Old", dateOfOld] as const : ["New", dateOfOther] as const;
      const comment = same && !recommented ? "On Old" : "Other comment";
      const book = await backupOf(name2, { hash, words: words!, date: date2, comment, reversed: true });
      const again = await backupOf(name2, { hash, words: words!, date: date2, comment });
      const isOut = (file: LibraryBook) => file === own || (same && file === first);
      const vault = [mine, other, old].flatMap(file => (then === "read" || !isOut(file) ? [file] : then === "unread" ? [{ ...file, sha256: null }] : []));

      const match = matchBooks([book], vault, await services.highlights.notes())[0]!;
      const isChosen = same && first === mine; // by the owner, although another file has its name
      const expected = then === "missing" ? [null, "none"]
        : !same || !first ? [own.path, "certain"]
        : then === "unread" ? [null, "uncertain"]
        : [first.path, hash ? "certain" : "uncertain"];
      expect([match.target?.path ?? null, match.confidence], name).toEqual(expected);

      // What the preview suggests, three times.
      expect(await run(book, match.target), name).toBe(same ? 2 : 0);
      const after = where();
      const ofOld = `: ${(same && match.target && !first ? old : first)?.sha256 ?? null}`;
      expect(after, name).toEqual([`On Old${ofOld}`, `Also on Old${ofOld}`, ...same ? [] : [`Other comment: ${match.target ? other.sha256 : null}`, `Also on New: ${match.target ? other.sha256 : null}`]].sort());
      for (const next of [again, book]) {
        const { target } = matchBooks([next], vault, await services.highlights.notes())[0]!;
        expect(await run(next, target), name).toBe(2);
        expect(where(), name).toEqual(after);
      }

      // Once every file is there and read, nothing new comes either, and each book has its own note.
      const isKnown = !!match.target || (same && !!first); // by a note with a file
      const last = matchBooks([book], [mine, other, old], await services.highlights.notes())[0]!;
      expect([last.target?.path, last.confidence], name).toEqual([(isChosen ? mine : own).path, isKnown && !hash ? "uncertain" : "certain"]);
      expect(await run(book, last.target), name).toBe(2);
      expect(where(), name).toEqual([...same ? ["On Old", "Also on Old"].map(text => `${text}: ${last.target!.sha256}`)
        : [`On Old: ${first?.sha256 ?? null}`, `Also on Old: ${first?.sha256 ?? null}`, `Other comment: ${other.sha256}`, `Also on New: ${other.sha256}`]].sort());
    }
  });

  it("keeps two books without files apart that share their id and title (F7)", async () => {
    const services = fakeServices();
    const books = await Promise.all([["a", "Old words"], ["b", "New words"]].map(async ([digit, note_body]) => (await parseBackup({ docs: [{ data: { doc_id: 42, doc_title: "Same", doc_sha256: digit!.repeat(64) }, citations: [{ note_id: 1, note_body }] }] })).books[0]!));
    const file = await fileOf("New.epub");
    await runImport([{ book: books[0]!, target: null }], { services, readBook });
    expect(await runImport([{ book: books[1]!, target: file }], { services, readBook })).toMatchObject({ found: 1, alreadyThere: 0, failed: 0 });
    expect(services.highlights.all.map(({ sha256, highlights }) => [sha256, highlights.map(({ quote }) => quote)])).toEqual([[null, ["Old words"]], [file.sha256, ["New words"]]]);
  });

  it("doesn't take a common quotation under reused ids for the earlier book's (F8)", async () => {
    const services = fakeServices();
    const [old, other] = await Promise.all(["Old.epub", "New.epub"].map(fileOf)) as [LibraryBook, LibraryBook];
    await runImport([{ book: await backupOf("Old", { hash: true, words: "Introduction" }), target: old }], { services, readBook });
    const book = await backupOf("New", { hash: true, words: "Introduction" });
    expect(matchBooks([book], [old, { ...other, sha256: null }], await services.highlights.notes())[0]).toMatchObject({ confidence: "certain", target: { path: "New.epub" }, reason: "Matched by file name" });
    expect(await runImport([{ book, target: null }], { services, readBook })).toMatchObject({ found: 2, unplaced: 2, alreadyThere: 0 });
  });

  it("doesn't take one file for another whose name differs only after a # (F10)", async () => {
    const services = fakeServices();
    const names = ["Story #1.epub", "Story #2.epub"];
    const [first, second] = await Promise.all(names.map(fileOf)) as [LibraryBook, LibraryBook];
    const [one, two] = await Promise.all(names.map(async doc_file_name => (await parseBackup({ docs: [{ data: { doc_id: 42, doc_title: "Story", doc_file_name }, citations: [{ note_id: 1, note_body: "Intro" }] }] })).books[0]!)) as [BackupBook, BackupBook];
    await runImport([{ book: one, target: first }], { services, readBook });
    const notes = await services.highlights.notes();
    expect(matchBooks([two], [first], notes)[0]!.confidence).not.toBe("certain");
    expect(matchBooks([two], [first, { ...second, sha256: null }], notes)[0]).toMatchObject({ confidence: "certain", target: { path: "Story #2.epub" } });
    expect(await runImport([{ book: two, target: second }], { services, readBook })).toMatchObject({ found: 1, alreadyThere: 0, failed: 0 });
    for (const [book, path] of [[one, first.path], [two, second.path]] as const) {
      expect(matchBooks([book], [first, second], await services.highlights.notes())[0]).toMatchObject({ confidence: "uncertain", target: { path } });
    }
  });

  it("knows a comment with a date without an offset in another time zone (F9)", async () => {
    const services = fakeServices(), created: string[] = [];
    for (const [zone, there] of [["UTC", 0], ["America/New_York", 2], ["Asia/Tokyo", 2]] as const) {
      process.env["TZ"] = zone;
      const book = await backupOf("Old", { date: "2024-01-02T12:00:00" });
      created.push(book.citations[0]!.created);
      expect(await runImport([{ book, target: null }], { services, readBook })).toMatchObject({ found: 2, alreadyThere: there });
    }
    expect(new Set(created).size).toBe(3); // so the zones do take effect here
    expect(services.highlights.all.map(({ highlights }) => highlights.length)).toEqual([2]);
  });

  it("doesn't take another book's note without words for this one's (F5)", async () => {
    const services = fakeServices();
    const [old, other] = await Promise.all(["Old.epub", "New.epub"].map(fileOf)) as [LibraryBook, LibraryBook];
    await runImport([{ book: await backupOf("Old", {}), target: old }], { services, readBook });
    const book = await backupOf("New", {});
    expect(book.citations[0]!.quote).toBe(services.highlights.all[0]!.highlights[0]!.quote); // "Note on page 1"
    expect(matchBooks([book], [old, other], await services.highlights.notes())[0]).toMatchObject({ confidence: "certain", target: { path: "New.epub" }, reason: "Matched by file name" });
    expect(await runImport([{ book, target: other }], { services, readBook })).toMatchObject({ found: 2, alreadyThere: 0, failed: 0 });
  });

  it("knows an undated highlight whose words were adjusted, without its file (F6)", async () => {
    const services = fakeServices();
    await runImport([{ book: await backupOf("Old", { words: "Words" }), target: await fileOf("Old.epub") }], { services, readBook });
    for (const highlight of services.highlights.all[0]!.highlights) Object.assign(highlight, { quote: "Adjusted", created: "2020-01-01T00:00:00Z" });
    expect(await runImport([{ book: await backupOf("Old", { words: "Words" }), target: null }], { services, readBook })).toMatchObject({ found: 2, unplaced: 0, alreadyThere: 2 });
    expect(services.highlights.all).toHaveLength(1);
  });

  it("finds the note of a book that was renamed in ReadEra by its file's hash", async () => {
    const services = fakeServices();
    const [first, renamed] = await Promise.all(["Old", "Old, second edition"].map(async doc_title => (await parseBackup({ docs: [{ data: { doc_id: 42, doc_title, doc_md5: "a".repeat(32) },
      citations: [{ note_id: 1, note_body: "Words" }, ...doc_title === "Old" ? [] : [{ note_id: 2, note_body: "More" }]] }] })).books[0]!));
    const mine = await fileOf("Mine.epub");
    await runImport([{ book: first!, target: null }], { services, readBook });
    expect(await runImport([{ book: renamed!, target: null }], { services, readBook })).toMatchObject({ found: 2, unplaced: 1, alreadyThere: 1 });
    expect(await runImport([{ book: renamed!, target: mine }], { services, readBook })).toMatchObject({ found: 2, alreadyThere: 2 });
    expect(services.highlights.all.map(({ sha256, highlights }) => [sha256, highlights.length])).toEqual([[mine.sha256, 2]]);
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
    expect(services.highlights.all[0]).toMatchObject({ shelf: "have-read", progress: { pos: 0.4, time: "2024-12-28T15:33:20Z" } });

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
    expect(attachedReport.books[0]!.shelfSet).toBeNull(); // it has been in the note since the first import
    expect(services.highlights.all).toHaveLength(1);
    expect(services.highlights.all[0]).toMatchObject({ sha256: BOOK_SHA, shelf: "have-read" });
    expect(services.highlights.all[0]!.progress).toBeUndefined();
    expect((await services.places.load(BOOK_SHA)).own).toMatchObject({ pos: 0.4, time: "2024-12-28T15:33:20Z" });
    expect(services.highlights.all[0]!.highlights).toHaveLength(1);
    expect(services.highlights.all[0]!.highlights[0]!.at).not.toBeNull();
  });

  describe("of a book without a file, with progress and a shelf", () => {
    const vaultBook = libraryBook({ path: "Books/later.epub", title: BOOK.title, author: BOOK.author, sha256: BOOK_SHA });
    const backup = async (data: object = {}, citations: object[] = [{ note_body: "The boat put in at dusk." }]) => (await parseBackup({ docs: [{ data: {
      doc_id: "later", doc_title: BOOK.title, doc_author: BOOK.author, doc_position: 0.4, doc_last_read_time: Date.UTC(2024, 0, 1), doc_to_read_time: 1735403600000, doc_favorite_time: 1735403600000, ...data,
    }, citations }] })).books[0]!;
    const run = async (services: ReturnType<typeof fakeServices>, book: BackupBook, target: LibraryBook | null = null) =>
      runImport([{ book, target }], { services, readBook: async () => BOOK_BYTES });

    it("imports an explicit Reading Now shelf and keeps it when connecting the note", async () => {
      const services = fakeServices();
      expect(await backup({ doc_to_read_time: null })).toMatchObject({ progress: 0.4, shelf: null });
      await run(services, await backup({ doc_status: "reading_now" }));
      expect(services.highlights.all).toMatchObject([{ sha256: null, shelf: "reading-now", favorite: true }]);
      await run(services, await backup({ doc_status: "finished" }), vaultBook);
      expect(services.highlights.all).toMatchObject([{ sha256: BOOK_SHA, shelf: "reading-now", favorite: true }]);
    });

    it("keeps them once, and lets only newer progress replace older", async () => {
      const services = fakeServices();
      const first = await run(services, await backup());
      expect(first.books[0]!.notes).toEqual(["Reading progress, shelf and favorite are kept in the note until it is connected to the book's file."]);
      const [note] = services.highlights.all;
      expect(note).toMatchObject({ shelf: "to-read", favorite: true, progress: { pos: 0.4, time: "2024-01-01T00:00:00Z" } });
      const before = structuredClone(services.highlights.all);
      await run(services, await backup());
      await run(services, await backup({ doc_position: 0.1, doc_last_read_time: Date.UTC(2023, 0, 1) }));
      expect(services.highlights.all).toEqual(before);

      note!.shelf = "have-read"; // the owner's
      await run(services, await backup({ doc_position: 0.7, doc_last_read_time: Date.UTC(2025, 0, 1) }));
      expect(services.highlights.all).toMatchObject([{ shelf: "have-read", progress: { pos: 0.7, time: "2025-01-01T00:00:00Z" } }]);
      // The note can know more than the backup that is imported once the file is there.
      await run(services, await backup(), vaultBook);
      expect((await services.places.load(BOOK_SHA)).own).toMatchObject({ pos: 0.7, time: "2025-01-01T00:00:00Z" });
      expect(services.highlights.all).toMatchObject([{ sha256: BOOK_SHA, shelf: "have-read" }]);
      expect(services.highlights.all[0]!.progress).toBeUndefined();
    });

    it("keeps the progress in the note while it can't be saved, and saves it with the next import", async () => {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const services = fakeServices();
      await run(services, await backup());
      vi.spyOn(services.places, "saveImported").mockRejectedValueOnce(new Error("The disk is full."));
      const failed = await run(services, await backup(), vaultBook);
      expect(failed.books[0]).toMatchObject({ attached: true, progressSaved: false, notes: ["Reading progress wasn't saved (The disk is full.). It is kept in the book's note, and importing again saves it."] });
      expect(services.highlights.all[0]!.progress).toEqual({ pos: 0.4, time: "2024-01-01T00:00:00Z" });
      expect((await run(services, await backup(), vaultBook)).books[0]!.progressSaved).toBe(true);
      expect(services.highlights.all[0]!.progress).toBeUndefined();
    });

    it("keeps the backup's newer progress in the note if it can't be saved", async () => {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const services = fakeServices();
      const newer = { doc_position: 0.7, doc_last_read_time: Date.UTC(2024, 1, 1) }, progress = { pos: 0.7, time: "2024-02-01T00:00:00Z" };
      await run(services, await backup());
      vi.spyOn(services.places, "saveImported").mockRejectedValue(new Error("The disk is full."));
      const setProgress = vi.spyOn(services.highlights, "setProgress").mockRejectedValueOnce(new Error("The disk is full."));
      // First not even the note can be written.
      expect((await run(services, await backup(newer), vaultBook)).books[0]!.notes).toEqual(["Reading progress wasn't saved (The disk is full.)."]);
      expect((await run(services, await backup(newer), vaultBook)).books[0]!.notes[0]).toContain("It is kept in the book's note");
      expect(setProgress).toHaveBeenCalledTimes(2);
      expect(services.highlights.all[0]!.progress).toEqual(progress);
      vi.mocked(services.places.saveImported).mockRestore();
      await run(services, await backup(), vaultBook);
      expect((await services.places.load(BOOK_SHA)).own).toMatchObject(progress);
      expect(services.highlights.all[0]!.progress).toBeUndefined();
    });

    it("leaves newer progress that a sync brings in the middle in the note, until the next import", async () => {
      const services = fakeServices();
      await run(services, await backup());
      const progress = { pos: 0.7, time: "2024-02-01T00:00:00Z" };
      const save = services.places.saveImported.bind(services.places);
      const spy = vi.spyOn(services.places, "saveImported").mockImplementationOnce((...args) => {
        services.highlights.all[0]!.progress = progress;
        return save(...args);
      });
      expect((await run(services, await backup(), vaultBook)).books[0]).toMatchObject({ progressSaved: true, notes: [] });
      expect(spy).toHaveBeenCalledOnce();
      expect(services.highlights.all[0]!.progress).toEqual(progress);
      // Decided: a place that exists is never overwritten, and the waiting line goes.
      await run(services, await backup(), vaultBook);
      expect((await services.places.load(BOOK_SHA)).own).toMatchObject({ pos: 0.4 });
      expect(services.highlights.all[0]!.progress).toBeUndefined();
    });

    it("leaves a place of this reader, and a status and favorite of the owner's own", async () => {
      const services = fakeServices();
      await run(services, await backup());
      services.places.saveFrom("iPhone a1b2", vaultBook as never, { at: "1", pos: 0.9 }, "2020-01-01T00:00:00Z");
      Object.assign(services.highlights.all[0]!, { shelf: null, favorite: false, own: ["status", "favorite"] });
      for (const target of [null, vaultBook, vaultBook]) await run(services, await backup(), target);
      expect(services.highlights.all).toMatchObject([{ shelf: null, favorite: false }]);
      expect(await services.places.load(BOOK_SHA)).toMatchObject({ own: null, other: { pos: 0.9 } });
      expect(services.highlights.all[0]!.progress).toBeUndefined();
    });

    it("says so if they can't be kept, or if there are no highlights and so no note", async () => {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const services = fakeServices();
      vi.spyOn(services.highlights, "keepDetached").mockRejectedValueOnce(new Error("The disk is full."));
      const failed = await run(services, await backup());
      expect(failed).toMatchObject({ unplaced: 1, failed: 0, detachedCount: 1, metaFailedCount: 1 });
      expect(failed.books[0]!.notes[0]).toMatch(/couldn't be kept \(The disk is full\.\)/);

      const without = fakeServices();
      const report = await run(without, await backup({}, []));
      expect(report).toMatchObject({ metaLostCount: 1, detachedCount: 0 });
      expect(report.books[0]!.notes[0]).toMatch(/not saved: .* no highlights, so it gets no note/);
      expect(without.highlights.all).toEqual([]);
    });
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

  it("reports a book whose note can't be written", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const services = fakeServices();
    vi.spyOn(services.highlights, "addDetached").mockRejectedValueOnce(new Error("The disk is full."));
    const parsed = await parseBackup({
      docs: [{ data: { doc_title: "Unwritable" }, citations: [{ note_body: "Quote" }] }],
    });

    const report = await runImport([{ book: parsed.books[0]!, target: null }], { services, readBook: async () => BOOK_BYTES });
    expect(report).toMatchObject({ found: 1, placed: 0, unplaced: 0, alreadyThere: 0, failed: 1, detachedCount: 0 });
    expect(report.books[0]!.error).toContain("The disk is full");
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
    expect(ids[0]).toMatch(/^101\//);
    expect(ids[1]).toMatch(/^102\//);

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

    // (b) The note without a file has the backup's shelf, while another note for the same hash has shelf: "to-read".
    const detachedBackup = await parseBackup({
      docs: [{ data: { doc_id: "det-shelf", doc_title: BOOK.title, doc_author: BOOK.author, doc_have_read_time: 1735403600000 }, citations: [{ note_body: "The boat put in at dusk." }] }],
    });
    await runImport([{ book: detachedBackup.books[0]!, target: null }], { services, readBook: async () => BOOK_BYTES });
    expect(services.highlights.all.some(n => n.sha256 === null && n.shelf === "have-read")).toBe(true);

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

  it("F9: does not report progress saved when PlaceStore cannot save it", async () => {
    const services = fakeServices({
      places: {
        load: async () => ({ own: null, other: null }),
        save: async () => {},
        saveImported: async () => { throw new Error("The disk is full."); },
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

  it("leaves a shelf that the owner chooses just before the import's is written", async () => {
    const services = fakeServices();
    const vaultBook = libraryBook({ path: "Books/shelf-race.epub", title: BOOK.title, author: BOOK.author, sha256: BOOK_SHA });
    const fill = services.highlights.fillShelf.bind(services.highlights);
    vi.spyOn(services.highlights, "fillShelf").mockImplementation(async (book, kept) => {
      await services.highlights.setShelf(book, { shelf: "to-read" });
      return fill(book, kept);
    });
    const parsed = await parseBackup({
      docs: [{ data: { doc_title: BOOK.title, doc_author: BOOK.author, doc_have_read_time: 1735403600000 }, citations: [] }],
    });
    const report = await runImport([{ book: parsed.books[0]!, target: vaultBook }], { services, readBook: async () => BOOK_BYTES });
    expect(report.books[0]!.shelfSet).toBeNull();
    expect(services.highlights.all[0]!.shelf).toBe("to-read");
  });

  it("F4: leaves the place of a reader save that was under way", async () => {
    const services = fakeServices();
    const vaultBook = libraryBook({ path: "Books/place-race.epub", title: BOOK.title, author: BOOK.author, sha256: BOOK_SHA });
    const ref = { path: vaultBook.path, sha256: BOOK_SHA, title: BOOK.title, author: BOOK.author };
    const save = services.places.saveImported.bind(services.places);
    vi.spyOn(services.places, "saveImported").mockImplementation((...args) => {
      services.places.saveFrom("Computer k3f9", ref, { at: "42", pos: 0.83 }); // it was before us in the queue
      return save(...args);
    });

    const parsed = await parseBackup({
      docs: [{ data: { doc_title: BOOK.title, doc_author: BOOK.author, doc_position: 0.12, doc_last_read_time: 1735400000000 }, citations: [] }],
    });
    const report = await runImport([{ book: parsed.books[0]!, target: vaultBook }], { services, readBook: async () => BOOK_BYTES });
    expect(report.books[0]!.progressSaved).toBe(false);
    expect((await services.places.load(BOOK_SHA)).own!.pos).toBe(0.83);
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
