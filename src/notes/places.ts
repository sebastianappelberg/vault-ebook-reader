// Where the owner is in each book, in one note per device. docs/full-design.md describes it under "Reading places".
import type { App, EventRef } from "obsidian";
import type { PlaceStore } from "../contract";

/** `register` keeps an event's handler until the plugin is unloaded. */
export function createPlaceStore(_app: App, _register: (event: EventRef) => void): PlaceStore {
  // STAND-IN (Storage): keeps nothing, and says nothing of it, as places are saved all the time
  return {
    load: async () => ({ own: null, other: null }),
    save: async () => {},
    all: async () => new Map(),
    onChange: () => () => {},
  };
}
