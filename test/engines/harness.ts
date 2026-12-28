// Runs a view in a plain page, in Chromium and in WebKit, the iPhone's engine family. This is Playwright's
// WebKit on a computer, not Safari on a phone: it shows how the engine lays out and handles pages, not touch.
import { build } from "esbuild";
import { mkdirSync, readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { extname, join, normalize } from "node:path";
import { chromium, webkit, type Browser, type BrowserContextOptions, type Page } from "playwright";
import { afterAll, onTestFailed, onTestFinished } from "vitest";
import type { Capture, Highlight, Placement } from "../../src/contract.ts";
import { styles } from "../../styles.ts";
import { FIXTURES } from "../fixtures/books.ts";
import { largePdf } from "../fixtures/generate.ts";
import type { Found, Rect } from "../support/page.ts";
import { PAGE_SCRIPT } from "../support/script.ts";

export const ENGINES = ["chromium", "webkit"] as const;
export type Engine = (typeof ENGINES)[number];

const root = join(import.meta.dirname, "../..");
const RESULTS = join(root, "test-results/engines");
const TYPES: Record<string, string> = { ".css": "text/css", ".js": "text/javascript", ".mjs": "text/javascript", ".wasm": "application/wasm" };

// As in Obsidian: nothing can be selected unless the view allows it, and the page doesn't scroll.
const HTML = `<!doctype html><meta charset="utf-8"><title>Harness</title>
<link rel="stylesheet" href="styles.css">
<style>html, body { margin: 0; height: 100%; overflow: hidden; user-select: none; -webkit-user-select: none; font: 16px sans-serif }
#book { position: absolute; inset: 0 0 64px; overflow: hidden; user-select: text; -webkit-user-select: text }
#bar { position: absolute; inset: auto 0 0; height: 64px; background: #eee }</style>
<body class="ver-reader"><div id="book" class="ver-book"></div><div id="bar"></div><script type="module" src="harness.js"></script>`;

let started: Promise<{ server: Server; origin: string }> | undefined;
const browsers = new Map<Engine, Promise<Browser>>();

async function serve() {
  const { outputFiles } = await build({
    entryPoints: [join(import.meta.dirname, "page.ts")], bundle: true, write: false, format: "esm", target: "safari16.4",
    define: { "import.meta.url": "undefined" },
    plugins: [{
      name: "pdfjs", // loaded as it is, like Obsidian's
      setup(build) { build.onResolve({ filter: /^pdfjs-dist$/ }, () => ({ path: "/lib/pdfjs/build/pdf.mjs", external: true })); },
    }],
  });
  const css = styles();
  const read = (path: string): string | Uint8Array => {
    if (path === "/") return HTML;
    if (path === "/styles.css") return css;
    if (path === "/harness.js") return outputFiles[0]!.contents;
    // The folders of PDF.js are where Obsidian has them, so that the same addresses work in both.
    if (path.startsWith("/lib/pdfjs/")) return readFileSync(join(root, "node_modules/pdfjs-dist", normalize(path.slice(11))));
    if (path === "/books/large.pdf") return readFileSync(largePdf());
    if (path.startsWith("/books/")) return readFileSync(join(FIXTURES, normalize(path.slice(7))));
    throw new Error("unknown path");
  };
  const server = createServer((request, response) => {
    const path = decodeURIComponent(new URL(request.url!, "http://x").pathname);
    try {
      const body = read(path);
      response.setHeader("Content-Type", path === "/" ? "text/html" : TYPES[extname(path)] ?? "application/octet-stream");
      response.end(body);
    } catch {
      response.writeHead(404).end();
    }
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  return { server, origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

afterAll(async () => {
  for (const browser of browsers.values()) await (await browser).close();
  browsers.clear();
  const running = await started;
  started = undefined;
  running?.server.closeAllConnections();
  running?.server.close();
});

/** The harness page without a view. It is closed after the test, with a screenshot in test-results/ if it failed. */
export async function openPage(engine: Engine, options: BrowserContextOptions = {}): Promise<Harness> {
  const { origin } = await (started ??= serve());
  if (!browsers.has(engine)) browsers.set(engine, { chromium, webkit }[engine].launch());
  const context = await (await browsers.get(engine)!).newContext({ viewport: { width: 800, height: 900 }, ...options });
  const page = await context.newPage();
  const harness = new Harness(page, origin);
  let failed = "";
  onTestFailed(({ task }) => { failed = task.name; });
  onTestFinished(async () => {
    mkdirSync(RESULTS, { recursive: true });
    if (failed) await page.screenshot({ path: join(RESULTS, `${failed} ${engine}`.replace(/[^\w.-]+/g, "-") + ".png") }).catch(() => {});
    await context.close();
  });
  await page.goto(origin);
  await page.waitForFunction(() => !!window.harness);
  await page.evaluate(PAGE_SCRIPT);
  return harness;
}

/** A book of test/fixtures in its view, opened. */
export async function openBook(engine: Engine, file: string, options?: BrowserContextOptions): Promise<Harness> {
  const harness = await openPage(engine, options);
  const kind = file.endsWith(".pdf") ? "pdf" : "epub";
  harness.info = await harness.page.evaluate(async ([kind, file]) =>
    window.harness.create(kind).open(await window.harness.read(file)), [kind, file] as const);
  return harness;
}

export class Harness {
  /** Playwright's page. In evaluate(), use `window.harness` (page.ts) and `window.testing` (../support/page.ts). */
  readonly page: Page;
  /** What opening the book returned. */
  info: { title: string; author?: string } = { title: "" };
  /** Uncaught errors and console.error calls. */
  readonly errors: string[] = [];
  /** Addresses outside the harness that the page tried to load. They are blocked. */
  readonly requests: string[] = [];

  constructor(page: Page, origin: string) {
    this.page = page;
    page.on("pageerror", error => this.errors.push(String(error)));
    page.on("console", message => { if (message.type() === "error") this.errors.push(message.text()); });
    void page.route(url => /^(https?|wss?):$/.test(url.protocol) && url.origin !== origin, route => {
      this.requests.push(route.request().url());
      return route.abort();
    });
  }

  /** Scrolls a text to the middle and says where its first and last character are. */
  async locate(quote: string, nth = 0): Promise<Found> {
    let last = "";
    for (const end = Date.now() + 15000; Date.now() < end; await this.page.waitForTimeout(100)) {
      if (!last) await this.page.evaluate(([quote, nth]) => window.testing.reveal(quote, nth), [quote, nth] as const);
      const found = await this.page.evaluate(([quote, nth]) => window.testing.locate(quote, nth), [quote, nth] as const);
      if (found && JSON.stringify(found) === last) return found; // no longer moving
      last = found ? JSON.stringify(found) : "";
    }
    throw new Error(`"${quote}" isn't in the page, or doesn't stay in place`);
  }

  /** Selects a text with the mouse. Returns what is selected then, which a test should compare. */
  async select(quote: string, nth = 0): Promise<string> {
    const { start, end } = await this.locate(quote, nth);
    await this.drag(start, end);
    return this.selectedText();
  }

  async drag(from: { x: number; y: number }, to: { x: number; y: number }) {
    const { mouse } = this.page;
    await mouse.move(from.x, from.y);
    await mouse.down();
    await mouse.move(to.x, to.y, { steps: 8 });
    await mouse.up();
  }

  selectedText(): Promise<string> {
    return this.page.evaluate(() => window.testing.selectedText());
  }

  capture(): Promise<Capture | null> {
    return this.page.evaluate(() => window.harness.view!.capture());
  }

  /** Selects a text with the mouse and highlights it. */
  async highlight(quote: string, nth = 0): Promise<{ highlight: Highlight; placements: Placement[] }> {
    await this.select(quote, nth);
    return this.page.evaluate(() => window.harness.highlight());
  }

  /** Replaces all highlights. */
  show(highlights: Highlight[]): Promise<Placement[]> {
    return this.page.evaluate(highlights => window.harness.show(highlights), highlights);
  }

  /** The drawn rectangles of each highlight that is loaded, by its id. */
  highlights(): Promise<Record<string, Rect[]>> {
    return this.page.evaluate(() => window.testing.highlights());
  }

  /** The rectangles of the text itself, for comparing with highlights. */
  textRects(quote: string, nth = 0): Promise<Rect[]> {
    return this.page.evaluate(([quote, nth]) => window.testing.textRects(quote, nth), [quote, nth] as const);
  }
}
