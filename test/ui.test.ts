// @vitest-environment jsdom
// What needs no real layout. test/engines/ui.engine.ts has the rest.
import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import {
  COLORS, createHighlightLayer, drawIconsWith, iconButton, isolateTouch, mergeLines, openSheet, roomOf, segmented, setRoom, slider, type Box, type SheetOptions,
} from "../src/ui";
import { random } from "./fixtures/text.ts";

const box = (left: number, top: number, right: number, bottom: number): Box => ({ left, top, right, bottom });

describe("mergeLines", () => {
  it("joins the pieces of a line in any order, and keeps lines apart", () => {
    expect(mergeLines([box(50, 0, 100, 20), box(0, 24, 80, 44), box(0, 0, 50, 20)]))
      .toEqual([box(0, 0, 100, 20), box(0, 24, 80, 44)]);
  });

  it("takes a superscript into its line, not the line above", () => {
    // Lines 20 apart with boxes 23 tall; the superscript reaches into the line above.
    const lines = mergeLines([box(0, 0, 200, 23), box(0, 20, 100, 43), box(100, 16, 106, 30), box(106, 20, 200, 43)]);
    expect(lines).toHaveLength(2);
    expect(lines[1]).toMatchObject({ left: 0, right: 200, bottom: 43 });
    expect(lines[0]!.bottom).toBe(lines[1]!.top);
  });

  it("leaves no overlap between tight lines", () => {
    const lines = mergeLines([box(0, 0, 100, 24), box(0, 20, 100, 44), box(0, 40, 60, 64)]);
    expect(lines).toEqual([box(0, 0, 100, 22), box(0, 22, 100, 42), box(0, 42, 60, 64)]);
  });

  it("leaves no overlap between tight lines in columns that aren't level", () => {
    const pieces = [box(0, 0, 100, 24), box(0, 20, 100, 44), box(150, 1, 250, 22), box(150, 21, 250, 42)];
    for (const gap of [0.25, 1]) {
      expect(mergeLines(pieces, { gap }))
        .toEqual([box(0, 0, 100, 22), box(150, 1, 250, 21.5), box(0, 22, 100, 44), box(150, 21.5, 250, 42)]);
    }
  });

  it("never leaves an overlap, whatever the boxes", () => {
    const next = random(3);
    const between = (from: number, to: number) => from + Math.floor(next() * (to - from));
    for (let i = 0; i < 3000; i++) {
      const pieces = Array.from({ length: between(2, 12) }, () => {
        const left = between(0, 200), top = between(0, 100);
        return box(left, top, left + between(1, 120), top + between(5, 40));
      });
      const lines = mergeLines(pieces, { gap: i % 2, vertical: i % 3 === 0 });
      const overlaps = lines.flatMap((a, k) => lines.slice(k + 1).filter(b =>
        a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom).map(b => [a, b]));
      expect(overlaps, JSON.stringify(pieces)).toEqual([]);
    }
  });

  it("doesn't fill the space between columns, but fills words if asked", () => {
    const pieces = [box(0, 0, 100, 10), box(130, 4, 230, 14), box(104, 0, 110, 10)];
    expect(mergeLines(pieces)).toHaveLength(3);
    expect(mergeLines(pieces, { gap: 1 })).toEqual([box(0, 0, 110, 10), box(130, 4, 230, 14)]);
  });

  it("doesn't join two lines of a column through a line of the next column", () => {
    // The right column's line is a little taller, and has the middles of both left ones within its height.
    const left = [box(0, 0, 60, 20), box(60, 0, 100, 20), box(0, 18, 50, 38), box(50, 18, 100, 38)];
    const right = [box(110, 6, 210, 32)];
    for (const pieces of [[...left, ...right], [...right, ...left].reverse()]) {
      const lines = mergeLines(pieces, { gap: 0.25 });
      expect(lines).toEqual([box(0, 0, 100, 19), box(110, 6, 210, 32), box(0, 19, 100, 38)]);
      expect(mergeLines(pieces.map(({ left, top, right, bottom }) => box(top, left, bottom, right)), { vertical: true })).toHaveLength(3);
    }
  });

  // The taller line on either side, near enough to be joined, and the others whole or in pieces.
  it.each<[string, Box[], Box[]]>([
    ["whole", [box(0, 6, 100, 32)], [box(106, 0, 206, 20), box(106, 18, 206, 38)]],
    ["in pieces", [box(0, 6, 40, 32), box(44, 6, 100, 32)],
      [box(106, 0, 140, 20), box(143, 0, 206, 20), box(106, 18, 120, 38), box(122, 18, 206, 38)]],
    ["with a first word that has nothing above it", [box(0, 6, 100, 32)],
      [box(126, 0, 206, 20), box(106, 18, 122, 38), box(125, 18, 206, 38)]],
    ["with a superscript in the taller line", [box(0, 6, 40, 32), box(40, 3, 48, 17), box(48, 6, 100, 32)],
      [box(106, 0, 206, 20), box(106, 18, 206, 38)]],
  ])("keeps two lines apart that are both near a taller one: %s", (_, tall, column) => {
    const mirror = ({ left, top, right, bottom }: Box) => box(206 - right, top, 206 - left, bottom);
    const turn = ({ left, top, right, bottom }: Box) => box(top, left, bottom, right);
    const order = (boxes: Box[]) => boxes.sort((a, b) => a.top - b.top || a.left - b.left);
    const first = Math.min(...column.filter(({ top }) => top === 0).map(({ left }) => left));
    const expected = [box(first, 0, 206, 19), box(0, Math.min(...tall.map(({ top }) => top)), 100, 32), box(106, 19, 206, 38)];
    for (const pieces of [[...tall, ...column], [...column, ...tall].reverse()]) {
      expect(mergeLines(pieces)).toEqual(expected);
      expect(order(mergeLines(pieces.map(mirror)))).toEqual(order(expected.map(mirror)));
      expect(order(mergeLines(pieces.map(turn), { vertical: true }))).toEqual(order(expected.map(turn)));
    }
  });

  it("keeps a line whole that starts with a superscript", () => {
    expect(mergeLines([box(0, 0, 6, 12), box(6, 3, 100, 26), box(100, 14, 106, 28), box(106, 3, 200, 26)]))
      .toEqual([box(0, 0, 200, 28)]);
  });

  it("doesn't join lines through a large initial", () => {
    const lines = mergeLines([box(0, 0, 30, 60), box(30, 0, 200, 20), box(30, 20, 200, 40), box(30, 40, 200, 60), box(0, 60, 200, 80)]);
    expect(lines).toHaveLength(5);
  });

  it("handles lines that run down the screen", () => {
    expect(mergeLines([box(40, 0, 60, 100), box(40, 100, 60, 180), box(16, 0, 36, 50)], { vertical: true }))
      .toEqual([box(16, 0, 36, 50), box(40, 0, 60, 180)]);
  });

  it("drops empty boxes", () => {
    expect(mergeLines([box(0, 0, 0, 20), box(5, 5, 50, 5)])).toEqual([]);
  });
});

describe("the highlight layer", () => {
  it("draws, replaces, removes and cleans up", () => {
    const parent = document.body.appendChild(document.createElement("div"));
    const layer = createHighlightLayer(parent);
    const drawn = (id: string) => parent.querySelectorAll<HTMLElement>(`[data-highlight="${id}"]`);
    layer.draw("a", "yellow", [box(10, 20, 110, 40), box(10, 44, 60, 64)]);
    layer.draw("b", "blue", [box(0, 0, 5, 5)]);
    expect(drawn("a")).toHaveLength(2);
    expect(drawn("a")[0]!.style).toMatchObject({ left: "10px", top: "20px", width: "100px", height: "20px" });
    expect(layer.element.style.pointerEvents).toBe("none");
    layer.draw("a", "yellow", [box(0, 0, 1, 1)]);
    expect(drawn("a")).toHaveLength(1);
    layer.remove("a");
    layer.remove("unknown");
    expect(drawn("a")).toHaveLength(0);
    expect(drawn("b")).toHaveLength(1);
    layer.clear();
    expect(layer.element.children).toHaveLength(0);
    layer.destroy();
    expect(parent.children).toHaveLength(0);
  });
});

describe("isolateTouch", () => {
  it("keeps touches from the parents until undone, but not from the element", () => {
    const parent = document.createElement("div");
    const element = parent.appendChild(document.createElement("div"));
    const outside = vi.fn(), inside = vi.fn();
    parent.addEventListener("touchstart", outside);
    element.addEventListener("touchstart", inside);
    const undo = isolateTouch(element);
    const touch = () => element.dispatchEvent(new Event("touchstart", { bubbles: true }));
    touch();
    expect(element.dataset.ignoreSwipe).toBe("true");
    expect([inside.mock.calls.length, outside.mock.calls.length]).toEqual([1, 0]);
    undo();
    touch();
    expect(element.dataset.ignoreSwipe).toBeUndefined();
    expect(outside).toHaveBeenCalledOnce();
  });
});

it("has the colours of highlights in CSS as they are in TypeScript", () => {
  const css = readFileSync("src/ui/colors.css", "utf8");
  expect(Object.fromEntries([...css.matchAll(/--ver-(\w+): (#\w+)/g)].map(([, name, value]) => [name, value]))).toEqual(COLORS);
});

it("tells the views how much room the bars take", () => {
  const container = document.createElement("div");
  expect(roomOf(container)).toEqual({ top: 0, bottom: 0 });
  setRoom(container, { top: 103.5, bottom: 90 });
  expect(roomOf(container)).toEqual({ top: 103.5, bottom: 90 });
});

describe("controls", () => {
  it("gives an icon button its label, icon and state", () => {
    drawIconsWith((parent, name) => { parent.dataset.icon = name; });
    const onClick = vi.fn();
    const button = iconButton(document.body, { icon: "search", label: "Search", onClick });
    expect(button.element.getAttribute("aria-label")).toBe("Search");
    expect(button.element.dataset.icon).toBe("search");
    expect(button.element.hasAttribute("aria-pressed")).toBe(false);
    button.element.click();
    expect(onClick).toHaveBeenCalledOnce();
    button.set("x", "Stop searching");
    button.setPressed(true);
    expect(button.element.getAttribute("aria-label")).toBe("Stop searching");
    expect(button.element.getAttribute("aria-pressed")).toBe("true");
    drawIconsWith(() => {});
  });

  it("offers one of a few, and tells only of what the owner chooses", () => {
    const onChange = vi.fn();
    const make = () => segmented(document.body, { label: "Theme", choices: [{ value: "a", label: "A" }, { value: "b", label: "B" }], value: "a", onChange });
    const [first, second] = [make(), make()];
    const chosen = ({ element }: typeof first) => element.querySelector<HTMLInputElement>(":checked")?.value;
    first.element.querySelectorAll("input")[1]!.click();
    expect(onChange.mock.calls).toEqual([["b"]]);
    expect([chosen(first), chosen(second)]).toEqual(["b", "a"]); // each is a group of its own
    first.set("a");
    expect(chosen(first)).toBe("a");
    expect(onChange).toHaveBeenCalledOnce();
  });

  it("says a slider's value in words, while it moves and once it is let go", () => {
    const [onInput, onChange] = [vi.fn(), vi.fn()];
    const { element, input, set } = slider(document.body, {
      label: "Size", min: 0.5, max: 3, step: 0.1, value: 1, format: value => `${Math.round(value * 100)} %`, onInput, onChange,
    });
    expect(element.textContent).toBe("Size100 %");
    input.value = "1.5";
    input.dispatchEvent(new Event("input"));
    expect([onInput.mock.calls, onChange.mock.calls]).toEqual([[[1.5]], []]);
    expect(input.getAttribute("aria-valuetext")).toBe("150 %");
    input.dispatchEvent(new Event("change"));
    expect(onChange.mock.calls).toEqual([[1.5]]);
    set(2);
    expect(element.textContent).toBe("Size200 %");
    expect(onInput).toHaveBeenCalledOnce();
  });
});

describe("a sheet", () => {
  const show = (options: Partial<SheetOptions> = {}) => openSheet(document.body, { title: "Comment", content: () => {}, ...options });
  const press = (key: string) => (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  const sheets = () => document.querySelectorAll(".ver-sheet").length;

  it("takes the focus and gives it back", async () => {
    const before = document.body.appendChild(document.createElement("button"));
    before.focus();
    const onClose = vi.fn();
    let field!: HTMLTextAreaElement;
    const sheet = show({ onClose, content: body => (field = body.appendChild(document.createElement("textarea"))) });
    expect(document.activeElement).toBe(field);
    expect(sheet.element.getAttribute("role")).toBe("dialog");
    expect(await sheet.close()).toBe(true);
    expect(document.activeElement).toBe(before);
    expect(onClose).toHaveBeenCalledOnce();
    sheet.destroy(); // again does nothing
    expect(await sheet.close()).toBe(true);
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("keeps Tab inside, and takes the radio buttons of a group for one stop", () => {
    vi.spyOn(Element.prototype, "getClientRects").mockReturnValue([{}] as unknown as DOMRectList); // jsdom lays nothing out
    const choose = (body: HTMLElement, label: string, value: string) =>
      segmented(body, { label, value, choices: ["a", "b", "c"].map(value => ({ value, label: value })), onChange: () => {} }).element;
    let [theme, field, align]: HTMLElement[] = [];
    const sheet = show({
      content(body) {
        theme = choose(body, "Theme", "b");
        field = body.appendChild(document.createElement("textarea"));
        align = choose(body, "Align", "a"); // the last stop, though two more buttons follow in it
      },
    });
    const tab = (shiftKey = false) => {
      const event = new KeyboardEvent("keydown", { key: "Tab", shiftKey, bubbles: true, cancelable: true });
      document.activeElement!.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(true);
      return document.activeElement;
    };
    const radio = (group: HTMLElement | undefined, at: number) => group!.querySelectorAll("input")[at]!;
    const close = sheet.element.querySelector("button");
    const stops = [close, radio(theme, 1), field, radio(align, 0)];
    expect(document.activeElement).toBe(sheet.element);
    expect([tab(), tab(), tab(), tab(), tab()]).toEqual([...stops, close]);
    expect([tab(true), tab(true), tab(true), tab(true)]).toEqual([...stops].reverse());
    // From one that isn't chosen, and in a group without a choice, Tab leaves the group as well.
    radio(align, 1).focus();
    expect(tab()).toBe(close);
    radio(align, 0).checked = false;
    expect(tab(true)).toBe(radio(align, 2));
    expect(tab()).toBe(close);
    sheet.destroy();
    vi.restoreAllMocks();
  });

  it("closes the one on top with Escape, unless something above it took the key", async () => {
    show();
    show({ content: body => body.appendChild(document.createElement("input")) });
    const take = (event: Event) => event.preventDefault();
    window.addEventListener("keydown", take, { capture: true });
    press("Escape");
    window.removeEventListener("keydown", take, { capture: true });
    await Promise.resolve();
    expect(sheets()).toBe(2);
    press("Escape");
    await vi.waitFor(() => expect(sheets()).toBe(1));
    press("Escape");
    await vi.waitFor(() => expect(sheets()).toBe(0));
  });

  it("closes with a tap beside it, but not at the end of a drag out of it", async () => {
    const sheet = show();
    const beside = document.querySelector<HTMLElement>(".ver-sheet-beside")!;
    sheet.body.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    beside.click();
    await Promise.resolve();
    expect(sheets()).toBe(1);
    beside.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    beside.click();
    await vi.waitFor(() => expect(sheets()).toBe(0));
  });

  it.each([
    ["says no", async () => false],
    ["fails", async () => { throw new Error("disk full"); }],
    ["fails at once", () => { throw new Error("disk full"); }],
  ])("stays while beforeClose %s, and can be closed later", async (_name, refuse) => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const beforeClose = vi.fn<() => boolean | Promise<boolean>>(refuse);
    const sheet = show({ beforeClose });
    const [first, second] = [sheet.close(), sheet.close()];
    expect([await first, await second]).toEqual([false, false]);
    expect(beforeClose).toHaveBeenCalledOnce(); // one question for both
    expect(sheets()).toBe(1);
    beforeClose.mockImplementation(() => true);
    expect(await sheet.close()).toBe(true);
    expect(sheets()).toBe(0);
  });

  it("goes without asking when its owner is gone", () => {
    const beforeClose = vi.fn(() => false);
    show({ beforeClose }).destroy();
    expect(sheets()).toBe(0);
    expect(beforeClose).not.toHaveBeenCalled();
  });
});
