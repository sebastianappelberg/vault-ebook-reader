// Keeps the highlights of a book in its Markdown note in the vault. docs/design.md describes the format.
import { type App, type EventRef, type TAbstractFile, MarkdownView, TFile, TFolder } from "obsidian";
import type { BookRef, Highlight, HighlightStore } from "../contract";
import { notBuilt } from "../shared";
import { bookOf, insertHighlight, newNote, noteName, parseNote, removeHighlight } from "./format";

const FOLDER = "Book notes";
/** How long an open editor gets to take in a change that a sync made to the file, before we write. */
const EDITOR_WAIT = 2500;

interface Note { path: string; text: string }
/** The book a note is about, if any, or why it couldn't be read. */
interface Known { sha256: string | null; problem?: string }

const isNote = (file: TAbstractFile): file is TFile => file instanceof TFile && file.extension.toLowerCase() === "md";
const inFolder = (path: string) => path.toLowerCase().startsWith(FOLDER.toLowerCase() + "/");
const isAt = (path: string, place: string) => path === place || path.startsWith(place + "/");

/** An editor's text as Obsidian last loaded or saved it. Not in its declared interface, so it may be missing. */
type Editor = MarkdownView & { lastSavedData?: string | null };

const reason = (error: unknown) => (error instanceof Error ? error.message : String(error));
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** `register` keeps an event's handler until the plugin is unloaded. */
export function createStore(app: App, register: (event: EventRef) => void): HighlightStore {
  const { vault, metadataCache, workspace } = app;
  /** Every note of the vault, by its path, as far as the search has come. */
  const known = new Map<string, Known>();
  /** The latest reading of each note that is being read, and whether Obsidian has reported a change of it. */
  const reading = new Map<string, { job: Promise<unknown>; changed: boolean }>();
  const listeners = new Map<string, Set<() => void>>();
  /** The one search of the session: `likely` is done once the notes are read that seem to be about a book. */
  let search: { likely: Promise<void>; all: Promise<void> } | undefined;
  /** False once a book's note isn't where it was: Obsidian may not have reported yet where it is now. */
  let complete = true;
  /** The search of the disk that follows, while it runs. */
  let again: Promise<void> | undefined;
  /** Whether `likely` is done. Until then nobody has loaded anything, so there is nothing to tell. */
  let ready = false;
  /** Counts the changes of notes that are about a book, or that can't be read. */
  let changes = 0;
  let writing: Promise<unknown> = Promise.resolve();

  // ---- Which note is about which book

  const exists = (path: string) => vault.adapter.exists(path);

  /** Runs a job on a file. Undefined if the file is gone; any other failure is passed on. */
  async function unlessGone<T>(path: string, job: () => Promise<T>): Promise<T | undefined> {
    try {
      return await job();
    } catch (error) {
      if (await exists(path)) throw error;
      return undefined;
    }
  }

  /** Undefined if there is no such file. */
  const read = (path: string) => unlessGone(path, () => vault.adapter.read(path));

  const fire = (sha256: string | null | undefined) => {
    if (ready) for (const listener of [...(sha256 && listeners.get(sha256)) || []]) listener();
  };

  /** Remembers what a note is about, or forgets it, and tells the listeners if that or its text has changed. */
  function remember(path: string, now: Known | undefined, changed: boolean) {
    const before = known.get(path);
    if (now) known.set(path, now);
    else known.delete(path);
    if (before?.sha256 ? before.sha256 !== now?.sha256 : before?.problem && !now) complete = false;
    const differs = changed || !before?.problem !== !now?.problem || before?.sha256 !== now?.sha256;
    if (differs && [before, now].some(entry => entry?.sha256 || entry?.problem)) changes++;
    if (!before?.problem !== !now?.problem) for (const sha256 of [...listeners.keys()]) fire(sha256); // it can be about any book
    else if (changed || before?.sha256 !== now?.sha256) for (const sha256 of new Set([before?.sha256, now?.sha256])) fire(sha256);
  }

  /** Reads a note, and remembers which book it is about. Undefined if it is gone. */
  function look(path: string, changed = false): Promise<Known & Partial<Note> | undefined> {
    const latest = { job: Promise.resolve() as Promise<unknown>, changed: changed || !!reading.get(path)?.changed };
    reading.set(path, latest);
    const job = (async () => {
      let text: string | undefined;
      let now: Known | undefined;
      try {
        text = await read(path);
        if (text !== undefined) now = { sha256: bookOf(text) };
      } catch (error) {
        now = { sha256: null, problem: `${path} can't be read: ${reason(error)}` };
      }
      if (reading.get(path) === latest) { // or it is being read again, as it has changed since
        reading.delete(path);
        remember(path, now, latest.changed);
      }
      return now && { ...now, text };
    })();
    latest.job = job;
    return job;
  }

  /** Reads the notes of a list. One that is gone by now may have been a book's, too. */
  async function lookAt(paths: string[]) {
    for (let i = 0; i < paths.length; i += 20) {
      const found = await Promise.all(paths.slice(i, i + 20).map(path => look(path)));
      if (!found.every(Boolean)) complete = false;
    }
  }

  /** Starts the search, the first time a book is opened. */
  function start() {
    if (search) return search;
    const isLikely = (file: TFile) => inFolder(file.path) || !!metadataCache.getFileCache(file)?.frontmatter?.["book-sha256"];
    const files = vault.getMarkdownFiles();
    const first = new Set(files.filter(isLikely).map(file => file.path));
    const likely = lookAt([...first]).then(() => { ready = true; });
    search = { likely, all: likely.then(() => lookAt(files.map(file => file.path).filter(path => !first.has(path)))) };

    const onContent = (file: TAbstractFile) => { if (isNote(file)) void look(file.path, true); };
    const forget = (place: string) => {
      for (const path of [...known.keys()]) if (isAt(path, place)) remember(path, undefined, true);
    };
    register(vault.on("create", onContent));
    register(vault.on("modify", onContent));
    register(vault.on("delete", file => forget(file.path)));
    register(vault.on("rename", (file, oldPath) => {
      const moved = [...known].filter(([path]) => isAt(path, oldPath));
      forget(oldPath);
      for (const [path, entry] of moved) {
        const now = file.path + path.slice(oldPath.length);
        if (/\.md$/i.test(now)) remember(now, entry, true);
      }
      if (file instanceof TFolder) vault.getMarkdownFiles().filter(({ path }) => isAt(path, file.path)).forEach(onContent);
      else onContent(file);
    }));
    return search;
  }

  /**
   * Resolves once every note of the vault is known, and every change that Obsidian has reported.
   * A reading that is under way can show that a note is missing, so `complete` counts only after all of them.
   */
  async function searched(): Promise<void> {
    await start().all;
    for (let attempt = 0; attempt < 10; attempt++) {
      if (attempt > 1) await sleep(50 * attempt); // a sync may bring many notes
      await Promise.all([...reading.values()].map(({ job }) => job));
      if (reading.size) continue; // more has changed meanwhile
      if (complete && !again) return;
      await (again ??= searchDisk().finally(() => { again = undefined; }));
    }
    throw new Error("the vault's notes keep changing");
  }

  /** Reads every note that is on the disk now, whatever Obsidian knows of. */
  async function searchDisk(): Promise<void> {
    complete = true; // unless something goes missing from here on
    try {
      const paths: string[] = [];
      const folders = [vault.getRoot().path];
      const visible = (path: string) => !path.replace(/^.*\//, "").startsWith("."); // the others aren't part of the vault
      for (let folder; (folder = folders.pop()) !== undefined;) {
        const place = folder;
        const found = await unlessGone(place, () => vault.adapter.list(place))
          .catch(error => { throw new Error(`the folder ${place} can't be read: ${reason(error)}`, { cause: error }); });
        if (!found) complete = false;
        paths.push(...found?.files.filter(path => visible(path) && /\.md$/i.test(path)) ?? []);
        folders.push(...found?.folders.filter(visible) ?? []);
      }
      await lookAt(paths);
    } catch (error) {
      complete = false;
      throw error;
    }
  }

  /** The notes known to be the book's as they are now, always in the same order, and why any note couldn't be read. */
  async function notesOf(sha256: string): Promise<{ notes: Note[]; problems: string[] }> {
    await start().likely;
    const paths = [...known].filter(([, entry]) => entry.problem || entry.sha256 === sha256).map(([path]) => path).sort();
    const found = await Promise.all(paths.map(async path => ({ path, ...await look(path) })));
    return {
      notes: found.flatMap(({ path, text, sha256: book }) => (text !== undefined && book === sha256 ? [{ path, text }] : [])),
      problems: found.flatMap(({ problem }) => problem ?? []),
    };
  }

  // ---- Open editors

  /** Every open editor of a note. */
  function editors(): Editor[] {
    const editors: Editor[] = [];
    workspace.iterateAllLeaves(({ view }) => { if (view instanceof MarkdownView && view.file) editors.push(view); });
    return editors;
  }

  /** The open editors of a note that hold something not saved yet. */
  const unsavedEditors = (path: string) => editors().filter(editor =>
    editor.file!.path === path && typeof editor.lastSavedData === "string" && editor.getViewData() !== editor.lastSavedData);

  /** Waits while an editor of the note is about to take in what a sync has changed. */
  async function settle(path: string): Promise<void> {
    for (const end = Date.now() + EDITOR_WAIT; Date.now() < end; await sleep(50)) {
      const unsaved = unsavedEditors(path);
      if (!unsaved.length) return;
      const text = await read(path);
      if (unsaved.some(editor => editor.lastSavedData === text)) return;
    }
  }

  /**
   * Changes a note, starting from its latest text. `edit` returns null if the note isn't the right one any more.
   * Only true says that the note now is as `edit` wanted it. Otherwise nothing has changed, as when the note was
   * moved before Obsidian could write it.
   *
   * What was just typed in an open editor is saved along with the change. Otherwise Obsidian merges the
   * change into the editor's text afterwards, which can lose one of them when both are in the same place.
   * Having the editor save first would overwrite a sync that arrives at that moment. So both happen in one
   * step, and only if the editor started from what is in the file.
   */
  async function change(path: string, edit: (text: string) => string | null): Promise<boolean> {
    let done = false;
    let saved: { editor: Editor; before: string | null | undefined }[] = [];
    const apply = (disk: string) => {
      const mark = disk.startsWith("\ufeff") ? "\ufeff" : ""; // which Obsidian keeps from its editors
      const unsaved = unsavedEditors(path).filter(editor => mark + editor.lastSavedData === disk);
      const typed = unsaved[0]?.getViewData();
      const current = typed === undefined ? disk : mark + typed;
      const result = edit(current);
      done = result !== null;
      if (result === null || result === current) return disk;
      // Tells the editors that their text is saved. They then only load what we have added.
      saved = unsaved.filter(editor => editor.getViewData() === typed).map(editor => ({ editor, before: editor.lastSavedData }));
      for (const { editor } of saved) editor.lastSavedData = typed;
      return result;
    };
    try {
      const file = vault.getFileByPath(path); // null if Obsidian hasn't noticed the file yet
      const written = await unlessGone(path, async () => {
        await (file ? vault.process(file, apply) : vault.adapter.process(path, apply));
        return true;
      });
      return done &&= !!written;
    } catch (error) {
      done = false;
      throw error;
    } finally {
      if (!done) for (const { editor, before } of saved) editor.lastSavedData = before;
    }
  }

  // ---- Adding and removing

  /** One at a time, for all books: two first highlights mustn't create two notes. */
  function inTurn<T>(job: () => Promise<T>): Promise<T> {
    const result = writing.then(job);
    writing = result.catch(() => {});
    return result;
  }

  /** Creates the book's note with its first highlight. False if there may be one by now, so that it has to be looked for again. */
  async function createNote(book: BookRef, highlight: Highlight): Promise<boolean> {
    const text = insertHighlight(newNote(book), book.sha256, highlight);
    // The folder as it is called in this vault: it may have been created with other capitals.
    const parent = vault.getRoot().children.find(child => child instanceof TFolder && child.name.toLowerCase() === FOLDER.toLowerCase())?.path ?? FOLDER;
    if (!await exists(parent)) {
      await vault.createFolder(parent).catch(async error => { if (!await exists(parent)) throw error; });
    }
    const name = noteName(book);
    for (let n = 1, failures = 0;;) {
      const wanted = `${parent}/${name}${n > 1 ? ` ${n}` : ""}.md`;
      // Names that differ only in capitals are the same on some devices.
      const path = vault.getMarkdownFiles().find(file => file.path.toLowerCase() === wanted.toLowerCase())?.path ?? wanted;
      const there = await look(path);
      // Whatever its name, a note can have arrived since we looked. Nothing can between this and creating.
      if (reading.size || !complete || [...known.values()].some(entry => entry.problem || entry.sha256 === book.sha256)) return false;
      if (there) { n++; continue; } // empty or not
      try {
        await vault.create(wanted, text);
      } catch (error) {
        // Perhaps a sync was faster. Then what it wrote decides.
        if (++failures === 3 || !await exists(wanted)) throw error;
        continue;
      }
      known.set(wanted, { sha256: book.sha256 });
      return true;
    }
  }

  async function addNow(book: BookRef, highlight: Highlight): Promise<void> {
    for (let attempt = 0; attempt < 10; attempt++) {
      if (attempt) await sleep(50);
      let { notes: [note], problems } = await notesOf(book.sha256);
      if (!note) {
        await searched();
        ({ notes: [note], problems } = await notesOf(book.sha256));
      }
      // One of these may be the book's note, and there mustn't be a second one.
      if (!note && problems.length) throw new Error(problems[0]);
      if (!note) {
        if (await createNote(book, highlight)) return;
        continue;
      }
      await settle(note.path);
      const added = await change(note.path, text => {
        if (bookOf(text) !== book.sha256) return null; // it has changed since we looked
        if (parseNote(text).entries.some(entry => entry.highlight.id === highlight.id)) return text;
        return insertHighlight(text, book.sha256, highlight);
      });
      if (added) return;
    }
    throw new Error("the book's note keeps changing");
  }

  /** Removes a highlight, but only if it still reads as it was shown, and its id is nowhere else in the book's notes, in the files and in open editors. */
  async function removeNow({ sha256 }: BookRef, shown: Highlight): Promise<void> {
    const { id } = shown;
    const refuse = (paths: string[]) =>
      new Error(`its id is there more than once, in ${paths.sort().join(" and ")}. Delete the other copies of it, or links to it, by hand`);
    /** The only note with the id, if any. */
    const find = (notes: Note[]): string | undefined => {
      const open = editors().map(editor => ({ path: editor.file!.path, text: editor.getViewData() }));
      const holding = [...notes, ...open].filter(({ text }) => text.includes(id) && bookOf(text) === sha256);
      const paths = [...new Set(holding.map(({ path }) => path))];
      if (paths.length > 1 || holding.some(({ text }) => removeHighlight(text, sha256, shown) === null)) throw refuse(paths);
      return paths[0];
    };
    for (let attempt = 0; attempt < 10; attempt++) {
      if (attempt) await sleep(50);
      await searched();
      for (const [path, entry] of [...known]) if (entry.sha256 === sha256) await settle(path);
      const seen = changes;
      /** Whether anything has changed since: another note may have a copy by now, or this one may be elsewhere. */
      const isStale = () => reading.size > 0 || !complete || changes !== seen;
      const { notes, problems } = await notesOf(sha256);
      if (isStale()) continue;
      if (problems.length) throw new Error(problems[0]); // it may have it too
      const path = find(notes);
      if (path === undefined) return; // it is nowhere
      const removed = await change(path, text => {
        if (isStale() || bookOf(text) !== sha256 || !text.includes(id)) return null;
        find([...notes.filter(note => note.path !== path), { path, text }]);
        return removeHighlight(text, sha256, shown);
      });
      if (removed) return;
    }
    throw new Error("the book's notes keep changing");
  }

  return {
    async load({ sha256 }) {
      const highlights = new Map<string, Highlight>();
      const { notes, problems } = await notesOf(sha256);
      for (const { path, text } of notes) {
        const parsed = parseNote(text);
        for (const { highlight } of parsed.entries) {
          if (!highlights.has(highlight.id)) highlights.set(highlight.id, highlight);
        }
        problems.push(...parsed.problems.map(problem => `${path}, ${problem}`));
      }
      return { highlights: [...highlights.values()], problems };
    },
    add: (book, highlight) => inTurn(() => addNow(book, highlight)),
    remove: (book, shown) => inTurn(() => removeNow(book, shown)),
    // STAND-IN (Storage): the next four, and further down what has to do with all notes and with imported books
    update: async () => { throw notBuilt("Changing a highlight"); },
    addMany: async () => { throw notBuilt("Adding many highlights"); },
    setShelf: async () => { throw notBuilt("Putting a book on a shelf"); },
    notes: async () => [],
    searched,
    onChange({ sha256 }, listener) {
      start();
      const own = listeners.get(sha256) ?? new Set();
      const entry = () => listener(); // the same function may be given twice
      listeners.set(sha256, own.add(entry));
      return () => {
        if (own.delete(entry) && !own.size && listeners.get(sha256) === own) listeners.delete(sha256);
      };
    },
    onAnyChange: () => () => {}, // STAND-IN (Storage)
    addDetached: async () => { throw notBuilt("Adding a book without a file"); }, // STAND-IN (Storage)
    attach: async () => { throw notBuilt("Connecting a book with its file"); }, // STAND-IN (Storage)
  };
}
