import type { Place } from "../contract";
import type { slider } from "../ui";

// Allow for the touch movement threshold before the browser delivers a drag.
const mouseStep = 8;
const touchStep = 12;

/** Keep page selection independent of both range steps and the track's pixel count. */
export function pdfPosition(
  { control, input, track, thumb }: ReturnType<typeof slider>,
  place: () => Place | null,
  preview: (pos: number, from: Place, page?: number) => void,
  commit: (target: number, from: Place) => void,
  cancel: () => void,
) {
  control.classList.add("ver-pdf-position");
  input.step = "any";
  let drag: {
    id: number; from: Place; page: NonNullable<Place["page"]>;
    start: number; step: number; mode: "fine" | "thumb" | "track"; pos: number;
    number?: number; samples: { x: number; time: number }[];
  } | null = null;

  function move(event: PointerEvent) {
    if (!drag || drag.id !== event.pointerId) return;
    const { left, width } = track.getBoundingClientRect();
    if (!width) return;
    const { from, page, start, samples } = drag;
    const dx = event.clientX - start;
    if (drag.mode === "fine") {
      // Measure at least 36px at 600px/s. Keep one sample before the
      // window for sparse input, charging its full elapsed time.
      const now = event.timeStamp;
      while (samples.length > 1 && samples[1]!.time < now - 60) samples.shift();
      const fast = samples.some(({ x, time }) => {
        const elapsed = now - time;
        return elapsed > 0 && Math.abs(event.clientX - x) >= Math.max(36, elapsed * 0.6);
      });
      // A sweep after a hold can arrive as one move with no timing
      // information about when motion began. Require a large displacement.
      const last = samples.at(-1)!;
      const leap = Math.abs(event.clientX - last.x) >= Math.max(64, width / 2);
      if (fast || leap) drag.mode = "track";
      // Keep only the final position in a batch with a shared timestamp.
      if (last.time === now) last.x = event.clientX;
      else samples.push({ x: event.clientX, time: now });
    }
    if (drag.mode === "fine") {
      const number = Math.max(1, Math.min(page.total, page.number + Math.round(dx / drag.step)));
      drag.number = number;
      drag.pos = number === page.number ? from.pos : (number - 1) / page.total;
    } else {
      // On short books the thumb still moves from where it was grabbed.
      // Only a track press or a sweep out of fine mode seeks absolutely.
      const pos = drag.mode === "thumb" ? from.pos + dx / width : (event.clientX - left) / width;
      drag.number = drag.mode === "thumb" && dx === 0 ? page.number : undefined;
      drag.pos = Math.max(0, Math.min(1, pos));
    }
    preview(drag.pos, from, drag.number);
  }

  control.addEventListener("pointerdown", event => {
    if (drag || !event.isPrimary || event.button !== 0) return;
    const from = place();
    const page = from?.page;
    if (!from || !page) return;
    event.preventDefault();
    control.setPointerCapture(event.pointerId);
    input.focus({ preventScroll: true });
    const { width } = track.getBoundingClientRect();
    const grip = thumb.getBoundingClientRect();
    const offset = Math.abs(event.clientX - (grip.left + grip.width / 2));
    const step = event.pointerType === "touch" ? touchStep : mouseStep;
    const fine = offset <= 16 && page.total * step > width;
    drag = {
      id: event.pointerId, from, page, start: event.clientX, step,
      samples: [{ x: event.clientX, time: event.timeStamp }],
      mode: fine ? "fine" : offset <= grip.width / 2 ? "thumb" : "track", pos: from.pos,
    };
    move(event);
  });
  control.addEventListener("pointermove", move);
  control.addEventListener("pointerup", event => {
    if (!drag || drag.id !== event.pointerId) return;
    move(event);
    const { pos, from, number, page } = drag;
    drag = null;
    if (number ? number === page.number : pos === from.pos) cancel();
    else commit(pos, from);
  });
  const abort = (event: PointerEvent) => {
    if (drag?.id !== event.pointerId) return;
    drag = null;
    cancel();
  };
  control.addEventListener("pointercancel", abort);
  control.addEventListener("lostpointercapture", abort);
  input.addEventListener("keydown", event => {
    if (drag) {
      event.preventDefault();
      if (event.key === "Escape") {
        drag = null;
        cancel();
      }
      return;
    }
    const from = place();
    if (!from?.page) return;
    const { number, total } = from.page;
    const delta = event.key === "ArrowRight" || event.key === "ArrowUp" ? 1
      : event.key === "ArrowLeft" || event.key === "ArrowDown" ? -1 : 0;
    if (!delta || total === 1) return;
    event.preventDefault();
    if (number + delta < 1 || number + delta > total) return;
    const pos = (number + delta - 1) / total;
    preview(pos, from, number + delta);
    commit(pos, from);
  });
}
