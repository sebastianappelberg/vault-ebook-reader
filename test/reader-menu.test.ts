import { JSDOM } from "jsdom";
import { expect, it, vi } from "vitest";
import { BOOK, FakeBookView, fakeServices } from "./fakes";

interface MockItem {
  title: string;
  cb?: () => void;
}

const mockState = vi.hoisted(() => ({
  mountDom: true,
  delayHide: false,
  lastMenu: null as null | {
    items: MockItem[];
    showAtPosition: ReturnType<typeof vi.fn>;
    showAtMouseEvent: ReturnType<typeof vi.fn>;
    hide: ReturnType<typeof vi.fn>;
    triggerHide(): void;
  },
}));

vi.mock("obsidian", () => ({
  getLanguage: () => "en",
  Notice: class { constructor() {} },
  TFile: class {},
  FileView: class {
    readonly contentEl: HTMLElement;
    readonly containerEl: HTMLElement & { onWindowMigrated(cb: () => void): () => void };
    readonly leaf: unknown;
    readonly app: unknown;
    navigation = false;
    allowNoFile = false;
    file = { path: "Books/test.epub", basename: "test", extension: "epub" };
    constructor(leaf: { contentEl: HTMLElement; containerEl: HTMLElement }) {
      this.leaf = leaf;
      this.contentEl = leaf.contentEl;
      const el = leaf.containerEl as HTMLElement & { onWindowMigrated(cb: () => void): () => void };
      el.onWindowMigrated = () => () => {};
      this.containerEl = el;
      this.app = {
        vault: { readBinary: async () => new ArrayBuffer(8) },
        workspace: { on: () => ({}), trigger: () => {} },
      };
    }
    register() {}
    registerEvent() {}
  },
  Menu: class {
    items: MockItem[] = [];
    private el: HTMLElement | null = null;
    private onHideCb: (() => void) | null = null;
    showAtPosition = vi.fn((_pos: { x: number; y: number }, doc: Document) => {
      if (mockState.mountDom) this.mount(doc);
      return this;
    });
    showAtMouseEvent = vi.fn((event: MouseEvent) => {
      if (mockState.mountDom) this.mount((event.target as Node).ownerDocument!);
      return this;
    });
    hide = vi.fn(() => {
      if (!mockState.delayHide) this.triggerHide();
      return this;
    });
    onHide(cb: () => void) {
      this.onHideCb = cb;
    }
    addItem(cb: (item: any) => void) {
      const entry: MockItem = { title: "" };
      const api = {
        setTitle(title: string) { entry.title = title; return api; },
        setIcon() { return api; },
        setChecked() { return api; },
        onClick(fn: () => void) { entry.cb = fn; return api; },
      };
      cb(api);
      this.items.push(entry);
      return this;
    }
    triggerHide() {
      this.el?.remove();
      this.el = null;
      const cb = this.onHideCb;
      this.onHideCb = null;
      cb?.();
    }
    private mount(doc: Document) {
      const el = doc.createElement("div");
      el.className = "menu";
      for (const item of this.items) {
        const row = doc.createElement("div");
        row.className = "menu-item";
        row.textContent = item.title;
        row.addEventListener("click", () => {
          item.cb?.();
          this.hide();
        });
        el.append(row);
      }
      doc.body.append(el);
      this.el = el;
    }
    constructor() {
      mockState.lastMenu = this;
    }
  },
}));

const settle = async () => {
  for (let i = 0; i < 6; i++) await Promise.resolve();
};

async function openReaderView({ mountDom = true, delayHide = false } = {}) {
  mockState.mountDom = mountDom;
  mockState.delayHide = delayHide;
  mockState.lastMenu = null;

  const { ReaderView } = await import("../src/shell/view");
  const { window } = new JSDOM("", { url: "app://obsidian.md" });
  const { document } = window;
  const containerEl = document.createElement("div");
  const contentEl = document.createElement("div");
  containerEl.append(contentEl);
  document.body.append(containerEl);
  const services = fakeServices();
  const view = new ReaderView(
    { containerEl, contentEl } as never,
    {
      services,
      settings: {
        global: {
          theme: "obsidian", brightness: 1, fontSize: 1, font: "", weight: null,
          lineSpacing: null, margin: 0.5, hyphenate: false, lastColor: "yellow",
        },
        book: () => ({ zoom: 1, crop: false, originalColors: false }),
        change: () => {},
        changeBook: () => {},
        onChange: () => () => {},
      } as never,
      createView: () => container => new FakeBookView(BOOK, container),
      copyReport: async () => {},
      openNote: async () => {},
    },
  );
  await view.onLoadFile({ path: "Books/test.epub", basename: "test", extension: "epub" } as never);
  await vi.waitFor(() => expect(view.reader?.book).not.toBeNull());
  const more = contentEl.querySelector<HTMLButtonElement>('[aria-label="More"]')!;
  return { view, window, document, contentEl, more };
}

it("leaves the first press after an OS-native reader menu to Obsidian, even with a closing .menu in DOM", async () => {
  const { view, window, document, contentEl, more } = await openReaderView({ mountDom: false });
  const closing = document.createElement("div");
  closing.className = "menu";
  document.body.append(closing);
  more.click();
  await vi.waitFor(() => expect(mockState.lastMenu).not.toBeNull());
  expect(contentEl.dispatchEvent(new window.PointerEvent("pointerdown", { bubbles: true, cancelable: true }))).toBe(true);
  await view.onClose();
  window.close();
});

it("anchors a keyboard-activated More menu via showAtPosition using the button rect instead of (0, 0)", async () => {
  const { view, window, document, more } = await openReaderView();
  vi.spyOn(more, "getBoundingClientRect").mockReturnValue({
    left: 240, top: 10, right: 284, bottom: 54, width: 44, height: 44, x: 240, y: 10, toJSON: () => ({}),
  });
  more.dispatchEvent(new window.MouseEvent("click", { bubbles: true, cancelable: true, clientX: 0, clientY: 0, detail: 0 }));
  await vi.waitFor(() => expect(mockState.lastMenu).not.toBeNull());
  expect(mockState.lastMenu!.showAtPosition).toHaveBeenCalledWith({ x: 240, y: 54 }, document);
  expect(mockState.lastMenu!.showAtMouseEvent).not.toHaveBeenCalled();
  await view.onClose();
  window.close();
});

it("guards outside presses for DOM menus, disarms on item click, and cleans up on unload/close", async () => {
  const { view, window, document, contentEl, more } = await openReaderView({ delayHide: true });
  const outside = contentEl.querySelector(".ver-book")!;

  // Open menu and verify outside press is consumed through click.
  more.click();
  await vi.waitFor(() => expect(mockState.lastMenu).not.toBeNull());
  const firstMenu = mockState.lastMenu!;
  expect(outside.dispatchEvent(new window.PointerEvent("pointerdown", { bubbles: true, cancelable: true }))).toBe(false);
  expect(firstMenu.hide).toHaveBeenCalledOnce();
  expect(outside.dispatchEvent(new window.MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }))).toBe(false);
  // Second press passes through.
  expect(outside.dispatchEvent(new window.PointerEvent("pointerdown", { bubbles: true, cancelable: true }))).toBe(true);
  firstMenu.triggerHide();

  // Item click disarms immediately even while hide is delayed.
  more.click();
  await vi.waitFor(() => expect(mockState.lastMenu).not.toBe(firstMenu));
  const secondMenu = mockState.lastMenu!;
  document.querySelector<HTMLElement>(".menu .menu-item")!.click();
  await settle();
  expect(outside.dispatchEvent(new window.PointerEvent("pointerdown", { bubbles: true, cancelable: true }))).toBe(true);
  secondMenu.triggerHide();

  // onUnloadFile hides and disarms any open menu.
  more.click();
  await vi.waitFor(() => expect(mockState.lastMenu).not.toBe(secondMenu));
  const thirdMenu = mockState.lastMenu!;
  await view.onUnloadFile();
  expect(thirdMenu.hide).toHaveBeenCalledOnce();
  expect(document.body.dispatchEvent(new window.PointerEvent("pointerdown", { bubbles: true, cancelable: true }))).toBe(true);
  window.close();
});

it("guards an EPUB iframe created while the More menu was opened during book loading", async () => {
  mockState.mountDom = true;
  mockState.delayHide = true;
  mockState.lastMenu = null;

  let resolveCreateView!: (factory: (container: HTMLElement) => FakeBookView) => void;
  const pendingCreateView = new Promise<(container: HTMLElement) => FakeBookView>(resolve => {
    resolveCreateView = resolve;
  });

  const { ReaderView } = await import("../src/shell/view");
  const { window } = new JSDOM("", { url: "app://obsidian.md" });
  const { document } = window;
  const containerEl = document.createElement("div");
  const contentEl = document.createElement("div");
  containerEl.append(contentEl);
  document.body.append(containerEl);
  const view = new ReaderView(
    { containerEl, contentEl } as never,
    {
      services: fakeServices(),
      settings: {
        global: {
          theme: "obsidian", brightness: 1, fontSize: 1, font: "", weight: null,
          lineSpacing: null, margin: 0.5, hyphenate: false, lastColor: "yellow",
        },
        book: () => ({ zoom: 1, crop: false, originalColors: false }),
        change: () => {},
        changeBook: () => {},
        onChange: () => () => {},
      } as never,
      createView: () => pendingCreateView,
      copyReport: async () => {},
      openNote: async () => {},
    },
  );

  await view.onLoadFile({ path: "Books/test.epub", basename: "test", extension: "epub" } as never);
  const more = contentEl.querySelector<HTMLButtonElement>('[aria-label="More"]')!;
  const bookContainer = contentEl.querySelector<HTMLElement>(".ver-book")!;
  expect(bookContainer.querySelector("iframe")).toBeNull();

  // Open More while the book is still loading and no iframe exists yet.
  more.click();
  await vi.waitFor(() => expect(mockState.lastMenu).not.toBeNull());
  const menu = mockState.lastMenu!;

  // Now the EPUB iframe is appended while the menu is already open.
  const frame = bookContainer.appendChild(document.createElement("iframe"));
  const frameDoc = frame.contentDocument!;
  const frameWin = frameDoc.defaultView!;
  const target = frameDoc.body.appendChild(frameDoc.createElement("p"));
  target.textContent = "Chapter 1";
  const clicks: number[] = [];
  target.addEventListener("click", e => clicks.push(e.detail));

  expect(target.dispatchEvent(new frameWin.PointerEvent("pointerdown", { bubbles: true, cancelable: true }))).toBe(false);
  expect(menu.hide).toHaveBeenCalledOnce();
  expect(target.dispatchEvent(new frameWin.MouseEvent("mousedown", { bubbles: true, cancelable: true }))).toBe(false);
  expect(target.dispatchEvent(new frameWin.PointerEvent("pointerup", { bubbles: true, cancelable: true }))).toBe(false);
  expect(target.dispatchEvent(new frameWin.MouseEvent("mouseup", { bubbles: true, cancelable: true }))).toBe(false);
  expect(target.dispatchEvent(new frameWin.MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }))).toBe(false);
  expect(clicks).toEqual([]);

  // Second press reaches the book.
  expect(target.dispatchEvent(new frameWin.PointerEvent("pointerdown", { bubbles: true, cancelable: true }))).toBe(true);
  expect(target.dispatchEvent(new frameWin.MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }))).toBe(true);
  expect(clicks).toEqual([1]);

  menu.triggerHide();
  resolveCreateView(container => new FakeBookView(BOOK, container));
  await vi.waitFor(() => expect(view.reader?.book).not.toBeNull());
  await view.onClose();
  window.close();
});
