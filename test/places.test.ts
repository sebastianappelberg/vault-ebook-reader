// The reading places: one note per device.
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { BookRef } from "../src/contract";

const platform = {
  isIosApp: false, isAndroidApp: false, isTablet: false, isPhone: false, isWin: false, isMacOS: false, isLinux: true,
};

vi.mock("obsidian", () => {
  class TFile { path = ""; name = ""; extension = ""; stat = { mtime: 0, size: 0 }; }
  class TFolder { path = ""; name = ""; children: unknown[] = []; }
  return { TFile, TFolder, Platform: platform };
});

const { TFile, TFolder } = await import("obsidian") as any;
const { insertHighlight, newNote } = await import("../src/notes/format");
const { createPlaceStore, formatPlaces, parsePlaces } = await import("../src/notes/places");

const SHA_A = "ab".repeat(32);
const SHA_B = "cd".repeat(32);
const BOOK_A: BookRef = { path: "Books/a.epub", sha256: SHA_A, title: "Lighthouse", author: "Someone" };
const BOOK_B: BookRef = { path: "Books/b.pdf", sha256: SHA_B, title: "Manual [[1]] #tag %% 100%", author: "" };

function makeStorage() {
  const data = new Map<string, string>();
  return {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value); },
    removeItem: (key: string) => { data.delete(key); },
    clear: () => { data.clear(); },
  };
}

function fakeVault() {
  const disk = new Map<string, string>();
  const files = new Map<string, any>();
  const folders = new Map<string, any>();
  const handlers = new Map<string, Set<(...args: any[]) => void>>();
  const root = Object.assign(new TFolder(), { path: "/", name: "" });
  folders.set("/", root);

  const source = {
    on: (name: string, handler: (...args: any[]) => void) => {
      handlers.set(name, (handlers.get(name) ?? new Set()).add(handler));
      return { name, handler };
    },
    offref: ({ name, handler }: any) => { handlers.get(name)?.delete(handler); },
  };
  const emit = (name: string, ...args: unknown[]) => { for (const handler of handlers.get(name) ?? []) handler(...args); };

  const ensureFolderObj = (path: string) => {
    if (folders.has(path)) return folders.get(path);
    const parentPath = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "/";
    const parent = ensureFolderObj(parentPath);
    const name = path.includes("/") ? path.slice(path.lastIndexOf("/") + 1) : path;
    const folder = Object.assign(new TFolder(), { path, name });
    parent.children.push(folder);
    folders.set(path, folder);
    return folder;
  };

  const notice = (path: string) => {
    let file = files.get(path);
    const event = file ? "modify" : "create";
    if (!file) {
      const parentPath = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "/";
      ensureFolderObj(parentPath);
      file = Object.assign(new TFile(), { path, name: path.split("/").pop(), extension: path.split(".").pop() });
      files.set(path, file);
    }
    emit(event, file);
    return file;
  };

  const process = async (path: string, fn: (text: string) => string) => {
    if (!disk.has(path)) throw new Error("ENOENT");
    const next = fn(disk.get(path)!);
    if (next !== disk.get(path)) {
      disk.set(path, next);
      if (files.has(path)) notice(path);
    }
    return next;
  };

  const vault = {
    ...source,
    adapter: {
      exists: async (path: string) => disk.has(path) || folders.has(path),
      read: async (path: string) => {
        if (!disk.has(path)) throw new Error("ENOENT");
        return disk.get(path)!;
      },
      process,
      list: async (folder: string) => {
        const prefix = folder === "/" ? "" : folder + "/";
        const inside = [...disk.keys()].filter(path => path.startsWith(prefix)).map(path => path.slice(prefix.length).split("/"));
        const names = (rows: string[][]) => [...new Set(rows.map(([name]) => prefix + name))];
        return {
          files: names(inside.filter(parts => parts.length === 1)),
          folders: names(inside.filter(parts => parts.length > 1)),
        };
      },
    },
    getRoot: () => root,
    getFileByPath: (path: string) => files.get(path) ?? null,
    getMarkdownFiles: () => [...files.values()].filter(file => file.extension === "md"),
    process: (file: any, fn: (text: string) => string) => process(file.path, fn),
    createFolder: async (path: string) => {
      if (folders.has(path)) throw new Error("Folder already exists");
      ensureFolderObj(path);
    },
    create: async (path: string, text: string) => {
      if (disk.has(path)) throw new Error("File already exists");
      disk.set(path, text);
      return notice(path);
    },
  };

  return {
    app: { vault } as any,
    disk,
    files,
    handlers,
    put: (path: string, text: string) => { disk.set(path, text); return notice(path); },
    remove: (path: string) => {
      const file = files.get(path);
      disk.delete(path);
      files.delete(path);
      emit("delete", file);
    },
    rename: (from: string, to: string) => {
      const file = files.get(from);
      disk.set(to, disk.get(from)!);
      disk.delete(from);
      files.delete(from);
      Object.assign(file, { path: to, name: to.split("/").pop(), extension: to.split(".").pop() });
      files.set(to, file);
      emit("rename", file, from);
    },
  };
}

let storage: ReturnType<typeof makeStorage>;
let v: ReturnType<typeof fakeVault>;

beforeEach(() => {
  storage = makeStorage();
  Object.defineProperty(globalThis, "localStorage", { value: storage, configurable: true, writable: true });
  Object.assign(platform, {
    isIosApp: false, isAndroidApp: false, isTablet: false, isPhone: false, isWin: false, isMacOS: false, isLinux: true,
  });
  v = fakeVault();
});

describe("PlaceStore", () => {
  it("knows no place in a vault without any", async () => {
    const store = createPlaceStore(v.app, () => {});
    expect(await store.load(SHA_A)).toEqual({ own: null, other: null });
    expect(await store.all()).toEqual(new Map());
  });

  it("generates a readable device name per platform and reuses it from localStorage", async () => {
    Object.assign(platform, { isIosApp: true, isPhone: true, isLinux: false });
    const first = createPlaceStore(v.app, () => {});
    await first.save(BOOK_A, { at: "10", pos: 0.2 }, "2026-12-28T10:00:00Z");
    const savedName = storage.getItem("vault-ebook-reader:device")!;
    expect(savedName).toMatch(/^iPhone [0-9a-z]{4}$/);
    expect([...v.disk.keys()]).toEqual([`Book notes/Reading places/${savedName}.md`]);

    // A second instance on the same device reuses the exact same name and file.
    const second = createPlaceStore(v.app, () => {});
    await second.save(BOOK_B, { at: "20", pos: 0.5 }, "2026-12-28T11:00:00Z");
    expect([...v.disk.keys()]).toEqual([`Book notes/Reading places/${savedName}.md`]);
    expect((await second.load(SHA_A)).own?.device).toBe(savedName);
    expect((await second.load(SHA_B)).own?.device).toBe(savedName);
  });

  it("saves an imported place only if there is none by its turn", async () => {
    const store = createPlaceStore(v.app, () => {});
    const time = "2024-01-01T00:00:00Z";
    // The reader's save is under way, so no place can be seen yet.
    const reading = store.save(BOOK_A, { at: "9", pos: 0.9 });
    expect((await store.load(SHA_A)).own).toBeNull();
    expect(await store.saveImported(BOOK_A, { at: null, pos: 0.2 }, time)).toBe(false);
    await reading;
    expect((await store.load(SHA_A)).own).toMatchObject({ at: "9", pos: 0.9 });

    expect(await store.saveImported(BOOK_B, { at: null, pos: 0.2 }, time)).toBe(true);
    expect(await store.saveImported(BOOK_B, { at: null, pos: 0.3 }, time)).toBe(false);
    expect((await store.load(SHA_B)).own).toMatchObject({ pos: 0.2, time });
    // With a date that can't be read back, it isn't saved, whatever the disk says.
    await expect(store.saveImported({ ...BOOK_A, sha256: "12".repeat(32) }, { at: null, pos: 0.2 }, "yesterday")).rejects.toThrow("can't be stored yet");
  });

  describe("an imported place, and one that a sync brings meanwhile", () => {
    const time = "2024-01-01T00:00:00Z";
    const other = "Book notes/Reading places/iPhone k3f9.md";
    const synced = formatPlaces([{ sha256: SHA_A, title: "", at: "1", pos: 0.1, time, device: "iPhone k3f9" }]);

    it.each([true, false])("leaves another device's that comes while it loads, with a file of its own there: %s", async hasOwn => {
      const store = createPlaceStore(v.app, () => {});
      if (hasOwn) await store.save(BOOK_B, { at: null, pos: 0.5 });
      const list = v.app.vault.adapter.list;
      if (!hasOwn) v.put("Book notes/Reading places/Tablet m7n8.md", formatPlaces([])); // or there is no folder to list
      v.app.vault.adapter.list = async (folder: string) => {
        const found = await list(folder);
        if (!v.disk.has(other)) v.put(other, synced);
        return found;
      };
      expect(await store.saveImported(BOOK_A, { at: null, pos: 0.5 }, time)).toBe(false);
      expect(await store.load(SHA_A)).toMatchObject({ own: null, other: { pos: 0.1 } });
    });

    it.each(["iPhone k3f9", "own"])("leaves one that comes just before the write, in the file of: %s", async device => {
      const store = createPlaceStore(v.app, () => {});
      await store.save(BOOK_B, { at: null, pos: 0.5 });
      const own = [...v.disk.keys()][0]!;
      const process = v.app.vault.process;
      v.app.vault.process = (file: any, edit: any) => {
        v.app.vault.process = process;
        v.put(device === "own" ? own : other, synced);
        return process(file, edit);
      };
      expect(await store.saveImported(BOOK_A, { at: null, pos: 0.5 }, time)).toBe(false);
      const { own: mine, other: theirs } = await store.load(SHA_A);
      expect((mine ?? theirs)!.pos).toBe(0.1);
    });

    it("leaves one that comes just before this device gets its file", async () => {
      const store = createPlaceStore(v.app, () => {});
      v.put("Book notes/Reading places/Tablet m7n8.md", formatPlaces([]));
      const exists = v.app.vault.adapter.exists;
      v.app.vault.adapter.exists = async (path: string) => {
        const found = await exists(path);
        if (!found && !v.disk.has(other)) v.put(other, synced);
        return found;
      };
      expect(await store.saveImported(BOOK_A, { at: null, pos: 0.5 }, time)).toBe(false);
      expect([...v.disk.keys()].sort()).toEqual(["Book notes/Reading places/Tablet m7n8.md", other]);
    });

    it("gives up without writing if the places keep changing", async () => {
      const store = createPlaceStore(v.app, () => {});
      await store.save(BOOK_B, { at: null, pos: 0.5 });
      const own = [...v.disk.keys()][0]!, before = v.disk.get(own);
      const list = v.app.vault.adapter.list;
      let count = 0;
      v.app.vault.adapter.list = async (folder: string) => {
        v.put(other, formatPlaces([{ sha256: SHA_B, title: "", at: "1", pos: ++count / 100, time, device: "iPhone k3f9" }]));
        return list(folder);
      };
      await expect(store.saveImported(BOOK_A, { at: null, pos: 0.5 }, time)).rejects.toThrow("kept changing");
      expect(count).toBe(10);
      expect(v.disk.get(own)).toBe(before);
    });
  });

  it("writes a readable intro sentence + one readable line per book with hidden escaped JSON", async () => {
    storage.setItem("vault-ebook-reader:device", "Windows ab12");
    const store = createPlaceStore(v.app, () => {});
    await store.save(BOOK_A, { at: "p1", pos: 0.42 }, "2026-12-28T10:00:00Z");
    await store.save(BOOK_B, { at: null, pos: 0.884 }, "2026-12-28T10:05:00Z");

    const text = v.disk.get("Book notes/Reading places/Windows ab12.md")!;
    const lines = text.trimEnd().split("\n");
    expect(lines[0]).toMatch(/^Where this device/);
    expect(lines[1]).toBe("");
    expect(lines).toHaveLength(4);
    expect(lines[2]).toContain("Lighthouse — 42 %");
    expect(lines[3]).toContain("88 %");
    // Escaped inside JSON strings so Obsidian never indexes links/tags or closes `%%` early.
    expect(lines[3]).toContain("\\u005b\\u005b1\\u005d\\u005d");
    expect(lines[3]).toContain("\\u0023tag");
    expect(lines[3]).toContain("\\u0025\\u0025");

    const parsed = parsePlaces(text, "Windows ab12");
    expect(parsed.get(SHA_A)).toEqual({
      sha256: SHA_A, title: BOOK_A.title, at: "p1", pos: 0.42, time: "2026-12-28T10:00:00Z", device: "Windows ab12",
    });
    expect(parsed.get(SHA_B)).toEqual({
      sha256: SHA_B, title: BOOK_B.title, at: null, pos: 0.884, time: "2026-12-28T10:05:00Z", device: "Windows ab12",
    });
  });

  it("separates own place from the newest other device, and all() returns newest per book", async () => {
    storage.setItem("vault-ebook-reader:device", "Windows ab12");
    const store = createPlaceStore(v.app, () => {});
    await store.save(BOOK_A, { at: "w1", pos: 0.1 }, "2026-12-28T09:00:00Z");
    await store.save(BOOK_B, { at: "w2", pos: 0.9 }, "2026-12-28T15:00:00Z");

    v.put("Book notes/Reading places/iPhone k3f9.md", formatPlaces([
      { sha256: SHA_A, title: BOOK_A.title, at: "i1", pos: 0.43, time: "2026-12-28T12:00:00Z", device: "iPhone k3f9" },
      { sha256: SHA_B, title: BOOK_B.title, at: "i2", pos: 0.2, time: "2026-12-28T11:00:00Z", device: "iPhone k3f9" },
    ]));
    v.put("Book notes/Reading places/Tablet m7n8.md", formatPlaces([
      { sha256: SHA_A, title: BOOK_A.title, at: "t1", pos: 0.3, time: "2026-12-28T10:00:00Z", device: "Tablet m7n8" },
    ]));

    expect(await store.load(SHA_A)).toEqual({
      own: { sha256: SHA_A, title: BOOK_A.title, at: "w1", pos: 0.1, time: "2026-12-28T09:00:00Z", device: "Windows ab12" },
      other: { sha256: SHA_A, title: BOOK_A.title, at: "i1", pos: 0.43, time: "2026-12-28T12:00:00Z", device: "iPhone k3f9" },
    });

    const all = await store.all();
    expect(all.size).toBe(2);
    expect(all.get(SHA_A)?.device).toBe("iPhone k3f9");
    expect(all.get(SHA_A)?.pos).toBe(0.43);
    expect(all.get(SHA_B)?.device).toBe("Windows ab12");
    expect(all.get(SHA_B)?.pos).toBe(0.9);
  });

  it("ignores damaged lines and replaces them only in its own file", async () => {
    storage.setItem("vault-ebook-reader:device", "Windows ab12");
    const ownPath = "Book notes/Reading places/Windows ab12.md";
    const otherPath = "Book notes/Reading places/iPhone k3f9.md";
    const otherText = [
      "Where this device last was in each book.",
      "",
      "- Damaged %% {not json} %%",
      `- Lighthouse — 50 % %% {"sha256":"${SHA_A}","title":"Lighthouse","at":"p","pos":0.5,"time":"2026-12-28T12:00:00Z"} %%`,
      `- Bad hash %% {"sha256":"short","title":"X","at":"p","pos":0.5,"time":"2026-12-28T12:00:00Z"} %%`,
      "",
    ].join("\n");
    const ownDamaged = [
      "Where this device last was in each book. Managed by Vault Ebook Reader.",
      "",
      '- Broken %% {"sha256":"bad", oops} %%',
      `- Other book — 30 % %% {"sha256":"${SHA_B}","title":"Other","at":"b","pos":0.3,"time":"2026-12-28T08:00:00Z"} %%`,
      "",
    ].join("\n");
    v.put(otherPath, otherText);
    v.put(ownPath, ownDamaged);

    const store = createPlaceStore(v.app, () => {});
    expect(await store.load(SHA_A)).toMatchObject({ own: null, other: { pos: 0.5, device: "iPhone k3f9" } });
    expect((await store.load(SHA_B)).own).toMatchObject({ pos: 0.3, device: "Windows ab12" });

    // Saving replaces damaged lines in own file, preserving valid entries and never touching other device's file.
    await store.save(BOOK_A, { at: "w1", pos: 0.7 }, "2026-12-28T14:00:00Z");
    expect(v.disk.get(otherPath)).toBe(otherText);
    const updatedOwn = v.disk.get(ownPath)!;
    expect(updatedOwn).not.toContain("{oops}");
    expect(parsePlaces(updatedOwn, "Windows ab12").size).toBe(2);
    expect(parsePlaces(updatedOwn, "Windows ab12").get(SHA_A)?.pos).toBe(0.7);
    expect(parsePlaces(updatedOwn, "Windows ab12").get(SHA_B)?.pos).toBe(0.3);
  });

  it("fires onChange for Reading places events only, and unsubscribes cleanly", () => {
    const refs: any[] = [];
    const store = createPlaceStore(v.app, ref => refs.push(ref));
    const listener = vi.fn();
    const stop = store.onChange(listener);

    v.put("Notes/Other.md", "hello");
    v.put("Book notes/Some Book.md", "hello");
    expect(listener).not.toHaveBeenCalled();

    v.put("Book notes/Reading places/iPhone k3f9.md", "hello");
    expect(listener).toHaveBeenCalledTimes(1);
    v.put("Book notes/Reading places/iPhone k3f9.md", "changed");
    expect(listener).toHaveBeenCalledTimes(2);
    v.rename("Book notes/Reading places/iPhone k3f9.md", "Elsewhere.md");
    expect(listener).toHaveBeenCalledTimes(3);
    v.rename("Elsewhere.md", "Book notes/Reading places/iPhone k3f9.md");
    expect(listener).toHaveBeenCalledTimes(4);
    v.remove("Book notes/Reading places/iPhone k3f9.md");
    expect(listener).toHaveBeenCalledTimes(5);

    stop();
    v.put("Book notes/Reading places/Tablet a1b2.md", "hi");
    expect(listener).toHaveBeenCalledTimes(5);

    for (const ref of refs) v.app.vault.offref(ref);
    expect([...v.handlers.values()].every(set => !set.size)).toBe(true);
  });

  it("does not let an unterminated code fence hide valid records or drop them on save (F1)", async () => {
    storage.setItem("vault-ebook-reader:device", "Windows ab12");
    const ownPath = "Book notes/Reading places/Windows ab12.md";
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      for (const fence of ["~~~", "```"]) {
        const bareFenceText = [
          "Where this device last was in each book. Managed by Vault Ebook Reader.",
          "",
          fence,
          `- Other book — 30 % %% {"sha256":"${SHA_B}","title":"Other","at":"b","pos":0.3,"time":"2026-12-28T08:00:00Z"} %%`,
          "",
        ].join("\n");
        v.put(ownPath, bareFenceText);

        const parsed = parsePlaces(bareFenceText, "Windows ab12");
        expect(parsed.size).toBe(1);
        expect(parsed.get(SHA_B)?.pos).toBe(0.3);

        const store = createPlaceStore(v.app, () => {});
        expect((await store.load(SHA_B)).own).toMatchObject({ pos: 0.3, device: "Windows ab12" });
        expect((await store.all()).get(SHA_B)).toMatchObject({ pos: 0.3, device: "Windows ab12" });

        // A bare fence line fails the strict allowlist (F26), so save refuses and keeps the file intact.
        await expect(store.save(BOOK_A, { at: "a1", pos: 0.6 }, "2026-12-28T14:00:00Z")).rejects.toThrow("other content");
        expect(v.disk.get(ownPath)).toBe(bareFenceText);

        // A damaged reading-place line containing an unterminated fence is still parsed independently and replaced cleanly on save.
        const damagedPlaceText = [
          "Where this device last was in each book. Managed by Vault Ebook Reader.",
          "",
          `- Broken ${fence} %% {"sha256":"bad", oops}`,
          `- Other book — 30 % %% {"sha256":"${SHA_B}","title":"Other","at":"b","pos":0.3,"time":"2026-12-28T08:00:00Z"} %%`,
          "",
        ].join("\n");
        v.put(ownPath, damagedPlaceText);
        expect(parsePlaces(damagedPlaceText, "Windows ab12").get(SHA_B)?.pos).toBe(0.3);

        await store.save(BOOK_A, { at: "a1", pos: 0.6 }, "2026-12-28T14:00:00Z");
        const after = parsePlaces(v.disk.get(ownPath)!, "Windows ab12");
        expect(after.size).toBe(2);
        expect(after.get(SHA_A)?.pos).toBe(0.6);
        expect(after.get(SHA_B)?.pos).toBe(0.3);
        expect(v.disk.get(ownPath)!).not.toContain(fence);
      }
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("rejects out-of-range positions in parsePlaces and clamps saved positions to [0, 1] (F6)", async () => {
    storage.setItem("vault-ebook-reader:device", "Windows ab12");
    const otherPath = "Book notes/Reading places/iPhone k3f9.md";
    const lines = [
      "Where this device last was in each book.",
      "",
      `- Valid — 30 % %% {"sha256":"${SHA_A}","title":"Valid","at":"a1","pos":0.3,"time":"2026-12-28T10:00:00Z"} %%`,
      `- Too high — 4200 % %% {"sha256":"${SHA_A}","title":"Bad","at":"a2","pos":42,"time":"2026-12-28T15:00:00Z"} %%`,
      `- Negative — 0 % %% {"sha256":"${SHA_B}","title":"Neg","at":"b1","pos":-0.1,"time":"2026-12-28T15:00:00Z"} %%`,
      `- Over one — 101 % %% {"sha256":"${SHA_B}","title":"Over","at":"b2","pos":1.01,"time":"2026-12-28T15:00:00Z"} %%`,
      `- Bad at — 50 % %% {"sha256":"${SHA_B}","title":"BadAt","at":123,"pos":0.5,"time":"2026-12-28T15:00:00Z"} %%`,
      `- Start — 0 % %% {"sha256":"${SHA_B}","title":"Start","at":"b0","pos":0,"time":"2026-12-28T09:00:00Z"} %%`,
      "",
    ].join("\n");
    v.put(otherPath, lines);

    const parsed = parsePlaces(lines, "iPhone k3f9");
    expect(parsed.get(SHA_A)).toMatchObject({ pos: 0.3, at: "a1" });
    expect(parsed.get(SHA_B)).toMatchObject({ pos: 0, at: "b0" });

    const store = createPlaceStore(v.app, () => {});
    expect((await store.load(SHA_A)).other).toMatchObject({ pos: 0.3, device: "iPhone k3f9" });
    expect((await store.all()).get(SHA_A)).toMatchObject({ pos: 0.3, device: "iPhone k3f9" });

    await store.save(BOOK_A, { at: "end", pos: 1.5 }, "2026-12-28T16:00:00Z");
    await store.save(BOOK_B, { at: "start", pos: -0.5 }, "2026-12-28T16:00:00Z");
    expect((await store.load(SHA_A)).own?.pos).toBe(1);
    expect((await store.load(SHA_B)).own?.pos).toBe(0);
    // Boundary value 1 parses back cleanly.
    const ownText = v.disk.get("Book notes/Reading places/Windows ab12.md")!;
    expect(parsePlaces(ownText, "Windows ab12").get(SHA_A)?.pos).toBe(1);
    expect(parsePlaces(ownText, "Windows ab12").get(SHA_B)?.pos).toBe(0);
  });

  it("propagates adapter.read failures on existing device files instead of returning empty results (F16)", async () => {
    storage.setItem("vault-ebook-reader:device", "Windows ab12");
    const ownPath = "Book notes/Reading places/Windows ab12.md";
    const otherPath = "Book notes/Reading places/iPhone k3f9.md";
    v.put(ownPath, formatPlaces([
      { sha256: SHA_A, title: BOOK_A.title, at: "w1", pos: 0.2, time: "2026-12-28T10:00:00Z", device: "Windows ab12" },
    ]));
    v.put(otherPath, formatPlaces([
      { sha256: SHA_B, title: BOOK_B.title, at: "i1", pos: 0.8, time: "2026-12-28T12:00:00Z", device: "iPhone k3f9" },
    ]));

    const store = createPlaceStore(v.app, () => {});
    const origRead = v.app.vault.adapter.read;
    const origExists = v.app.vault.adapter.exists;
    const errorSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      for (const failPath of [ownPath, otherPath]) {
        v.app.vault.adapter.read = async (path: string) => {
          if (path === failPath) throw new Error("EACCES");
          return origRead(path);
        };
        await expect(store.load(SHA_A)).rejects.toThrow("EACCES");
        await expect(store.all()).rejects.toThrow("EACCES");
      }
      expect(errorSpy).toHaveBeenCalled();

      // Recovery returns the saved places intact.
      v.app.vault.adapter.read = origRead;
      expect((await store.load(SHA_A)).own?.pos).toBe(0.2);
      expect((await store.all()).get(SHA_B)?.pos).toBe(0.8);

      // Concurrent deletion (ENOENT + exists false) is ignored cleanly.
      v.app.vault.adapter.read = async (path: string) => {
        if (path === otherPath) throw new Error("ENOENT");
        return origRead(path);
      };
      v.app.vault.adapter.exists = async (path: string) => (path === otherPath ? false : origExists(path));
      expect((await store.load(SHA_B)).other).toBeNull();
      expect((await store.all()).has(SHA_B)).toBe(false);
    } finally {
      v.app.vault.adapter.read = origRead;
      v.app.vault.adapter.exists = origExists;
      errorSpy.mockRestore();
    }
  });

  it("refuses to overwrite a book note or unrelated owner note at the device file path (F26)", async () => {
    storage.setItem("vault-ebook-reader:device", "Windows ab12");
    const ownPath = "Book notes/Reading places/Windows ab12.md";
    const bookNote = insertHighlight(newNote(BOOK_A), SHA_A, {
      id: "keephl0001",
      quote: "Never delete this highlight",
      comment: "Owner comment",
      color: "yellow",
      at: { start: "s", end: "e" },
      pos: 0.25,
      before: "",
      after: "",
      chapter: "One",
      created: "2026-12-28T10:00:00Z",
    });
    v.put(ownPath, bookNote);

    const store = createPlaceStore(v.app, () => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await expect(store.save(BOOK_B, { at: "b1", pos: 0.5 }, "2026-12-28T12:00:00Z")).rejects.toThrow("other content");
      expect(v.disk.get(ownPath)).toBe(bookNote);
      expect(v.disk.get(ownPath)).toContain("keephl0001");
      expect(warnSpy).toHaveBeenCalled();

      const ownerNote = "# My Notes\n\nKeep me.\n";
      v.put(ownPath, ownerNote);
      await expect(store.save(BOOK_B, { at: "b1", pos: 0.5 }, "2026-12-28T12:00:00Z")).rejects.toThrow("other content");
      expect(v.disk.get(ownPath)).toBe(ownerNote);

      // Owner-only list with non-place JSON comment (F26 probe 1).
      const ownerList = '- Keep my annotations %% {"kind":"personal"} %%\n';
      v.put(ownPath, ownerList);
      await expect(store.save(BOOK_B, { at: "b1", pos: 0.5 }, "2026-12-28T12:00:00Z")).rejects.toThrow("other content");
      expect(v.disk.get(ownPath)).toBe(ownerList);

      // Exact intro followed by owner heading and paragraph (F26 probe 2).
      const introWithOwner = "Where this device last was in each book. Managed by Vault Ebook Reader.\n\n# Owner notes\n\nKeep this paragraph.\n";
      v.put(ownPath, introWithOwner);
      await expect(store.save(BOOK_B, { at: "b1", pos: 0.5 }, "2026-12-28T12:00:00Z")).rejects.toThrow("other content");
      expect(v.disk.get(ownPath)).toBe(introWithOwner);

      // Exact intro followed by an owner list item with non-place JSON.
      const introWithOwnerList = `Where this device last was in each book. Managed by Vault Ebook Reader.\n\n${ownerList}`;
      v.put(ownPath, introWithOwnerList);
      await expect(store.save(BOOK_B, { at: "b1", pos: 0.5 }, "2026-12-28T12:00:00Z")).rejects.toThrow("other content");
      expect(v.disk.get(ownPath)).toBe(introWithOwnerList);

      // Valid reading-places file with exact intro + damaged "sha256" place line is still accepted.
      const withDamagedPlace = [
        "Where this device last was in each book. Managed by Vault Ebook Reader.",
        "",
        `- Damaged — 10 % %% {"sha256":"short", broken} %%`,
        `- Lighthouse — 20 % %% {"sha256":"${SHA_A}","title":"Lighthouse","at":"a1","pos":0.2,"time":"2026-12-28T10:00:00Z"} %%`,
        "",
      ].join("\n");
      v.put(ownPath, withDamagedPlace);
      await store.save(BOOK_B, { at: "b1", pos: 0.5 }, "2026-12-28T12:00:00Z");
      const repaired = parsePlaces(v.disk.get(ownPath)!, "Windows ab12");
      expect(repaired.get(SHA_A)?.pos).toBe(0.2);
      expect(repaired.get(SHA_B)?.pos).toBe(0.5);
      expect(v.disk.get(ownPath)!).not.toContain("broken");

      // File without intro containing only valid place lines is still accepted.
      const validLinesOnly = `- Lighthouse — 35 % %% {"sha256":"${SHA_A}","title":"Lighthouse","at":"a2","pos":0.35,"time":"2026-12-28T11:00:00Z"} %%\n`;
      v.put(ownPath, validLinesOnly);
      await store.save(BOOK_B, { at: "b2", pos: 0.6 }, "2026-12-28T13:00:00Z");
      const merged = parsePlaces(v.disk.get(ownPath)!, "Windows ab12");
      expect(merged.get(SHA_A)?.pos).toBe(0.35);
      expect(merged.get(SHA_B)?.pos).toBe(0.6);

      // Empty or whitespace-only files are safe to initialize.
      v.put(ownPath, "  \n\n");
      await store.save(BOOK_B, { at: "b1", pos: 0.5 }, "2026-12-28T12:00:00Z");
      expect(parsePlaces(v.disk.get(ownPath)!, "Windows ab12").get(SHA_B)?.pos).toBe(0.5);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("rejects non-UTC-ISO reading-place timestamps and keeps valid UTC records (F27)", () => {
    const text = [
      "Where this device last was in each book. Managed by Vault Ebook Reader.",
      "",
      `- Valid — 30 % %% {"sha256":"${SHA_A}","title":"Valid","at":"v1","pos":0.3,"time":"2026-12-28T10:00:00Z"} %%`,
      `- Damaged — 99 % %% {"sha256":"${SHA_A}","title":"Bad","at":"b1","pos":0.99,"time":"9999"} %%`,
      `- DateOnly — 90 % %% {"sha256":"${SHA_A}","title":"DateOnly","at":"b2","pos":0.9,"time":"2026-12-28"} %%`,
      `- InvalidCal — 80 % %% {"sha256":"${SHA_A}","title":"InvalidCal","at":"b3","pos":0.8,"time":"2026-02-31T10:00:00Z"} %%`,
      `- Offset — 70 % %% {"sha256":"${SHA_A}","title":"Offset","at":"b4","pos":0.7,"time":"2026-12-28T10:00:00+02:00"} %%`,
      `- Fraction — 45 % %% {"sha256":"${SHA_B}","title":"Fraction","at":"f1","pos":0.45,"time":"2026-12-28T10:00:00.500Z"} %%`,
      "",
    ].join("\n");

    const parsed = parsePlaces(text, "Windows ab12");
    expect(parsed.get(SHA_A)).toMatchObject({ pos: 0.3, at: "v1", time: "2026-12-28T10:00:00Z" });
    expect(parsed.get(SHA_B)).toMatchObject({ pos: 0.45, at: "f1", time: "2026-12-28T10:00:00.500Z" });
  });

  it("ignores damaged records failing isPlaceSchema so they never supersede valid places (F29)", async () => {
    storage.setItem("vault-ebook-reader:device", "Windows ab12");
    const ownPath = "Book notes/Reading places/Windows ab12.md";
    const text = [
      "Where this device last was in each book. Managed by Vault Ebook Reader.",
      "",
      `- Lighthouse — 10 % %% {"sha256":"${SHA_A}","title":"Lighthouse","at":"point1","pos":0.1,"time":"2026-12-28T10:00:00Z"} %%`,
      `- Damaged — 70 % %% {"sha256":"${SHA_A}","title":23,"at":"","pos":0.7,"time":"2026-12-28T12:00:00Z"} %%`,
      `- BadTitle — 75 % %% {"sha256":"${SHA_A}","title":23,"at":"point2","pos":0.75,"time":"2026-12-28T12:01:00Z"} %%`,
      `- MissingTitle — 80 % %% {"sha256":"${SHA_A}","at":"point3","pos":0.8,"time":"2026-12-28T12:02:00Z"} %%`,
      `- EmptyAt — 85 % %% {"sha256":"${SHA_A}","title":"Lighthouse","at":"","pos":0.85,"time":"2026-12-28T12:03:00Z"} %%`,
      `- MissingAt — 90 % %% {"sha256":"${SHA_A}","title":"Lighthouse","pos":0.9,"time":"2026-12-28T12:04:00Z"} %%`,
      "",
    ].join("\n");
    v.put(ownPath, text);

    const parsed = parsePlaces(text, "Windows ab12");
    expect(parsed.get(SHA_A)).toEqual({
      sha256: SHA_A, title: "Lighthouse", at: "point1", pos: 0.1, time: "2026-12-28T10:00:00Z", device: "Windows ab12",
    });

    const store = createPlaceStore(v.app, () => {});
    expect((await store.load(SHA_A)).own).toMatchObject({ pos: 0.1, at: "point1", title: "Lighthouse" });
    expect((await store.all()).get(SHA_A)).toMatchObject({ pos: 0.1, at: "point1", title: "Lighthouse" });

    // Saving another book preserves the valid record and removes the damaged records.
    await store.save(BOOK_B, { at: "b1", pos: 0.5 }, "2026-12-28T14:00:00Z");
    const rewritten = v.disk.get(ownPath)!;
    expect(rewritten).not.toContain('"title":23');
    expect(rewritten).not.toContain('"at":""');
    expect(rewritten).not.toContain("point2");
    expect(rewritten).not.toContain("point3");
    expect(rewritten).not.toContain("0.85");
    expect(rewritten).not.toContain("0.9");

    const after = parsePlaces(rewritten, "Windows ab12");
    expect(after.get(SHA_A)).toMatchObject({ pos: 0.1, at: "point1", title: "Lighthouse" });
    expect(after.get(SHA_B)).toMatchObject({ pos: 0.5, at: "b1" });

    // Saving an empty string for `at` normalizes it to null so it passes isPlaceSchema.
    await store.save(BOOK_A, { at: "", pos: 0.4 }, "2026-12-28T15:00:00Z");
    expect((await store.load(SHA_A)).own).toMatchObject({ pos: 0.4, at: null });
  });
});
