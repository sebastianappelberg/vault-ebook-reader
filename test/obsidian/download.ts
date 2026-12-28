// Downloads the Obsidian that the tests run in. `node test/obsidian/download.ts` does it ahead of time.
import { join } from "node:path";
import ObsidianLauncher from "obsidian-launcher";
import { OBSIDIAN_VERSION } from "./version.ts";

/** OBSIDIAN_CACHE keeps the 300 MB outside the repository, for several checkouts to share. */
export const launcher = new ObsidianLauncher({
  cacheDir: process.env.OBSIDIAN_CACHE ?? join(import.meta.dirname, "../../.obsidian-cache"),
});

export async function download() {
  return { app: await launcher.downloadApp(OBSIDIAN_VERSION), binary: await launcher.downloadInstaller(OBSIDIAN_VERSION) };
}

if (import.meta.main) await download();
