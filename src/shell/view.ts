import { FileView, getLanguage, Menu, Notice, type TFile, type WorkspaceLeaf } from "obsidian";
import type { BookRef, CreateView, Format, Services } from "../contract";
import { formatOf } from "../shared";
import { logError, showGuardedMenu, type MenuGuard } from "../ui";
import { type MenuAction, Reader } from "./reader";
import type { Settings } from "./settings";

export const VIEW_TYPE = "vault-ebook-reader";

export interface ReaderContext {
  services: Services;
  settings: Settings;
  createView(format: Format): CreateView | Promise<CreateView>;
  copyReport(): Promise<void>;
  openNote(book: BookRef): Promise<void>;
}

/** Obsidian's tab around a Reader. FileView remembers the file, so a restart opens it again. */
export class ReaderView extends FileView {
  override allowNoFile = false;
  reader: Reader | null = null;
  private activeMenu: { hide(): void; disarm(): void } | null = null;
  private readonly context: ReaderContext;

  constructor(leaf: WorkspaceLeaf, context: ReaderContext) {
    super(leaf);
    this.context = context;
    this.navigation = true;
    this.register(this.containerEl.onWindowMigrated(() => {
      this.closeActiveMenu();
      this.reader?.windowChanged();
    }));
    this.registerEvent(this.app.workspace.on("active-leaf-change", active => {
      if (active !== this.leaf) {
        this.reader?.exitFullScreen();
        void this.reader?.flushPlace();
      }
    }));
  }

  override getViewType() { return VIEW_TYPE; }
  override getIcon() { return "book-open"; }
  override getDisplayText() { return this.file?.basename ?? "Book"; }
  override canAcceptExtension(extension: string) { return formatOf(extension) !== null; }

  override onPaneMenu(menu: Menu, source: string) {
    super.onPaneMenu(menu, source);
    if (source === "more-options" && this.file) {
      this.app.workspace.trigger("file-menu", menu, this.file, source, this.leaf);
    }
  }

  override async onLoadFile(file: TFile) {
    this.reader?.destroy();
    const format = formatOf(file.extension)!;
    const { services } = this.context;
    this.reader = new Reader({
      root: this.contentEl,
      path: file.path,
      name: file.basename,
      format,
      store: services.highlights,
      places: services.places,
      library: services.library,
      settings: this.context.settings,
      openLibrary: () => services.openLibrary(),
      openNote: book => this.context.openNote(book),
      copyReport: () => this.context.copyReport(),
      language: () => getLanguage(),
      openMenu: (event, items, anchor) => this.showMenu(event, items, anchor),
      onFullScreen: active => this.setFullScreen(active),
      read: () => this.app.vault.readBinary(file),
      createView: () => this.context.createView(format),
      notify: (message, unsaved) => {
        // As long as it takes to read: it can lie over the buttons at the top.
        if (unsaved === undefined) new Notice(message, Math.min(2000 + 150 * message.length, 10000));
        else this.keepText(message, unsaved);
      },
    });
    // Not awaited: Obsidian would hold back the rest of the window for a large book.
    void this.reader.open();
  }

  override async onUnloadFile() {
    this.closeActiveMenu();
    this.reader?.destroy();
    this.reader = null;
    this.setFullScreen(false);
  }

  override async onClose() {
    this.closeActiveMenu();
    this.reader?.destroy();
    this.reader = null;
    this.setFullScreen(false);
  }

  private closeActiveMenu() {
    const active = this.activeMenu;
    this.activeMenu = null;
    active?.disarm();
    active?.hide();
  }

  override async onRename(file: TFile) {
    await super.onRename(file);
    this.reader?.moved(file.path);
  }

  /** The last place a text can be when it couldn't be saved and its sheet is gone. */
  private keepText(message: string, text: string) {
    const content = createFragment();
    content.createDiv({ text: message });
    content.createDiv({ cls: "ver-unsaved-text", text });
    const copy = content.createEl("button", { cls: "mod-cta", text: "Copy" });
    const dismiss = content.createEl("button", { text: "Dismiss" });
    const notice = new Notice(content, 0);
    // Even a tap in the padding would otherwise dismiss the only copy.
    notice.containerEl.addEventListener("click", event => {
      if (event.target !== copy && event.target !== dismiss) event.stopImmediatePropagation();
    }, true);
    dismiss.addEventListener("click", event => {
      event.stopPropagation();
      notice.hide();
    });
    copy.addEventListener("click", event => {
      event.stopPropagation();
      navigator.clipboard.writeText(text).then(() => copy.setText("Copied"), error => {
        logError("an unsaved comment can't be copied", error);
        copy.setText("Couldn't be copied. Tap to try again");
      });
    });
  }

  private setFullScreen(active: boolean) {
    this.containerEl.classList.toggle("ver-fullscreen-leaf", active);
  }

  private showMenu(event: MouseEvent, items: readonly MenuAction[], anchor?: HTMLElement) {
    this.activeMenu?.disarm();
    this.activeMenu = null;
    const menu = new Menu();
    let guard: MenuGuard | undefined;
    for (const item of items) {
      menu.addItem(menuItem => {
        menuItem.setTitle(item.label);
        if (item.icon) menuItem.setIcon(item.icon);
        if (item.checked !== undefined) menuItem.setChecked(item.checked);
        menuItem.onClick(() => {
          guard?.disarm();
          item.onClick();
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
      if (anchor?.isConnected) {
        const rect = anchor.getBoundingClientRect();
        if (rect.width > 0 || rect.height > 0) {
          menu.showAtPosition({ x: rect.left, y: rect.bottom }, doc);
          return;
        }
      }
      menu.showAtMouseEvent(event);
    }, {
      onHide: () => {
        if (this.activeMenu === active) this.activeMenu = null;
      },
    });
  }
}
