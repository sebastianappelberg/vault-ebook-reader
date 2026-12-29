import { apiVersion, loadPdfJs, Notice, Platform, Plugin, TFile, type WorkspaceLeaf } from "obsidian";
import { createEpubView } from "./epub";
import { createStore } from "./notes/store";
import { createPdfView } from "./pdf";
import { BookFinder } from "./shell/findBook";
import { testReport } from "./shell/report";
import { EXTENSIONS, ReaderView, VIEW_TYPE } from "./shell/view";
import { lastErrors, logError, touchUsed } from "./ui";

const isBook = (file: unknown): file is TFile => file instanceof TFile && EXTENSIONS.includes(file.extension.toLowerCase());

export default class VaultEbookReader extends Plugin {
  private readonly added = new Map<string, string[]>();
  private finder!: BookFinder;

  override onload() {
    this.finder = new BookFinder(this.app);
    const store = createStore(this.app, event => this.registerEvent(event));
    const added = (sha256: string) => {
      let ids = this.added.get(sha256);
      if (!ids) this.added.set(sha256, ids = []);
      return ids;
    };
    this.registerView(VIEW_TYPE, leaf => new ReaderView(leaf, {
      store,
      added,
      createView: async extension => (extension === "pdf" ? createPdfView(await loadPdfJs()) : createEpubView),
    }));
    try {
      this.registerExtensions(["epub"], VIEW_TYPE);
    } catch {
      new Notice("Another plugin opens .epub files already. Use “Open in reader” instead.", 10000);
    }

    this.registerEvent(this.app.workspace.on("file-menu", (menu, file) => {
      if (!isBook(file)) return;
      menu.addItem(item => item.setTitle("Open in reader").setIcon("book-open").setSection("open")
        .onClick(() => void this.open(file, this.app.workspace.getLeaf(false))));
    }));
    this.addCommand({
      id: "open-in-reader",
      name: "Open in reader",
      checkCallback: checking => {
        const file = this.app.workspace.getActiveFile();
        if (!isBook(file) || this.app.workspace.getActiveViewOfType(ReaderView)) return false;
        if (!checking) void this.open(file, this.app.workspace.getLeaf(false));
        return true;
      },
    });
    this.addCommand({
      id: "remove-last-highlight",
      name: "Remove the last highlight added",
      checkCallback: checking => {
        const reader = this.app.workspace.getActiveViewOfType(ReaderView)?.reader;
        if (!reader?.canRemoveLast()) return false;
        if (!checking) void reader.removeLast();
        return true;
      },
    });
    this.addCommand({ id: "copy-test-report", name: "Copy test report", callback: () => void this.copyReport() });
    // What nothing of ours has caught. Obsidian runs a plugin under this name.
    const isOurs = (error: unknown) => error instanceof Error && !!error.stack?.includes(`plugin:${this.manifest.id}`);
    this.registerDomEvent(window, "error", ({ error }) => { if (isOurs(error)) logError("uncaught", error); });
    this.registerDomEvent(window, "unhandledrejection", ({ reason }) => { if (isOurs(reason)) logError("uncaught", reason); });
    this.registerObsidianProtocolHandler("vault-ebook-reader", ({ book, highlight }) => {
      this.app.workspace.onLayoutReady(() => void this.openLink(book, highlight));
    });
  }

  private async copyReport() {
    const { workspace } = this.app;
    const view = workspace.getActiveViewOfType(ReaderView)
      ?? workspace.getLeavesOfType(VIEW_TYPE).map(leaf => leaf.view).find(view => view instanceof ReaderView);
    const book = view instanceof ReaderView && view.file && view.reader
      ? { format: view.file.extension.toLowerCase(), size: view.file.stat.size, ...view.reader.numbers() } : null;
    const text = testReport({
      plugin: this.manifest.version, obsidian: apiVersion, platform: Platform,
      window: view?.containerEl.ownerDocument.defaultView ?? window, book, touch: touchUsed(), errors: lastErrors(),
    });
    try {
      await navigator.clipboard.writeText(text);
      new Notice("The test report is copied. It names no books, files or quotes.");
    } catch (error) {
      logError("the report can't be copied", error);
      new Notice("The test report couldn't be copied. Tap somewhere in Obsidian, then try again.", 10000);
    }
  }

  /** Brings a tab to the front, for the keyboard and for commands too: revealing alone doesn't make it the active one. */
  private async reveal(leaf: WorkspaceLeaf) {
    const { workspace } = this.app;
    await workspace.revealLeaf(leaf);
    workspace.setActiveLeaf(leaf, { focus: true });
  }

  private async open(file: TFile, leaf: WorkspaceLeaf): Promise<ReaderView | null> {
    try {
      await leaf.setViewState({ type: VIEW_TYPE, state: { file: file.path }, active: true });
      await this.reveal(leaf);
    } catch (error) {
      logError("a tab can't show the book", error);
      new Notice(`${file.name} couldn't be opened: ${error instanceof Error ? error.message : String(error)}`, 10000);
    }
    return leaf.view instanceof ReaderView ? leaf.view : null;
  }

  /** Follows a link from a book note. */
  private async openLink(book: string | undefined, highlight: string | undefined) {
    if (!book || !/^[0-9a-f]{64}$/.test(book)) {
      new Notice("This link to a book isn't complete.");
      return;
    }
    const { workspace } = this.app;
    let view: ReaderView | null = null;
    for (const leaf of workspace.getLeavesOfType(VIEW_TYPE)) {
      if (leaf.view instanceof ReaderView && leaf.view.reader?.book?.sha256 === book) {
        view = leaf.view;
        await this.reveal(leaf);
        break;
      }
    }
    if (!view) {
      const searching = new Notice("Looking for the book…", 0);
      const file = await this.finder.find(book).finally(() => searching.hide());
      if (!file) {
        new Notice("This book isn't in the vault, or its file has changed.", 10000);
        return;
      }
      // A tab restored after a start may have the book without having loaded it yet.
      const leaf = workspace.getLeavesOfType(VIEW_TYPE).find(leaf => leaf.getViewState().state?.["file"] === file.path);
      view = await this.open(file, leaf ?? workspace.getLeaf("tab"));
    }
    if (highlight) await view?.reader?.goToHighlight(highlight);
  }
}
