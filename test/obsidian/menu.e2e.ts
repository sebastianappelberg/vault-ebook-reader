// Outside dismissal and keyboard access for the reader's More menu in real Obsidian.
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, expect, it } from "vitest";
import { EPUB, PDF, UNIQUE } from "../fixtures/books.ts";
import type { Place } from "../support/page.ts";
import { openApp, type App } from "./app.ts";

let app: App;
afterEach(() => {
  expect(app.errors).toEqual([]);
  expect(app.requests).toEqual([]);
});

const menuOpen = () => app.run<boolean>(`return !!document.querySelector(".menu")`);
const menuClosed = () => app.until("menu to close", `return !document.querySelector(".menu")`);
const barsHidden = () => app.run<boolean>(`return document.querySelector(".ver-top-bar")?.classList.contains("is-hidden") ?? false`);
const highlightBarOpen = () => app.run<boolean>(`return !document.querySelector(".ver-action-bar.is-highlight")?.classList.contains("is-hidden")`);
const sheetOpen = () => app.run<boolean>(`return !!document.querySelector(".ver-sheet")`);

async function waitMenuSettled() {
  let last = "";
  await expect.poll(async () => {
    await sleep(120);
    const now = await app.run<string>(`
      const menu = document.querySelector(".menu");
      return menu ? JSON.stringify(menu.getBoundingClientRect().toJSON()) : "";`);
    if (now && now === last) return true;
    last = now;
    return false;
  }).toBe(true);
}

async function openMore(press: (place: Place) => Promise<void>) {
  const more = await app.until<Place>("More button", `return testing.control("More")`);
  await press(more);
  await waitMenuSettled();
}

async function centerOf(selector: string): Promise<Place> {
  return app.until<Place>(selector, `
    const r = document.querySelector(${JSON.stringify(selector)})?.getBoundingClientRect();
    return r?.width && { x: r.left + r.width / 2, y: r.top + r.height / 2 };`);
}

async function key(name: string, code: number, text = "") {
  for (const type of ["keyDown", "keyUp"]) {
    await app.cdp("Input.dispatchKeyEvent", {
      type,
      key: name,
      code: name,
      windowsVirtualKeyCode: code,
      text: type === "keyDown" ? text : "",
    });
  }
}

it.each([
  ["epub", EPUB.file, "mouse"],
  ["epub", EPUB.file, "touch"],
  ["pdf", PDF.file, "mouse"],
  ["pdf", PDF.file, "touch"],
] as const)("dismisses reader More menu with one outside %s %s press and preserves interactions", async (kind, file, input) => {
  app = await openApp({ books: [file] });
  if (input === "touch") await app.cdp("Emulation.setTouchEmulationEnabled", { enabled: true });
  const press = (place: Place) => (input === "mouse" ? app.click(place) : app.tap(place));
  await app.openBook("Books/" + file, UNIQUE);

  // Create a highlight on UNIQUE so we can test outside presses landing on a highlight too.
  await app.locate(UNIQUE);
  if (input === "touch") {
    await app.run(`testing.selectByScript(${JSON.stringify(UNIQUE)})`);
  } else {
    await app.select(UNIQUE);
  }
  await press(await centerOf(".ver-action-bar.is-selection .ver-highlight"));
  await app.until("highlight created", `return Object.keys(testing.highlights()).length === 1`);

  // Find a safe plain-text spot clear of the highlight and clear of the menu.
  const plainText = await app.run<Place | null>(`
    const frame = document.querySelector(".ver-book iframe");
    const doc = frame?.contentDocument ?? document;
    const offX = frame?.getBoundingClientRect().left ?? 0;
    const offY = frame?.getBoundingClientRect().top ?? 0;
    const bar = document.querySelector(".ver-top-bar").getBoundingClientRect();
    const bottom = document.querySelector(".ver-bottom-chrome").getBoundingClientRect();
    const hlBoxes = [...doc.querySelectorAll("[data-highlight]")].map(el => el.getBoundingClientRect());
    const root = frame ? doc.body : doc.querySelector(".ver-book");
    const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const range = doc.createRange();
    while (walker.nextNode()) {
      const node = walker.currentNode;
      if (!node.data.trim() || node.data.includes(${JSON.stringify(UNIQUE)})) continue;
      range.selectNodeContents(node);
      for (const r of range.getClientRects()) {
        const x = r.left + Math.min(18, r.width / 2);
        const y = (r.top + r.bottom) / 2;
        if (r.width < 16 || y + offY < bar.bottom + 12 || y + offY > bottom.top - 12) continue;
        if (hlBoxes.some(b => x >= b.left - 4 && x <= b.right + 4 && y >= b.top - 4 && y <= b.bottom + 4)) continue;
        if (x + offX > innerWidth - 260) continue; // stay clear of the right-aligned More menu
        return { x: x + offX, y: y + offY };
      }
    }
    return null;`);
  expect(plainText, `${kind} plain text point`).not.toBeNull();

  // 1. Plain book text: first press dismisses menu only; second hides bars; third shows bars again.
  await openMore(press);
  await press(plainText!);
  await menuClosed();
  expect(await barsHidden()).toBe(false);
  expect(await app.selectedText()).toBe("");
  await press(plainText!);
  await expect.poll(barsHidden).toBe(true);
  await press(plainText!);
  await expect.poll(barsHidden).toBe(false);

  // 2. Highlight in book: first press dismisses menu only; second opens highlight bar.
  const hlSpot = await app.run<Place>(`
    const frame = document.querySelector(".ver-book iframe");
    const doc = frame?.contentDocument ?? document;
    const offX = frame?.getBoundingClientRect().left ?? 0;
    const offY = frame?.getBoundingClientRect().top ?? 0;
    const r = doc.querySelector("[data-highlight]").getBoundingClientRect();
    return { x: r.left + Math.min(16, r.width / 2) + offX, y: (r.top + r.bottom) / 2 + offY };`);
  await openMore(press);
  await press(hlSpot);
  await menuClosed();
  expect(await highlightBarOpen()).toBe(false);
  await press(hlSpot);
  await expect.poll(highlightBarOpen).toBe(true);
  await press(plainText!);
  await expect.poll(highlightBarOpen).toBe(false);

  // 3. Toolbar Appearance button: first press dismisses menu only; second opens Appearance sheet.
  const appearanceBtn = await centerOf('[aria-label="Appearance"]');
  await openMore(press);
  await press(appearanceBtn);
  await menuClosed();
  expect(await sheetOpen()).toBe(false);
  await press(appearanceBtn);
  await app.sheet();
  await press(await centerOf('.ver-sheet [aria-label="Close"]'));
  await app.noSheet();

  // 4. More button itself: first press dismisses menu only (does not reopen); second reopens.
  const moreBtn = await centerOf('[aria-label="More"]');
  await openMore(press);
  await press(moreBtn);
  await menuClosed();
  await sleep(150);
  expect(await menuOpen()).toBe(false);
  await press(moreBtn);
  await waitMenuSettled();

  // 5. Escape closes the menu.
  await expect.poll(async () => {
    await key("Escape", 27);
    return menuOpen();
  }).toBe(false);

  // 6. Position slider: first press dismisses menu only without jumping position.
  const sliderPosBefore = await app.run<string>(`return document.querySelector(".ver-percent").textContent`);
  const sliderTarget = await app.run<Place>(`
    const r = document.querySelector(".ver-position-track").getBoundingClientRect();
    return { x: r.left + r.width * 0.75, y: r.top + r.height / 2 };`);
  await openMore(press);
  await press(sliderTarget);
  await menuClosed();
  await sleep(150);
  expect(await app.run<string>(`return document.querySelector(".ver-percent").textContent`)).toBe(sliderPosBefore);

  // 7. Item click works.
  await openMore(press);
  await press(await app.until<Place>("Favorite menu item", `return testing.control("Favorite")`));
  await menuClosed();
  await expect.poll(() => app.run<boolean>(`
    return app.workspace.getLeavesOfType("vault-ebook-reader")[0].view.reader.favorite === true;`)).toBe(true);

  // 8. Keyboard access: Enter on focused More opens menu anchored near the More button (not near 0,0).
  if (input === "mouse") await app.mouse("mouseMoved", { x: 0, y: 0 });
  await app.run(`document.querySelector('[aria-label="More"]').focus()`);
  await key("Enter", 13, "\r");
  await waitMenuSettled();
  const anchored = await app.run<{ ok: boolean; moreRect: DOMRect; menuRect: DOMRect }>(`
    const moreRect = document.querySelector('[aria-label="More"]').getBoundingClientRect();
    const menuRect = document.querySelector(".menu").getBoundingClientRect();
    const ok = menuRect.left > 40 && Math.abs(menuRect.top - moreRect.bottom) < 60;
    return { ok, moreRect: moreRect.toJSON(), menuRect: menuRect.toJSON() };`);
  expect(anchored.ok, JSON.stringify(anchored)).toBe(true);
  await key("ArrowDown", 40);
  await key("Enter", 13, "\r");
  await menuClosed();
  await expect.poll(() => app.run<string | null>(`
    return app.workspace.getLeavesOfType("vault-ebook-reader")[0].view.reader.shelf;`)).toBe("to-read");

  // 9. Obsidian's own header More options menu remains untouched and works.
  await app.press("More options");
  const headerMenu = await app.until<string>("header menu", `return document.querySelector(".menu")?.innerText`);
  expect(headerMenu).toContain("Rename");
  await expect.poll(async () => {
    await key("Escape", 27);
    return menuOpen();
  }).toBe(false);
});

it.each([
  ["phone", "epub", EPUB.file],
  ["phone", "pdf", PDF.file],
  ["tablet", "epub", EPUB.file],
  ["tablet", "pdf", PDF.file],
] as const)("dismisses reader More menu on emulated %s for %s with actual book taps", async (device, kind, file) => {
  app = await openApp({ books: [file] });
  await app.emulateMobile(device);
  await app.openBook("Books/" + file, UNIQUE);
  await app.locate(UNIQUE);

  const openMore = async () => {
    await app.press("More");
    await waitMenuSettled();
  };

  // Pick a plain-text spot above the open menu sheet.
  await openMore();
  const tapPoint = await app.run<Place | null>(`
    const menu = document.querySelector(".menu").getBoundingClientRect();
    const bar = document.querySelector(".ver-top-bar").getBoundingClientRect();
    const frame = document.querySelector(".ver-book iframe");
    const offX = frame?.getBoundingClientRect().left ?? 0;
    const offY = frame?.getBoundingClientRect().top ?? 0;
    const doc = frame?.contentDocument ?? document;
    const root = frame ? doc.body : doc.querySelector(".ver-book");
    const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const range = doc.createRange();
    while (walker.nextNode()) {
      const node = walker.currentNode;
      if (!node.data.trim()) continue;
      range.selectNodeContents(node);
      for (const r of range.getClientRects()) {
        const x = r.left + Math.min(18, r.width / 2) + offX;
        const y = (r.top + r.bottom) / 2 + offY;
        const inMenu = x >= menu.left - 4 && x <= menu.right + 4 && y >= menu.top - 4 && y <= menu.bottom + 4;
        if (r.width >= 16 && y > bar.bottom + 12 && y < innerHeight - 80 && !inMenu) return { x, y };
      }
    }
    return null;`);
  expect(tapPoint, `${device} ${kind} tap point`).not.toBeNull();

  // First tap dismisses menu only; second hides bars; third shows bars again.
  await app.tap(tapPoint!);
  await menuClosed();
  expect(await barsHidden()).toBe(false);
  await app.tap(tapPoint!);
  await expect.poll(barsHidden).toBe(true);
  await app.tap(tapPoint!);
  await expect.poll(barsHidden).toBe(false);

  // Item activation works on mobile emulation.
  await openMore();
  await app.press("Favorite");
  await menuClosed();
  await expect.poll(() => app.run<boolean>(`
    return app.workspace.getLeavesOfType("vault-ebook-reader")[0].view.reader.favorite === true;`)).toBe(true);

  // Synchronous slide-out follow-up press regression (phone sheet animates out after onHide).
  if (device === "phone") {
    await openMore();
    expect(await app.run(`
      const target = document.querySelector('[aria-label="Appearance"]');
      const press = type => target.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, pointerType: "touch" }));
      return [press("pointerdown"), press("pointerup"), press("pointerdown")];
    `)).toEqual([false, false, true]);
    await menuClosed();

    await openMore();
    expect(await app.run(`
      const item = [...document.querySelectorAll(".menu .menu-item")].find(el => el.textContent.includes("To Read"));
      item.click();
      return document.querySelector('[aria-label="Appearance"]')
        .dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true, pointerType: "touch" }));
    `)).toBe(true);
  }
});
