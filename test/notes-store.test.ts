// The storage with a made-up vault. test/obsidian/notes.e2e.ts has the real one.
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { BookRef, Highlight } from "../src/contract";

vi.mock("obsidian", () => {
  class TFile { path = ""; name = ""; extension = ""; stat = { mtime: 0, size: 0 }; }
  class TFolder { path = ""; name = ""; children: unknown[] = []; }
  class MarkdownView {}
  return { TFile, TFolder, MarkdownView };
});
const { TFile, TFolder, MarkdownView } = await import("obsidian") as any;
const { createStore } = await import("../src/notes/store");
const { insertHighlight, newNote } = await import("../src/notes/format");

const SHA = "ab".repeat(32);
const BOOK: BookRef = { path: "Books/a.epub", sha256: SHA, title: "A Book", author: "" };
const OTHER: BookRef = { path: "Books/b.epub", sha256: "cd".repeat(32), title: "A Book", author: "" };
const make = (id: string, pos = 0.5): Highlight => ({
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
