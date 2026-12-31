// A real Obsidian with a vault of its own, driven over the Chrome DevTools Protocol.
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { expect, onTestFinished } from "vitest";
import { FIXTURES } from "../fixtures/books.ts";
import type { Found, Place, SheetSeen } from "../support/page.ts";
import { PAGE_SCRIPT } from "../support/script.ts";
import { download, launcher } from "./download.ts";
import { OBSIDIAN_VERSION } from "./version.ts";

export const PLUGIN = "vault-ebook-reader";
const root = join(import.meta.dirname, "../..");
export const RESULTS = join(root, "test-results/obsidian");

/**
 * Code for the app: has Obsidian write its own settings now, and waits until nothing is being written. It does so
 * up to a second after a start or a change, and empties a file before it fills it. A reload, a quit or a kill at
 * that moment leaves it empty, which Obsidian then reports as an error.
 */
const SETTLE = `
  await Promise.all([app.vault, app.internalPlugins, app.plugins].map(part => part.requestSaveConfig.run()));
  await app.vault.configQueue.queue(async () => {});
  await app.workspace.saveLayout();
  await app.vault.adapter.queue(async () => {});`;

/** Connects to Obsidian's main window. */
async function attach(port: number, onEvent: (method: string, params: any) => void) {
  let url: string | undefined;
  for (const end = Date.now() + 60000; !url; await sleep(100)) {
    if (Date.now() > end) throw new Error("Obsidian opened no window");
    const targets = await fetch(`http://127.0.0.1:${port}/json`).then(r => r.json()).catch(() => []) as
      { type: string; url: string; webSocketDebuggerUrl: string }[];
    url = targets.find(t => t.type === "page" && t.url.startsWith("app://obsidian.md"))?.webSocketDebuggerUrl;
  }
  const socket = new WebSocket(url);
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
  let id = 0;
  const waiting = new Map<number, { resolve(value: any): void; reject(error: Error): void }>();
  socket.onmessage = event => {
    const message = JSON.parse(String(event.data));
    if (message.method) return onEvent(message.method, message.params);
    const call = waiting.get(message.id);
    waiting.delete(message.id);
    if (message.error) call?.reject(new Error(message.error.message));
    else call?.resolve(message.result);
  };
  socket.onclose = () => {
    for (const call of waiting.values()) call.reject(new Error("Obsidian closed"));
    waiting.clear();
  };
  return (method: string, params: object = {}) => new Promise<any>((resolve, reject) => {
    if (socket.readyState !== WebSocket.OPEN) return reject(new Error("Obsidian closed"));
    waiting.set(++id, { resolve, reject });
    socket.send(JSON.stringify({ id, method, params }));
  });
}

export interface AppOptions {
  /** Names of files in test/fixtures, copied to Books/ in the vault. */
  books?: string[];
  /** Other files of the vault, by path. */
  files?: Record<string, string | Uint8Array>;
}

/** Starts an Obsidian for this test. It is closed after it, with a screenshot in test-results/ if it failed. */
export async function openApp(options: AppOptions = {}): Promise<App> {
  const app = new App(options);
  // Not in onTestFailed: that comes after this, when the window is gone.
  onTestFinished(async ({ task }) => {
    if (task.result?.state === "fail") await app.screenshot("failed " + task.name);
    await app.dispose();
  });
  await app.start();
  return app;
}

export class App {
  // The real path: macOS and Windows have aliases for their temporary folder.
  readonly vault = mkdtempSync(join(realpathSync.native(tmpdir()), "reader-vault-"));
  /** Uncaught errors and console.error calls of the page. */
  readonly errors: string[] = [];
  /** Addresses outside the app that the page tried to load. None of them is reachable. */
  readonly requests: string[] = [];
  private mobile = false;
  private profile?: string;
  private process?: ChildProcess;
  private exited?: Promise<unknown>;
  private send?: Awaited<ReturnType<typeof attach>>;

  constructor({ books = [], files = {} }: AppOptions = {}) {
    const plugin = join(this.vault, ".obsidian/plugins", PLUGIN);
    mkdirSync(plugin, { recursive: true });
    for (const file of ["main.js", "manifest.json", "styles.css"]) copyFileSync(join(root, file), join(plugin, file));
    this.write(".obsidian/community-plugins.json", JSON.stringify([PLUGIN]));
    if (books.length) mkdirSync(join(this.vault, "Books"));
    for (const book of books) copyFileSync(join(FIXTURES, book), join(this.vault, "Books", book));
    for (const [path, text] of Object.entries(files)) this.write(path, text);
  }

  async start() {
    const { app, binary } = await download();
    this.profile ??= await launcher.setupConfigDir({
      appVersion: OBSIDIAN_VERSION, installerVersion: OBSIDIAN_VERSION, appPath: app, vault: this.vault,
    });
    const child = spawn(binary, [
      "--user-data-dir=" + this.profile,
      "--remote-debugging-port=0",
      "--host-resolver-rules=MAP * ~NOTFOUND", // no network
      "--disable-background-timer-throttling", "--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows",
      "--disable-gpu",
      // Never ask for, or write to, the real user's keychain.
      ...process.platform === "darwin" ? ["--use-mock-keychain"] : [],
      ...process.platform === "linux" ? ["--no-sandbox", "--disable-dev-shm-usage", "--password-store=basic"] : [],
    ], {
      detached: process.platform !== "win32", // its own process group, for kill()
      env: process.platform === "linux" ? { ...process.env, HOME: this.profile } : process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    this.process = child;
    // A program that can't be started gives an error and never an exit.
    this.exited = new Promise(resolve => child.once("exit", resolve).once("error", resolve));
    mkdirSync(RESULTS, { recursive: true });
    const port = await new Promise<number>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Obsidian did not start")), 60000);
      let seen = "";
      const read = (data: Buffer) => {
        appendFileSync(join(RESULTS, "obsidian.log"), data);
        const found = (seen = (seen + data).slice(-10000)).match(/DevTools listening on ws:\/\/[^:]+:(\d+)/);
        if (found) { clearTimeout(timer); resolve(Number(found[1])); }
      };
      child.stdout!.on("data", read);
      child.stderr!.on("data", read);
      child.once("error", reject);
      child.once("exit", code => reject(new Error("Obsidian exited with " + code)));
    });
    this.send = await attach(port, (method, params) => this.onEvent(method, params));
    await this.send("Runtime.enable");
    await this.send("Network.enable");
    await this.send("Page.enable");
    await this.ready();
  }

  private onEvent(method: string, params: any) {
    if (method === "Runtime.exceptionThrown") {
      const { exception, text } = params.exceptionDetails;
      this.errors.push(exception?.description ?? text);
    } else if (method === "Runtime.consoleAPICalled" && params.type === "error") {
      this.errors.push(params.args.map((arg: any) => arg.value ?? arg.description).join(" "));
    } else if (method === "Network.requestWillBeSent") {
      const { url } = params.request;
      if (/^(https?|wss?):/.test(url)) this.requests.push(url);
    }
  }

  private async ready() {
    await this.until("the plugin to load",
      `return window.app?.workspace?.layoutReady && !!app.plugins.plugins["${PLUGIN}"]`, 60000);
    await this.run(SETTLE); // so that no test begins with it, least of all one that kills Obsidian
    await this.evaluate(PAGE_SCRIPT);
  }

  /** Any call of the DevTools Protocol. */
  cdp(method: string, params: object = {}): Promise<any> {
    return this.send!(method, params);
  }

  /** Stops every process at once, as a crash or power cut would. */
  async kill() {
    const child = this.process;
    if (!child) return;
    this.process = undefined;
    try {
      if (process.platform === "win32") execFileSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" });
      else process.kill(-child.pid!, "SIGKILL");
    } catch { /* already gone */ }
    await this.exited;
  }

  /** Quits as the owner would, and starts again with the same vault and window layout. */
  async restart() {
    await this.run(`${SETTLE} setTimeout(() => require("electron").remote.app.quit(), 0)`);
    const quit = await Promise.race([this.exited!.then(() => true), sleep(20000, false)]);
    if (!quit) throw new Error("Obsidian did not quit");
    this.process = undefined;
    await this.start();
  }

  async dispose() {
    await this.kill();
    // Windows can hold on to files for a moment after a process ends.
    for (const dir of [this.vault, this.profile]) {
      if (dir) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
  }

  private async evaluate(expression: string): Promise<any> {
    const { result, exceptionDetails } = await this.send!("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
    return result.value;
  }

  /** The body of an async function, run in the app. `app` is Obsidian's, and `testing` is test/support/page.ts. */
  run<T = unknown>(code: string): Promise<T> {
    return this.evaluate(`(async () => { ${code}\n })()`);
  }

  /** Runs code until it returns something truthy. Returns that. */
  async until<T = unknown>(what: string, code: string, ms = 20000): Promise<T> {
    let problem = "";
    for (const end = Date.now() + ms;; await sleep(50)) {
      // The page can still be loading, with nothing in it yet.
      const value = await this.run<T>(code).catch(error => { problem = String(error); });
      if (value) return value;
      if (Date.now() > end) {
        const notices = await this.notices().catch(() => []);
        throw new Error(`Waited too long for ${what}. Notices: ${notices.join(" | ") || "none"}. ${problem}`);
      }
    }
  }

  /** The texts of the notices on screen. They disappear by themselves. */
  notices(): Promise<string[]> {
    return this.run(`return [...document.querySelectorAll(".notice")].map(e => e.innerText)`);
  }

  // The vault

  write(path: string, text: string | Uint8Array) {
    const file = join(this.vault, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
  }

  read(path: string): string | null {
    const file = join(this.vault, path);
    return existsSync(file) ? readFileSync(file, "utf8") : null;
  }

  /** Every visible file. */
  files(): string[] {
    return readdirSync(this.vault, { recursive: true, withFileTypes: true })
      .filter(e => e.isFile())
      .map(e => join(e.parentPath, e.name).slice(this.vault.length + 1).split(sep).join("/"))
      .filter(path => !path.split("/").some(part => part.startsWith(".")))
      .sort();
  }

  // The plugin

  /** Runs one of our commands by its id, without the plugin's name. False if it isn't available now. */
  command(id: string): Promise<boolean> {
    return this.run(`
      const command = app.commands.findCommand("${PLUGIN}:${id}");
      return !!command && command.checkCallback?.(true) !== false && app.commands.executeCommand(command)`);
  }

  /** Opens a file as Obsidian does by itself, and a PDF then with "Open in reader". Waits for this text. */
  async openBook(path: string, text: string) {
    await this.until("Obsidian to know " + path, `return !!app.vault.getFileByPath(${JSON.stringify(path)})`);
    await this.run(`await app.workspace.getLeaf().openFile(app.vault.getFileByPath(${JSON.stringify(path)}))`);
    if (path.endsWith(".pdf")) await expect.poll(() => this.command("open-in-reader")).toBe(true);
    await this.until("the book's text", `return testing.has(${JSON.stringify(text)})`);
  }

  /** Follows an obsidian:// link the way Obsidian hands one over that comes from the system. */
  async followLink(url: string) {
    const { host: action, searchParams } = new URL(url);
    await this.run(`window.OBS_ACT(${JSON.stringify({ action, ...Object.fromEntries(searchParams) })})`);
  }

  /** What the bar at the bottom says. */
  message(): Promise<string> {
    return this.run(`return document.querySelector(".ver-message")?.textContent ?? ""`);
  }

  /** Selects a text in the open book with the mouse, then clicks Highlight. Returns the new highlight's id. */
  async highlight(quote: string, nth = 0): Promise<string> {
    await this.select(quote, nth);
    const before = Object.keys(await this.highlights()); // now, as scrolling there can have loaded others
    await this.click(await this.button());
    return this.until("the highlight to appear",
      `return Object.keys(testing.highlights()).find(id => !${JSON.stringify(before)}.includes(id))`);
  }

  /** Waits for the Highlight button and returns its middle, having checked that nothing covers it. */
  button(): Promise<Place> {
    return this.until("the Highlight button", `
      const button = document.querySelector(".ver-highlight:not(.is-hidden):not(:disabled)");
      if (!button) return null;
      const { left, top, width, height } = button.getBoundingClientRect(), x = left + width / 2, y = top + height / 2;
      return document.elementFromPoint(x, y) === button && { x, y };`);
  }

  /** The drawn rectangles of each highlight that is loaded, by its id. */
  highlights(): Promise<ReturnType<typeof import("../support/page.ts").highlights>> {
    return this.run(`return testing.highlights()`);
  }

  // Mouse and touch, as real input that goes through the browser

  /** Scrolls to a text, wherever it is in the open book, and says where its first and last character are. */
  locate(quote: string, nth = 0): Promise<Found> {
    return this.run(`return testing.locate(${JSON.stringify(quote)}, ${nth})`);
  }

  async mouse(type: "mousePressed" | "mouseMoved" | "mouseReleased", { x, y }: Place, down = type !== "mouseMoved") {
    await this.cdp("Input.dispatchMouseEvent", { type, x, y, button: down ? "left" : "none", buttons: down && type !== "mouseReleased" ? 1 : 0, clickCount: 1 });
  }

  async click(place: Place) {
    await this.mouse("mouseMoved", place);
    await this.mouse("mousePressed", place);
    await this.mouse("mouseReleased", place);
  }

  async drag(from: Place, to: Place, steps = 8) {
    await this.mouse("mouseMoved", from);
    await this.mouse("mousePressed", from);
    for (let i = 1; i <= steps; i++) {
      await this.mouse("mouseMoved", { x: from.x + (to.x - from.x) * i / steps, y: from.y + (to.y - from.y) * i / steps }, true);
    }
    await this.mouse("mouseReleased", to);
  }

  /** Selects a text with the mouse. Returns what is selected then, which a test should compare. */
  async select(quote: string, nth = 0): Promise<string> {
    const { start, end } = await this.locate(quote, nth);
    await this.drag(start, end);
    return this.selectedText();
  }

  selectedText(): Promise<string> {
    return this.run(`return testing.selectedText()`);
  }

  /** Types at the cursor of whatever has the focus. */
  async type(text: string) {
    await this.cdp("Input.insertText", { text });
  }

  private touch(type: "touchStart" | "touchMove" | "touchEnd", places: Place[]) {
    return this.cdp("Input.dispatchTouchEvent", { type, touchPoints: places.map((place, id) => ({ ...place, id })) });
  }

  /**
   * Touches a place for this long. Only after emulateMobile(). A long press doesn't select a word here, as it
   * does on a device: use `testing.selectByScript` to test what follows a selection.
   */
  async tap(place: Place, ms = 50) {
    await this.touch("touchStart", [place]);
    await sleep(ms);
    await this.touch("touchEnd", []);
  }

  /** Long enough for a menu. It selects nothing, see `tap`. */
  longPress(place: Place): Promise<void> {
    return this.tap(place, 700);
  }

  /** Ends at full speed, so that a tap right after it only stops the fling, unless the finger rests for some ms first. */
  swipe(from: Place, to: Place, steps = 10, rest = 0): Promise<void> {
    return this.moveFingers([from], [to], steps, rest);
  }

  /** Two fingers side by side around a place, from one distance to another. */
  pinch({ x, y }: Place, from: number, to: number, steps = 10): Promise<void> {
    const fingers = (distance: number) => [{ x: x - distance / 2, y }, { x: x + distance / 2, y }];
    return this.moveFingers(fingers(from), fingers(to), steps);
  }

  private async moveFingers(from: Place[], to: Place[], steps: number, rest = 0) {
    await this.touch("touchStart", from);
    for (let i = 1; i <= steps; i++) {
      await sleep(16);
      await this.touch("touchMove", from.map(({ x, y }, k) => ({ x: x + (to[k]!.x - x) * i / steps, y: y + (to[k]!.y - y) * i / steps })));
    }
    if (rest) {
      await sleep(rest);
      await this.touch("touchMove", to);
    }
    await this.touch("touchEnd", []);
  }

  /** Taps or clicks a button, choice, slider or menu item by its label or text, once it is there and nothing covers it. */
  async press(label: string) {
    const place = await this.until<Place>(`"${label}"`, `return testing.control(${JSON.stringify(label)})`);
    await (this.mobile ? this.tap(place) : this.click(place));
  }

  /** The sheet on top, once it is there and stands still. */
  sheet(): Promise<SheetSeen> {
    return this.until("a sheet", `return testing.sheet()`);
  }

  /** Waits until no sheet is left. */
  async noSheet() {
    await this.until("the sheet to go", `return !document.querySelector(".ver-sheet")`);
  }

  /**
   * Switches to Obsidian's own mobile interface, with touch and a phone's or tablet's screen. This is still
   * Chromium on a computer: it shows layout, gestures and APIs that mobile lacks, but neither the system's
   * selection handles and menu nor WebKit.
   */
  async emulateMobile(device: "phone" | "tablet" = "phone") {
    const [width, height] = device === "phone" ? [390, 844] : [800, 1280];
    await this.cdp("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 2, mobile: true });
    await this.cdp("Emulation.setTouchEmulationEnabled", { enabled: true });
    this.mobile = true;
    await this.run(`${SETTLE} window.beforeReload = true; setTimeout(() => app.emulateMobile(true), 0)`);
    await this.until("the page to reload", `return !window.beforeReload`);
    await this.ready();
  }

  async screenshot(name: string) {
    if (!this.process || !this.send) return; // stopped, or failed before its window could be reached
    // A window that can't be drawn must not hide the real failure.
    const shot = await Promise.race([this.send("Page.captureScreenshot"), sleep(5000)]).catch(() => undefined);
    if (shot) writeFileSync(join(RESULTS, name.replace(/[^\w.-]+/g, "-") + ".png"), Buffer.from(shot.data, "base64"));
  }
}
