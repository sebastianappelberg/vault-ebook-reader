// Tests for createLibrary (background indexer, IndexedDB cache, object URLs, events) and pure match helpers.
import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BookInfo, BookNote, Highlight, LibraryBook, Services } from "../src/contract";
import { MOBILE_MAX_BYTES } from "../src/shared";
import { libraryBook } from "./fakes";

vi.mock("obsidian", () => ({
  Platform: { isMobile: false },
}));

const { createLibrary, LIBRARY_VIEW_TYPE, READER_VIEW_TYPE } = await import("../src/library/store");
const {
  buildBookItems, buildQuotes, filterAndSortBooks, filterAndSortQuotes, findDetachedMatches, groupBooks,
} = await import("../src/library/match");
const { bookGeneration } = await import("../src/library/state");

const sha = (text: string) => createHash("sha256").update(text).digest("hex");

// Node hashes in another thread, which takes any number of turns on a busy machine.
let hashing = 0;
const digest = crypto.subtle.digest.bind(crypto.subtle);
crypto.subtle.digest = async (...args) => {
  hashing++;
  try {
    return await digest(...args);
  } finally {
    hashing--;
  }
};

/** Lets this many turns pass in which nothing is being hashed. */
const flush = async (ticks = 10) => {
  for (let quiet = 0; quiet < ticks; quiet = hashing ? 0 : quiet + 1) {
    await new Promise<void>(resolve => setTimeout(resolve, 0));
    await Promise.resolve();
  }
};

/** Only how long to wait before giving up, for a busy machine. */
const WAIT = { timeout: 4000, interval: 1 };

type EventCallback = (...args: unknown[]) => void;

class EventBus {
  private readonly handlers = new Map<string, Set<EventCallback>>();
  on(event: string, cb: EventCallback) {
    let set = this.handlers.get(event);
    if (!set) this.handlers.set(event, set = new Set());
    set.add(cb);
    return { event, cb };
  }
  offref(ref: { event: string; cb: EventCallback }) {
    this.handlers.get(ref.event)?.delete(ref.cb);
  }
  emit(event: string, ...args: unknown[]) {
    for (const cb of [...(this.handlers.get(event) ?? [])]) cb(...args);
  }
}

interface MockFile {
  path: string;
  basename: string;
  extension: string;
  stat: { ctime: number; mtime: number; size: number };
  text: string;
}

const mockFile = (path: string, text: string, opts: { ctime?: number; mtime?: number; size?: number } = {}): MockFile => ({
  path,
  basename: path.replace(/^.*\//, "").replace(/\.[^.]+$/, ""),
  extension: path.split(".").pop()!,
  stat: { ctime: opts.ctime ?? 5, mtime: opts.mtime ?? 7, size: opts.size ?? text.length },
  text,
});

/** Minimal in-memory IDBFactory sufficient for src/library/cache.ts. */
function createMemoryIdb(
  backing = new Map<string, Map<string, unknown>>(),
  onGetAll?: () => Promise<void>,
): IDBFactory {
  const makeRequest = <T>(run: () => T, before?: () => Promise<void>) => {
    const req = { result: undefined as unknown as T, error: null as DOMException | null, onsuccess: null as (() => void) | null, onerror: null as (() => void) | null };
    const finish = () => {
      try {
        req.result = run();
        req.onsuccess?.();
      } catch (error) {
        req.error = error as DOMException;
        req.onerror?.();
      }
    };
    queueMicrotask(() => {
      if (before) {
        void before().then(finish, error => {
          req.error = error as DOMException;
          req.onerror?.();
        });
      } else {
        finish();
      }
    });
    return req as unknown as IDBRequest<T>;
  };

  return {
    open(name: string) {
      const openReq = {
        result: null as unknown as IDBDatabase,
        error: null as DOMException | null,
        onsuccess: null as (() => void) | null,
        onerror: null as (() => void) | null,
        onupgradeneeded: null as (() => void) | null,
        onblocked: null as (() => void) | null,
      };
      queueMicrotask(() => {
        const existed = backing.has(name);
        if (!existed) backing.set(name, new Map());
        const storeMap = backing.get(name)!;
        const db = {
          objectStoreNames: { contains: () => true },
          createObjectStore: () => ({}),
          close: () => {},
          onversionchange: null as (() => void) | null,
          transaction() {
            const tx = {
              oncomplete: null as (() => void) | null,
              onerror: null as (() => void) | null,
              onabort: null as (() => void) | null,
              error: null as DOMException | null,
              objectStore() {
                return {
                  getAll: () => makeRequest(() => [...storeMap.values()].map(v => structuredClone(v)), onGetAll),
                  put: (value: { path: string }) => {
                    storeMap.set(value.path, structuredClone(value));
                    queueMicrotask(() => tx.oncomplete?.());
                  },
                  delete: (key: string) => {
                    storeMap.delete(key);
                    queueMicrotask(() => tx.oncomplete?.());
                  },
                };
              },
            };
            return tx;
          },
        };
        openReq.result = db as unknown as IDBDatabase;
        if (!existed) openReq.onupgradeneeded?.();
        openReq.onsuccess?.();
      });
      return openReq as unknown as IDBOpenDBRequest;
    },
  } as unknown as IDBFactory;
}

function createVaultHarness(initialFiles: MockFile[], opts: {
  openBookFile?: Services["openBookFile"];
  activeLeaves?: string[];
  idb?: IDBFactory | null;
  isMobile?: boolean;
  frontmatterNotes?: { path: string; sha256: string; link: string }[];
} = {}) {
  const files = [...initialFiles];
  const vaultBus = new EventBus();
  const wsBus = new EventBus();
  const cleanups: (() => void)[] = [];
  const activeLeaves = new Set(opts.activeLeaves ?? []);

  const readBinary = vi.fn(async (file: MockFile) => new TextEncoder().encode(file.text).buffer);
  const vault = {
    getName: () => "test-vault",
    getFiles: () => [...files],
    getFileByPath: (path: string) => files.find(f => f.path === path) ?? null,
    getMarkdownFiles: () => (opts.frontmatterNotes ?? []).map(n => ({ path: n.path })),
    readBinary,
    on: vaultBus.on.bind(vaultBus),
  };
  const metadataCache = {
    getFileCache: (note: { path: string }) => {
      const found = (opts.frontmatterNotes ?? []).find(n => n.path === note.path);
      return found ? { frontmatter: { "book-sha256": found.sha256, book: `[[${found.link}]]` } } : null;
    },
    getFirstLinkpathDest: (link: string) => files.find(f => f.path === link || f.basename === link) ?? null,
  };
  const workspace = {
    layoutReady: true,
    getLeavesOfType: (type: string) => (activeLeaves.has(type) ? [{}] : []),
    on: wsBus.on.bind(wsBus),
    onLayoutReady: (cb: () => void) => queueMicrotask(cb),
  };
  const plugin = {
    app: { vault, metadataCache, workspace },
    registerEvent: (ref: { event: string; cb: EventCallback }) => cleanups.push(() => { vaultBus.offref(ref); wsBus.offref(ref); }),
    register: (cb: () => void) => cleanups.push(cb),
  };

  const openBookFile: Services["openBookFile"] = opts.openBookFile ?? (async () => async () => ({
    info: async (): Promise<BookInfo> => ({ title: "Indexed Title", author: "Indexed Author", language: "en" }),
    cover: async () => new Blob([new Uint8Array([137, 80, 78, 71])], { type: "image/png" }),
    place: async () => [],
    pointAt: async () => null,
    destroy: () => {},
  }));

  const library = createLibrary(plugin as never, openBookFile, {
    idb: opts.idb ?? null,
    isMobile: opts.isMobile ?? false,
  });

  return {
    library,
    files,
    readBinary,
    vaultBus,
    wsBus,
    setActive(type: string, active: boolean) {
      if (active) activeLeaves.add(type);
      else activeLeaves.delete(type);
      wsBus.emit("layout-change");
    },
    unload() {
      for (const fn of cleanups.splice(0)) fn();
    },
  };
}

const makeHighlight = (overrides: Partial<Highlight> = {}): Highlight => ({
  id: "h123456789",
  quote: "A quoted sentence.",
  comment: "",
  color: "yellow",
  at: { start: "0", end: "18" },
  pos: 0.25,
  before: "",
  after: "",
  chapter: "Chapter 1",
  created: "2026-06-01T12:00:00Z",
  ...overrides,
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("createLibrary", () => {
  it("immediately lists every EPUB and PDF and ignores other files", () => {
    const h = createVaultHarness([
      mockFile("Books/One.EPUB", "1"),
      mockFile("two.pdf", "22"),
      mockFile("note.md", "hello"),
      mockFile("image.png", "xxx"),
    ]);
    expect(h.library.books()).toMatchObject([
      { path: "Books/One.EPUB", format: "epub", title: "One", size: 1, added: 5, sha256: null, cover: null, problem: null },
      { path: "two.pdf", format: "pdf", title: "two", size: 2, added: 5, sha256: null, cover: null, problem: null },
    ]);
    h.unload();
  });

  it("does NOT index in the background when neither library nor reader tab is open", async () => {
    const h = createVaultHarness([mockFile("a.epub", "alpha")]);
    await flush();
    expect(h.readBinary).not.toHaveBeenCalled();

    h.setActive(LIBRARY_VIEW_TYPE, true);
    await flush();
    expect(h.readBinary).toHaveBeenCalledTimes(1);
    expect(h.library.books()[0]).toMatchObject({ title: "Indexed Title", author: "Indexed Author", sha256: sha("alpha") });
    h.unload();
  });

  it("indexes one file at a time while a reader tab is open", async () => {
    let activeReads = 0;
    let maxConcurrent = 0;
    const resolvers: (() => void)[] = [];
    const openBookFile: Services["openBookFile"] = async () => async () => {
      activeReads++;
      maxConcurrent = Math.max(maxConcurrent, activeReads);
      await new Promise<void>(resolve => resolvers.push(resolve));
      activeReads--;
      return {
        info: async () => ({ title: "Title", author: "Author", language: "en" }),
        cover: async () => null,
        place: async () => [],
        pointAt: async () => null,
        destroy: () => {},
      };
    };

    const h = createVaultHarness([mockFile("a.epub", "a"), mockFile("b.epub", "bb")], {
      openBookFile,
      activeLeaves: [READER_VIEW_TYPE],
    });

    // Hashing takes as long as it takes, so wait for each read itself. The flush after it is time in which a second one would start.
    for (const read of [1, 2]) {
      await vi.waitFor(() => expect(resolvers).toHaveLength(1), WAIT);
      await flush();
      expect(resolvers).toHaveLength(1);
      expect(maxConcurrent).toBe(1);
      expect(h.readBinary).toHaveBeenCalledTimes(read);
      resolvers.shift()!();
    }
    await vi.waitFor(() => expect(h.library.books().map(({ title }) => title)).toEqual(["Title", "Title"]), WAIT);
    expect(h.readBinary).toHaveBeenCalledTimes(2);
    expect(maxConcurrent).toBe(1);
    h.unload();
  });

  it("respects ref-counted idempotent pause() for background indexing, while find() still works", async () => {
    const h = createVaultHarness([mockFile("a.epub", "alpha"), mockFile("b.pdf", "beta")]);
    const release1 = h.library.pause();
    const release2 = h.library.pause();

    h.setActive(LIBRARY_VIEW_TYPE, true);
    await flush();
    expect(h.readBinary).not.toHaveBeenCalled();

    // find() still works while paused (smaller file b.pdf is checked first, finding it in 1 read)
    expect(await h.library.find(sha("beta"))).toBe("b.pdf");
    expect(h.readBinary).toHaveBeenCalledTimes(1);

    // Calling release1 twice only decrements pause count once, so indexing stays paused
    release1();
    release1();
    await flush();
    expect(h.readBinary).toHaveBeenCalledTimes(1);

    // Now release2 resumes background indexing (to extract metadata/cover for books not yet indexed)
    release2();
    await flush();
    expect(h.readBinary.mock.calls.length).toBeGreaterThan(1);
    expect(h.library.books().every(b => b.title === "Indexed Title")).toBe(true);
    h.unload();
  });

  it("skips background reading of files > 60 MB on mobile", async () => {
    const h = createVaultHarness([
      mockFile("small.pdf", "small", { size: 100 }),
      mockFile("huge.pdf", "huge", { size: MOBILE_MAX_BYTES + 1 }),
    ], {
      activeLeaves: [LIBRARY_VIEW_TYPE],
      isMobile: true,
    });
    await flush();
    expect(h.readBinary).toHaveBeenCalledTimes(1);
    expect(h.library.books().find(b => b.path === "small.pdf")!.title).toBe("Indexed Title");
    expect(h.library.books().find(b => b.path === "huge.pdf")!.sha256).toBeNull();
    h.unload();
  });

  it("caches metadata and covers in IndexedDB by (path, size, mtime) and hydrates without re-reading", async () => {
    const backing = new Map<string, Map<string, unknown>>();
    const createUrl = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:mock-1");
    const revokeUrl = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});

    const h1 = createVaultHarness([mockFile("a.epub", "alpha", { mtime: 10 })], {
      activeLeaves: [LIBRARY_VIEW_TYPE],
      idb: createMemoryIdb(backing),
    });
    await flush();
    expect(h1.readBinary).toHaveBeenCalledTimes(1);
    expect(h1.library.books()[0]!.cover).toBe("blob:mock-1");
    h1.unload();
    expect(revokeUrl).toHaveBeenCalledWith("blob:mock-1");

    // Second session with identical (path, size, mtime) hydrates from IDB with zero readBinary calls
    createUrl.mockReturnValue("blob:mock-2");
    const h2 = createVaultHarness([mockFile("a.epub", "alpha", { mtime: 10 })], {
      activeLeaves: [LIBRARY_VIEW_TYPE],
      idb: createMemoryIdb(backing),
    });
    await flush();
    expect(h2.readBinary).not.toHaveBeenCalled();
    expect(h2.library.books()[0]).toMatchObject({
      title: "Indexed Title",
      author: "Indexed Author",
      sha256: sha("alpha"),
      cover: "blob:mock-2",
    });
    h2.unload();

    // Changed mtime invalidates cache and forces re-read
    const h3 = createVaultHarness([mockFile("a.epub", "alpha", { mtime: 99 })], {
      activeLeaves: [LIBRARY_VIEW_TYPE],
      idb: createMemoryIdb(backing),
    });
    await flush();
    expect(h3.readBinary).toHaveBeenCalledTimes(1);
    h3.unload();
  });

  it("falls back gracefully when IndexedDB throws on open", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const brokenIdb = { open: () => { throw new Error("IDB disabled"); } } as unknown as IDBFactory;
    const h = createVaultHarness([mockFile("a.epub", "alpha")], {
      activeLeaves: [LIBRARY_VIEW_TYPE],
      idb: brokenIdb,
    });
    await flush();
    expect(h.library.books()[0]!.title).toBe("Indexed Title");
    expect(warn).toHaveBeenCalled();
    h.unload();
  });

  it("keeps sha256 and records problem when openBookFile fails, without crashing", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const openBookFile: Services["openBookFile"] = async () => async () => {
      throw new Error("corrupt book");
    };
    const h = createVaultHarness([mockFile("bad.epub", "bad-data")], {
      openBookFile,
      activeLeaves: [LIBRARY_VIEW_TYPE],
    });
    await flush();
    expect(h.library.books()[0]).toMatchObject({
      sha256: sha("bad-data"),
      problem: "corrupt book",
      cover: null,
    });
    // Does not retry in a tight loop
    expect(h.readBinary).toHaveBeenCalledTimes(1);
    h.unload();
  });

  it("updates cleanly on learn() and handles cover() failure without losing metadata", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const openBookFile: Services["openBookFile"] = async () => async () => ({
      info: async () => ({ title: "Good Title", author: "Good Author", language: "en" }),
      cover: async () => { throw new Error("cover broken"); },
      place: async () => [],
      pointAt: async () => null,
      destroy: () => {},
    });
    const h = createVaultHarness([mockFile("a.epub", "alpha")], { openBookFile });
    const changed = vi.fn();
    const unsub = h.library.onChange(changed);

    h.library.learn("a.epub", sha("alpha"), { title: "Learned", author: "Me", language: "en" });
    expect(h.library.books()[0]).toMatchObject({ title: "Learned", author: "Me", sha256: sha("alpha") });
    expect(changed).toHaveBeenCalledTimes(1);

    // Turning on library fetches cover (fails gracefully, keeps metadata)
    h.setActive(LIBRARY_VIEW_TYPE, true);
    await flush();
    expect(h.library.books()[0]).toMatchObject({ title: "Good Title", author: "Good Author", cover: null, problem: null });
    unsub();
    h.unload();
  });

  it("finds a book by its hash prioritizing linked notes, and reads each file only once", async () => {
    const h = createVaultHarness(
      [mockFile("a.epub", "a"), mockFile("b.pdf", "b".repeat(100)), mockFile("c.pdf", "c")],
      { frontmatterNotes: [{ path: "Book notes/B.md", sha256: sha("b".repeat(100)), link: "b.pdf" }] },
    );
    expect(await h.library.find(sha("b".repeat(100)))).toBe("b.pdf");
    // Because b.pdf was linked from a note, it was checked FIRST
    expect(h.readBinary).toHaveBeenCalledTimes(1);
    expect(await h.library.find(sha("b".repeat(100)))).toBe("b.pdf");
    expect(h.readBinary).toHaveBeenCalledTimes(1);
    expect(await h.library.find("0".repeat(64))).toBeNull();
    expect(h.readBinary).toHaveBeenCalledTimes(3);
    h.unload();
  });

  it("handles vault rename, modify, and delete events and revokes object URLs", async () => {
    let counter = 0;
    vi.spyOn(URL, "createObjectURL").mockImplementation(() => `blob:c-${++counter}`);
    const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    const h = createVaultHarness([mockFile("a.epub", "alpha", { mtime: 1 })], {
      activeLeaves: [LIBRARY_VIEW_TYPE],
    });
    await flush();
    expect(h.library.books()[0]!.cover).toBe("blob:c-1");

    // Rename moves metadata and cover URL without revoking
    const moved = { ...h.files[0]!, path: "Books/moved.epub", basename: "moved" };
    h.files[0] = moved;
    h.vaultBus.emit("rename", moved, "a.epub");
    expect(h.library.books()[0]).toMatchObject({ path: "Books/moved.epub", title: "Indexed Title", cover: "blob:c-1" });
    expect(revoke).not.toHaveBeenCalled();

    // Modify invalidates entry and revokes old cover URL
    const modified = { ...moved, text: "alpha-v2", stat: { ...moved.stat, mtime: 2, size: 8 } };
    h.files[0] = modified;
    h.vaultBus.emit("modify", modified);
    expect(revoke).toHaveBeenCalledWith("blob:c-1");
    await flush();
    expect(h.library.books()[0]!.sha256).toBe(sha("alpha-v2"));

    // Delete removes entry and revokes cover URL
    h.files.splice(0, 1);
    h.vaultBus.emit("delete", modified);
    expect(revoke).toHaveBeenCalledWith("blob:c-2");
    expect(h.library.books()).toEqual([]);
    h.unload();
  });

  it("F1: does not persist a stale hash when a TFile is mutated in place during find()", async () => {
    const file = mockFile("book.epub", "old-content", { mtime: 10, size: 11 });
    let firstRead = true;
    const h = createVaultHarness([file]);
    h.readBinary.mockImplementation(async (f: MockFile) => {
      if (firstRead) {
        firstRead = false;
        const oldData = new TextEncoder().encode("old-content").buffer;
        // Mutate the same TFile object in place, mimicking Obsidian updating TFile.stat during read
        f.text = "new-content-longer";
        f.stat.size = f.text.length;
        f.stat.mtime = 20;
        return oldData;
      }
      return new TextEncoder().encode(f.text).buffer;
    });

    expect(await h.library.find(sha("old-content"))).toBeNull();
    expect(h.library.books()[0]!.sha256).toBeNull();

    // Subsequent lookup hashes the replacement content cleanly
    expect(await h.library.find(sha("new-content-longer"))).toBe("book.epub");
    expect(h.library.books()[0]!.sha256).toBe(sha("new-content-longer"));
    h.unload();
  });

  it("F5: retries transient readBinary, openBookFile, cover(), and stale problem cache entries after restart", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});

    // 1. Transient readBinary failure
    const readBacking = new Map<string, Map<string, unknown>>();
    const hRead1 = createVaultHarness([mockFile("a.epub", "alpha", { mtime: 1 })], {
      activeLeaves: [LIBRARY_VIEW_TYPE],
      idb: createMemoryIdb(readBacking),
    });
    hRead1.readBinary.mockRejectedValueOnce(new Error("transient read error"));
    await flush();
    expect(hRead1.library.books()[0]).toMatchObject({ sha256: null, problem: "transient read error" });
    expect(hRead1.readBinary).toHaveBeenCalledTimes(1); // does not spin in session
    hRead1.unload();

    const hRead2 = createVaultHarness([mockFile("a.epub", "alpha", { mtime: 1 })], {
      activeLeaves: [LIBRARY_VIEW_TYPE],
      idb: createMemoryIdb(readBacking),
    });
    await flush();
    expect(hRead2.readBinary).toHaveBeenCalledTimes(1);
    expect(hRead2.library.books()[0]).toMatchObject({
      sha256: sha("alpha"),
      title: "Indexed Title",
      problem: null,
    });
    hRead2.unload();

    // 2. Transient openBookFile failure keeps hash in session, recovers metadata/cover after restart
    const openBacking = new Map<string, Map<string, unknown>>();
    const hOpen1 = createVaultHarness([mockFile("b.epub", "beta", { mtime: 2 })], {
      activeLeaves: [LIBRARY_VIEW_TYPE],
      idb: createMemoryIdb(openBacking),
      openBookFile: async () => async () => { throw new Error("transient parse error"); },
    });
    await flush();
    expect(hOpen1.library.books()[0]).toMatchObject({ sha256: sha("beta"), problem: "transient parse error" });
    expect(hOpen1.readBinary).toHaveBeenCalledTimes(1);
    hOpen1.unload();

    const hOpen2 = createVaultHarness([mockFile("b.epub", "beta", { mtime: 2 })], {
      activeLeaves: [LIBRARY_VIEW_TYPE],
      idb: createMemoryIdb(openBacking),
    });
    await flush();
    expect(hOpen2.readBinary).toHaveBeenCalledTimes(1);
    expect(hOpen2.library.books()[0]).toMatchObject({
      sha256: sha("beta"),
      title: "Indexed Title",
      problem: null,
    });
    hOpen2.unload();

    // 3. Transient cover() failure keeps metadata in session, retries cover after restart
    const coverBacking = new Map<string, Map<string, unknown>>();
    const createUrl = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:recovered-cover");
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    const hCover1 = createVaultHarness([mockFile("c.epub", "gamma", { mtime: 3 })], {
      activeLeaves: [LIBRARY_VIEW_TYPE],
      idb: createMemoryIdb(coverBacking),
      openBookFile: async () => async () => ({
        info: async () => ({ title: "Good Title", author: "Good Author", language: "en" }),
        cover: async () => { throw new Error("cover failed"); },
        place: async () => [],
        pointAt: async () => null,
        destroy: () => {},
      }),
    });
    await flush();
    expect(hCover1.library.books()[0]).toMatchObject({ title: "Good Title", cover: null, problem: null });
    expect(hCover1.readBinary).toHaveBeenCalledTimes(1);
    hCover1.unload();

    const hCover2 = createVaultHarness([mockFile("c.epub", "gamma", { mtime: 3 })], {
      activeLeaves: [LIBRARY_VIEW_TYPE],
      idb: createMemoryIdb(coverBacking),
    });
    await flush();
    expect(hCover2.readBinary).toHaveBeenCalledTimes(1);
    expect(hCover2.library.books()[0]).toMatchObject({
      title: "Indexed Title",
      cover: "blob:recovered-cover",
      problem: null,
    });
    expect(createUrl).toHaveBeenCalled();
    hCover2.unload();

    // 4. Pre-existing persisted row with problem !== null is dropped on hydration and re-indexed
    const staleBacking = new Map<string, Map<string, unknown>>();
    staleBacking.set("vault-ebook-reader-library:test-vault", new Map([
      ["d.epub", {
        path: "d.epub",
        size: 5,
        mtime: 4,
        sha256: null,
        title: "",
        author: "",
        language: "",
        coverBytes: null,
        coverType: null,
        coverChecked: true,
        problem: "old failure",
      }],
    ]));
    const hStale = createVaultHarness([mockFile("d.epub", "delta", { mtime: 4 })], {
      activeLeaves: [LIBRARY_VIEW_TYPE],
      idb: createMemoryIdb(staleBacking),
    });
    await flush();
    expect(hStale.readBinary).toHaveBeenCalledTimes(1);
    expect(hStale.library.books()[0]).toMatchObject({
      sha256: sha("delta"),
      title: "Indexed Title",
      problem: null,
    });
    hStale.unload();
  });

  it("F6: emits onChange when deleting or renaming away an unindexed book", async () => {
    const huge = mockFile("huge.pdf", "huge", { size: MOBILE_MAX_BYTES + 1 });
    const h = createVaultHarness([huge], {
      activeLeaves: [LIBRARY_VIEW_TYPE],
      isMobile: true,
    });
    await flush();
    expect(h.readBinary).not.toHaveBeenCalled();

    const changed = vi.fn();
    h.library.onChange(changed);

    // Deleting an unindexed book emits onChange and removes it from books()
    h.files.splice(0, 1);
    h.vaultBus.emit("delete", huge);
    expect(changed).toHaveBeenCalledTimes(1);
    expect(h.library.books()).toEqual([]);

    // Renaming an unindexed book to a non-book extension also emits onChange
    const other = mockFile("unindexed.epub", "x", { size: MOBILE_MAX_BYTES + 2 });
    h.files.push(other);
    h.vaultBus.emit("create", other);
    expect(changed).toHaveBeenCalledTimes(2);

    const renamed = { ...other, path: "unindexed.txt", basename: "unindexed", extension: "txt" };
    h.files[0] = renamed;
    h.vaultBus.emit("rename", renamed, "unindexed.epub");
    expect(changed).toHaveBeenCalledTimes(3);
    expect(h.library.books()).toEqual([]);
    h.unload();
  });

  it("F10: learn() ignores deleted files and refuses to overwrite a newer hash for the same stat", async () => {
    const file = mockFile("book.pdf", "v2", { size: 2, mtime: 20 });
    const h = createVaultHarness([file]);

    const newHash = sha("v2");
    const staleHash = sha("v1");
    h.library.learn("book.pdf", newHash, { title: "New Edition", author: "Author", language: "en" });
    expect(h.library.books()[0]).toMatchObject({ sha256: newHash, title: "New Edition", size: 2 });

    // Late learn() with a contradicting hash must not overwrite the current entry
    h.library.learn("book.pdf", staleHash, { title: "Old Edition", author: "Other", language: "en" });
    expect(h.library.books()[0]).toMatchObject({ sha256: newHash, title: "New Edition", size: 2 });

    // learn() for a deleted file does not insert a phantom entry
    h.library.learn("missing.pdf", staleHash, { title: "Ghost", author: "", language: "" });
    expect(h.library.books().map(b => b.path)).toEqual(["book.pdf"]);
    h.unload();
  });

  it("F12: re-checks the mobile size limit after yielding before calling readBinary", async () => {
    const file = mockFile("growing.pdf", "x", { size: 1, mtime: 1 });
    const h = createVaultHarness([file], {
      activeLeaves: [LIBRARY_VIEW_TYPE],
      isMobile: true,
    });

    // Mutate the file to exceed 60 MiB during the runLoop() yield before indexOne() executes
    setTimeout(() => {
      file.stat.size = 73_400_320;
      file.stat.mtime = 2;
    }, 0);

    await flush();
    expect(h.readBinary).not.toHaveBeenCalled();
    h.unload();
  });

  it("F14: learn() does not overwrite indexed metadata with a fallback filename or empty fields", async () => {
    const file = mockFile("file.pdf", "alpha", { size: 5, mtime: 10 });
    const h = createVaultHarness([file], { activeLeaves: [LIBRARY_VIEW_TYPE] });
    await flush();
    expect(h.library.books()[0]).toMatchObject({
      sha256: sha("alpha"),
      title: "Indexed Title",
      author: "Indexed Author",
      language: "en",
    });

    // Fallback filename and empty metadata from a stale menu snapshot must not clobber indexed metadata
    h.library.learn("file.pdf", sha("alpha"), { title: "file", author: "", language: "" });
    expect(h.library.books()[0]).toMatchObject({
      sha256: sha("alpha"),
      title: "Indexed Title",
      author: "Indexed Author",
      language: "en",
    });

    // Completely empty metadata must also preserve indexed metadata
    h.library.learn("file.pdf", sha("alpha"), { title: "", author: "", language: "" });
    expect(h.library.books()[0]).toMatchObject({
      sha256: sha("alpha"),
      title: "Indexed Title",
      author: "Indexed Author",
      language: "en",
    });
    h.unload();
  });

  it("F15: invalidates cached hash, metadata, and cover on rename when size or mtime already changed", async () => {
    const file = mockFile("a.pdf", "1", { size: 1, mtime: 10 });
    const h = createVaultHarness([file]);
    const oldHash = sha("1");
    const newHash = sha("22");

    h.library.learn("a.pdf", oldHash, { title: "Old Title", author: "Old Author", language: "en" });
    expect(h.library.books()[0]).toMatchObject({
      path: "a.pdf",
      size: 1,
      sha256: oldHash,
      title: "Old Title",
      author: "Old Author",
    });

    // Mutate the same TFile to a 2-byte b.pdf with a newer mtime before emitting rename + modify
    file.path = "b.pdf";
    file.basename = "b";
    file.text = "22";
    file.stat.size = 2;
    file.stat.mtime = 20;
    h.vaultBus.emit("rename", file, "a.pdf");
    h.vaultBus.emit("modify", file);

    expect(h.library.books()[0]).toMatchObject({
      path: "b.pdf",
      size: 2,
      sha256: null,
      title: "b",
      author: "",
      cover: null,
      problem: null,
    });
    expect(await h.library.find(oldHash)).toBeNull();
    expect(await h.library.find(newHash)).toBe("b.pdf");
    h.unload();

    // Indexed book with cover URL renamed with changed mtime revokes old cover URL and re-indexes
    let counter = 0;
    vi.spyOn(URL, "createObjectURL").mockImplementation(() => `blob:r-${++counter}`);
    const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    const covered = mockFile("first.epub", "alpha", { size: 5, mtime: 1 });
    const h2 = createVaultHarness([covered], { activeLeaves: [LIBRARY_VIEW_TYPE] });
    await flush();
    expect(h2.library.books()[0]!.cover).toBe("blob:r-1");

    covered.path = "second.epub";
    covered.basename = "second";
    covered.text = "bravo";
    covered.stat.mtime = 2;
    h2.vaultBus.emit("rename", covered, "first.epub");
    expect(revoke).toHaveBeenCalledWith("blob:r-1");
    expect(h2.library.books()[0]).toMatchObject({ path: "second.epub", sha256: null, cover: null });

    await flush();
    expect(h2.library.books()[0]).toMatchObject({
      path: "second.epub",
      sha256: sha("bravo"),
      cover: "blob:r-2",
    });
    h2.unload();
  });

  it("F15: invalidates cache on cross-format rename and unindexed rename over a cached destination", async () => {
    // Cross-format rename with identical size and mtime
    const pdfFile = mockFile("doc.pdf", "hello", { size: 5, mtime: 10 });
    const h1 = createVaultHarness([pdfFile]);
    const pdfHash = sha("hello");
    h1.library.learn("doc.pdf", pdfHash, { title: "PDF Title", author: "PDF Author", language: "en" });
    expect(h1.library.books()[0]).toMatchObject({
      path: "doc.pdf",
      format: "pdf",
      sha256: pdfHash,
      title: "PDF Title",
      author: "PDF Author",
    });

    pdfFile.path = "doc.epub";
    pdfFile.extension = "epub";
    h1.vaultBus.emit("rename", pdfFile, "doc.pdf");
    expect(h1.library.books()[0]).toMatchObject({
      path: "doc.epub",
      format: "epub",
      sha256: null,
      title: "doc",
      author: "",
      cover: null,
    });
    h1.unload();

    // Unindexed book renamed onto a cached destination path with identical size and mtime
    const target = mockFile("target.pdf", "old", { size: 3, mtime: 10 });
    const incoming = mockFile("incoming.pdf", "new", { size: 3, mtime: 10 });
    const h2 = createVaultHarness([target, incoming]);
    const oldHash = sha("old");
    const newHash = sha("new");
    h2.library.learn("target.pdf", oldHash, { title: "Old Title", author: "Old Author", language: "en" });
    expect(h2.library.books().find(b => b.path === "target.pdf")).toMatchObject({
      sha256: oldHash,
      title: "Old Title",
    });

    // Replace target.pdf with incoming.pdf via rename
    h2.files.splice(0, 1);
    incoming.path = "target.pdf";
    incoming.basename = "target";
    h2.vaultBus.emit("rename", incoming, "incoming.pdf");

    expect(h2.library.books()).toHaveLength(1);
    expect(h2.library.books()[0]).toMatchObject({
      path: "target.pdf",
      sha256: null,
      title: "target",
      author: "",
      cover: null,
    });
    expect(await h2.library.find(oldHash)).toBeNull();
    expect(await h2.library.find(newHash)).toBe("target.pdf");
    h2.unload();
  });

  it("F17: discards stale suspended find() and indexOne() reads after same-stat replacement", async () => {
    const backing = new Map<string, Map<string, unknown>>();
    const oldHash = sha("old");
    const newHash = sha("new");

    // 1. Suspended find(oldHash) race with delete + rename + learn() of same-stat replacement
    const target = mockFile("target.pdf", "old", { size: 3, mtime: 10 });
    const incoming = mockFile("incoming.pdf", "new", { size: 3, mtime: 10 });
    const h = createVaultHarness([target, incoming], { idb: createMemoryIdb(backing) });
    let releaseRead!: () => void;
    let startedRead!: () => void;
    const readStarted = new Promise<void>(resolve => { startedRead = resolve; });
    const readGate = new Promise<void>(resolve => { releaseRead = resolve; });
    let firstTargetRead = true;

    h.readBinary.mockImplementation(async (f: MockFile) => {
      if (firstTargetRead && f.path === "target.pdf") {
        firstTargetRead = false;
        startedRead();
        await readGate;
        return new TextEncoder().encode("old").buffer;
      }
      return new TextEncoder().encode(f.text).buffer;
    });

    const pendingFind = h.library.find(oldHash);
    await readStarted;

    // Delete target.pdf, rename incoming.pdf into target.pdf with identical size & mtime, and learn new hash
    h.files.splice(0, 1);
    h.vaultBus.emit("delete", target);
    incoming.path = "target.pdf";
    incoming.basename = "target";
    h.vaultBus.emit("rename", incoming, "incoming.pdf");
    h.library.learn("target.pdf", newHash, { title: "New Title", author: "New Author", language: "en" });

    releaseRead();
    expect(await pendingFind).toBeNull();
    expect(h.library.books()).toHaveLength(1);
    expect(h.library.books()[0]).toMatchObject({
      path: "target.pdf",
      sha256: newHash,
      title: "New Title",
      author: "New Author",
    });
    expect(await h.library.find(newHash)).toBe("target.pdf");
    expect(await h.library.find(oldHash)).toBeNull();
    await flush();
    h.unload();

    // Reload from IndexedDB to confirm the stale read did not persist over the replacement
    const hReload = createVaultHarness(
      [mockFile("target.pdf", "new", { size: 3, mtime: 10 })],
      { idb: createMemoryIdb(backing) },
    );
    await flush();
    expect(hReload.library.books()[0]).toMatchObject({
      path: "target.pdf",
      sha256: newHash,
      title: "New Title",
      author: "New Author",
    });
    hReload.unload();

    // 2. Suspended background indexOne() race with delete + rename + learn() of same-stat replacement
    const target2 = mockFile("target.pdf", "old", { size: 3, mtime: 10 });
    const incoming2 = mockFile("incoming.pdf", "new", { size: 3, mtime: 10 });
    const h2 = createVaultHarness([target2, incoming2], { activeLeaves: [LIBRARY_VIEW_TYPE] });
    let releaseIndex!: () => void;
    let startedIndex!: () => void;
    const indexStarted = new Promise<void>(resolve => { startedIndex = resolve; });
    const indexGate = new Promise<void>(resolve => { releaseIndex = resolve; });
    let firstIndexRead = true;

    h2.readBinary.mockImplementation(async (f: MockFile) => {
      if (firstIndexRead && f.path === "target.pdf") {
        firstIndexRead = false;
        startedIndex();
        await indexGate;
        return new TextEncoder().encode("old").buffer;
      }
      return new TextEncoder().encode(f.text).buffer;
    });

    await indexStarted;

    h2.files.splice(0, 1);
    h2.vaultBus.emit("delete", target2);
    incoming2.path = "target.pdf";
    incoming2.basename = "target";
    h2.vaultBus.emit("rename", incoming2, "incoming.pdf");
    h2.library.learn("target.pdf", newHash, { title: "New Title", author: "New Author", language: "en" });

    releaseIndex();
    await flush();

    expect(h2.library.books()).toHaveLength(1);
    expect(h2.library.books()[0]).toMatchObject({
      path: "target.pdf",
      sha256: newHash,
    });
    expect(await h2.library.find(newHash)).toBe("target.pdf");
    expect(await h2.library.find(oldHash)).toBeNull();
    h2.unload();

    // 3. Same-stat modify invalidation (e.g., coarse filesystem timestamps)
    const sameFile = mockFile("same.pdf", "old", { size: 3, mtime: 10 });
    const h3 = createVaultHarness([sameFile]);
    h3.library.learn("same.pdf", oldHash, { title: "Old Title", author: "Old Author", language: "en" });
    expect(h3.library.books()[0]!.sha256).toBe(oldHash);

    sameFile.text = "new";
    h3.vaultBus.emit("modify", sameFile);
    expect(h3.library.books()[0]!.sha256).toBeNull();
    expect(await h3.library.find(oldHash)).toBeNull();
    expect(await h3.library.find(newHash)).toBe("same.pdf");
    h3.unload();

    // 4. Pre-hydration modify with identical size and mtime prevents stale IDB row hydration
    const preBacking = new Map<string, Map<string, unknown>>();
    const hSeed = createVaultHarness(
      [mockFile("pre.pdf", "old", { size: 3, mtime: 10 })],
      { idb: createMemoryIdb(preBacking) },
    );
    hSeed.library.learn("pre.pdf", oldHash, { title: "Old Title", author: "Old Author", language: "en" });
    await flush();
    hSeed.unload();

    const preFile = mockFile("pre.pdf", "new", { size: 3, mtime: 10 });
    const h4 = createVaultHarness([preFile], { idb: createMemoryIdb(preBacking) });
    // Emit modify before ensureHydrated() runs
    h4.vaultBus.emit("modify", preFile);
    await flush();
    expect(h4.library.books()[0]!.sha256).toBeNull();
    expect(await h4.library.find(oldHash)).toBeNull();
    expect(await h4.library.find(newHash)).toBe("pre.pdf");
    h4.unload();
  });

  it("F10: bookGeneration increments on same-stat modify, delete, rename, and learn, but not indexOne or startup create", async () => {
    const file = mockFile("a.pdf", "alpha", { size: 5, mtime: 10 });
    const h = createVaultHarness([file], { activeLeaves: [LIBRARY_VIEW_TYPE] });
    expect(bookGeneration(h.library, "a.pdf")).toBe(0);

    // Startup create for unchanged file does not bump generation
    h.vaultBus.emit("create", file);
    expect(bookGeneration(h.library, "a.pdf")).toBe(0);

    // Background indexOne does not bump generation
    await flush();
    expect(h.library.books()[0]!.sha256).toBe(sha("alpha"));
    expect(bookGeneration(h.library, "a.pdf")).toBe(0);

    // Same-stat modify bumps generation
    h.vaultBus.emit("modify", file);
    expect(bookGeneration(h.library, "a.pdf")).toBe(1);

    // learn bumps generation
    h.library.learn("a.pdf", sha("alpha"), { title: "Learned", author: "", language: "" });
    expect(bookGeneration(h.library, "a.pdf")).toBe(2);

    // rename bumps both oldPath and newPath
    file.path = "b.pdf";
    file.basename = "b";
    h.vaultBus.emit("rename", file, "a.pdf");
    expect(bookGeneration(h.library, "a.pdf")).toBe(3);
    expect(bookGeneration(h.library, "b.pdf")).toBe(1);

    // delete bumps generation
    h.files.splice(0, 1);
    h.vaultBus.emit("delete", file);
    expect(bookGeneration(h.library, "b.pdf")).toBe(2);
    h.unload();
  });

  it("F18: startup create events for unchanged files preserve IndexedDB hydration", async () => {
    const backing = new Map<string, Map<string, unknown>>();
    const hash = sha("alpha");
    const seed = mockFile("saved.pdf", "alpha", { size: 5, mtime: 10 });
    const hSeed = createVaultHarness([seed], { idb: createMemoryIdb(backing) });
    hSeed.library.learn("saved.pdf", hash, { title: "Saved Title", author: "Saved Author", language: "en" });
    await flush();
    hSeed.unload();

    const unchanged = mockFile("saved.pdf", "alpha", { size: 5, mtime: 10 });
    const h = createVaultHarness([unchanged], { idb: createMemoryIdb(backing) });
    // Obsidian emits create for existing files during vault loading before hydration completes
    h.vaultBus.emit("create", unchanged);
    expect(bookGeneration(h.library, "saved.pdf")).toBe(0);

    await flush();
    expect(h.library.books()[0]).toMatchObject({
      path: "saved.pdf",
      sha256: hash,
      title: "Saved Title",
      author: "Saved Author",
    });
    expect(await h.library.find(hash)).toBe("saved.pdf");
    expect(h.readBinary).not.toHaveBeenCalled();
    h.unload();

    // Post-delete recreation before hydration MUST invalidate the stale IndexedDB row
    const recreated = mockFile("saved.pdf", "alpha", { size: 5, mtime: 10 });
    const h2 = createVaultHarness([recreated], { idb: createMemoryIdb(backing) });
    h2.vaultBus.emit("delete", recreated);
    h2.vaultBus.emit("create", recreated);
    await flush();
    expect(h2.library.books()[0]!.sha256).toBeNull();
    h2.unload();

    // Brand-new file created during pending cache.getAll() with matching (size, mtime)
    // must not inherit a stale row left by a file that was absent when hydration began.
    const staleBacking = new Map<string, Map<string, unknown>>();
    const hSeed3 = createVaultHarness(
      [mockFile("saved.pdf", "alpha", { size: 5, mtime: 10 })],
      { idb: createMemoryIdb(staleBacking) },
    );
    hSeed3.library.learn("saved.pdf", hash, { title: "Old Title", author: "Old Author", language: "en" });
    await flush();
    hSeed3.unload();

    let releaseGetAll!: () => void;
    let startedGetAll!: () => void;
    const getAllStarted = new Promise<void>(resolve => { startedGetAll = resolve; });
    const getAllGate = new Promise<void>(resolve => { releaseGetAll = resolve; });
    const h3 = createVaultHarness([], {
      idb: createMemoryIdb(staleBacking, async () => {
        startedGetAll();
        await getAllGate;
      }),
    });
    await getAllStarted;
    const brandNew = mockFile("saved.pdf", "omega", { size: 5, mtime: 10 });
    h3.files.push(brandNew);
    h3.vaultBus.emit("create", brandNew);
    releaseGetAll();
    await flush();

    expect(h3.library.books()[0]!.sha256).toBeNull();
    expect(await h3.library.find(hash)).toBeNull();
    expect(await h3.library.find(sha("omega"))).toBe("saved.pdf");
    h3.unload();
  });

  it("F19: find() returns a file path learned with the requested hash while a read is pending", async () => {
    const hash = sha("hello");
    const xFile = mockFile("x.pdf", "hello", { size: 5, mtime: 10 });
    const h = createVaultHarness([xFile]);
    let releaseRead!: () => void;
    let startedRead!: () => void;
    const readStarted = new Promise<void>(resolve => { startedRead = resolve; });
    const readGate = new Promise<void>(resolve => { releaseRead = resolve; });

    h.readBinary.mockImplementation(async (f: MockFile) => {
      startedRead();
      await readGate;
      return new TextEncoder().encode(f.text).buffer;
    });

    const pending = h.library.find(hash);
    await readStarted;

    // Concurrent learn() establishes the requested hash for x.pdf while find's read is suspended
    h.library.learn("x.pdf", hash, { title: "X", author: "Auth", language: "en" });

    releaseRead();
    expect(await pending).toBe("x.pdf");
    h.unload();

    // Also short-circuits a queued later file once learn() populates it during an earlier read
    const aFile = mockFile("a.pdf", "aaa", { size: 3, mtime: 10 });
    const yFile = mockFile("y.pdf", "yyy", { size: 3, mtime: 10 });
    const yHash = sha("yyy");
    const h2 = createVaultHarness([aFile, yFile]);
    let releaseA!: () => void;
    let startedA!: () => void;
    const aStarted = new Promise<void>(resolve => { startedA = resolve; });
    const aGate = new Promise<void>(resolve => { releaseA = resolve; });

    h2.readBinary.mockImplementation(async (f: MockFile) => {
      if (f.path === "a.pdf") {
        startedA();
        await aGate;
      }
      return new TextEncoder().encode(f.text).buffer;
    });

    const pendingY = h2.library.find(yHash);
    await aStarted;
    h2.library.learn("y.pdf", yHash, { title: "Y", author: "", language: "" });
    releaseA();

    expect(await pendingY).toBe("y.pdf");
    expect(h2.readBinary).toHaveBeenCalledTimes(1);
    expect(h2.readBinary).toHaveBeenCalledWith(aFile);
    h2.unload();

    // Also skips a queued file deleted while an earlier read is pending
    const d1 = mockFile("a.pdf", "aaa", { size: 3, mtime: 10 });
    const bFile = mockFile("b.pdf", "bbb", { size: 3, mtime: 10 });
    const cFile = mockFile("c.pdf", "ccc", { size: 3, mtime: 10 });
    const cHash = sha("ccc");
    const h3 = createVaultHarness([d1, bFile, cFile]);
    let releaseD1!: () => void;
    let startedD1!: () => void;
    const d1Started = new Promise<void>(resolve => { startedD1 = resolve; });
    const d1Gate = new Promise<void>(resolve => { releaseD1 = resolve; });

    h3.readBinary.mockImplementation(async (f: MockFile) => {
      if (f.path === "a.pdf") {
        startedD1();
        await d1Gate;
      }
      return new TextEncoder().encode(f.text).buffer;
    });

    const pendingC = h3.library.find(cHash);
    await d1Started;
    h3.files.splice(h3.files.indexOf(bFile), 1);
    h3.vaultBus.emit("delete", bFile);
    releaseD1();

    expect(await pendingC).toBe("c.pdf");
    expect(h3.readBinary).not.toHaveBeenCalledWith(bFile);
    h3.unload();
  });
});

describe("library matching helpers", () => {
  it("filters, sorts, and groups books and matches detached notes", () => {
    const books: LibraryBook[] = [
      libraryBook({ path: "Books/Alpha.epub", title: "Café Stories", author: "Zoe", added: 100, sha256: "a".repeat(64) }),
      libraryBook({ path: "Books/Beta.pdf", title: "Moby-Dick", author: "Herman Melville", added: 300, sha256: "b".repeat(64) }),
      libraryBook({ path: "Books/Gamma.epub", title: "No Author Book", author: "", added: 200, sha256: null }),
    ];
    const notes: BookNote[] = [
      { path: "Book notes/Alpha.md", sha256: "a".repeat(64), bookPath: books[0]!.path, title: "Café Stories", author: "Zoe", shelf: "to-read", favorite: true, highlights: [makeHighlight()], problems: [] },
      { path: "Book notes/Detached.md", sha256: null, bookPath: null, title: "Moby Dick", author: "Melville", shelf: "have-read", favorite: false, highlights: [makeHighlight({ id: "d1" })], problems: [] },
    ];
    const places = new Map([["a".repeat(64), { sha256: "a".repeat(64), title: "Café Stories", at: "1", pos: 0.4, time: "2026-05-01T00:00:00Z", device: "Phone" }]]);

    const items = buildBookItems(books, notes, places);
    const finished = { ...notes[0]!, path: "Copy.md", shelf: "have-read" as const };
    expect(buildBookItems(books, [...notes, finished], places)[0]?.shelf).toBe("have-read");
    expect(filterAndSortBooks(items, { shelf: "favorites", search: "", sort: "recent" }).map(i => i.book.path)).toEqual(["Books/Alpha.epub"]);
    // Accent-insensitive search
    expect(filterAndSortBooks(items, { shelf: "all", search: "cafe", sort: "title" }).map(i => i.book.path)).toEqual(["Books/Alpha.epub"]);
    // Sort by author puts empty author last
    expect(filterAndSortBooks(items, { shelf: "all", search: "", sort: "author" }).map(i => i.book.path)).toEqual([
      "Books/Beta.pdf", "Books/Alpha.epub", "Books/Gamma.epub",
    ]);
    // Group by format
    expect(groupBooks(items, "format").map(g => [g.label, g.items.length])).toEqual([["EPUB", 2], ["PDF", 1]]);
    // Group by author puts Unknown author last
    expect(groupBooks(items, "author").map(g => g.label)).toEqual(["Herman Melville", "Zoe", "Unknown author"]);

    // Detached note matches Moby-Dick ignoring hyphenation/punctuation
    expect(findDetachedMatches(notes, books).map(m => [m.note.path, m.books.map(b => b.path)])).toEqual([
      ["Book notes/Detached.md", ["Books/Beta.pdf"]],
    ]);

    // Quotes include detached note and deduplicate
    const quotes = buildQuotes(notes, books);
    expect(quotes).toHaveLength(2);
    expect(filterAndSortQuotes(quotes, { search: "moby", color: "all", bookKey: "all", sort: "newest" })[0]!.detached).toBe(true);
  });

  it("F2: rejects a book at note.bookPath in buildQuotes when its sha256 contradicts the note", () => {
    const books: LibraryBook[] = [
      libraryBook({ path: "Books/Same.epub", title: "Wrong Replacement", author: "Other", sha256: "b".repeat(64) }),
    ];
    const notes: BookNote[] = [
      {
        path: "Book notes/Original.md",
        sha256: "a".repeat(64),
        bookPath: "Books/Same.epub",
        title: "Original Book",
        author: "Original Author",
        shelf: null,
        favorite: false,
        highlights: [makeHighlight({ id: "h1", quote: "Original line" })],
        problems: [],
      },
    ];
    const quotes = buildQuotes(notes, books);
    expect(quotes).toHaveLength(1);
    expect(quotes[0]!.book).toBeNull();
    expect(quotes[0]!.bookTitle).toBe("Original Book");
    expect(quotes[0]!.bookAuthor).toBe("Original Author");
  });

  it("F3: returns all matching candidates for a detached note when multiple editions share a title", () => {
    const books: LibraryBook[] = [
      libraryBook({ path: "Books/Edition1.pdf", title: "Moby-Dick", author: "Herman Melville", sha256: "1".repeat(64) }),
      libraryBook({ path: "Books/Edition2.pdf", title: "Moby-Dick", author: "Herman Melville", sha256: "2".repeat(64) }),
    ];
    const notes: BookNote[] = [
      {
        path: "Book notes/Edition1.md",
        sha256: "1".repeat(64),
        bookPath: "Books/Edition1.pdf",
        title: "Moby-Dick",
        author: "Herman Melville",
        shelf: null,
        favorite: false,
        highlights: [],
        problems: [],
      },
      {
        path: "Book notes/Detached.md",
        sha256: null,
        bookPath: null,
        title: "Moby Dick",
        author: "Melville",
        shelf: null,
        favorite: false,
        highlights: [],
        problems: [],
      },
    ];
    const matches = findDetachedMatches(notes, books);
    expect(matches).toHaveLength(1);
    // Unattached edition comes first, but both candidates are returned.
    expect(matches[0]!.books.map(b => b.path)).toEqual(["Books/Edition2.pdf", "Books/Edition1.pdf"]);
  });
});
