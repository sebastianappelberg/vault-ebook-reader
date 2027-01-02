import { JSDOM } from "jsdom";
import { expect, it, vi } from "vitest";
import { fakeServices } from "./fakes";

const { showAtPosition } = vi.hoisted(() => ({ showAtPosition: vi.fn() }));
vi.mock("obsidian", () => ({
  ItemView: class {
    readonly contentEl: HTMLElement;
    constructor(el: HTMLElement) { this.contentEl = el; }
  },
  Menu: class {
    addItem() {}
    showAtPosition = showAtPosition; // OS-native presenter, no new DOM menu and no close callback yet
    onHide() {}
    hide() {}
  },
}));

it("leaves the first press after an OS-native menu to Obsidian, even with a previous menu still closing", async () => {
  const { LibraryView } = await import("../src/library/view");
  const { window } = new JSDOM("", { url: "app://obsidian.md" });
  const { document } = window;
  const view = new LibraryView(document.createElement("div") as never, fakeServices());
  const closing = document.createElement("div");
  closing.className = "menu";
  document.body.append(closing, view.contentEl);
  await view.onOpen();
  view.contentEl.querySelector<HTMLButtonElement>('[aria-label="Library menu"]')!.click();
  expect(showAtPosition).toHaveBeenCalledOnce();
  const press = new window.PointerEvent("pointerdown", { bubbles: true, cancelable: true });
  expect(view.contentEl.dispatchEvent(press)).toBe(true);
  await view.onClose();
  window.close();
});
