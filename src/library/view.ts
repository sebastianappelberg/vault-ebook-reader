// Obsidian's tab for the library, plus its ribbon icon and command.
import { ItemView, Menu, Notice, TFile, type Plugin, type WorkspaceLeaf } from "obsidian";
import type { Services } from "../contract";
import { logError, showGuardedMenu, type MenuGuard } from "../ui";
import { bookGeneration } from "./state";
import { LIBRARY_VIEW_TYPE } from "./store";
import { LibraryUI, type LibraryHost, type LibraryMenuItem } from "./ui";

interface FileExplorerView {
  revealInFolder?: (file: TFile) => void;
}

/** A menu is as wide as its longest line where there is room. */
const shorten = (title: string) => {
  const characters = [...title];
  return characters.length > 60 ? characters.slice(0, 59).join("").trimEnd() + "…" : title;
};

export class LibraryView extends ItemView {
  override navigation = true;
  private ui: LibraryUI | null = null;
  private activeMenu: { hide(): void; disarm(): void } | null = null;
  private readonly services: Services;

  constructor(leaf: WorkspaceLeaf, services: Services) {
    super(leaf);
    this.services = services;
  }

  override getViewType() { return LIBRARY_VIEW_TYPE; }
  override getDisplayText() { return "Library"; }
  override getIcon() { return "library"; }

  override async onOpen() {
    this.ui?.destroy();
    const host: LibraryHost = {
      services: this.services,
      openNote: notePath => this.openNote(notePath),
      revealInFiles: bookPath => this.revealInFiles(bookPath),
      readBook: bookPath => this.readBook(bookPath),
      fileStamp: bookPath => {
        const file = this.app.vault.getFileByPath(bookPath);
        return file instanceof TFile
          ? { size: file.stat.size, mtime: file.stat.mtime, gen: bookGeneration(this.services.library, bookPath) }
          : null;
      },
      notify: message => { new Notice(message, 8000); },
      showMenu: (anchor, items, title) => this.showMenu(anchor, items, title),
    };
    this.ui = new LibraryUI(this.contentEl, host);
  }

  override async onClose() {
    this.closeActiveMenu();
    this.ui?.destroy();
    this.ui = null;
  }

  private closeActiveMenu() {
    const active = this.activeMenu;
    this.activeMenu = null;
    active?.disarm();
    active?.hide();
  }

  private async openNote(notePath: string): Promise<void> {
    const file = this.app.vault.getFileByPath(notePath);
    if (!(file instanceof TFile)) {
      new Notice(`Couldn't find note: ${notePath}`, 8000);
      return;
    }
    const { workspace } = this.app;
    const existing = workspace.getLeavesOfType("markdown").find(leaf => {
      const state = leaf.getViewState().state;
      return state?.["file"] === file.path;
    });
    const leaf = existing ?? workspace.getLeaf("tab");
    await leaf.openFile(file, { active: true });
    await workspace.revealLeaf(leaf);
    workspace.setActiveLeaf(leaf, { focus: true });
  }

  private async revealInFiles(bookPath: string): Promise<void> {
    const file = this.app.vault.getFileByPath(bookPath);
    if (!(file instanceof TFile)) {
      new Notice(`Couldn't find file: ${bookPath}`, 8000);
      return;
    }
    const explorer = this.app.workspace.getLeavesOfType("file-explorer")[0];
    if (!explorer) {
      new Notice("The file list plugin isn't open.");
      return;
    }
    await this.app.workspace.revealLeaf(explorer);
    (explorer.view as FileExplorerView | undefined)?.revealInFolder?.(file);
  }

  private async readBook(bookPath: string): Promise<ArrayBuffer> {
    const file = this.app.vault.getFileByPath(bookPath);
    if (!(file instanceof TFile)) {
      throw new Error(`${bookPath} isn't in the vault any more.`);
    }
    return this.app.vault.readBinary(file);
  }

  private showMenu(anchor: { x: number; y: number } | HTMLElement, items: LibraryMenuItem[], title?: string) {
    this.activeMenu?.disarm();
    this.activeMenu = null;
    const menu = new Menu();
    let guard: MenuGuard | undefined;
    const label = (text: string) => menu.addItem(item => item.setTitle(text).setIsLabel(true));
    if (title) label(shorten(title));
    for (const [i, entry] of items.entries()) {
      if (entry.heading) {
        if (i) menu.addSeparator();
        label(entry.heading);
      }
      menu.addItem(item => {
        item.setTitle(entry.label);
        if (entry.icon) item.setIcon(entry.icon);
        if (entry.checked !== undefined) item.setChecked(entry.checked);
        item.onClick(() => {
          guard?.disarm();
          entry.onClick();
        });
      });
    }
    const doc = this.contentEl.ownerDocument;
    const active = {
      hide: () => { menu.hide(); },
      disarm: () => { guard?.disarm(); },
    };
    this.activeMenu = active;
    guard = showGuardedMenu(doc, menu, () => {
      if ("getBoundingClientRect" in anchor) {
        const rect = anchor.getBoundingClientRect();
        menu.showAtPosition({ x: rect.left, y: rect.bottom }, doc);
      } else {
        menu.showAtPosition(anchor, doc);
      }
    }, {
      onHide: () => {
        if (this.activeMenu === active) this.activeMenu = null;
      },
    });
  }
}

/** Adds the library's tab, icon and commands. Returns what opens it. */
export function registerLibrary(plugin: Plugin, services: Services): () => Promise<void> {
  plugin.registerView(LIBRARY_VIEW_TYPE, leaf => new LibraryView(leaf, services));

  const openLibrary = async (): Promise<void> => {
    const { workspace } = plugin.app;
    try {
      let leaf = workspace.getLeavesOfType(LIBRARY_VIEW_TYPE)[0];
      if (!leaf) {
        leaf = workspace.getLeaf("tab");
        await leaf.setViewState({ type: LIBRARY_VIEW_TYPE, active: true });
      }
      await workspace.revealLeaf(leaf);
      workspace.setActiveLeaf(leaf, { focus: true });
    } catch (error) {
      logError("the library tab can't be opened", error);
      new Notice(`The library couldn't be opened: ${error instanceof Error ? error.message : String(error)}`, 8000);
    }
  };

  plugin.addRibbonIcon("library", "Open library", () => void openLibrary());
  plugin.addCommand({
    id: "open-library",
    name: "Open library",
    callback: () => void openLibrary(),
  });

  return openLibrary;
}
