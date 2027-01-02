// The pieces of src/ui among Obsidian's own styles, menus and keys. No part of the plugin is needed for it.
import { afterEach, beforeAll, expect, it } from "vitest";
import { openApp, type App } from "./app.ts";
import { bundlePart } from "./part.ts";

let app: App;
let ui: string;
beforeAll(async () => { ui = await bundlePart("ui/index.ts"); });
afterEach(() => { expect(app.errors).toEqual([]); });

const open = (wide: "center" | "side" = "center") => app.run(`${ui}
  window.log = [];
  part.drawIconsWith((parent, name) => { parent.append(document.querySelector(".svg-icon").cloneNode(true)); });
  part.openSheet(document.body, { title: "Appearance", wide: ${JSON.stringify(wide)}, onClose: () => window.log.push("closed"), content(body) {
    body.style.cssText = "display: flex; flex-direction: column; gap: 12px";
    part.segmented(body, { label: "Theme", choices: ["Obsidian", "Sepia", "Console"].map(label => ({ value: label, label })), value: "Obsidian", onChange: value => window.log.push(value) });
    part.slider(body, { label: "Size", min: 0.5, max: 3, step: 0.05, value: 1.2, format: value => Math.round(value * 100) + " %" });
    part.slider(body, { label: "Place", min: 0, max: 1, step: 0.001, value: 0, format: String, bare: true });
    const row = body.appendChild(document.createElement("div"));
    row.style.display = "flex";
    for (const label of ["Search", "Copy"]) part.iconButton(row, { icon: "x", label, onClick: () => window.log.push(label) }).setPressed(label === "Copy");
    const field = body.appendChild(document.createElement("textarea"));
    const done = body.appendChild(document.createElement("button"));
    done.className = "mod-cta";
    done.textContent = "Done";
    return field;
  } });`);
const log = () => app.run<string[]>(`return window.log`);
const small = () => app.run<string[]>(`return [...document.querySelectorAll(".ver-sheet :is(button, input)")]
  .filter(e => { const { width, height } = e.getBoundingClientRect(); return width < 44 || height < 44; }).map(e => e.outerHTML)`);

it("looks right on a computer, and gives way to a menu on top of it", async () => {
  app = await openApp();
  for (const wide of ["center", "side"] as const) {
    await open(wide);
    expect((await app.sheet()).narrow).toBe(false);
    expect(await small()).toEqual([]);
    await app.screenshot(`ui ${wide}`);
    await app.press("Sepia");
    await app.press("Search");
    expect(await log()).toEqual(["Sepia", "Search"]);
    if (wide === "side") {
      const key = async (name: string) => { for (const type of ["keyDown", "keyUp"]) await app.cdp("Input.dispatchKeyEvent", { type, key: name, code: name, windowsVirtualKeyCode: 27 }); };
      await app.run(`app.workspace.getLeavesOfType("file-explorer")[0].view.containerEl.querySelector(".nav-files-container")
        .dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 100, clientY: 200 }))`);
      await app.until("a menu", `return document.querySelector(".menu")`);
      await expect.poll(async () => {
        await key("Escape"); // Obsidian needs a moment before a new menu hears it
        return app.run(`return document.querySelectorAll(".menu").length`);
      }).toBe(0);
      await new Promise(resolve => setTimeout(resolve, 300));
      await app.sheet(); // still there
      await key("Escape");
    } else await app.press("Close");
    await app.noSheet();
  }
});

it.each(["phone", "tablet"] as const)("is in reach on a %s, and swipes in it open no sidebar", async device => {
  app = await openApp();
  await app.emulateMobile(device);
  await open();
  const { narrow, left, top, bottom } = await app.sheet();
  expect(narrow).toBe(device === "phone");
  if (narrow) expect(bottom).toBe(844);
  expect(await small()).toEqual([]);
  await app.screenshot(`ui ${device}`);
  const sidebar = () => app.run<boolean>(`return !app.workspace.leftSplit.collapsed`);
  if (await sidebar()) await app.run(`app.workspace.leftSplit.collapse()`);
  await app.press("Console");
  await app.press("Copy");
  expect(await log()).toEqual(["Console", "Copy"]);
  await app.swipe({ x: left + 60, y: top + 30 }, { x: left + 320, y: top + 30 });
  await new Promise(resolve => setTimeout(resolve, 700));
  expect(await sidebar()).toBe(false);
  await app.swipe({ x: left + 60, y: top + 30 }, { x: left + 60, y: top + 230 });
  await app.noSheet();
});

it("centres both slider styles at each limit and halfway under host range styling", async () => {
  app = await openApp();
  await open();
  await app.sheet();
  await app.run(`
    const style = document.head.appendChild(document.createElement("style"));
    style.textContent = 'body input[type=range] { padding: 5px; border: 2px solid; margin: 4px; } body input[type=range]::-webkit-slider-thumb { width: 14px; margin-top: -6px; }';
  `);
  for (const label of ["Size", "Place"]) {
    const { left, width, y } = await app.run<{ left: number; width: number; y: number }>(`
      const r = document.querySelector('input[aria-label="${label}"]').getBoundingClientRect();
      return { left: r.left + 22, width: r.width - 44, y: r.top + r.height / 2 };`);
    for (const part of [0, 0.5, 1]) {
      const x = left + part * width;
      await app.click({ x, y });
      await expect.poll(() => app.run<number>(`
        const input = document.querySelector('input[aria-label="${label}"]');
        const rect = name => input.parentElement.querySelector(".ver-slider-" + name).getBoundingClientRect();
        const thumb = rect("thumb"), track = rect("track"), fill = rect("fill");
        return Math.max(Math.abs(thumb.left + thumb.width / 2 - ${x}), Math.abs(fill.right - ${x}),
          Math.abs(thumb.top + thumb.height / 2 - ${y}), Math.abs(track.top + track.height / 2 - ${y}));`)).toBeLessThan(0.2);
    }
  }
});
