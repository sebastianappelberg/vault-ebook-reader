// The storage with a made-up vault. test/obsidian/notes.e2e.ts has the real one.
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { BookRef, Highlight } from "../src/contract";
import { parseBackup } from "../src/import/backup";
import { runImport } from "../src/import/run";
import { sha256Hex } from "../src/shared";
import { fakeServices, libraryBook } from "./fakes";

vi.mock("obsidian", () => {
  class TFile { path = ""; name = ""; extension = ""; stat = { mtime: 0, size: 0 }; }
  class TFolder { path = ""; name = ""; children: unknown[] = []; }
  class MarkdownView {}
  return { TFile, TFolder, MarkdownView, Platform: {} };
});
const { TFile, TFolder, MarkdownView } = await import("obsidian") as any;
const { createStore } = await import("../src/notes/store");
const { createPlaceStore } = await import("../src/notes/places");
const { insertHighlight, newDetachedNote, newNote } = await import("../src/notes/format");

const SHA = "ab".repeat(32);
const BOOK: BookRef = { path: "Books/a.epub", sha256: SHA, title: "A Book", author: "" };
const OTHER: BookRef = { path: "Books/b.epub", sha256: "cd".repeat(32), title: "A Book", author: "" };
const make = (id: string, pos: number | null = 0.5): Highlight => ({
  id, quote: `Quote ${id.toUpperCase()}`, comment: "", color: "yellow", at: { start: "s", end: "e" }, pos, before: "", after: "", chapter: null, created: "2026-12-28T20:00:00Z",
});
const noteWith = (book: BookRef, ...ids: string[]) => ids.reduce((text, id) => insertHighlight(text, book.sha256, make(id)), newNote(book));

/** `disk` is what is there; `files` what Obsidian has noticed; `cache` what it has indexed. */
function fakeVault() {
  const disk = new Map<string, string>();
  const files = new Map<string, any>();
  const cache = new Map<string, any>();
  const handlers = new Map<string, Set<(...args: any[]) => void>>();
  const root = Object.assign(new TFolder(), { path: "/" });
  let clock = 0;
  const reads: string[] = [];
  const views: any[] = [];
  const source = {
    on: (name: string, handler: () => void) => { handlers.set(name, (handlers.get(name) ?? new Set()).add(handler)); return { name, handler }; },
    offref: ({ name, handler }: any) => { handlers.get(name)!.delete(handler); },
  };
  const emit = (name: string, ...args: unknown[]) => { for (const handler of handlers.get(name) ?? []) handler(...args); };
  const tick = () => new Promise(resolve => setTimeout(resolve, 0));
  const notice = (path: string) => {
    let file = files.get(path);
    const name = file ? "modify" : "create";
    if (!file) {
      file = Object.assign(new TFile(), { path, name: path.split("/").pop(), extension: path.split(".").pop() });
      files.set(path, file);
      const parent = path.split("/").slice(0, -1).join("/");
      root.children.find((child: any) => child.path === parent)?.children.push(file);
    }
    file.stat = { mtime: ++clock, size: disk.get(path)!.length };
    emit(name, file);
    return file;
  };
  const fail = { read: "" };
  const readFile = async (path: string) => {
    await tick();
    reads.push(path);
    if (fail.read === path) throw new Error("EIO");
    if (!disk.has(path)) throw new Error("ENOENT");
    return disk.get(path)!;
  };
  const process = async (path: string, change: (text: string) => string) => {
    const text = change(await readFile(path));
    if (text !== disk.get(path)) { disk.set(path, text); if (files.has(path)) notice(path); }
    return text;
  };
  const folderExists = (path: string) => root.children.some((child: any) => child.path === path);
  const vault = {
    ...source,
    adapter: {
      exists: async (path: string) => disk.has(path) || folderExists(path),
      read: readFile, process,
      list: async (folder: string) => {
        await tick();
        const prefix = folder === "/" ? "" : folder + "/";
        const inside = [...disk.keys()].filter(path => path.startsWith(prefix)).map(path => path.slice(prefix.length).split("/"));
        const names = (found: string[][]) => [...new Set(found.map(([name]) => prefix + name))];
        return { files: names(inside.filter(parts => parts.length === 1)), folders: names(inside.filter(parts => parts.length > 1)) };
      },
    },
    getRoot: () => root,
    getFileByPath: (path: string) => files.get(path) ?? null,
    getMarkdownFiles: () => [...files.values()].filter(file => file.extension === "md"),
    process: (file: any, change: (text: string) => string) => process(file.path, change),
    createFolder: async (path: string) => {
      if (folderExists(path)) throw new Error("Folder already exists.");
      root.children.push(Object.assign(new TFolder(), { path, name: path }));
    },
    create: async (path: string, text: string) => {
      await tick();
      if (disk.has(path)) throw new Error("File already exists.");
      disk.set(path, text);
      return notice(path);
    },
  };
  const app: any = {
    vault,
    metadataCache: { ...source, getFileCache: (file: any) => cache.get(file.path) ?? null },
    workspace: { iterateAllLeaves: (visit: (leaf: any) => void) => views.forEach(view => visit({ view })) },
  };
  return {
    app, disk, files, cache, reads, views, fail, emit, notice, handlers,
    folder: (path = "Book notes") => { root.children.push(Object.assign(new TFolder(), { path, name: path })); },
    /** A file that Obsidian knows and has indexed. */
    put: (path: string, text: string, frontmatter?: object) => { disk.set(path, text); cache.set(path, { frontmatter }); return notice(path); },
    remove: (path: string) => { const file = files.get(path); disk.delete(path); files.delete(path); emit("delete", file); },
    rename: (from: string, to: string) => {
      const file = files.get(from); disk.set(to, disk.get(from)!); disk.delete(from); files.delete(from);
      Object.assign(file, { path: to, extension: to.split(".").pop() }); files.set(to, file); emit("rename", file, from);
    },
  };
}
let v: ReturnType<typeof fakeVault>;
let store: ReturnType<typeof createStore>;
const start = () => createStore(v.app, () => {});
beforeEach(() => { v = fakeVault(); store = start(); });
const ids = async (book = BOOK) => (await store.load(book)).highlights.map(h => h.id);

/** Opens a note in an editor. It loads a changed file as Obsidian's does. `merged` counts how often it had to merge that into what was typed. */
function open(path: string, typed = "") {
  const text = v.disk.get(path)!;
  const view = Object.assign(new MarkdownView(), {
    file: v.files.get(path), lastSavedData: text, text: text + typed, merged: 0,
    getViewData: () => view.text,
    load: () => {
      const disk = v.disk.get(path)!;
      if (view.text !== view.lastSavedData && view.text !== disk) view.merged++;
      else view.text = disk;
      view.lastSavedData = disk;
    },
    save: vi.fn(async () => { v.disk.set(path, view.text); view.lastSavedData = view.text; }),
  });
  v.app.vault.on("modify", (file: any) => { if (file === view.file) view.load(); });
  v.views.push(view);
  return view;
}
const settle = () => new Promise(resolve => setTimeout(resolve, 20));

describe("one note per book", () => {
  it("creates it with the first highlight, and loads nothing before", async () => {
    expect(await store.load(BOOK)).toEqual({ highlights: [], problems: [] });
    expect(v.disk.size).toBe(0);
    await store.add(BOOK, make("one"));
    await store.add(BOOK, make("two"));
    expect([...v.disk.keys()]).toEqual(["Book notes/A Book.md"]);
    expect(await store.load(BOOK)).toEqual({ highlights: [make("one"), make("two")], problems: [] });
  });

  it("loses nothing and creates one note when much is added and removed at once", async () => {
    const names = Array.from({ length: 30 }, (_, i) => `id${i}`);
    await Promise.all([...names.map(id => store.add(BOOK, make(id))), store.remove(BOOK, make("id3")), store.add(OTHER, make("x"))]);
    expect(v.disk.size).toBe(2);
    expect((await ids()).sort()).toEqual(names.filter(id => id !== "id3").sort());
    expect(await ids(OTHER)).toEqual(["x"]);
  });

  it("goes on after a failure", async () => {
    v.app.vault.create = vi.fn().mockRejectedValueOnce(new Error("disk full"));
    await expect(store.add(BOOK, make("one"))).rejects.toThrow("disk full");
    v.app.vault.create = async (path: string, text: string) => { v.disk.set(path, text); v.notice(path); };
    await store.add(BOOK, make("two"));
    expect(await ids()).toEqual(["two"]);
  });

  it("numbers the name if another note has it, in any capitals", async () => {
    v.folder();
    v.put("Book notes/a book.md", "Mine");
    await store.add(BOOK, make("one"));
    await store.add(OTHER, make("two"));
    expect([...v.disk.keys()]).toEqual(["Book notes/a book.md", "Book notes/A Book 2.md", "Book notes/A Book 3.md"]);
    expect(v.disk.get("Book notes/a book.md")).toBe("Mine");
  });

  it("uses a folder that differs in capitals", async () => {
    v.folder("book Notes");
    await store.add(BOOK, make("one"));
    expect([...v.disk.keys()]).toEqual(["book Notes/A Book.md"]);
  });
});

describe("finding the note", () => {
  it.each([
    ["in our folder", "Book notes/x.md", ""],
    ["elsewhere", "Moved.md", ""],
    ["with text above its properties", "Moved.md", "Mine\n"],
  ])("%s, whatever the index says", async (_name, path, above) => {
    v.folder();
    for (const frontmatter of [undefined, {}, { "book-sha256": SHA }, { "book-sha256": OTHER.sha256 }]) {
      v.disk.clear();
      v.files.clear();
      v.put(path, above + noteWith(BOOK, "one"), frontmatter);
      store = start();
      await store.add(BOOK, make("two"));
      expect([...v.disk.keys()]).toEqual([path]);
      expect(await store.load(BOOK)).toEqual({ highlights: [make("one"), make("two")], problems: [] });
    }
  });

  it("reads every note once, the likely ones first, and then only what changes", async () => {
    v.folder();
    for (let i = 0; i < 50; i++) v.put(`Notes/${i}.md`, "Mine", {});
    v.put("Book notes/x.md", noteWith(BOOK, "one"));
    v.put("Moved.md", noteWith(BOOK, "two"), { "book-sha256": SHA });
    const elsewhere = () => v.reads.splice(0).filter(path => path.startsWith("Notes/"));
    expect(await ids()).toEqual(["one", "two"]);
    expect(elsewhere().length).toBeLessThan(50); // it didn't wait for them
    await store.remove(BOOK, make("gone"));
    v.reads.length = 0;
    await store.load(OTHER);
    await store.add(OTHER, make("x"));
    await store.remove(BOOK, make("one"));
    expect(elsewhere()).toEqual([]);
    v.put("Notes/7.md", noteWith(BOOK, "seven"), {});
    await settle();
    expect(elsewhere()).toEqual(["Notes/7.md"]);
    expect((await ids()).sort()).toEqual(["seven", "two"]);
  });

  it("tells of what the search finds later", async () => {
    v.put("Moved.md", "Mine\n" + noteWith(BOOK, "one"), {});
    const listener = vi.fn();
    store.onChange(BOOK, listener);
    expect(await ids()).toEqual([]);
    await settle();
    expect(listener).toHaveBeenCalledTimes(1);
    expect(await ids()).toEqual(["one"]);
  });

  it("goes on with the same note after its last highlight is removed", async () => { // F17
    v.folder();
    v.put("Book notes/a.md", "Mine\n" + noteWith(BOOK, "one"));
    await store.remove(BOOK, make("one"));
    expect(await ids()).toEqual([]);
    await store.add(BOOK, make("two"));
    expect([...v.disk.keys()]).toEqual(["Book notes/a.md"]);
    expect(await ids()).toEqual(["two"]);
  });

  it("checks in the file itself that a note is still the book's", async () => {
    v.put("Moved.md", noteWith(BOOK, "one"));
    await store.remove(BOOK, make("gone"));
    const text = noteWith(OTHER, "one");
    v.disk.set("Moved.md", text); // a sync that Obsidian hasn't noticed
    expect(await store.load(BOOK)).toEqual({ highlights: [], problems: [] });
    await store.remove(BOOK, make("one"));
    await store.add(BOOK, make("two"));
    expect(v.disk.get("Moved.md")).toBe(text);
    expect(await ids()).toEqual(["two"]);
  });

  it("checks that again at the moment of writing", async () => {
    v.put("Moved.md", noteWith(BOOK, "one"));
    const process = v.app.vault.process;
    const text = noteWith(OTHER, "one");
    v.app.vault.process = (file: any, change: any) => { v.disk.set(file.path, text); return process(file, change); };
    await store.remove(BOOK, make("one"));
    expect(v.disk.get("Moved.md")).toBe(text);
  });

  it("isn't confused by a slow reading of an older version", async () => {
    v.put("Moved.md", noteWith(OTHER, "x"));
    await store.remove(BOOK, make("gone"));
    const readFile = v.app.vault.adapter.read;
    let release = () => {};
    v.app.vault.adapter.read = async () => { const text = v.disk.get("Moved.md"); await new Promise<void>(resolve => { release = resolve; }); return text; };
    v.notice("Moved.md");
    v.app.vault.adapter.read = readFile;
    v.put("Moved.md", noteWith(BOOK, "one"));
    await settle();
    release();
    await settle();
    expect(await ids()).toEqual(["one"]);
  });
});

describe("a file that has the new note's name", () => {
  /** Does something right before the note's name is read the given time. */
  function before(moment: number, act: () => void) {
    const readFile = v.app.vault.adapter.read;
    let count = 0;
    v.app.vault.adapter.read = (path: string) => {
      if (path === "Book notes/A Book.md" && ++count === moment) act();
      return readFile(path);
    };
  }

  it("is used if it is the book's, although Obsidian hasn't noticed it", async () => {
    v.folder();
    v.disk.set("Book notes/A Book.md", noteWith(BOOK, "one"));
    await store.add(BOOK, make("two"));
    expect(v.disk.size).toBe(1);
    expect(await ids()).toEqual(["one", "two"]);
    await store.remove(BOOK, make("one"));
    expect(await ids()).toEqual(["two"]);
  });

  it("is used if a sync writes it right before", async () => { // F9
    v.folder();
    before(1, () => v.disk.set("Book notes/A Book.md", noteWith(BOOK, "one")));
    await store.add(BOOK, make("two"));
    expect(v.disk.size).toBe(1);
    expect(await ids()).toEqual(["one", "two"]);
  });

  it("is used if a sync has just replaced another book's note by it", async () => { // F9
    v.folder();
    v.put("Book notes/A Book.md", noteWith(OTHER, "x"));
    before(2, () => v.put("Book notes/A Book.md", noteWith(BOOK, "one"))); // the first time is the search
    await store.add(BOOK, make("two"));
    expect(v.disk.size).toBe(1);
    expect(await ids()).toEqual(["one", "two"]);
  });

  it("is used if it appears between reading and writing", async () => {
    v.folder();
    const create = v.app.vault.create;
    v.app.vault.create = (path: string, text: string) => { v.disk.set(path, noteWith(BOOK, "one")); return create(path, text); };
    await store.add(BOOK, make("two"));
    expect(v.disk.size).toBe(1);
    expect(await ids()).toEqual(["one", "two"]);
  });

  it.each(["", "Mine", "\n"])("is left alone if it holds %j, and appears between reading and writing", async text => { // F7
    v.folder();
    const create = v.app.vault.create;
    v.app.vault.create = (path: string, note: string) => { v.app.vault.create = create; v.disk.set(path, text); return create(path, note); };
    await store.add(BOOK, make("one"));
    expect([...v.disk.keys()]).toEqual(["Book notes/A Book.md", "Book notes/A Book 2.md"]);
    expect(v.disk.get("Book notes/A Book.md")).toBe(text);
    expect(await ids()).toEqual(["one"]);
  });

  it("is left alone if it is another book's", async () => {
    v.folder();
    const text = noteWith(OTHER, "x");
    before(1, () => v.disk.set("Book notes/A Book.md", text));
    await store.add(BOOK, make("one"));
    expect([...v.disk.keys()]).toEqual(["Book notes/A Book.md", "Book notes/A Book 2.md"]);
    expect(v.disk.get("Book notes/A Book.md")).toBe(text);
  });

  it("stops the adding if it can't be read, or if creating keeps failing", async () => {
    v.folder();
    v.disk.set("Book notes/A Book.md", noteWith(BOOK, "one"));
    v.fail.read = "Book notes/A Book.md";
    await expect(store.add(BOOK, make("two"))).rejects.toThrow("Book notes/A Book.md can't be read: EIO");
    v.fail.read = "";
    v.disk.clear();
    v.app.vault.create = async (path: string) => { v.disk.set(path, ""); throw new Error("disk full"); };
    await expect(store.add(BOOK, make("two"))).rejects.toThrow("disk full");
    expect(v.disk.size).toBeLessThan(4);
  });
});

it("uses a note of another name that is reported while the first one is being created", async () => {
  const createFolder = v.app.vault.createFolder;
  v.app.vault.createFolder = async (path: string) => {
    await createFolder(path);
    v.put("Synced.md", noteWith(BOOK, "one"));
    await settle(); // it has been read by now
  };
  await store.add(BOOK, make("two"));
  expect([...v.disk.keys()]).toEqual(["Synced.md"]);
  expect(await ids()).toEqual(["one", "two"]);
});

it("creates no note while one that is reported can't be read", async () => {
  const createFolder = v.app.vault.createFolder;
  v.app.vault.createFolder = async (path: string) => { await createFolder(path); v.fail.read = "Synced.md"; v.put("Synced.md", "?"); };
  await expect(store.add(BOOK, make("two"))).rejects.toThrow("Synced.md can't be read");
  expect([...v.disk.keys()]).toEqual(["Synced.md"]);
});

it("doesn't take a note with an example in code for the book's, behind a byte order mark either", async () => { // F5
  const example = "\ufeff```\n" + noteWith(BOOK, "one") + "```\n";
  v.put("Example.md", example);
  await store.add(BOOK, make("two"));
  expect(v.disk.get("Example.md")).toBe(example);
  expect(await ids()).toEqual(["two"]);
});

it("knows every note once the vault is searched", async () => {
  v.put("Moved.md", noteWith(BOOK, "one"));
  expect(await ids()).toEqual([]);
  await store.searched();
  expect(await ids()).toEqual(["one"]);
});

describe("a note that can't be read", () => {
  it.each(["Book notes/x.md", "Elsewhere.md"])("%s: is reported, and blocks removing and a first note", async path => {
    v.folder();
    v.put(path, noteWith(BOOK, "one"));
    v.fail.read = path;
    const problem = `${path} can't be read: EIO`;
    await expect(store.add(BOOK, make("two"))).rejects.toThrow(problem);
    await expect(store.remove(BOOK, make("one"))).rejects.toThrow(problem);
    expect(await store.load(BOOK)).toEqual({ highlights: [], problems: [problem] });
    expect(v.disk.size).toBe(1);
    v.fail.read = "";
    await store.add(BOOK, make("two"));
    expect(await store.load(BOOK)).toEqual({ highlights: [make("one"), make("two")], problems: [] });
    expect(v.disk.size).toBe(1);
  });

  it("doesn't block adding to a note that was found", async () => {
    v.put("a.md", noteWith(BOOK, "one"));
    v.put("b.md", noteWith(BOOK, "two"));
    await store.remove(BOOK, make("gone"));
    v.fail.read = "a.md";
    await store.add(BOOK, make("new"));
    expect(v.disk.get("b.md")).toContain("Quote NEW");
    expect(await store.load(BOOK)).toMatchObject({ highlights: [{ id: "two" }, { id: "new" }], problems: ["a.md can't be read: EIO"] });
  });
});

describe("two notes for one book", () => {
  it("shows both, always adds to the same, and removes wherever the highlight is", async () => {
    v.put("b.md", noteWith(BOOK, "one", "both"));
    v.put("a.md", noteWith(BOOK, "two", "both"));
    await store.remove(BOOK, make("gone"));
    expect(await ids()).toEqual(["two", "both", "one"]);
    await store.add(BOOK, make("new"));
    expect(v.disk.get("a.md")).toContain("Quote NEW");
    await store.remove(BOOK, make("one"));
    expect(await ids()).toEqual(["two", "both", "new"]);
  });
});

describe("a highlight that is there more than once", () => {
  async function refused(...paths: string[]) {
    const before = [...v.disk];
    const error: Error = await store.remove(BOOK, make("one")).then(() => { throw new Error("removed"); }, error => error);
    expect(error.message).toContain(`more than once, in ${paths.join(" and ")}.`);
    expect([...v.disk]).toEqual(before);
    expect((await ids()).filter(id => id === "one")).toHaveLength(1);
  }
  const ONE = noteWith(BOOK, "one");

  it.each([
    ["alike", ONE],
    ["with another comment", ONE.replace("Quote ONE", "Quote ONE\n> Only here")], // F10
    ["with another chapter", ONE.replace('"sum"', '"chapter":"Two","sum"')], // F15
    ["with something more in its source", ONE.replace('"sum"', '"source":{"from":"readera","id":"1","note":"Only here"},"sum"')], // F15
    ["cut right behind its id", newNote(BOOK) + '\n%% {"id":"one'], // F4
    ["as a link", newNote(BOOK) + `\n[Open in book](obsidian://vault-ebook-reader?book=${SHA}&highlight=one)\n`],
    ["damaged", ONE.replace('"pos":', '"pos"')],
    ["in a quote", ONE.replace(/^(?=[>%[].*(Quote|%%|Open))/gm, "> ")],
  ])("in two notes, %s: is not removed", async (_name, copy) => {
    v.folder();
    v.put("Book notes/a.md", ONE);
    v.put("Book notes/b.md", copy);
    await refused("Book notes/a.md", "Book notes/b.md");
    v.remove("Book notes/b.md");
    await store.remove(BOOK, make("one")); // as the message says
    expect(await ids()).toEqual([]);
  });

  it("in one note: is not removed", async () => {
    v.put("a.md", ONE + ONE.slice(ONE.indexOf("\n>")));
    await refused("a.md");
  });

  it("in a moved note that the index doesn't see: is not removed", async () => { // F13
    v.folder();
    v.put("Book notes/A Book.md", ONE);
    v.put("Moved.md", "Mine\n" + ONE.replace("Quote ONE", "Quote ONE\n> Only here"), {});
    await refused("Book notes/A Book.md", "Moved.md");
  });

  it("and only just arrives: is not removed", async () => {
    v.put("a.md", ONE);
    const process = v.app.vault.process;
    v.app.vault.process = (file: any, change: any) => { v.disk.set("a.md", ONE + ONE.slice(ONE.indexOf("\n>"))); return process(file, change); };
    await expect(store.remove(BOOK, make("one"))).rejects.toThrow("more than once, in a.md.");
    expect(v.disk.get("a.md")).toBe(ONE + ONE.slice(ONE.indexOf("\n>")));
  });

  it("and arrives in another note, or that can't be read, right before writing: is not removed", async () => {
    for (const arrive of [
      () => { v.put("b.md", ONE); },
      () => { v.put("c.md", ONE); },
      async () => { v.put("b.md", ONE); await settle(); },
      () => { v.fail.read = "b.md"; v.notice("b.md"); },
    ]) {
      v = fakeVault();
      store = start();
      v.put("a.md", ONE);
      v.put("b.md", newNote(BOOK));
      const process = v.app.vault.process;
      v.app.vault.process = async (file: any, change: any) => { v.app.vault.process = process; await arrive(); return process(file, change); };
      await expect(store.remove(BOOK, make("one"))).rejects.toThrow(/more than once, in a.md and [bc].md|b.md can't be read/);
      expect(v.disk.get("a.md")).toBe(ONE);
    }
  });

  it("isn't mistaken for one when other notes change meanwhile", async () => {
    v.put("a.md", ONE);
    v.put("Mine.md", "Mine");
    const process = v.app.vault.process;
    v.app.vault.process = async (file: any, change: any) => { v.app.vault.process = process; v.notice("Mine.md"); return process(file, change); };
    await store.remove(BOOK, make("one"));
    expect(await ids()).toEqual([]);
  });

  it("in the unsaved text of an editor: is not removed", async () => { // F14
    v.put("a.md", ONE);
    v.put("b.md", ONE);
    open("b.md").text = ONE.replace("Quote ONE", "Quote ONE\n> Only here");
    await refused("a.md", "b.md");
    v.put("b.md", newNote(BOOK));
    v.views.length = 0;
    const view = open("b.md");
    view.text = ONE; // pasted
    await refused("a.md", "b.md");
    // And also if that happens at the last moment.
    view.text = newNote(BOOK);
    const process = v.app.vault.process;
    v.app.vault.process = (file: any, change: any) => { view.text = ONE; return process(file, change); };
    await refused("a.md", "b.md");
  });
});

it("adds again when the note is deleted, and removes again when it is renamed at that moment", async () => {
  await store.add(BOOK, make("one"));
  const process = v.app.vault.process;
  const once = (act: (path: string) => void) => {
    v.app.vault.process = async (file: any, change: any) => { v.app.vault.process = process; const { path } = file; act(path); return process({ path }, change); };
  };
  once(path => v.remove(path));
  await store.add(BOOK, make("two"));
  expect(await ids()).toEqual(["two"]);
  once(path => v.rename(path, "z.md"));
  await store.remove(BOOK, make("two"));
  expect([...v.disk.keys()]).toEqual(["z.md"]);
  expect(await ids()).toEqual([]);
});

it("writes again when the note is moved after its text was changed, but before it was written", async () => {
  for (const action of ["add", "remove"]) {
    v = fakeVault();
    store = start();
    v.put("a.md", noteWith(BOOK, "one"));
    const view = open("a.md", "\nTyped");
    const { process } = v.app.vault;
    let before: unknown, after: unknown;
    v.app.vault.process = async (file: any, change: any) => {
      v.app.vault.process = async (file: any, change: any) => { after = view.lastSavedData; return process(file, change); };
      before = view.lastSavedData;
      change(v.disk.get("a.md"));
      v.rename(file.path, "new.md");
      throw new Error("ENOENT");
    };
    await (action === "add" ? store.add(BOOK, make("two")) : store.remove(BOOK, make("one")));
    expect(after).toBe(before); // the editor's text still counts as unsaved
    expect([...v.disk.keys()]).toEqual(["new.md"]);
    expect(await ids()).toEqual(action === "add" ? ["one", "two"] : []);
  }
});

it("removes a highlight whose note is moved while it is looked for", async () => { // F6
  for (const reported of ["at once", "later"]) {
    v = fakeVault();
    store = start();
    v.put("a.md", noteWith(BOOK, "one", "two"));
    await store.searched();
    const { read } = v.app.vault.adapter;
    v.app.vault.adapter.read = async (path: string) => {
      v.app.vault.adapter.read = read;
      if (reported === "at once") v.rename("a.md", "new.md");
      else {
        v.disk.set("new.md", v.disk.get("a.md")!);
        v.disk.delete("a.md");
        setTimeout(() => { v.remove("a.md"); v.notice("new.md"); }, 20);
      }
      return read(path);
    };
    await store.remove(BOOK, make("one"));
    expect([...v.disk.keys()], reported).toEqual(["new.md"]);
    expect(await ids(), reported).toEqual(["two"]);
  }
});

describe("a note that was moved, which Obsidian hasn't reported", () => { // F1 of the last review
  const move = (to: string) => { v.disk.set(to, v.disk.get("a.md")!); v.disk.delete("a.md"); };
  beforeEach(async () => {
    v.put("a.md", noteWith(BOOK, "one", "two"));
    await store.searched();
  });

  it.each(["while it is looked for", "before"])("has its highlight removed, if it was moved %s", async moment => {
    const { read } = v.app.vault.adapter;
    if (moment === "before") move("Deep/er/new.md");
    else v.app.vault.adapter.read = async (path: string) => { v.app.vault.adapter.read = read; move("Deep/er/new.md"); return read(path); };
    await store.remove(BOOK, make("one"));
    expect([...v.disk.keys()]).toEqual(["Deep/er/new.md"]);
    expect(await ids()).toEqual(["two"]);
    v.remove("a.md"); // now it reports it
    v.notice("Deep/er/new.md");
    await settle();
    expect(await ids()).toEqual(["two"]);
  });

  it("is found too if only its old place was reported, or if it replaced another note", async () => {
    v.put("Mine.md", "Mine");
    await store.searched();
    move("Mine.md");
    v.remove("a.md");
    await store.remove(BOOK, make("one"));
    expect(await ids()).toEqual(["two"]);
  });

  it("still counts as a second place of a highlight", async () => {
    v.put("b.md", noteWith(BOOK, "one"));
    await store.searched();
    move("new.md");
    await expect(store.remove(BOOK, make("one"))).rejects.toThrow("more than once, in b.md and new.md.");
  });

  it.each(["only its old place was reported", "it was loaded meanwhile"])("is found by adding and removing, if %s", async how => { // F4 of the last review
    v.put("b.md", noteWith(BOOK, "one"));
    await store.searched();
    move("new.md");
    if (how.startsWith("only")) v.remove("a.md");
    else await store.load(BOOK);
    const before = [...v.disk];
    await expect(store.remove(BOOK, make("one"))).rejects.toThrow("more than once, in b.md and new.md.");
    expect([...v.disk]).toEqual(before);

    v = fakeVault();
    store = start();
    v.put("a.md", noteWith(BOOK, "one"));
    await store.searched();
    move("new.md");
    if (how.startsWith("only")) v.remove("a.md");
    else await store.load(BOOK);
    await store.add(BOOK, make("two"));
    expect([...v.disk.keys()]).toEqual(["new.md"]);
    expect(await ids()).toEqual(["one", "two"]);
  });

  it("is found if it was moved before the first search came to it", async () => {
    v = fakeVault();
    store = start();
    v.put("a.md", noteWith(BOOK, "one"));
    move("new.md");
    await store.add(BOOK, make("two"));
    expect([...v.disk.keys()]).toEqual(["new.md"]);
  });

  it("is known once the search is done, if a reading under way finds its old place empty", async () => {
    move("new.md");
    v.emit("modify", v.files.get("a.md"));
    await store.searched();
    expect(await ids()).toEqual(["one", "two"]);
  });

  it("costs one more search if it was really deleted, and other notes cost none", async () => {
    v.put("Mine.md", "Mine");
    v.put("Yours.md", "Yours");
    await store.searched();
    const searches = async () => {
      v.reads.length = 0;
      await store.remove(BOOK, make("gone"));
      return v.reads.filter(path => path === "Mine.md").length;
    };
    expect(await searches()).toBe(0);
    v.remove("Yours.md");
    expect(await searches()).toBe(0);
    v.remove("a.md");
    expect(await searches()).toBe(1);
    expect(await searches()).toBe(0);
  });

  it("is used for the next highlight", async () => {
    move("new.md");
    await store.add(BOOK, make("three"));
    expect([...v.disk.keys()]).toEqual(["new.md"]);
  });

  it("is gone if it is in the trash, or deleted", async () => {
    move(".trash/a.md");
    const trashed = v.disk.get(".trash/a.md");
    await store.remove(BOOK, make("one"));
    expect(v.disk.get(".trash/a.md")).toBe(trashed);
  });

  it("isn't taken for gone if the disk can't be searched", async () => {
    move("new.md");
    const { exists } = v.app.vault.adapter;
    v.app.vault.adapter.exists = async (path: string) => path === "/" || exists(path);
    v.app.vault.adapter.list = async () => { throw new Error("EIO"); };
    await expect(store.remove(BOOK, make("one"))).rejects.toThrow("the folder / can't be read: EIO");
    await expect(store.add(BOOK, make("three"))).rejects.toThrow("the folder / can't be read: EIO");
    expect([...v.disk.keys()]).toEqual(["new.md"]);
  });
});

it("doesn't take a note for gone that is being written, and is empty for a moment", async () => {
  for (const action of ["add", "remove"]) {
    v = fakeVault();
    store = start();
    v.put("a.md", noteWith(BOOK, "one"));
    await store.searched();
    const { read } = v.app.vault.adapter;
    v.app.vault.adapter.read = async () => { v.app.vault.adapter.read = read; return ""; };
    await (action === "add" ? store.add(BOOK, make("two")) : store.remove(BOOK, make("one")));
    expect([...v.disk.keys()]).toEqual(["a.md"]);
    expect(await ids()).toEqual(action === "add" ? ["one", "two"] : []);
  }
});

it("doesn't say that a highlight is removed while its note never stays in place", async () => {
  v.put("0.md", noteWith(BOOK, "one"));
  await store.searched();
  const { read } = v.app.vault.adapter;
  let n = 0, renaming = false;
  v.app.vault.adapter.read = async (path: string) => {
    if (path === `${n}.md` && !renaming) {
      renaming = true; // the store reads it at once under its new name
      v.rename(path, `${++n}.md`);
      renaming = false;
    }
    return read(path);
  };
  await expect(store.remove(BOOK, make("one"))).rejects.toThrow("keep changing");
  expect(n).toBeLessThanOrEqual(20); // it gives up: ten attempts, each with a search of the disk
  v.app.vault.adapter.read = read;
  await store.searched();
  expect(await ids()).toEqual(["one"]);
});

it("gives up while other notes never stop changing, and goes on afterwards", async () => { // F2 of the last review
  v.put("Mine.md", "Mine");
  v.put("a.md", noteWith(BOOK, "one"));
  await store.searched();
  const { read } = v.app.vault.adapter;
  let changing = true;
  v.app.vault.adapter.read = async (path: string) => {
    const text = await read(path);
    if (path === "Mine.md" && changing) v.notice(path);
    return text;
  };
  v.notice("Mine.md");
  const [removed, created, added] = await Promise.allSettled([store.remove(BOOK, make("one")), store.add(OTHER, make("two")), store.add(BOOK, make("three"))]);
  expect(String((removed as PromiseRejectedResult).reason)).toContain("keep changing");
  expect(String((created as PromiseRejectedResult).reason)).toContain("keep changing");
  expect(added.status).toBe("fulfilled"); // a note that is known needs no search
  changing = false;
  await store.remove(BOOK, make("one"));
  await store.add(OTHER, make("two"));
  expect([await ids(), await ids(OTHER)]).toEqual([["three"], ["two"]]);
}, 15000);

it("removes a highlight that was edited in the note only as it was shown, and doesn't mind one that is gone", async () => {
  await store.add(BOOK, make("one"));
  const [path] = v.disk.keys();
  v.put(path!, v.disk.get(path!)!.replace("Quote ONE\n", "Quote ONE\n> My comment\n"));
  const text = v.disk.get(path!);
  await expect(store.remove(BOOK, make("one"))).rejects.toThrow("it has changed in the note meanwhile");
  expect(v.disk.get(path!)).toBe(text);
  const { highlights: [shown] } = await store.load(BOOK);
  expect(shown).toEqual({ ...make("one"), comment: "My comment" });
  await store.remove(BOOK, shown!);
  await store.remove(BOOK, make("gone"));
  expect(v.disk.get(path!)).not.toMatch(/Quote ONE|My comment/);
  expect(await store.load(BOOK)).toEqual({ highlights: [], problems: [] });
});

it("compares a highlight to remove with what was shown character for character", async () => {
  const shown = { ...make("one"), quote: "It is nowhere.", comment: "My comment" };
  const text = insertHighlight(newNote(BOOK), SHA, shown);
  for (const [from, to] of [["nowhere", "now here"], ["nowhere", "no\u00adwhere"], ["nowhere", "Nowhere"], ["My comment", "My  comment"], ["My comment", "My comment "], ["|yellow", "|red"]] as const) {
    const edited = text.replace(from, to);
    expect(edited).not.toBe(text);
    v.put("a.md", edited);
    await expect(store.remove(BOOK, shown), to).rejects.toThrow("it has changed in the note meanwhile");
    expect(v.disk.get("a.md")).toBe(edited);
  }
  v.put("a.md", text);
  await store.remove(BOOK, shown);
  expect(await ids()).toEqual([]);
});

it("doesn't remove a highlight that changes right before writing, or in an editor that hasn't saved yet", async () => {
  const edit = (text: string) => text.replace("Quote ONE\n", "Quote ONE\n> My comment\n");
  v.put("a.md", noteWith(BOOK, "one"));
  const { process } = v.app.vault;
  v.app.vault.process = (file: any, change: any) => { v.disk.set("a.md", edit(v.disk.get("a.md")!)); return process(file, change); };
  await expect(store.remove(BOOK, make("one"))).rejects.toThrow("it has changed");
  expect(v.disk.get("a.md")).toBe(edit(noteWith(BOOK, "one")));

  v.app.vault.process = process;
  v.put("a.md", noteWith(BOOK, "one"));
  const view = open("a.md");
  view.text = edit(view.text);
  await expect(store.remove(BOOK, make("one"))).rejects.toThrow("it has changed");
  expect(v.disk.get("a.md")).toBe(noteWith(BOOK, "one"));
  expect(view.text).toContain("My comment");
});

it("removes nothing below a code block, also one that was only just typed", async () => {
  const text = noteWith(BOOK, "one");
  v.put("a.md", text.replace("\n>", "\n```\ncode\n```\n\n>"));
  const before = v.disk.get("a.md");
  await expect(store.remove(BOOK, make("one"))).rejects.toThrow("the note has a code block above this highlight");
  expect(v.disk.get("a.md")).toBe(before);
  v.put("a.md", text);
  open("a.md").text = before!;
  await expect(store.remove(BOOK, make("one"))).rejects.toThrow("the note has a code block above this highlight");
  expect(v.disk.get("a.md")).toBe(text);
});

it("says so when a damaged entry can't be removed", async () => {
  await store.add(BOOK, make("one"));
  v.put("Book notes/A Book.md", v.disk.get("Book notes/A Book.md")!.replace('"pos":', '"pos"'));
  await expect(store.remove(BOOK, make("one"))).rejects.toThrow("damaged");
  expect((await store.load(BOOK)).problems).toEqual([expect.stringMatching(/^Book notes\/A Book\.md, line \d+: the data/)]);
});

describe("an open editor", () => {
  let path: string;
  beforeEach(async () => {
    await store.add(BOOK, make("one"));
    path = [...v.disk.keys()][0]!;
  });

  it("has what was typed saved in the same step", async () => {
    const view = open(path, "\nTyped");
    const same = open(path, "\nTyped");
    await store.add(BOOK, make("two"));
    expect(v.disk.get(path)).toContain("\nTyped\n");
    expect(await ids()).toEqual(["one", "two"]);
    for (const editor of [view, same]) expect(editor).toMatchObject({ text: v.disk.get(path), merged: 0 });
    view.text += "Again";
    await store.remove(BOOK, make("two"));
    expect(v.disk.get(path)).toMatch(/\nTyped\n[^]*Again$/);
    expect(view.save).not.toHaveBeenCalled();
  });

  it("never overwrites a sync, at whatever moment it arrives", async () => {
    // Time flies, so that waiting for the editor doesn't take long.
    let now = 0;
    vi.spyOn(Date, "now").mockImplementation(() => (now += 500));
    onTestFinished(() => { vi.restoreAllMocks(); });
    const readFile = v.app.vault.adapter.read;
    const process = v.app.vault.process;
    const sync = () => { v.disk.set(path, insertHighlight(v.disk.get(path)!, SHA, make("synced"))); };
    for (const moment of ["before", "after the check", "before writing"]) {
      v.views.length = 0;
      v.disk.set(path, noteWith(BOOK, "one"));
      v.notice(path);
      const view = open(path, "\nTyped");
      if (moment === "before") sync();
      let done = moment === "before";
      let reads = 0; // the first one looks for the note, the second compares it with the editor
      v.app.vault.adapter.read = async (path: string) => {
        const text = await readFile(path);
        if (!done && moment === "after the check" && ++reads === 2) { done = true; sync(); }
        return text;
      };
      v.app.vault.process = (file: any, change: any) => { if (!done) { done = true; sync(); } return process(file, change); };
      await store.add(BOOK, make("two"));
      expect((await ids()).sort(), moment).toEqual(["one", "synced", "two"]);
      expect(view.text, moment).toContain("Typed"); // the editor still has it, and merges
      expect(view.merged, moment).toBe(1);
    }
  });

  it("still counts the text as unsaved if writing fails, or if there is nothing to change", async () => {
    const view = open(path, "\nTyped");
    const before = view.lastSavedData;
    const process = v.app.vault.process;
    v.app.vault.process = async (_file: any, change: any) => { change(v.disk.get(path)); throw new Error("disk full"); };
    await expect(store.add(BOOK, make("two"))).rejects.toThrow("disk full");
    expect(view.lastSavedData).toBe(before);
    v.app.vault.process = process;
    await store.add(BOOK, make("one"));
    expect(view.lastSavedData).toBe(before);
    expect(v.disk.get(path)).toBe(before);
  });
});

describe("onChange", () => {
  async function calls(change: () => void) {
    await settle();
    listener.mockClear();
    other.mockClear();
    change();
    await settle();
    return [listener.mock.calls.length > 0, other.mock.calls.length > 0];
  }
  const listener = vi.fn();
  const other = vi.fn();
  let undo: () => void;
  beforeEach(async () => {
    v.folder();
    undo = store.onChange(BOOK, listener);
    store.onChange(OTHER, other);
  });
  const indexed = (path: string, text: string) => { v.disk.set(path, text); v.emit("changed", v.notice(path), text, {}); };

  it("tells of a note that is new, changed, renamed, moved and deleted", async () => {
    expect(await calls(() => { v.put("Book notes/x.md", noteWith(BOOK, "one")); })).toEqual([true, false]);
    expect(await calls(() => { v.put("Book notes/x.md", noteWith(BOOK, "one", "two")); })).toEqual([true, false]);
    expect(await calls(() => v.rename("Book notes/x.md", "Elsewhere/y.md"))).toEqual([true, false]);
    expect(await calls(() => { v.put("Elsewhere/y.md", noteWith(BOOK, "one")); })).toEqual([true, false]);
    expect(await calls(() => v.rename("Elsewhere/y.md", "Elsewhere/y.txt"))).toEqual([true, false]);
    expect(await calls(() => v.rename("Elsewhere/y.txt", "Elsewhere/y.md"))).toEqual([true, false]);
    expect(await calls(() => v.remove("Elsewhere/y.md"))).toEqual([true, false]);
    expect(await ids()).toEqual([]);
  });
  it("tells both books of a note that changes its book", async () => {
    expect(await calls(() => { v.put("Synced.md", noteWith(BOOK, "one")); })).toEqual([true, false]);
    expect(await calls(() => { v.put("Synced.md", noteWith(OTHER, "one")); })).toEqual([true, true]);
    expect(await calls(() => { v.put("Synced.md", "Mine"); })).toEqual([false, true]);
    expect(await calls(() => { v.put("Synced.md", "Mine too"); })).toEqual([false, false]);
  });
  it("tells everyone of a note that can't be read, and that it can be read again", async () => {
    v.fail.read = "x.md";
    expect(await calls(() => { v.put("x.md", "Mine"); })).toEqual([true, true]);
    expect(await calls(() => { void store.load(BOOK); })).toEqual([false, false]); // nothing new, or it would never end
    v.fail.read = "";
    expect(await calls(() => { void store.load(BOOK); })).toEqual([true, true]);
  });
  it("follows a folder that is renamed or deleted, whether or not its files are reported", async () => {
    const file = v.put("Old/x.md", noteWith(BOOK, "one"));
    const folder = Object.assign(new TFolder(), { path: "New" });
    expect(await calls(() => {
      v.disk.set("New/x.md", v.disk.get("Old/x.md")!);
      v.disk.delete("Old/x.md");
      v.files.delete("Old/x.md");
      v.files.set("New/x.md", Object.assign(file, { path: "New/x.md" }));
      v.emit("rename", folder, "Old");
    })).toEqual([true, false]);
    expect(await ids()).toEqual(["one"]);
    expect(await calls(() => { v.disk.clear(); v.files.clear(); v.emit("delete", folder); })).toEqual([true, false]);
    expect(await ids()).toEqual([]);
  });
  it("stops, and gives every handler to the plugin to take away", async () => {
    undo();
    undo();
    expect(await calls(() => { v.put("Book notes/x.md", noteWith(BOOK, "one")); })).toEqual([false, false]);
    v = fakeVault();
    const refs: any[] = [];
    createStore(v.app, ref => refs.push(ref)).onChange(BOOK, listener);
    for (const ref of refs) v.app.vault.offref(ref);
    expect([...v.handlers.values()].every(set => !set.size)).toBe(true);
  });
});

describe("update, addMany, setShelf, notes, onAnyChange, addDetached and attach", () => {
  it("updates a highlight in place, preserves open editor typing, and refuses stale/duplicate/unreadable", async () => {
    await store.add(BOOK, make("one", 0.2));
    const [path] = v.disk.keys();
    const { highlights: [shown] } = await store.load(BOOK);
    const view = open(path!, "\nTyped");

    await store.update(BOOK, shown!, { color: "green", comment: "Updated", quote: "Line 1\nLine 2", pos: 0.9 });
    expect(v.disk.get(path!)).toContain("\nTyped");
    expect(view.merged).toBe(0);
    const { highlights: [after] } = await store.load(BOOK);
    expect(after).toMatchObject({ id: "one", color: "green", comment: "Updated", quote: "Line 1\nLine 2", pos: 0.9 });

    // Stale shown rejected.
    await expect(store.update(BOOK, shown!, { color: "red" })).rejects.toThrow("changed in the note meanwhile");

    // Duplicate across notes rejected.
    v.put("copy.md", v.disk.get(path!)!);
    await expect(store.update(BOOK, after!, { color: "blue" })).rejects.toThrow("more than once");
    v.remove("copy.md");

    // Missing highlight rejected.
    await expect(store.update(BOOK, make("missing"), { color: "blue" })).rejects.toThrow("isn't in the note any more");

    // Unreadable note blocks update.
    v.put("bad.md", "?");
    v.fail.read = "bad.md";
    await expect(store.update(BOOK, after!, { color: "blue" })).rejects.toThrow("bad.md can't be read");
  });

  it("addMany writes once, creates note if needed, skips duplicate sources and handles empty batches", async () => {
    const createSpy = vi.spyOn(v.app.vault, "create");
    expect(await store.addMany(BOOK, [])).toEqual([]);
    expect(createSpy).not.toHaveBeenCalled();

    const h1 = { ...make("h1", 0.1), source: { from: "readera", id: "r1" } };
    const h1Dup = { ...make("h1dup", 0.2), source: { from: "readera", id: "r1" } };
    const h2 = { ...make("h2", 0.3), source: { from: "readera", id: "r2" } };
    expect(await store.addMany(BOOK, [h1, h1Dup, h2])).toEqual(["h1", "h2"]);
    expect(createSpy).toHaveBeenCalledTimes(1);

    const h3 = { ...make("h3", 0.4), source: { from: "readera", id: "r3" } };
    const processSpy = vi.spyOn(v.app.vault, "process");
    expect(await store.addMany(BOOK, [h1, h2, h3])).toEqual(["h3"]);
    expect(processSpy).toHaveBeenCalledTimes(1);
    expect((await ids()).sort()).toEqual(["h1", "h2", "h3"]);
  });

  it("setShelf creates note with title/author, preserves other frontmatter and unknown status", async () => {
    const book = { ...BOOK, author: "Jane Author" };
    await store.setShelf(book, { shelf: "to-read", favorite: true });
    const [path] = v.disk.keys();
    expect(v.disk.get(path!)).toContain('title: "A Book"');
    expect(v.disk.get(path!)).toContain('author: "Jane Author"');
    expect(v.disk.get(path!)).toContain("status: to-read");
    expect(v.disk.get(path!)).toContain("favorite: true");

    await store.setShelf(book, { shelf: "have-read", favorite: false });
    expect(v.disk.get(path!)).toContain("status: have-read");
    expect(v.disk.get(path!)).not.toContain("favorite:");

    // Unknown status left alone until shelf is explicitly chosen.
    v.put(path!, v.disk.get(path!)!.replace("status: have-read", "status: custom-owner\ntags: [a]"));
    await store.setShelf(book, { favorite: true });
    expect(v.disk.get(path!)).toContain("status: custom-owner");
    expect(v.disk.get(path!)).toContain("tags: [a]");
    expect(v.disk.get(path!)).toContain("favorite: true");
  });

  it("setShelf updates and clears all matching notes, and validates all before writing (F30)", async () => {
    // 1. Exact F30 reproduction: A.md without shelf properties, B.md with status: to-read and favorite: true.
    v.put("Book notes/A.md", newNote(BOOK));
    const bText = `---\nbook-sha256: ${SHA}\nstatus: to-read\nfavorite: true\n---\n`;
    v.put("Book notes/B.md", bText);
    await store.setShelf(BOOK, { favorite: false, shelf: null });
    const cleared = (await store.notes()).sort((a, b) => a.path.localeCompare(b.path));
    expect(cleared.map(n => ({ path: n.path, shelf: n.shelf, favorite: n.favorite }))).toEqual([
      { path: "Book notes/A.md", shelf: null, favorite: false },
      { path: "Book notes/B.md", shelf: null, favorite: false },
    ]);
    expect(v.disk.get("Book notes/B.md")).not.toContain("status:");
    expect(v.disk.get("Book notes/B.md")).not.toContain("favorite:");

    // 2. Setting and clearing across multiple notes, including one outside Book notes/ with intro text above frontmatter.
    const outsidePath = "Elsewhere/B.md";
    v.remove("Book notes/B.md");
    v.put(outsidePath, `Owner intro\n\n${newNote(BOOK)}`);
    await store.setShelf(BOOK, { shelf: "have-read", favorite: true });
    for (const path of ["Book notes/A.md", outsidePath]) {
      expect(v.disk.get(path)).toContain("status: have-read");
      expect(v.disk.get(path)).toContain("favorite: true");
    }
    expect(v.disk.get(outsidePath)).toMatch(/^Owner intro\n\n/);
    await store.setShelf(BOOK, { shelf: null, favorite: false });
    for (const path of ["Book notes/A.md", outsidePath]) {
      expect(v.disk.get(path)).not.toContain("status:");
      expect(v.disk.get(path)).not.toContain("favorite:");
    }

    // 3. All-or-nothing pre-validation: custom YAML in B.md refuses without touching A.md or B.md.
    const validA = `---\nbook-sha256: ${SHA}\nstatus: to-read\nfavorite: true\n---\n`;
    const customB = `---\nbook-sha256: ${SHA}\nstatus:\n  - custom\n---\n`;
    v.put("Book notes/A.md", validA);
    v.put(outsidePath, customB);
    await expect(store.setShelf(BOOK, { shelf: null, favorite: false })).rejects.toThrow("custom YAML formatting");
    expect(v.disk.get("Book notes/A.md")).toBe(validA);
    expect(v.disk.get(outsidePath)).toBe(customB);

    // 4. Unreadable note blocks setShelf even when another writable note exists.
    v.remove(outsidePath);
    v.put("bad.md", "?");
    v.fail.read = "bad.md";
    await expect(store.setShelf(BOOK, { shelf: "have-read", favorite: false })).rejects.toThrow("bad.md can't be read");
    expect(v.disk.get("Book notes/A.md")).toBe(validA);
  });

  describe("setShelf across several notes, when a write fails or the app is closed (F33)", () => {
    const PATHS = ["Book notes/A.md", "Book notes/B.md", "Elsewhere/C.md"];
    const text = (properties: string) => `---\nbook-sha256: ${SHA}\n${properties}---\nOwn text\n`;
    const TO_READ = "status: to-read # mine\n", FAVORITE = "favorite: true\n";
    /** From the write with this number on, every one fails, or never ends as when the app is closed. */
    const breakAt = (first: number, how: "fails" | "closed", count = Infinity, reached = () => {}) => {
      const process = v.app.vault.process;
      let writes = 0;
      v.app.vault.process = async (file: any, change: (text: string) => string) => {
        const n = writes++;
        if (n < first || n >= first + count) return process(file, change);
        if (how === "closed") { reached(); return new Promise(() => {}); }
        change(v.disk.get(file.path)!); // Obsidian runs it before it writes
        throw new Error("EIO");
      };
      onTestFinished(() => { v.app.vault.process = process; });
      return () => { v.app.vault.process = process; };
    };

    it.each([0, 1, 2])("puts every note back if write %i fails, and works when tried again", async failing => {
      const before = [text(TO_READ), text(""), text(TO_READ + FAVORITE)];
      PATHS.forEach((path, i) => v.put(path, before[i]!));
      const repair = breakAt(failing, "fails", 1);
      await expect(store.setShelf(BOOK, { shelf: "have-read", favorite: false })).rejects.toThrow("EIO");
      expect(PATHS.map(path => v.disk.get(path))).toEqual(before);
      repair();
      await store.setShelf(BOOK, { shelf: "have-read", favorite: false });
      expect((await start().notes()).map(({ shelf, favorite }) => ({ shelf, favorite }))).toEqual(Array(3).fill({ shelf: "have-read", favorite: false }));
    });

    it("leaves a note alone that was changed since, and keeps what is typed in an open one", async () => {
      PATHS.forEach(path => v.put(path, text(TO_READ)));
      const view = open(PATHS[1]!, "Typed\n");
      const process = v.app.vault.process;
      v.app.vault.process = async (file: any, change: (text: string) => string) => {
        if (file.path !== PATHS[2]) return process(file, change);
        v.put(PATHS[0]!, v.disk.get(PATHS[0]!)! + "Synced\n");
        throw new Error("EIO");
      };
      await expect(store.setShelf(BOOK, { shelf: "have-read" })).rejects.toThrow("EIO");
      expect(v.disk.get(PATHS[1]!)).toBe(text(TO_READ) + "Typed\n");
      expect(view.text).toBe(text(TO_READ) + "Typed\n");
      expect(view.merged).toBe(0);
      expect(v.disk.get(PATHS[0]!)).toBe(text("status: have-read # mine\n") + "Synced\n");
      expect(v.disk.get(PATHS[2]!)).toBe(text(TO_READ));
    });

    it("brings all notes in line when chosen again after the app was closed between two of them", async () => {
      PATHS.forEach(path => v.put(path, text(TO_READ)));
      const change = { shelf: "have-read", favorite: true } as const;
      let reopen = () => {};
      const closed = new Promise<void>(resolve => { reopen = breakAt(1, "closed", Infinity, resolve); });
      void store.setShelf(BOOK, change);
      await closed;
      expect((await start().notes()).filter(note => note.shelf === "have-read" && note.favorite)).toHaveLength(1);
      reopen();
      await start().setShelf(BOOK, change);
      expect(PATHS.map(path => v.disk.get(path))).toEqual(Array(3).fill(text("status: have-read # mine\n" + FAVORITE)));
    });
  });

  it("notes() returns attached and detached notes and onAnyChange fires on any book note change", async () => {
    const any = vi.fn();
    const stop = store.onAnyChange(any);
    await store.add(BOOK, make("a1"));
    await store.addDetached({ title: "Detached", author: "Auth", language: "" }, { from: "readera", id: "re-1" }, [
      { ...make("d1", null), at: null, source: { from: "readera", id: "c1" } },
    ]);
    await settle();
    expect(any).toHaveBeenCalled();

    const all = await store.notes();
    expect(all).toHaveLength(2);
    expect(all.find(n => n.sha256 === SHA)).toMatchObject({ title: "A Book", bookPath: BOOK.path });
    expect(all.find(n => n.sha256 === null)).toMatchObject({ title: "Detached", author: "Auth", source: { from: "readera", id: "re-1" } });

    any.mockClear();
    v.put("Notes/Plain.md", "Not a book note");
    await settle();
    expect(any).not.toHaveBeenCalled();

    stop();
    await store.add(OTHER, make("o1"));
    await settle();
    expect(any).not.toHaveBeenCalled();
  });

  it("addDetached reuses note by source, skips duplicates, and attach connects it cleanly", async () => {
    const source = { from: "readera", id: "re-9" };
    const h1 = { ...make("d1", null), at: null, comment: "Keep", source: { from: "readera", id: "c1" } };
    const h2 = { ...make("d2", null), at: null, comment: "Keep 2", source: { from: "readera", id: "c2" } };
    expect(await store.addDetached({ title: "Orphan", author: "Writer", language: "" }, source, [h1])).toEqual(["d1"]);
    expect(await store.addDetached({ title: "Orphan", author: "Writer", language: "" }, source, [h1, h2])).toEqual(["d2"]);
    expect(v.disk.size).toBe(1);

    const [note] = await store.notes();
    await store.attach(note!, BOOK, [
      { id: "d1", state: "exact" },
      { id: "d2", state: "moved", at: { start: "s2", end: "e2", publisherPages: "Page vii" }, pos: 0.7 },
    ]);
    expect(v.disk.get(note!.path)).toContain("highlight=d2) · Page vii\n");
    const loaded = await store.load(BOOK);
    expect(loaded.problems).toEqual([]);
    expect(loaded.highlights).toMatchObject([
      { id: "d1", at: null, comment: "Keep" },
      { id: "d2", at: { start: "s2", end: "e2", publisherPages: "Page vii" }, pos: 0.7, comment: "Keep 2" },
    ]);
    await expect(store.attach(note!, OTHER, [])).rejects.toThrow("another book already");
  });

  it("keeps progress and shelf in a note without a file, until the book has them", async () => {
    const source = { from: "readera", id: "re-10" }, h = { ...make("k1", null), at: null, source: { from: "readera", id: "c1" } };
    const progress = { pos: 0.4321, time: "2024-05-03T10:20:30Z" };
    await expect(store.keepDetached(source, { progress })).rejects.toThrow("no note of this book");
    await store.addDetached({ title: "Orphan", author: "", language: "" }, source, [h]);
    const [path] = [...v.disk.keys()], plain = v.disk.get(path!)!;
    const kept = { shelf: "have-read", favorite: true, progress } as const;
    await store.keepDetached(source, kept);
    const text = v.disk.get(path!)!;
    expect(text).toBe(plain.replace(/\n---\n/, `\nstatus: have-read\nfavorite: true\nreadera-progress: "43.21 %, 2024-05-03T10:20:30Z"\n---\n`));
    await store.keepDetached(source, kept);
    expect(v.disk.get(path!)).toBe(text);
    const [note] = await store.notes();
    expect(note).toMatchObject({ shelf: "have-read", favorite: true, progress });

    // The book has a note and a shelf already, which the owner chose.
    await store.setShelf(BOOK, { shelf: "to-read" });
    await store.attach(note!, BOOK, []);
    expect((await store.notes()).map(({ sha256, shelf }) => [sha256, shelf])).toEqual([[SHA, "to-read"], [SHA, null]]);
    await expect(store.keepDetached(source, kept)).rejects.toThrow("no note of this book");

    // Newer progress that a sync brings meanwhile isn't taken out.
    const connected = v.disk.get(path!)!;
    const attached = (await store.notes()).find(note => note.path === path)!;
    v.put(path!, connected.replace("43.21 %, 2024", "50 %, 2025"));
    expect(await store.setProgress(attached, null)).toBe(false);
    expect(v.disk.get(path!)).toContain(`readera-progress: "50 %, 2025-05-03T10:20:30Z"`);
    // Nor is that of another imported book, or of another file, that a sync has put there.
    for (const other of [connected.replace("re-10", "re-11"), connected.replaceAll(SHA, OTHER.sha256)]) {
      expect(other).not.toBe(connected);
      v.put(path!, other);
      expect(await store.setProgress(attached, null)).toBe(false);
      expect(v.disk.get(path!)).toBe(other);
    }
    v.put(path!, connected);
    expect(await store.setProgress(attached, null)).toBe(true);
    expect(v.disk.get(path!)).toBe(connected.replace(/readera-progress.*\n/, ""));
    expect(await store.setProgress(attached, null)).toBe(false);
  });

  describe("connecting a note to a book that has one", () => {
    const source = { from: "readera", id: "re-12" };
    const connect = async (lines: string) => {
      await store.addDetached({ title: "Orphan", author: "", language: "" }, source, []);
      await store.keepDetached(source, { shelf: "have-read", favorite: true });
      v.put("Mine.md", newNote(BOOK).replace(/\n---\n/, `\n${lines}\n---\n`));
      const note = (await store.notes()).find(({ sha256 }) => !sha256)!;
      return { note, attach: () => store.attach(note, BOOK, []), now: async () => (await store.notes()).find(({ path }) => path === note.path)! };
    };

    it("takes nothing over that the owner has set there", async () => {
      const { attach, now } = await connect("status: reading\nfavorite: false");
      const mine = v.disk.get("Mine.md");
      await attach();
      expect(await now()).toMatchObject({ sha256: SHA, shelf: null, favorite: false });
      expect(v.disk.get("Mine.md")).toBe(mine);
    });

    it("takes over what isn't set there", async () => {
      const { attach, now } = await connect("custom: 1");
      await attach();
      expect(await now()).toMatchObject({ sha256: SHA, shelf: "have-read", favorite: true });
    });

    it("knows what was just typed in an open editor there", async () => {
      const { attach, now } = await connect("custom: 1");
      open("Mine.md").text = v.disk.get("Mine.md")!.replace("custom: 1", "status: to-read");
      await attach();
      expect(await now()).toMatchObject({ shelf: null, favorite: true });
    });

    it("waits until every note that may be the book's can be read", async () => {
      const { note, attach, now } = await connect("status: to-read");
      const before = v.disk.get(note.path);
      v.fail.read = "Mine.md";
      await expect(attach()).rejects.toThrow("Mine.md can't be read");
      v.fail.read = "";
      expect(v.disk.get(note.path)).toBe(before);
      await attach();
      expect(await now()).toMatchObject({ sha256: SHA, shelf: null });
    });
  });

  /** Runs `meddle` once, just before the next write of a note that is there. */
  const beforeWrite = (meddle: () => void) => {
    const process = v.app.vault.process;
    v.app.vault.process = (file: any, edit: any) => {
      v.app.vault.process = process;
      meddle();
      return process(file, edit);
    };
  };

  describe("each write of an import, when something of the owner's comes in just before it", () => {
    const source = { from: "readera", id: "re-13" }, progress = { pos: 0.4, time: "2024-01-01T00:00:00Z" };
    const imported = (id: string) => ({ ...make(id, null), at: null, source: { from: "readera", id } });
    const info = { title: "Orphan", author: "", language: "" }, all = { shelf: "have-read", favorite: true } as const;
    const detached = () => insertHighlight(newDetachedNote(info, source), null, imported("h0"));
    const attached = () => insertHighlight(newNote(BOOK), SHA, imported("h0")).replace("\n---\n", `\nreadera-id: "re-13"\n---\n`);
    const waiting = (text: string) => text.replace("\n---\n", `\nreadera-progress: "40 %, ${progress.time}"\n---\n`);
    const brought = (text: string) => text.replace("\n---\n", "\nstatus: have-read\nfavorite: true\n---\n");
    const noteAt = async (path: string) => (await store.notes()).find(note => note.path === path)!;
    /** What is written to, what else the book has, and the write. */
    const writes: Record<string, [() => string, () => string, () => Promise<unknown>]> = {
      addMany: [attached, attached, () => store.addMany(BOOK, [imported("h1")])],
      fillShelf: [attached, attached, () => store.fillShelf(BOOK, all)],
      setProgress: [() => waiting(attached()), attached, async () => store.setProgress(await noteAt("a.md"), null)],
      addDetached: [detached, detached, () => store.addDetached(info, source, [imported("h1")])],
      keepDetached: [detached, detached, () => store.keepDetached(source, { ...all, progress })],
      attach: [() => brought(detached()), attached, async () => store.attach(await noteAt("a.md"), BOOK, [])],
    };
    const own = ["status: reading", "favorite: false", "My own words."];
    const meddled = (text: string) => text.replace(/(status|favorite): .*\n/g, "").replace("\n---\n", `\n${own[0]}\n${own[1]}\n---\n`) + `\n${own[2]}\n`;

    describe.each(Object.keys(writes))("%s", name => {
      it.each([["a sync", "a.md"], ["a sync", "b.md"], ["an open editor", "a.md"], ["an open editor", "b.md"]])("from %s, in %s", async (from, path) => {
        const [target, other, write] = writes[name]!;
        v.put("a.md", target());
        v.put("b.md", other());
        await store.notes();
        const editor = from === "an open editor" ? open(path) : null;
        let hasMeddled = false;
        beforeWrite(() => {
          hasMeddled = true;
          if (editor) editor.text = meddled(editor.text);
          else v.put(path, meddled(v.disk.get(path)!));
        });
        await write();
        expect(hasMeddled).toBe(true);
        const now = editor ? editor.text : v.disk.get(path)!;
        for (const line of own) expect(now.split("\n").filter((found: string) => found === line)).toHaveLength(1);
        expect(now).toContain("h0");
        // Nor does the import's shelf count beside the owner's, in the other note.
        for (const text of [v.disk.get("a.md")!, v.disk.get("b.md")!]) expect(text).not.toMatch(/have-read|favorite: true/);
      });
    });
  });

  describe("a whole matched import", () => {
    const time = "2024-01-01T00:00:00Z";
    const setUp = async () => {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const bytes = new TextEncoder().encode("made-up book").buffer as ArrayBuffer;
      const ref = { ...BOOK, sha256: await sha256Hex(bytes.slice(0)) };
      const book = (await parseBackup({ docs: [{ data: {
        doc_id: "b", doc_title: "A Book", doc_position: 0.4, doc_last_read_time: Date.parse(time), doc_have_read_time: 1735403600000, doc_favorite_time: 1735403600000,
      }, citations: [{ note_id: 1, note_body: "Words." }] }] })).books[0]!;
      const places = createPlaceStore(v.app, () => {});
      const services = { ...fakeServices(), highlights: store, places } as never;
      const target = libraryBook({ path: ref.path, title: "A Book", sha256: ref.sha256 });
      const run = async (isThere = true) => runImport([{ book, target: isThere ? target : null }], { services, readBook: async () => bytes.slice(0) });
      return { ref, places, run };
    };

    it.each([
      [true, "status: reading\nfavorite: false"], [false, "status: reading\nfavorite: false"],
      [true, `status: ""\nfavorite: ''`], [false, `status: ""\nfavorite: ''`],
    ])("leaves what was just typed in an open editor, with a note to connect: %s, %j", async (hasDetached, typed) => {
      const { ref, run } = await setUp();
      if (hasDetached) await run(false);
      v.put("Mine.md", newNote(ref));
      const editor = open("Mine.md");
      editor.text = editor.text.replace("\n---\n", `\n${typed}\n---\n`);
      const { books: [report] } = await run();
      expect(report).toMatchObject({ attached: hasDetached, shelfSet: null, favoriteSet: false, progressSaved: true });
      expect(report!.error).toBeUndefined();
      expect(editor.text).toContain(`\n${typed}\n`);
      for (const text of v.disk.values()) expect(text).not.toMatch(/have-read|favorite: true/);
    });

    it("keeps the progress after a failed save, and the next one saves it", async () => {
      const { ref, places, run } = await setUp();
      await run(false);
      const create = v.app.vault.create;
      v.app.vault.create = async (path: string, text: string) => {
        if (path.includes("Reading places")) throw new Error("The disk is full.");
        return create(path, text);
      };
      expect((await run()).books[0]).toMatchObject({ attached: true, progressSaved: false, notes: [expect.stringContaining("It is kept in the book's note")] });
      expect((await store.notes())[0]!.progress).toEqual({ pos: 0.4, time });
      v.app.vault.create = create;
      expect((await run()).books[0]!.progressSaved).toBe(true);
      expect((await places.load(ref.sha256)).own).toMatchObject({ pos: 0.4, time });
      expect((await store.notes())[0]!.progress).toBeUndefined();
    });

    it("doesn't count progress and shelf as kept when they weren't", async () => {
      const { run } = await setUp();
      beforeWrite(() => { throw new Error("The disk is full."); });
      expect(await run(false)).toMatchObject({ detachedCount: 1, metaFailedCount: 1, books: [{ notes: [expect.stringContaining("couldn't be kept")] }] });
      expect(await run(false)).toMatchObject({ detachedCount: 1, metaFailedCount: 0 });
    });
  });

  it("ignores Reading places files", async () => {
    v.folder("Book notes");
    v.put("Book notes/Reading places/Windows ab12.md", `- A Book — 50 % %% {"sha256":"${SHA}","title":"A Book","at":"1","pos":0.5,"time":"2026-12-28T20:00:00Z"} %%\n`);
    expect(await store.notes()).toEqual([]);
    expect(await store.load(BOOK)).toEqual({ highlights: [], problems: [] });
  });

  it("refuses to attach if sync replaced the note or source is missing (F2)", async () => {
    const source = { from: "readera", id: "re-20" };
    const h = { ...make("dt1", null), at: null, source: { from: "readera", id: "c1" } };
    await store.addDetached({ title: "Orphan", author: "", language: "" }, source, [h]);
    const [note] = await store.notes();

    // Sync replaces the file at note.path with an unrelated note.
    const unrelated = '---\ntitle: "Unrelated"\n---\n\nOwner text.\n';
    v.put(note!.path, unrelated);
    await expect(store.attach(note!, BOOK, [])).rejects.toThrow("isn't an imported book note");
    expect(v.disk.get(note!.path)).toBe(unrelated);

    // Sync replaces it with a different detached book.
    const otherDetached = newDetachedNote({ title: "Other", author: "", language: "" }, { from: "readera", id: "re-999" });
    v.put(note!.path, otherDetached);
    await expect(store.attach(note!, BOOK, [])).rejects.toThrow("another imported book");
    expect(v.disk.get(note!.path)).toBe(otherDetached);

    // Missing source on BookNote rejected directly.
    await expect(store.attach({ ...note!, source: undefined }, BOOK, [])).rejects.toThrow("isn't an imported book note");
  });

  it("addMany and addDetached fail on unreadable notes and dedup against concurrent syncs and unsaved editors (F3)", async () => {
    // addMany: unreadable second note blocks even when a writable note exists.
    await store.add(BOOK, make("base"));
    v.put("unreadable.md", "?");
    v.fail.read = "unreadable.md";
    await expect(store.addMany(BOOK, [{ ...make("x1"), source: { from: "readera", id: "s1" } }])).rejects.toThrow("unreadable.md can't be read");
    v.fail.read = "";
    v.remove("unreadable.md");

    // addMany: concurrent sync adds duplicate source to second note right before process.
    const hDup = { ...make("dup1", 0.2), source: { from: "readera", id: "sync-dup" } };
    const hFresh = { ...make("fresh1", 0.3), source: { from: "readera", id: "sync-fresh" } };
    const origProcess = v.app.vault.process;
    let synced = false;
    v.app.vault.process = async (file: any, fn: any) => {
      if (!synced) {
        synced = true;
        v.put("second.md", insertHighlight(newNote(BOOK), SHA, hDup));
      }
      return origProcess(file, fn);
    };
    const added = await store.addMany(BOOK, [hDup, hFresh]);
    v.app.vault.process = origProcess;
    expect(added).toEqual(["fresh1"]);
    expect((await ids()).sort()).toEqual(["base", "dup1", "fresh1"]);

    // addMany: unsaved open editor of another note already has the source.
    const hEd = { ...make("ed1", 0.4), source: { from: "readera", id: "ed-dup" } };
    v.put("second.md", newNote(BOOK));
    const ed = open("second.md");
    ed.text = insertHighlight(newNote(BOOK), SHA, hEd);
    expect(await store.addMany(BOOK, [hEd, { ...make("ed2", 0.5), source: { from: "readera", id: "ed-new" } }])).toEqual(["ed2"]);

    // addMany: unsaved open editor before any disk note exists.
    const otherEdBook = { ...OTHER, sha256: "ef".repeat(32), title: "Ed Only" };
    const hBeforeDisk = { ...make("bd1", 0.1), source: { from: "readera", id: "bd-dup" } };
    const tempPath = "unsaved-temp.md";
    v.put(tempPath, "plain");
    const ed2 = open(tempPath);
    ed2.text = insertHighlight(newNote(otherEdBook), otherEdBook.sha256, hBeforeDisk);
    expect(await store.addMany(otherEdBook, [hBeforeDisk])).toEqual([]);

    // addDetached: unreadable second note blocks even when a writable note exists.
    const detSrc = { from: "readera", id: "det-f3" };
    await store.addDetached({ title: "Det F3", author: "", language: "" }, detSrc, [
      { ...make("d0", null), at: null, source: { from: "readera", id: "ds0" } },
    ]);
    v.put("unreadable2.md", "?");
    v.fail.read = "unreadable2.md";
    await expect(store.addDetached({ title: "Det F3", author: "", language: "" }, detSrc, [
      { ...make("d1", null), at: null, source: { from: "readera", id: "ds1" } },
    ])).rejects.toThrow("unreadable2.md can't be read");
    v.fail.read = "";
    v.remove("unreadable2.md");

    // addDetached: concurrent sync adds duplicate source to another detached note right before process.
    const dDup = { ...make("ddup", null), at: null, source: { from: "readera", id: "det-dup" } };
    const dFresh = { ...make("dfresh", null), at: null, source: { from: "readera", id: "det-fresh" } };
    let detSynced = false;
    v.app.vault.process = async (file: any, fn: any) => {
      if (!detSynced) {
        detSynced = true;
        v.put("det-copy.md", insertHighlight(newDetachedNote({ title: "Det F3", author: "", language: "" }, detSrc), null, dDup));
      }
      return origProcess(file, fn);
    };
    const detAdded = await store.addDetached({ title: "Det F3", author: "", language: "" }, detSrc, [dDup, dFresh]);
    v.app.vault.process = origProcess;
    expect(detAdded).toEqual(["dfresh"]);

    // addDetached: unsaved open editor of another detached note already has the source.
    const dEd = { ...make("ded", null), at: null, source: { from: "readera", id: "det-ed-dup" } };
    const detCopyEd = open("det-copy.md");
    detCopyEd.text = insertHighlight(detCopyEd.text, null, dEd);
    expect(await store.addDetached({ title: "Det F3", author: "", language: "" }, detSrc, [
      dEd,
      { ...make("ded2", null), at: null, source: { from: "readera", id: "det-ed-new" } },
    ])).toEqual(["ded2"]);
  });

  it("addMany inserts 300 highlights into new and existing notes quickly (F8)", async () => {
    const batch1 = Array.from({ length: 300 }, (_, i) => ({
      ...make(`n${String(i).padStart(9, "0")}`, i / 300),
      chapter: `Ch ${Math.floor(i / 50) + 1}`,
      source: { from: "readera", id: `b1-${i}` },
    }));
    const t0 = performance.now();
    const added1 = await store.addMany(BOOK, batch1);
    expect(performance.now() - t0).toBeLessThan(1000);
    expect(added1).toHaveLength(300);

    const batch2 = Array.from({ length: 300 }, (_, i) => ({
      ...make(`e${String(i).padStart(9, "0")}`, i / 300),
      chapter: `Ch ${Math.floor(i / 50) + 1}`,
      source: { from: "readera", id: `b2-${i}` },
    }));
    const t1 = performance.now();
    const added2 = await store.addMany(BOOK, batch2);
    expect(performance.now() - t1).toBeLessThan(1000);
    expect(added2).toHaveLength(300);
    expect((await store.load(BOOK)).highlights).toHaveLength(600);
  });

  it("re-checks open editors right before vault.create in addMany and addDetached (F3)", async () => {
    // 1. addMany: editor acquires book-sha256 + hDup during createFile's folder check.
    const hDup = { ...make("race1", 0.2), source: { from: "readera", id: "r-dup" } };
    const hNew = { ...make("race2", 0.4), source: { from: "readera", id: "r-new" } };
    v.put("editor-note.md", "plain");
    const ed = open("editor-note.md");
    const origExists = v.app.vault.adapter.exists;
    const createSpy = vi.spyOn(v.app.vault, "create");
    let injected = false;
    v.app.vault.adapter.exists = async (path: string) => {
      if (!injected && path === "Book notes") {
        injected = true;
        ed.text = insertHighlight(newNote(BOOK), SHA, hDup);
      }
      return origExists(path);
    };
    const added = await store.addMany(BOOK, [hDup, hNew]);
    v.app.vault.adapter.exists = origExists;
    expect(added).toEqual(["race2"]);
    expect(createSpy).not.toHaveBeenCalled();
    expect((await ids()).sort()).toEqual(["race1", "race2"]);

    // 2. addDetached: unsaved open editor already contains the entire batch -> no empty second note created.
    const detSrc1 = { from: "readera", id: "det-full" };
    const d1 = { ...make("dfull1", null), at: null, source: { from: "readera", id: "df-1" } };
    v.put("det-ed-full.md", "plain");
    const edFull = open("det-ed-full.md");
    edFull.text = insertHighlight(newDetachedNote({ title: "Full", author: "", language: "" }, detSrc1), null, d1);
    createSpy.mockClear();
    expect(await store.addDetached({ title: "Full", author: "", language: "" }, detSrc1, [d1])).toEqual([]);
    expect(createSpy).not.toHaveBeenCalled();

    // 3. addDetached: editor acquires readera-id + dDup during createFile's folder check.
    const detSrc2 = { from: "readera", id: "det-race" };
    const dDup = { ...make("drace1", null), at: null, source: { from: "readera", id: "dr-dup" } };
    const dNew = { ...make("drace2", null), at: null, source: { from: "readera", id: "dr-new" } };
    v.put("det-ed-race.md", "plain");
    const edRace = open("det-ed-race.md");
    let injectedDet = false;
    v.app.vault.adapter.exists = async (path: string) => {
      if (!injectedDet && path === "Book notes") {
        injectedDet = true;
        edRace.text = insertHighlight(newDetachedNote({ title: "Race", author: "", language: "" }, detSrc2), null, dDup);
      }
      return origExists(path);
    };
    const detAdded = await store.addDetached({ title: "Race", author: "", language: "" }, detSrc2, [dDup, dNew]);
    v.app.vault.adapter.exists = origExists;
    expect(detAdded).toEqual(["drace2"]);
    expect(createSpy).not.toHaveBeenCalled();
  });

  it("does not apply stale moved placements when detached quote changed before attach (F13)", async () => {
    const source = { from: "readera", id: "det-f13" };
    const original = { ...make("f13s", null), at: null, quote: "Text", source: { from: "readera", id: "s13" } };
    await store.addDetached({ title: "Orphan F13", author: "", language: "" }, source, [original]);
    const [note] = await store.notes();

    // Owner edits the quote in the note while placement is running.
    v.put(note!.path, v.disk.get(note!.path)!.replace("> [!quote|yellow] Text", "> [!quote|yellow] New quote"));
    await store.attach(note!, BOOK, [{ id: original.id, state: "moved", at: { start: "s1", end: "e1" }, pos: 0.55 }]);

    const loaded = await store.load(BOOK);
    expect(loaded.highlights[0]).toMatchObject({ id: original.id, quote: "New quote", at: null, pos: null });

    // Duplicate IDs with differing quotes: only the matching quote receives the moved placement.
    const dupSource = { from: "readera", id: "det-f13-dup" };
    const dupOriginal = { ...make("f13d", null), at: null, quote: "Text", source: { from: "readera", id: "sd1" } };
    const dupOther = { ...make("f13d", null), at: null, quote: "Other quote", source: { from: "readera", id: "sd2" } };
    const otherBook = { ...OTHER, sha256: "12".repeat(32), title: "Orphan F13 Dup" };
    const dupPath = "Book notes/Orphan F13 Dup.md";
    v.put(dupPath, insertHighlight(insertHighlight(newDetachedNote({ title: "Orphan F13 Dup", author: "", language: "" }, dupSource), null, dupOriginal), null, dupOther));
    const dupNote = (await store.notes()).find(n => n.path === dupPath)!;
    await store.attach(dupNote, otherBook, [{ id: dupOriginal.id, state: "moved", at: { start: "ds", end: "de" }, pos: 0.72 }]);
    const dupText = v.disk.get(dupPath)!;
    const matchedLine = dupText.split("\n").find(l => l.includes('"pos":0.72'))!;
    const unmatchedLine = dupText.split("\n").find(l => l.includes('"pos":null'))!;
    expect(matchedLine).toBeTruthy();
    expect(unmatchedLine).toBeTruthy();
    expect(dupText.indexOf("> [!quote|yellow] Text")).toBeLessThan(dupText.indexOf(matchedLine));
    expect(dupText.indexOf("> [!quote|yellow] Other quote")).toBeGreaterThan(dupText.indexOf(matchedLine));
  });

  it("notes() rejects with the unreadable file path instead of silently omitting it (F19)", async () => {
    await store.add(BOOK, make("n19"));
    const [note] = await store.notes();
    expect(note?.sha256).toBe(SHA);

    // Transient read failure on a known book note during notes().
    v.fail.read = note!.path;
    await expect(store.notes()).rejects.toThrow(`${note!.path} can't be read`);

    // Unreadable file present during initial search.
    const freshVault = fakeVault();
    const freshStore = createStore(freshVault.app, () => {});
    freshVault.put("Book notes/Good.md", noteWith(BOOK, "g1"));
    freshVault.put("Book notes/Bad.md", noteWith(OTHER, "b1"));
    freshVault.fail.read = "Book notes/Bad.md";
    await expect(freshStore.notes()).rejects.toThrow("Book notes/Bad.md can't be read");

    // Once the read failure clears, notes() returns the full inventory again.
    freshVault.fail.read = "";
    const recovered = await freshStore.notes();
    expect(recovered.map(n => n.path).sort()).toEqual(["Book notes/Bad.md", "Book notes/Good.md"]);
  });
});

it("adds a reference only to the saved legacy entry and replaces it when its bounds change", async () => {
  const book = { ...BOOK, path: "Books/a.pdf" };
  const at = (page: number) => ({ start: "page=2&char=3", end: `page=${page}&char=8` });
  const first = { ...make("firstquote"), at: at(2), comment: "My **words**" };
  const other = { ...make("otherquote"), at: at(6) };
  const old = insertHighlight(insertHighlight(newNote(book), SHA, first), SHA, other);
  const path = "Old.md";
  v.put(path, old + "\nOwner text\n");
  await store.searched();
  expect(v.disk.get(path)).toBe(old + "\nOwner text\n");
  await store.update(book, first, { color: "red" });
  expect(v.disk.get(path)).toContain("highlight=firstquote) · Page 2\n");
  expect(v.disk.get(path)).toContain("highlight=otherquote)\n");
  const current = async () => (await store.load(book)).highlights.find(h => h.id === first.id)!;
  await store.update(book, await current(), { at: at(4) });
  const saved = v.disk.get(path)!;
  expect(saved.match(/ · Page.*/g)).toEqual([" · Pages 2–4"]);
  await store.update(book, await current(), { at: at(4) });
  expect(v.disk.get(path)).toBe(saved);
  expect(await current()).toEqual({ ...first, color: "red", at: at(4) });
  await store.remove(book, await current());
  expect(v.disk.get(path)).not.toContain("firstquote");
  expect(v.disk.get(path)).toContain("Owner text");
});

it("keeps a hand-edited reference safe and never guesses a page from progress or area text", async () => {
  const book = { ...BOOK, path: "Books/a.pdf" };
  const area = { ...make("boxexample"), area: true as const, quote: "Area on page 99",
    at: { start: "page=7&area=0.1,0.2", end: "page=7&area=0.4,0.5" } };
  await store.add(book, area);
  await store.add(book, { ...make("badexample"), at: { start: "page=3&char=1", end: "unknown" } });
  const [path, saved] = [...v.disk][0]!;
  expect(saved.match(/ · Page.*/g)).toEqual([" · Page 7"]);
  const edited = saved.replace(" · Page 7", " · Page 7, my annotation");
  v.put(path, edited);
  await expect(store.update(book, area, { color: "red" })).rejects.toThrow();
  await expect(store.remove(book, area)).rejects.toThrow();
  expect(v.disk.get(path)).toBe(edited);
});

it("keeps EPUB chapter text escaped and publisher pages available after reopening the note", async () => {
  const h = { ...make("chapterone"), chapter: "A [[title]]" };
  await store.add(BOOK, h);
  expect([...v.disk.values()][0]).toContain("highlight=chapterone) · A \\[\\[title\\]\\]");
  const at = { ...h.at!, publisherPages: "Pages iv–v" };
  await store.update(BOOK, h, { at });
  expect([...v.disk.values()][0]).toContain("highlight=chapterone) · Pages iv–v");
  expect((await store.load(BOOK)).highlights).toEqual([{ ...h, at }]);
});
