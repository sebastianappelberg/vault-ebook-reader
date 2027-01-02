// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { pdfPosition } from "../src/shell/pdf-position";
import { slider } from "../src/ui";

type Sample = [ms: number, x: number];

function drag(pointerType: string, samples: Sample[]) {
  const bar = slider(document.createElement("div"), {
    label: "Position", min: 0, max: 1000, value: 0, step: 1, format: String,
  });
  bar.control.setPointerCapture = vi.fn();
  bar.track.getBoundingClientRect = () => new DOMRect(0, 0, 252, 4);
  bar.thumb.getBoundingClientRect = () => new DOMRect(-10, -8, 20, 20);
  const from = { at: "page=1&char=0", pos: 0, page: { number: 1, total: 2003 }, chapter: null };
  const previews: number[] = [];
  const commit = vi.fn();
  pdfPosition(bar, () => from, pos => previews.push(pos), commit, vi.fn());
  function send(type: string, [timeStamp, clientX]: Sample) {
    const event = new PointerEvent(type, { pointerType, pointerId: 1, isPrimary: true, clientX, button: 0 });
    Object.defineProperty(event, "timeStamp", { value: timeStamp });
    bar.control.dispatchEvent(event);
  }
  send("pointerdown", [0, 0]);
  for (const sample of samples) send("pointermove", sample);
  send("pointerup", samples.at(-1)!);
  expect(commit).toHaveBeenCalledOnce();
  return { previews, pos: commit.mock.calls[0]![0] };
}

describe.each(["touch", "mouse"])("PDF position by %s", pointer => {
  const step = pointer === "touch" ? 12 : 8;

  it.each([1, 2, 4, 8])("moves two pages in 66 ms delivered in %i samples", count => {
    const { previews, pos } = drag(pointer, Array.from({ length: count }, (_, i) =>
      [Math.floor(66 * (i + 1) / count), 2 * step * (i + 1) / count]));
    expect(Math.max(...previews)).toBe(2 / 2003);
    expect(pos).toBe(2 / 2003);
  });

  it.each([2, 4, 8, 16, 32])("stays fine over eight pages in 264 ms with %i samples", count => {
    const { previews, pos } = drag(pointer, Array.from({ length: count }, (_, i) =>
      [Math.floor(264 * (i + 1) / count), 8 * step * (i + 1) / count]));
    expect(Math.max(...previews)).toBe(8 / 2003);
    expect(pos).toBe(8 / 2003);
  });

  it("keeps a slow drag fine across a pause, sparse moves and batched events", () => {
    const { previews, pos } = drag(pointer, [
      [80, step], [600, step], [700, 2 * step], [700, 3 * step], [700, 4 * step], [716, 5 * step], [900, 7 * step], [1100, 8 * step],
    ]);
    expect(Math.max(...previews)).toBe(8 / 2003);
    expect(pos).toBe(8 / 2003);
  });

  it.each([0, 500])("seeks across the track after a %i ms hold", hold => {
    expect(drag(pointer, [[hold + 16, 20], [hold + 33, 40], [hold + 50, 60], [hold + 66, 80]]).pos).toBe(80 / 252);
    expect(drag(pointer, [[hold + 66, 252]]).pos).toBe(1);
  });
});
