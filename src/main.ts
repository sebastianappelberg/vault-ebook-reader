import { apiVersion, loadPdfJs, Notice, Platform, Plugin, setIcon, TFile, type WorkspaceLeaf } from "obsidian";
import type { BookRef, Services } from "./contract";
import { createEpubView, openEpubFile } from "./epub";
import { registerImport } from "./import";
import { createLibrary, registerLibrary } from "./library";
import { hideData } from "./notes/editor";
import { createPlaceStore } from "./notes/places";
import { createStore } from "./notes/store";
import { createPdfView, openPdfFile } from "./pdf";
import { formatOf } from "./shared";
import { testReport } from "./shell/report";
import { safeLocalStorage, Settings } from "./shell/settings";
import { ReaderView, VIEW_TYPE } from "./shell/view";
import { drawIconsWith, lastErrors, logError, touchUsed } from "./ui";

const isBook = (file: unknown): file is TFile => file instanceof TFile && formatOf(file.extension) !== null;

export default class VaultEbookReader extends Plugin {
  /** Also for the tests, which reach the parts of the plugin through this. */
  services!: Services;

  override onload() {
    drawIconsWith(setIcon);
    const register = this.registerEvent.bind(this);
    const store = createStore(this.app, register);
    const openBookFile: Services["openBookFile"] = async format => (format === "pdf" ? openPdfFile(await loadPdfJs()) : openEpubFile);
    this.services = {
      highlights: store,
      places: createPlaceStore(this.app, register),
      library: createLibrary(this, openBookFile),
      openBookFile,
      openBook: (path, to) => this.openBook(path, to),
      openLibrary: () => openLibrary(),
      startImport: () => startImport(),
    };
    const openLibrary = registerLibrary(this, this.services);
    const startImport = registerImport(this, this.services);
    this.registerEditorExtension(hideData());
    const settings = new Settings(safeLocalStorage(window), window, message => new Notice(message, 10000));
    this.register(settings.destroy);
    this.registerView(VIEW_TYPE, leaf => new ReaderView(leaf, {
      services: this.services,
      settings,
      createView: async format => (format === "pdf" ? createPdfView(await loadPdfJs()) : createEpubView),
      copyReport: () => this.copyReport(),
      openNote: book => this.openBookNote(book),
    }));
    try {
      this.registerExtensions(["epub"], VIEW_TYPE);
    } catch {
      new Notice("Another plugin opens .epub files already. Use “Open in reader” instead.", 10000);
    }

    this.registerEvent(this.app.workspace.on("file-menu", (menu, file, _source, leaf) => {
      if (!isBook(file) || (leaf?.view instanceof ReaderView && leaf.view.file === file)) return;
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
      id: "toggle-full-screen",
      name: "Toggle full screen",
      checkCallback: checking => {
        const reader = this.app.workspace.getActiveViewOfType(ReaderView)?.reader;
        if (!reader) return false;
        if (!checking) reader.toggleFullScreen();
        return true;
      },
    });
    this.addCommand({ id: "copy-test-report", name: "Copy test report", callback: () => void this.copyReport() });
    // What nothing of ours has caught. Obsidian runs a plugin under this name.
    const isOurs = (error: unknown) => error instanceof Error && !!error.stack?.includes(`plugin:${this.manifest.id}`);
    this.registerDomEvent(window, "error", ({ error }) => { if (isOurs(error)) logError("uncaught", error); });
    this.registerDomEvent(window, "unhandledrejection", ({ reason }) => { if (isOurs(reason)) logError("uncaught", reason); });
    this.registerObsidianProtocolHandler("vault-ebook-reader", ({ book, highlight }) => {
      this.app.workspace.onLayoutReady(() => void this.openLink(book, highlight).catch(error => {
        logError("a link to a book can't be followed", error);
        new Notice(`The link couldn't be followed: ${error instanceof Error ? error.message : String(error)}`, 10000);
      }));
    });
  }

  private async openBookNote(book: BookRef) {
    try {
      const notes = await this.services.highlights.notes();
      const note = notes.find(n => n.sha256 === book.sha256);
      if (!note) {
        new Notice("This book doesn't have a note yet.");
        return;
      }
      const file = this.app.vault.getFileByPath(note.path);
      if (!(file instanceof TFile)) {
        new Notice("The book's note couldn't be found in the vault.");
        return;
      }
      const leaf = this.app.workspace.getLeaf("tab");
      await leaf.openFile(file);
      await this.reveal(leaf);
    } catch (error) {
      logError("the book note can't be opened", error);
      new Notice(`The book note couldn't be opened: ${error instanceof Error ? error.message : String(error)}`, 10000);
    }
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
    let path = this.readers().find(({ reader }) => reader?.book?.sha256 === book)?.file?.path ?? null;
    if (!path) {
      const searching = new Notice("Looking for the book…", 0);
      path = await this.services.library.find(book).finally(() => searching.hide());
    }
    if (path) await this.openBook(path, { highlight });
    else new Notice("This book isn't in the vault, or its file has changed.", 10000);
  }

  /** The tabs that have loaded a book. */
  private readers(): ReaderView[] {
    return this.app.workspace.getLeavesOfType(VIEW_TYPE).flatMap(({ view }) => (view instanceof ReaderView ? [view] : []));
  }

  private async openBook(path: string, { highlight, pos }: { highlight?: string; pos?: number } = {}) {
    const { vault, workspace } = this.app;
    let view = this.readers().find(({ file, reader }) => reader && file?.path === path) ?? null;
    if (view) {
      await this.reveal(view.leaf);
      void view.reader?.open(); // again, if that failed before
    } else {
      const file = vault.getFileByPath(path);
      if (!isBook(file)) {
        new Notice(`${path} isn't in the vault any more, or isn't a book.`, 10000);
        return;
      }
      // A tab restored after a start may have the book without having loaded it yet.
      const leaf = workspace.getLeavesOfType(VIEW_TYPE).find(leaf => leaf.getViewState().state?.["file"] === path);
      view = await this.open(file, leaf ?? workspace.getLeaf("tab"));
    }
    if (highlight) await view?.reader?.goToHighlight(highlight);
    else if (pos !== undefined) await view?.reader?.goToPos(pos);
  }
}
