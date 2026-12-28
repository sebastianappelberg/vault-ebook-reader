// PLACEHOLDER: keeps highlights in memory only, so they are gone after a restart. The storage replaces it.
import type { App } from "obsidian";
import type { Highlight, HighlightStore } from "../contract";

export function createStore(_app: App): HighlightStore {
  const books = new Map<string, Highlight[]>();
  const listeners = new Map<string, Set<() => void>>();
  const changed = (sha256: string) => { for (const listener of listeners.get(sha256) ?? []) listener(); };
  return {
    async load({ sha256 }) {
      return { highlights: [...books.get(sha256) ?? []], problems: [] };
    },
    async add({ sha256 }, highlight) {
      books.set(sha256, [...books.get(sha256) ?? [], highlight]);
      changed(sha256);
    },
    async remove({ sha256 }, id) {
      books.set(sha256, (books.get(sha256) ?? []).filter(highlight => highlight.id !== id));
      changed(sha256);
    },
    onChange({ sha256 }, listener) {
      const own = listeners.get(sha256) ?? new Set();
      listeners.set(sha256, own.add(listener));
      return () => { own.delete(listener); };
    },
  };
}
