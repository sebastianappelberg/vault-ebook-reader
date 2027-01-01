// Builds main.js and styles.css. With "production" once and small, otherwise again after every change.
import esbuild from "esbuild";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { styleFiles, styles } from "./styles.ts";

const production = process.argv[2] === "production";

/** main.js contains these, and their licences ask for the notice to go along. */
const notices = [
  ["foliate-js", "vendor/foliate-js/LICENSE"],
  ["zip.js", "vendor/foliate-js/LICENSE-zip.js"],
  ["@noble/hashes", "node_modules/@noble/hashes/LICENSE"],
].map(([name, file]) => `${name}\n\n${readFileSync(file, "utf8").trim()}`).join("\n\n---\n\n");

const stylesheet = {
  name: "styles",
  setup(build) {
    // Only so that a change of a CSS file also starts a build.
    build.onLoad({ filter: /[\\/]src[\\/]main\.ts$/ }, ({ path }) => (
      { contents: readFileSync(path, "utf8"), loader: "ts", watchFiles: styleFiles().map(file => resolve(file)) }));
    // A release has neither our comments nor the names of the source files. The rules stay as they are written.
    build.onEnd(async () => writeFileSync("styles.css",
      production ? (await esbuild.transform(styles(), { loader: "css", minifyWhitespace: true })).code : styles()));
  },
};

const context = await esbuild.context({
  entryPoints: ["src/main.ts"],
  bundle: true,
  external: ["obsidian", "@codemirror/state", "@codemirror/view"], // Obsidian provides these
  plugins: [stylesheet],
  platform: "browser", // an import of a Node or Electron module fails the build
  format: "cjs",
  // The Android web view updates itself. 16.4 is the oldest iOS that can unpack an EPUB with DecompressionStream.
  target: ["chrome110", "safari16.4"],
  // Vendored zip.js looks for its workers with this. We don't use them.
  define: { "import.meta.url": "undefined" },
  banner: { js: `/*!\nVault Ebook Reader (MIT) contains:\n\n${notices.replaceAll("*/", "* /")}\n*/` },
  logLevel: "info",
  sourcemap: production ? false : "inline",
  minify: production,
  outfile: "main.js",
});

if (production) {
  await context.rebuild();
  await context.dispose();
} else {
  await context.watch();
}
