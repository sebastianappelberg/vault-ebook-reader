import { FileView, Notice, type TFile, type WorkspaceLeaf } from "obsidian";
import type { CreateView, HighlightStore } from "../contract";
import { Reader } from "./reader";

export const VIEW_TYPE = "vault-ebook-reader";
export const EXTENSIONS = ["epub", "pdf"];

export interface ReaderContext {
  store: HighlightStore;
  createView(extension: string): CreateView | Promise<CreateView>;
  added(sha256: string): string[];
}

/** Obsidian's tab around a Reader. FileView remembers the file, so a restart opens it again. */
export class ReaderView extends FileView {
  override allowNoFile = false;
  reader: Reader | null = null;
  private readonly context: ReaderContext;

  constructor(leaf: WorkspaceLeaf, context: ReaderContext) {
    super(leaf);
    this.context = context;
    this.navigation = true;
  }

  override getViewType() { return VIEW_TYPE; }
  override getIcon() { return "book-open"; }
  override getDisplayText() { return this.file?.basename ?? "Book"; }
  override canAcceptExtension(extension: string) { return EXTENSIONS.includes(extension.toLowerCase()); }

  override async onLoadFile(file: TFile) {
    this.reader?.destroy();
    this.reader = new Reader({
      root: this.contentEl,
      path: file.path,
      name: file.basename,
      store: this.context.store,
      read: () => this.app.vault.readBinary(file),
      createView: () => this.context.createView(file.extension.toLowerCase()),
      notify: message => { new Notice(message, 10000); },
      added: this.context.added,
    });
    // Not awaited: Obsidian would hold back the rest of the window for a large book.
    void this.reader.open();
  }

  override async onUnloadFile() {
    this.reader?.destroy();
    this.reader = null;
  }

  override async onRename(file: TFile) {
    await super.onRename(file);
    this.reader?.moved(file.path);
  }
}
