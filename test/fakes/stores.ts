// The stores and the library, in memory.
import type {
  BookInfo, BookNote, BookRef, Highlight, HighlightChange, HighlightStore, Library, LibraryBook, OpenBookFile, Placement, PlaceStore,
  SavedPlace, Services, Shelf,
} from "../../src/contract";
import { now } from "../../src/shared/highlight";
import { copy, FakeBookFile, Listeners } from "./book";

/** Whether two highlights read the same, whatever the order of their keys. */
const same = (a: Highlight, b: Highlight) => {
  const sorted = (value: unknown): unknown => (value && typeof value === "object"
    ? Object.entries(value).filter(([, part]) => part !== undefined).sort(([a], [b]) => (a < b ? -1 : 1)).map(([key, part]) => [key, sorted(part)]) : value);
  return JSON.stringify(sorted(a)) === JSON.stringify(sorted(b));
};
const sourceOf = ({ source }: Highlight) => (source?.id === undefined ? null : JSON.stringify([source.from, source.id]));

export class FakeHighlightStore implements HighlightStore {
  /** The notes as they are. A test can change them, and then call `changed`, as a sync or an edit by hand would. */
  readonly all: BookNote[];
  private readonly listeners = new Listeners<[string | null]>();

  constructor(notes: BookNote[] = []) { this.all = notes; }

  /** Tells whoever listens to this book, or with null to any. */
  changed(sha256: string | null) { this.listeners.tell(sha256); }

  private of(sha256: string) { return this.all.filter(note => note.sha256 === sha256); }
  private noteFor({ sha256, path, title, author }: BookRef): BookNote {
    return this.of(sha256)[0] ?? this.create({ sha256, bookPath: path, title, author });
  }
  private create(of: Pick<BookNote, "sha256" | "bookPath" | "title" | "author" | "source">): BookNote {
    const taken = (path: string) => this.all.some(note => note.path === path);
    let path = `Book notes/${of.title}.md`;
    for (let n = 2; taken(path); n++) path = `Book notes/${of.title} ${n}.md`;
    const note: BookNote = { ...of, path, shelf: null, favorite: false, highlights: [], problems: [] };
    this.all.push(note);
    return note;
  }
  private addTo(note: BookNote, highlights: readonly Highlight[], others: BookNote[]): string[] {
    const known = new Set(others.flatMap(note => note.highlights.map(sourceOf)));
    const added = highlights.filter(highlight => {
      const source = sourceOf(highlight);
      if (source && known.has(source)) return false;
      known.add(source);
      return true;
    });
    note.highlights.push(...copy(added));
    return added.map(({ id }) => id);
  }
  /** The entry, if it reads as it was shown. Undefined if there is none with its id. */
  private entry(sha256: string, shown: Highlight): { note: BookNote; index: number } | undefined {
    for (const note of this.of(sha256)) {
      const index = note.highlights.findIndex(({ id }) => id === shown.id);
      if (index < 0) continue;
      if (!same(note.highlights[index]!, shown)) throw new Error("the highlight has changed in the note meanwhile");
      return { note, index };
    }
    return undefined;
  }

  async load({ sha256 }: BookRef) {
    const highlights = new Map<string, Highlight>();
    const notes = this.of(sha256);
    for (const highlight of notes.flatMap(note => note.highlights)) if (!highlights.has(highlight.id)) highlights.set(highlight.id, highlight);
    return copy({ highlights: [...highlights.values()], problems: notes.flatMap(({ problems }) => problems) });
  }
  async add(book: BookRef, highlight: Highlight) {
    const note = this.noteFor(book);
    if (!note.highlights.some(({ id }) => id === highlight.id)) note.highlights.push(copy(highlight));
    this.changed(book.sha256);
  }
  async remove({ sha256 }: BookRef, shown: Highlight) {
    const holding = this.of(sha256).flatMap(({ path, highlights }) => highlights.filter(({ id }) => id === shown.id).map(() => path));
    if (holding.length > 1) throw new Error(`its id is there more than once, in ${[...new Set(holding)].join(" and ")}`);
    const found = this.entry(sha256, shown);
    if (!found) return;
    found.note.highlights.splice(found.index, 1);
    this.changed(sha256);
  }
  async update({ sha256 }: BookRef, shown: Highlight, change: HighlightChange) {
    const found = this.entry(sha256, shown);
    if (!found) throw new Error("the highlight isn't in the note any more");
    Object.assign(found.note.highlights[found.index]!, copy(change));
    this.changed(sha256);
  }
  async addMany(book: BookRef, highlights: readonly Highlight[]) {
    if (!highlights.length) return [];
    const ids = this.addTo(this.noteFor(book), highlights, this.of(book.sha256));
    this.changed(book.sha256);
    return ids;
  }
  async setShelf(book: BookRef, change: { shelf?: Shelf | null; favorite?: boolean }) {
    Object.assign(this.noteFor(book), Object.fromEntries(Object.entries(change).filter(([, value]) => value !== undefined)));
    this.changed(book.sha256);
  }
  async notes() { return copy(this.all); }
  async searched() {}
  onChange({ sha256 }: BookRef, listener: () => void) {
    return this.listeners.add(changed => { if (changed === sha256) listener(); });
  }
  onAnyChange(listener: () => void) { return this.listeners.add(() => listener()); }
  async addDetached({ title, author }: BookInfo, source: { from: string; id: string }, highlights: readonly Highlight[]) {
    const note = this.all.find(note => note.source?.from === source.from && note.source.id === source.id)
      ?? this.create({ sha256: null, bookPath: null, title, author, source: copy(source) });
    const ids = this.addTo(note, highlights, [note]);
    this.changed(note.sha256);
    return ids;
  }
  async attach({ path }: BookNote, book: BookRef, placements: readonly Placement[]) {
    const note = this.all.find(note => note.path === path);
    if (!note) throw new Error("the note isn't there any more");
    if (note.sha256 && note.sha256 !== book.sha256) throw new Error("the note has another book already");
    Object.assign(note, { sha256: book.sha256, bookPath: book.path });
    for (const placement of placements) {
      const highlight = note.highlights.find(({ id }) => id === placement.id);
      if (highlight && placement.state === "moved") Object.assign(highlight, { at: copy(placement.at), pos: placement.pos });
    }
    this.changed(book.sha256);
  }
}

export class FakePlaceStore implements PlaceStore {
  /** By the device's name. A test can add another device with `saveFrom`. */
  readonly devices = new Map<string, Map<string, SavedPlace>>();
  readonly device: string;
  private readonly listeners = new Listeners<[]>();
  readonly onChange = this.listeners.add;

  constructor(device = "Computer k3f9") { this.device = device; }

  saveFrom(device: string, { sha256, title }: BookRef, { at, pos }: { at: SavedPlace["at"]; pos: number }, time = now()) {
    const places = this.devices.get(device) ?? new Map<string, SavedPlace>();
    this.devices.set(device, places.set(sha256, { sha256, title, at, pos, time, device }));
    this.listeners.tell();
  }
  async save(book: BookRef, place: { at: SavedPlace["at"]; pos: number }, time?: string) { this.saveFrom(this.device, book, place, time); }
  async load(sha256: string) {
    const own = this.devices.get(this.device)?.get(sha256) ?? null;
    return copy({ own, other: this.newest(sha256, device => device !== this.device) });
  }
  async all() {
    const hashes = new Set([...this.devices.values()].flatMap(places => [...places.keys()]));
    return new Map([...hashes].map(sha256 => [sha256, copy(this.newest(sha256)!)]));
  }
  private newest(sha256: string, wanted: (device: string) => boolean = () => true): SavedPlace | null {
    return [...this.devices].flatMap(([device, places]) => (wanted(device) ? places.get(sha256) ?? [] : []))
      .sort((a, b) => Date.parse(b.time) - Date.parse(a.time))[0] ?? null;
  }
}

/** A book as the library knows it once it has read it. */
export const libraryBook = (change: Partial<LibraryBook> & { path: string }): LibraryBook => ({
  format: change.path.toLowerCase().endsWith(".pdf") ? "pdf" : "epub", size: 1_000_000, added: Date.UTC(2026, 0, 1),
  title: change.path.replace(/^.*\/|\.[^.]*$/g, ""), author: "", language: "", sha256: null, cover: null, problem: null, ...change,
});

export class FakeLibrary implements Library {
  /** How many have paused the reading in the background. */
  paused = 0;
  private all: LibraryBook[];
  private readonly listeners = new Listeners<[]>();
  readonly onChange = this.listeners.add;

  constructor(books: LibraryBook[] = []) { this.all = books; }

  /** The files are now these. */
  set(books: LibraryBook[]) {
    this.all = books;
    this.listeners.tell();
  }
  books() { return copy(this.all); }
  async find(sha256: string) { return this.all.find(book => book.sha256 === sha256)?.path ?? null; }
  learn(path: string, sha256: string, info: BookInfo) {
    this.set(this.all.map(book => (book.path === path ? { ...book, ...info, sha256 } : book)));
  }
  pause() {
    this.paused++;
    let done = false;
    return () => {
      if (!done) this.paused--;
      done = true;
    };
  }
}

export interface FakeServices extends Services {
  highlights: FakeHighlightStore;
  places: FakePlaceStore;
  library: FakeLibrary;
  /** What was asked for so far, such as `["book", "Books/a.epub", { pos: 0.5 }]`. */
  opened: unknown[][];
}

/** What `registerLibrary` and `registerImport` are given. Every file holds the made-up book unless `openFile` says otherwise. */
export function fakeServices({ openFile = async () => new FakeBookFile(), ...parts }: Partial<FakeServices> & { openFile?: OpenBookFile } = {}): FakeServices {
  const opened: unknown[][] = [];
  return {
    highlights: new FakeHighlightStore(), places: new FakePlaceStore(), library: new FakeLibrary(), opened,
    openBookFile: async () => openFile,
    openBook: async (path, to) => { opened.push(["book", path, ...to ? [to] : []]); },
    openLibrary: async () => { opened.push(["library"]); },
    startImport: async () => { opened.push(["import"]); },
    ...parts,
  };
}
