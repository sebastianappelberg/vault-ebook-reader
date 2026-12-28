import { rmSync } from "node:fs";
import { RESULTS } from "./app.ts";
import { download } from "./download.ts";

/** Runs once, before all test files. */
export default async function prepare() {
  rmSync(RESULTS, { recursive: true, force: true });
  await download();
}
