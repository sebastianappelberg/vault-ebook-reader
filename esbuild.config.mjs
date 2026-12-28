// Builds main.js and styles.css. With "production" once and small, otherwise again after every change.
import esbuild from "esbuild";
import { globSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const production = process.argv[2] === "production";

/** main.js contains these, and their licences ask for the notice to go along. */
const notices = [
  ["foliate-js", "vendor/foliate-js/LICENSE"],
  ["zip.js", "vendor/foliate-js/LICENSE-zip.js"],
  ["@noble/hashes", "node_modules/@noble/hashes/LICENSE"],
].map(([name, file]) => `${name}\n\n${readFileSync(file, "utf8").trim()}`).join("\n\n---\n\n");

/** styles.css is every CSS file in src, so that each part of the plugin has its own. */
const styles = {
  name: "styles",
  setup(build) {
    const list = () => globSync("src/**/*.css").map(file => file.replaceAll("\\", "/")).sort();
    // Only so that a change of a CSS file also starts a build.
    build.onLoad({ filter: /[\\/]src[\\/]main\.ts$/ }, ({ path }) => (
      { contents: readFileSync(path, "utf8"), loader: "ts", watchFiles: list().map(file => resolve(file)) }));
    build.onEnd(() => {
      const files = list();
      writeFileSync("styles.css", files.map(file => `/* ${file} */\n${readFileSync(file, "utf8").trim()}\n`).join("\n"));
    });
  },
};

const context = await esbuild.context({
  entryPoints: ["src/main.ts"],
  bundle: true,
  external: ["obsidian"],
  plugins: [styles],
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
