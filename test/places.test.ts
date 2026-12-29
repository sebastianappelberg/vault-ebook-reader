// The reading places: one note per device.
import { expect, it, vi } from "vitest";

vi.mock("obsidian", () => ({}));
const { createPlaceStore } = await import("../src/notes/places");

it("knows no place in a vault without any", async () => {
  const store = createPlaceStore({} as never, () => {});
  expect(await store.load("ab".repeat(32))).toEqual({ own: null, other: null });
  expect(await store.all()).toEqual(new Map());
});
