// Runs a view in a plain page, in Chromium and in WebKit, the iPhone's engine family. This is Playwright's
// WebKit on a computer, not Safari on a phone: it shows how the engine lays out and handles pages, not touch.
import { build } from "esbuild";
import { mkdirSync, readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { extname, join, normalize } from "node:path";
import { chromium, webkit, type Browser, type BrowserContextOptions, type CDPSession, type Page } from "playwright";
import { afterAll, onTestFinished } from "vitest";
import type { Capture, Highlight, OpenedBook, Placement } from "../../src/contract.ts";
import { styles } from "../../styles.ts";
import { FIXTURES } from "../fixtures/books.ts";
import { largePdf } from "../fixtures/generate.ts";
import type { Found, Place, Rect, SheetSeen } from "../support/page.ts";
import { PAGE_SCRIPT } from "../support/script.ts";

const allEngines = ["chromium", "webkit"] as const;
export type Engine = (typeof allEngines)[number];

const selected = process.env.ENGINES;
if (selected !== undefined && selected !== "chromium" && selected !== "webkit") {
  throw new Error("ENGINES must be chromium or webkit, or unset to run both");
}
export const ENGINES: readonly Engine[] = selected === undefined ? allEngines : [selected];

const root = join(import.meta.dirname, "../..");
const RESULTS = join(root, "test-results/engines");
const TYPES: Record<string, string> = { ".css": "text/css", ".js": "text/javascript", ".mjs": "text/javascript", ".wasm": "application/wasm" };

// As in Obsidian: nothing can be selected unless the view allows it, and the page doesn't scroll.
const HTML = `<!doctype html><meta charset="utf-8"><title>Harness</title>
<link rel="stylesheet" href="obsidian.css"><link rel="stylesheet" href="styles.css">
<style>html, body { margin: 0; height: 100%; overflow: hidden; user-select: none; -webkit-user-select: none; font: 16px sans-serif }
#book { position: absolute; inset: 0 0 64px; overflow: hidden; user-select: text; -webkit-user-select: text }
#bar { position: absolute; inset: auto 0 0; height: 64px; background: #eee }</style>
<body class="ver-reader"><div id="book" class="ver-book"></div><div id="bar"></div><script type="module" src="harness.js"></script>`;

let started: Promise<{ server: Server; origin: string }> | undefined;
const browsers = new Map<Engine, Promise<Browser>>();

/** A file of test/engines and all it imports, for the harness page. */
async function bundle(file: string): Promise<Uint8Array> {
  const { outputFiles } = await build({
    entryPoints: [join(import.meta.dirname, file)], bundle: true, write: false, format: "esm", target: "safari16.4",
    define: { "import.meta.url": "undefined" },
    plugins: [{
      name: "pdfjs", // loaded as it is, like Obsidian's
      setup(build) { build.onResolve({ filter: /^pdfjs-dist$/ }, () => ({ path: "/lib/pdfjs/build/pdf.mjs", external: true })); },
    }],
  });
  return outputFiles[0]!.contents;
}

async function serve() {
  const script = await bundle("page.ts");
  const css = styles();
  const read = (path: string): string | Uint8Array => {
    if (path === "/") return HTML;
    if (path === "/styles.css") return css;
    if (path === "/obsidian.css") return readFileSync(join(root, "test/support/obsidian.css"));
    if (path === "/harness.js") return script;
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
  const harness = new Harness(page, origin, engine);
  // Not in onTestFailed: that comes after this, when the page is gone.
  onTestFinished(async ({ task }) => {
    mkdirSync(RESULTS, { recursive: true });
    if (task.result?.state === "fail") await page.screenshot({ path: join(RESULTS, `${task.name} ${engine}`.replace(/[^\w.-]+/g, "-") + ".png") }).catch(() => {});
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
    window.harness.create(kind).open(await window.harness.read(file), window.harness.appearance), [kind, file] as const);
  return harness;
}

export class Harness {
  /** Playwright's page. In evaluate(), use `window.harness` (page.ts) and `window.testing` (../support/page.ts). */
  readonly page: Page;
  /** What opening the book returned. */
  info: OpenedBook = { title: "", author: "", language: "", toc: [] };
  /** Uncaught errors and console.error calls. */
  readonly errors: string[] = [];
  /** Addresses outside the harness that the page tried to load. They are blocked. */
  readonly requests: string[] = [];

  private readonly engine: Engine;
  private session: CDPSession | undefined;

  constructor(page: Page, origin: string, engine: Engine) {
    this.page = page;
    this.engine = engine;
    page.on("pageerror", error => this.errors.push(String(error)));
    page.on("console", message => { if (message.type() === "error") this.errors.push(message.text()); });
    void page.route(url => /^(https?|wss?):$/.test(url.protocol) && url.origin !== origin, route => {
      this.requests.push(route.request().url());
      return route.abort();
    });
  }

  /**
   * Runs a file of test/engines in the page, with all it imports, such as "library.page.ts". So each part has a page
   * script of its own, and none has to change page.ts. It can't import `obsidian`.
   */
  async load(file: string) {
    await this.page.addScriptTag({ type: "module", content: Buffer.from(await bundle(file)).toString() });
  }

  /** Scrolls to a text, wherever it is in the book, and says where its first and last character are. */
  locate(quote: string, nth = 0): Promise<Found> {
    return this.page.evaluate(([quote, nth]) => window.testing.locate(quote, nth), [quote, nth] as const);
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

  /** Clicks a button, choice or slider by its label, once it is there and nothing covers it. */
  async press(label: string) {
    const place = await this.page.waitForFunction(label => window.testing.control(label), label).then(found => found.jsonValue());
    await this.page.mouse.click(place!.x, place!.y);
  }

  /** The sheet on top, once it is there and stands still. */
  async sheet(): Promise<SheetSeen> {
    return (await this.page.waitForFunction(() => window.testing.sheet()).then(found => found.jsonValue()))!;
  }

  /** Waits until no sheet is left. */
  async noSheet() {
    await this.page.waitForFunction(() => !document.querySelector(".ver-sheet"));
  }

  // Touch. Only for a page opened with `{ hasTouch: true }`. A tap is real in both engines. The others are real in
  // Chromium, and in WebKit made-up events that only our listeners hear. None of them selects text. Two things
  // differ from devices: in a frame, as an EPUB has, a tap gives no click in WebKit, so use `page.mouse.click` for
  // what a click does; and in Chromium, a click follows a long press.

  tap({ x, y }: Place): Promise<void> {
    return this.page.touchscreen.tap(x, y);
  }

  async longPress(place: Place, ms = 700) {
    await this.touch("touchStart", [place]);
    await this.page.waitForTimeout(ms);
    await this.touch("touchEnd", []);
  }

  swipe(from: Place, to: Place, steps = 10): Promise<void> {
    return this.moveFingers([from], [to], steps);
  }

  /** Two fingers side by side around a place, from one distance to another. */
  pinch({ x, y }: Place, from: number, to: number, steps = 10): Promise<void> {
    const fingers = (distance: number) => [{ x: x - distance / 2, y }, { x: x + distance / 2, y }];
    return this.moveFingers(fingers(from), fingers(to), steps);
  }

  private async moveFingers(from: Place[], to: Place[], steps: number) {
    await this.touch("touchStart", from);
    for (let i = 1; i <= steps; i++) {
      await this.page.waitForTimeout(16);
      await this.touch("touchMove", from.map(({ x, y }, k) => ({ x: x + (to[k]!.x - x) * i / steps, y: y + (to[k]!.y - y) * i / steps })));
    }
    await this.touch("touchEnd", []);
  }

  private async touch(type: "touchStart" | "touchMove" | "touchEnd", places: Place[]) {
    if (this.engine === "chromium") {
      this.session ??= await this.page.context().newCDPSession(this.page);
      await this.session.send("Input.dispatchTouchEvent", { type, touchPoints: places.map((place, id) => ({ ...place, id })) });
    } else {
      await this.page.evaluate(([type, places]) => window.testing.touch(type, places),
        [type.toLowerCase() as "touchstart" | "touchmove" | "touchend", places] as const);
    }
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
