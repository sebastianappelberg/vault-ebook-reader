// IndexedDB cache for what this device has read from the vault's book files.
// Losing it loses nothing: books are read again from the vault when needed.
import { logError } from "../ui";

const DB_VERSION = 1;
const STORE_NAME = "books";

export interface CachedBook {
  path: string;
  size: number;
  mtime: number;
  sha256: string | null;
  title: string;
  author: string;
  language: string;
  coverBytes: ArrayBuffer | null;
  coverType: string | null;
  coverChecked: boolean;
  problem: string | null;
}

export interface BookCache {
  getAll(): Promise<CachedBook[]>;
  put(entry: CachedBook): Promise<void>;
  delete(path: string): Promise<void>;
  close(): void;
}

function idbDone<T>(op: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    op.onsuccess = () => resolve(op.result);
    op.onerror = () => reject(op.error ?? new Error("IndexedDB operation failed"));
  });
}

function isCachedBook(value: unknown): value is CachedBook {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return typeof record["path"] === "string"
    && typeof record["size"] === "number"
    && typeof record["mtime"] === "number"
    && (record["sha256"] === null || typeof record["sha256"] === "string")
    && typeof record["title"] === "string"
    && typeof record["author"] === "string"
    && typeof record["language"] === "string"
    && typeof record["coverChecked"] === "boolean"
    && (record["problem"] === null || typeof record["problem"] === "string")
    && (record["coverBytes"] === null || record["coverBytes"] instanceof ArrayBuffer)
    && (record["coverType"] === null || typeof record["coverType"] === "string");
}

function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("IndexedDB transaction failed"));
    tx.onabort = () => reject(tx.error ?? new Error("IndexedDB transaction aborted"));
  });
}

export function openBookCache(dbName: string, idb?: IDBFactory | null): BookCache {
  const factory = idb === undefined ? globalThis.indexedDB : idb;
  let disabled = !factory;
  let closed = false;
  let dbPromise: Promise<IDBDatabase | null> | null = null;
  let openedDb: IDBDatabase | null = null;

  const getDb = (): Promise<IDBDatabase | null> => {
    if (disabled || closed || !factory) return Promise.resolve(null);
    if (dbPromise) return dbPromise;
    dbPromise = new Promise<IDBDatabase | null>(resolve => {
      let openOp: IDBOpenDBRequest;
      try {
        openOp = factory.open(dbName, DB_VERSION);
      } catch (error) {
        disabled = true;
        logError("the library cache can't be opened", error);
        resolve(null);
        return;
      }
      openOp.onupgradeneeded = () => {
        const db = openOp.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME, { keyPath: "path" });
        }
      };
      openOp.onsuccess = () => {
        const db = openOp.result;
        if (closed) {
          db.close();
          resolve(null);
          return;
        }
        openedDb = db;
        db.onversionchange = () => {
          db.close();
          openedDb = null;
          disabled = true;
        };
        resolve(db);
      };
      openOp.onerror = () => {
        disabled = true;
        logError("the library cache can't be opened", openOp.error ?? new Error("IndexedDB open failed"));
        resolve(null);
      };
      openOp.onblocked = () => {
        disabled = true;
        logError("the library cache can't be opened", new Error("IndexedDB open blocked"));
        resolve(null);
      };
    });
    return dbPromise;
  };

  return {
    async getAll() {
      const db = await getDb();
      if (!db || disabled || closed) return [];
      try {
        const tx = db.transaction(STORE_NAME, "readonly");
        const rows = await idbDone<unknown[]>(tx.objectStore(STORE_NAME).getAll());
        return Array.isArray(rows) ? rows.filter(isCachedBook) : [];
      } catch (error) {
        disabled = true;
        logError("the library cache can't be read", error);
        return [];
      }
    },
    async put(entry) {
      const db = await getDb();
      if (!db || disabled || closed) return;
      try {
        const tx = db.transaction(STORE_NAME, "readwrite");
        const done = txDone(tx);
        tx.objectStore(STORE_NAME).put(entry);
        await done;
      } catch (error) {
        disabled = true;
        logError("the library cache can't be written", error);
      }
    },
    async delete(path) {
      const db = await getDb();
      if (!db || disabled || closed) return;
      try {
        const tx = db.transaction(STORE_NAME, "readwrite");
        const done = txDone(tx);
        tx.objectStore(STORE_NAME).delete(path);
        await done;
      } catch (error) {
        disabled = true;
        logError("the library cache can't be written", error);
      }
    },
    close() {
      closed = true;
      openedDb?.close();
      openedDb = null;
    },
  };
}
