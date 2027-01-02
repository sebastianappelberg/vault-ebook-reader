// A real Obsidian with a vault of its own, driven over the Chrome DevTools Protocol.
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterAll, expect, onTestFinished } from "vitest";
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

export type Device = "desktop" | "phone" | "tablet";

export interface ReuseOptions {
  /** Obsidian layout and viewport to run in. Defaults to `"desktop"`. */
  device?: Device;
}

export interface AppOptions {
  /** Names of files in test/fixtures, copied to Books/ in the vault. */
  books?: string[];
  /** Other files of the vault, by path. */
  files?: Record<string, string | Uint8Array>;
}

let warm: App | null = null;

/** Disposes any warm Obsidian instance kept across tests. Safe to call repeatedly. */
export async function disposeWarmApp(): Promise<void> {
  const current = warm;
  warm = null;
  if (current) await current.dispose();
}

try {
  afterAll(disposeWarmApp);
} catch {
  // Imported outside a Vitest test suite (e.g. globalSetup in prepare.ts).
}

/** Starts an Obsidian for this test. It is closed after it, with a screenshot in test-results/ if it failed. */
export async function openApp(options: AppOptions = {}): Promise<App> {
  await disposeWarmApp();
  const app = new App(options);
  // Not in onTestFailed: that comes after this, when the window is gone.
  onTestFinished(async ({ task }) => {
    if (task.result?.state === "fail") await app.screenshot("failed " + task.name);
    await app.dispose();
  });
  await app.start();
  return app;
}

/**
 * Reuses a single warm Obsidian process across tests on the same `device` (`"desktop"`, `"phone"`, or `"tablet"`),
 * resetting UI, plugin state, storage, IndexedDB, theme, and vault files between tests via {@link App.reset}.
 *
 * Usage:
 * ```ts
 * const app = await reuseApp({ books: [EPUB.file] }, { device: "phone" });
 * ```
 *
 * Memory & isolation guarantees:
 * - At most one warm Obsidian process is kept alive at a time in a worker; switching `device` disposes the old
 *   process before launching the new one.
 * - On test failure, a screenshot is saved in `test-results/` and the warm instance is disposed.
 * - Calling `restart()` or `kill()` marks the instance non-reusable so it is disposed after that test.
 * - Any remaining warm instance is automatically disposed in `afterAll`.
 */
export async function reuseApp(options: AppOptions = {}, { device = "desktop" }: ReuseOptions = {}): Promise<App> {
  let app: App | undefined;
  // Not in onTestFailed: that comes after this, when the window is gone.
  onTestFinished(async ({ task }) => {
    if (!app) return;
    if (task.result?.state === "fail") {
      await app.screenshot("failed " + task.name);
      if (warm === app) await disposeWarmApp();
      else await app.dispose();
      return;
    }
    if (!app.isReusable()) {
      if (warm === app) await disposeWarmApp();
      else await app.dispose();
    }
  });

  if (warm && warm.isReusable() && warm.device === device) {
    app = warm;
    try {
      await app.reset(options);
    } catch (error) {
      await disposeWarmApp();
      app = undefined;
      throw error;
    }
    return app;
  }

  // Keep at most one Obsidian process alive at a time (strict 2 GiB RAM limit).
  await disposeWarmApp();
  const hasCustomAppJson = !!options.files && Object.prototype.hasOwnProperty.call(options.files, ".obsidian/app.json");
  let bootOptions = options;
  if (hasCustomAppJson) {
    const { [".obsidian/app.json"]: _custom, ...restFiles } = options.files!;
    bootOptions = { ...options, files: restFiles };
  }
  const next = new App(bootOptions);
  app = next;
  warm = next;
  try {
    await next.start();
    if (device !== "desktop") await next.emulateMobile(device);
    if (hasCustomAppJson) await next.applyAppJson(options.files![".obsidian/app.json"]);
  } catch (error) {
    await disposeWarmApp();
    app = undefined;
    throw error;
  }
  return next;
}

export class App {
  // The real path: macOS and Windows have aliases for their temporary folder.
  readonly vault = mkdtempSync(join(realpathSync.native(tmpdir()), "reader-vault-"));
  /** Uncaught errors and console.error calls of the page. */
  readonly errors: string[] = [];
  /** Addresses outside the app that the page tried to load. None of them is reachable. */
  readonly requests: string[] = [];
  private mobile = false;
  private _device: Device = "desktop";
  private tainted = false;
  private defaultAppJson: string | null | undefined = undefined;
  private defaultVaultConfigJson: string | undefined = undefined;
  private profile?: string;
  private process?: ChildProcess;
  private exited?: Promise<unknown>;
  private send?: Awaited<ReturnType<typeof attach>>;

  /** The device profile this instance is currently running with. */
  get device(): Device {
    return this._device;
  }

  /** Whether this instance is healthy and un-tainted for reuse by the next test. */
  isReusable(): boolean {
    return !this.tainted && !!this.process && !!this.send;
  }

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
    await this.run(`window.__verOrigOpen ??= window.open;`);
    if (this.defaultAppJson === undefined) {
      this.defaultAppJson = this.read(".obsidian/app.json");
      this.defaultVaultConfigJson = await this.run<string>(`return JSON.stringify(app.vault.config ?? {})`);
    }
  }

  /** Any call of the DevTools Protocol. */
  cdp(method: string, params: object = {}): Promise<any> {
    return this.send!(method, params);
  }

  /** Stops every process at once, as a crash or power cut would. */
  async kill() {
    this.tainted = true;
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
    this.tainted = true;
    await this.run(`${SETTLE} setTimeout(() => require("electron").remote.app.quit(), 0)`);
    const quit = await Promise.race([this.exited!.then(() => true), sleep(20000, false)]);
    if (!quit) throw new Error("Obsidian did not quit");
    this.process = undefined;
    await this.start();
  }

  /**
   * Applies a custom `.obsidian/app.json` overlay on top of the clean startup snapshot, or restores the clean
   * startup snapshot when `custom` is `undefined`. Updates `app.vault.config` in place so cached references match.
   */
  async applyAppJson(custom?: string | Uint8Array): Promise<void> {
    const hasCustom = custom !== undefined;
    const rawDesired = hasCustom ? custom : this.defaultAppJson;
    const desired = rawDesired instanceof Uint8Array
      ? Buffer.from(rawDesired).toString("utf8")
      : (rawDesired ?? null);
    const current = this.read(".obsidian/app.json");
    if (current !== desired) {
      if (desired === null) rmSync(join(this.vault, ".obsidian/app.json"), { force: true });
      else this.write(".obsidian/app.json", desired);
    }
    const baseConfig = this.defaultVaultConfigJson ? JSON.parse(this.defaultVaultConfigJson) as Record<string, unknown> : {};
    let nextConfig = baseConfig;
    if (hasCustom && desired) {
      try {
        nextConfig = { ...baseConfig, ...(JSON.parse(desired) as Record<string, unknown>) };
      } catch { /* keep base config if test intentionally writes invalid JSON */ }
    }
    await this.run(`
      const next = ${JSON.stringify(nextConfig)};
      if (app.vault.config && typeof app.vault.config === "object") {
        for (const key of Object.keys(app.vault.config)) delete app.vault.config[key];
        Object.assign(app.vault.config, next);
      } else {
        app.vault.config = next;
      }
    `);
  }

  /**
   * Resets UI, plugin state, localStorage, IndexedDB, theme, and vault files in place so the next test on the
   * same `device` starts from a clean slate without restarting Electron.
   */
  async reset({ books = [], files = {} }: AppOptions = {}): Promise<void> {
    this.errors.length = 0;
    this.requests.length = 0;

    if (this._device === "desktop") {
      await this.cdp("Emulation.clearDeviceMetricsOverride");
    } else {
      const [width, height] = this._device === "phone" ? [390, 844] : [800, 1280];
      await this.cdp("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 2, mobile: true });
      await this.cdp("Emulation.setTouchEmulationEnabled", { enabled: true });
    }
    await this.mouse("mouseMoved", { x: 0, y: 0 }, false);

    await this.run(`
      // Pause background indexing and flush/close open readers before deleting vault files.
      const plugin = app.plugins.plugins["${PLUGIN}"];
      plugin?.services?.library?.pause?.();
      for (const leaf of app.workspace.getLeavesOfType("vault-ebook-reader")) {
        try { await leaf.view?.reader?.flushPlace?.(); } catch {}
        try { await leaf.setViewState({ type: "empty" }); } catch {}
      }
      // Drain any already-in-flight places.save() from a tab closed right before reset() began.
      await app.vault.adapter.queue(async () => {});
      await new Promise(resolve => setTimeout(resolve, 100));
      await app.vault.adapter.queue(async () => {});

      if (window.__verOrigOpen) window.open = window.__verOrigOpen;
      window.getSelection?.()?.removeAllRanges();
      for (const el of document.querySelectorAll(".ver-fullscreen-leaf")) {
        el.classList.remove("ver-fullscreen-leaf");
      }

      // Close popout windows before touching root leaves.
      const popoutLeaves = [];
      app.workspace.iterateAllLeaves(leaf => {
        const win = leaf.view?.containerEl?.win;
        if (win && win !== window) popoutLeaves.push({ leaf, win });
      });
      for (const { leaf, win } of popoutLeaves) {
        leaf.detach();
        try { if (!win.closed) win.close(); } catch {}
      }

      // Detach root leaves only so sidebar leaves (e.g. file-explorer) stay intact.
      const rootLeaves = [];
      app.workspace.iterateRootLeaves(leaf => rootLeaves.push(leaf));
      for (const leaf of rootLeaves) leaf.detach();
      const remaining = [];
      app.workspace.iterateRootLeaves(leaf => remaining.push(leaf));
      if (remaining.length === 0) app.workspace.getLeaf();
      else for (const extra of remaining.slice(1)) extra.detach();

      app.workspace.leftSplit?.collapse();
      app.workspace.rightSplit?.collapse();

      for (const el of document.querySelectorAll(".ver-sheet-layer, .ver-sheet, .menu, .notice, .modal-container")) {
        el.remove();
      }
      for (const el of document.querySelectorAll(".ver-fullscreen-leaf")) {
        el.classList.remove("ver-fullscreen-leaf");
      }

      // Reset theme while Obsidian still holds any previous theme config so css-change fires.
      app.changeTheme("moonstone");

      // Disable plugin before clearing its storage and IndexedDB cache.
      if (app.plugins.enabledPlugins.has("${PLUGIN}")) {
        await app.plugins.disablePlugin("${PLUGIN}");
      }
      await app.vault.adapter.queue(async () => {});

      const keysToRemove = [];
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (key === "ver-reader-settings" || key?.startsWith("ver-pdf-") || key?.startsWith("vault-ebook-reader:")) {
          keysToRemove.push(key);
        }
      }
      for (const key of keysToRemove) localStorage.removeItem(key);

      if (typeof indexedDB !== "undefined") {
        const dbNames = new Set(["vault-ebook-reader-library:" + app.vault.getName()]);
        if (typeof indexedDB.databases === "function") {
          try {
            const listed = await indexedDB.databases();
            for (const info of listed) {
              if (info?.name?.startsWith("vault-ebook-reader-library:")) dbNames.add(info.name);
            }
          } catch {}
        }
        await Promise.all([...dbNames].map(name => new Promise(resolve => {
          const timer = setTimeout(resolve, 2000);
          const done = () => { clearTimeout(timer); resolve(); };
          try {
            const req = indexedDB.deleteDatabase(name);
            req.onsuccess = done;
            req.onerror = done;
            req.onblocked = done;
          } catch { done(); }
        })));
      }

      for (const child of [...app.vault.getRoot().children]) {
        try { await app.vault.delete(child, true); } catch {}
      }
      await app.vault.adapter.queue(async () => {});
    `);

    for (const entry of readdirSync(this.vault)) {
      if (entry.startsWith(".")) continue;
      rmSync(join(this.vault, entry), { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
    await this.until("the vault to be empty",
      `return app.vault.getFiles().length === 0 && app.vault.getRoot().children.length === 0`);

    const hasCustomAppJson = Object.prototype.hasOwnProperty.call(files, ".obsidian/app.json");
    await this.applyAppJson(hasCustomAppJson ? files[".obsidian/app.json"] : undefined);

    // Create visible files through Obsidian's vault API so Linux inotify never drops a fast delete+recreate.
    const visibleWrites: { path: string; text?: string; base64?: string }[] = [];
    for (const book of books) {
      const data = readFileSync(join(FIXTURES, book));
      const path = `Books/${book}`;
      if (data.byteLength <= 2 * 1024 * 1024) {
        visibleWrites.push({ path, base64: data.toString("base64") });
      } else {
        mkdirSync(join(this.vault, "Books"), { recursive: true });
        copyFileSync(join(FIXTURES, book), join(this.vault, path));
      }
    }
    for (const [path, content] of Object.entries(files)) {
      if (path.split("/").some(part => part.startsWith("."))) {
        if (path !== ".obsidian/app.json") this.write(path, content);
        continue;
      }
      if (content instanceof Uint8Array) {
        if (content.byteLength <= 2 * 1024 * 1024) {
          visibleWrites.push({ path, base64: Buffer.from(content).toString("base64") });
        } else {
          this.write(path, content);
        }
      } else {
        visibleWrites.push({ path, text: content });
      }
    }

    if (visibleWrites.length) {
      const dirsToCreate = [...new Set(visibleWrites.flatMap(({ path }) => {
        const parts = path.split("/").slice(0, -1);
        return parts.map((_, i) => parts.slice(0, i + 1).join("/"));
      }))].sort((a, b) => a.length - b.length || a.localeCompare(b));
      await this.run(`
        const dirs = ${JSON.stringify(dirsToCreate)};
        for (const dir of dirs) {
          if (!app.vault.getFolderByPath(dir)) {
            await app.vault.createFolder(dir);
          }
        }
        const entries = ${JSON.stringify(visibleWrites)};
        for (const entry of entries) {
          if (entry.base64 !== undefined) {
            const bin = Uint8Array.from(atob(entry.base64), c => c.charCodeAt(0));
            await app.vault.createBinary(entry.path, bin.buffer);
          } else {
            await app.vault.create(entry.path, entry.text);
          }
        }
        await app.vault.adapter.queue(async () => {});
      `);
    }

    const expectedFiles = this.files();
    const expectedSizes = Object.fromEntries(expectedFiles.map(file => [file, statSync(join(this.vault, file)).size]));
    const expectedDirs = [...new Set(expectedFiles.flatMap(file => {
      const parts = file.split("/").slice(0, -1);
      return parts.map((_, i) => parts.slice(0, i + 1).join("/"));
    }))].sort();
    const expectedMd = expectedFiles.filter(file => file.endsWith(".md"));

    try {
      await this.until("vault and metadataCache to match fresh files", `
        const expectedFiles = ${JSON.stringify(expectedFiles)};
        const expectedSizes = ${JSON.stringify(expectedSizes)};
        const expectedDirs = ${JSON.stringify(expectedDirs)};
        const expectedMd = ${JSON.stringify(expectedMd)};
        const actualFiles = app.vault.getFiles().map(f => f.path).sort();
        if (JSON.stringify(actualFiles) !== JSON.stringify(expectedFiles)) {
          window.__verResetWait = "files mismatch: actual=" + JSON.stringify(actualFiles) + " expected=" + JSON.stringify(expectedFiles);
          return false;
        }
        for (const path of expectedFiles) {
          const file = app.vault.getFileByPath(path);
          if (!file || file.stat.size !== expectedSizes[path]) {
            window.__verResetWait = "size mismatch for " + path + ": actual=" + file?.stat?.size + " expected=" + expectedSizes[path];
            return false;
          }
        }
        const actualDirs = app.vault.getAllFolders(false).map(d => d.path).sort();
        if (JSON.stringify(actualDirs) !== JSON.stringify(expectedDirs)) {
          window.__verResetWait = "dirs mismatch: actual=" + JSON.stringify(actualDirs) + " expected=" + JSON.stringify(expectedDirs);
          return false;
        }
        for (const path of expectedMd) {
          const file = app.vault.getFileByPath(path);
          if (!file || (!app.metadataCache.getFileCache(file) && !app.metadataCache.fileCache?.[path])) {
            window.__verResetWait = "metadataCache missing for " + path;
            return false;
          }
        }
        window.__verResetWait = "";
        return true;
      `);
    } catch (error) {
      const detail = await this.run<string>(`return window.__verResetWait ?? ""`).catch(() => "");
      throw new Error(`${error instanceof Error ? error.message : String(error)}${detail ? ` (${detail})` : ""}`, { cause: error });
    }

    // Clear async teardown errors (e.g. PDF.js "Transport destroyed") before re-enabling the plugin.
    this.errors.length = 0;
    this.requests.length = 0;

    await this.run(`
      app.changeTheme("moonstone");
      if (document.body.classList.contains("theme-dark")) {
        document.body.classList.remove("theme-dark");
        document.body.classList.add("theme-light");
      }
      await app.plugins.enablePlugin("${PLUGIN}");
    `);
    await this.ready();
    await this.run(`for (const el of document.querySelectorAll(".notice")) el.remove();`);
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
    this._device = device;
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
