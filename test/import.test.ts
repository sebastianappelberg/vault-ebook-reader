// The import from ReadEra. Backups here are made up: a real one is never committed.
import { expect, it, vi } from "vitest";
import { fakeServices } from "./fakes";

vi.mock("obsidian", () => ({}));
const { registerImport } = await import("../src/import");

it("touches nothing until it is started", () => {
  const services = fakeServices();
  registerImport({} as never, services);
  expect(services.highlights.all).toEqual([]);
  expect(services.opened).toEqual([]);
});
