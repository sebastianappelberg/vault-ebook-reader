// Draws pages on canvases, within a fixed amount of memory.
//
// An iPhone stops giving out canvases at a few hundred megabytes, for the whole app, and a freed canvas only
// counts as free once its size is zero. PDF.js needs some canvases of its own while it draws.

/** Pixels of one canvas. Safari allows 16.7 million. */
export const MAX_CANVAS = 8_000_000;
/** Pixels of all canvases of a view, including the one being drawn. Four bytes each: 96 MB. */
export const MAX_TOTAL = 24_000_000;
/** Pixels of the blurred whole page that lies under a sharp part of it. */
const COARSE = 2_000_000;

const MAX_GLYPHS = 100_000;

export interface Area { left: number; top: number; right: number; bottom: number }

/** A page on the screen, or near it. Lengths are CSS pixels. */
export interface Target {
  readonly number: number;
  readonly proxy: any;
  readonly element: HTMLElement;
  width: number;
  height: number;
  /** Optional crop rectangle in upright scale-1 points. Undefined means the full page. */
  crop?: Area;
  /** The part of the page that is on screen. Null if none is. */
  visible: Area | null;
  /** From the middle of the screen. */
  distance: number;
  canvas: Drawn | null;
  detail: Drawn | null;
  /** Where characters were printed: x and y in turn, in points of the upright page. Null until it was drawn. */
  glyphs: number[] | null;
  /** Drawing failed at this size and crop. Tried again at another, or when the page comes back. */
  failed: { width: number; crop: Area | null } | null;
}

interface Drawn { canvas: HTMLCanvasElement; area: Area; density: number; width: number; crop: Area | null }

interface Job { target: Target; kind: "canvas" | "detail"; drawn: Drawn; task: any; cancelled: boolean }

const pixels = ({ canvas }: Drawn) => canvas.width * canvas.height;
const covers = (outer: Area, inner: Area) =>
  outer.left <= inner.left + 1 && outer.top <= inner.top + 1 && outer.right >= inner.right - 1 && outer.bottom >= inner.bottom - 1;
const sameArea = (a: Area | null | undefined, b: Area | null | undefined) =>
  (!a && !b) || (!!a && !!b && Math.abs(a.left - b.left) < 0.5 && Math.abs(a.top - b.top) < 0.5
    && Math.abs(a.right - b.right) < 0.5 && Math.abs(a.bottom - b.bottom) < 0.5);

export interface PainterOptions {
  doc: Document;
  density(): number;
  /** After each attempt. The page is then on screen, or has failed. */
  onDone(target: Target, error: unknown): void;
}

export class Painter {
  private readonly options: PainterOptions;
  private targets: readonly Target[] = [];
  private job: Job | null = null;
  private running: Promise<void> = Promise.resolve();
  private stopped = false;

  constructor(options: PainterOptions) {
    this.options = options;
  }

  get busy() { return this.job !== null; }
  /** Resolves when nothing is being drawn. */
  get idle(): Promise<void> { return this.running; }

  /** Pixels in use now. */
  total(): number {
    let sum = this.job ? pixels(this.job.drawn) : 0;
    for (const { canvas, detail } of this.targets) sum += (canvas ? pixels(canvas) : 0) + (detail ? pixels(detail) : 0);
    return sum;
  }

  /** Drops any drawn canvas or in-flight job for `target` whose crop no longer matches `target.crop`. */
  syncCrop(target: Target) {
    if (this.job?.target === target && !sameArea(this.job.drawn.crop, target.crop)) this.cancel();
    if (target.canvas && !sameArea(target.canvas.crop, target.crop)) this.free(target, "canvas");
    if (target.detail && !sameArea(target.detail.crop, target.crop)) this.free(target, "detail");
  }

  /** Says which pages are wanted now. Pages that are left out must have been released. */
  update(targets: readonly Target[]) {
    this.targets = targets;
    for (const target of this.targets) this.syncCrop(target);
    const { job } = this;
    if (job) {
      const { target, kind, drawn } = job;
      const urgent = !target.visible && targets.some(other => other.visible && !other.canvas && !this.hasFailed(other));
      const recropped = !sameArea(drawn.crop, target.crop);
      const useless = kind === "detail" && (!target.visible || drawn.width !== target.width || recropped || !covers(drawn.area, target.visible));
      const resized = kind === "canvas" && (Math.abs(drawn.width - target.width) > 1 || recropped);
      if (!targets.includes(target) || urgent || useless || resized) this.cancel();
    }
    this.next();
  }

  release(target: Target) {
    if (this.job?.target === target) this.cancel();
    this.free(target, "canvas");
    this.free(target, "detail");
    target.failed = null;
    target.proxy.cleanup();
  }

  /** Draws everything again, and tries what failed. What is there stays until then. */
  redraw() {
    // No screen has this density, so all of it is out of date.
    if (this.job) this.job.drawn.density = NaN;
    for (const target of this.targets) {
      target.failed = null;
      for (const drawn of [target.canvas, target.detail]) if (drawn) drawn.density = NaN;
    }
    this.next();
  }

  destroy() {
    this.stopped = true;
    this.cancel();
    for (const target of this.targets) this.release(target);
    this.targets = [];
  }

  private free(target: Target, kind: "canvas" | "detail") {
    const drawn = target[kind];
    if (!drawn) return;
    drawn.canvas.remove();
    drawn.canvas.width = drawn.canvas.height = 0;
    target[kind] = null;
  }

  private cancel() {
    const { job } = this;
    if (!job || job.cancelled) return;
    job.cancelled = true;
    job.task?.cancel();
  }

  private hasFailed(target: Target) {
    return !!target.failed && Math.abs(target.failed.width - target.width) < 1 && sameArea(target.failed.crop, target.crop);
  }

  /** Whether the whole page fits in one canvas, sharp. */
  private fits({ width, height }: Target) { return width * height * this.options.density() ** 2 <= MAX_CANVAS; }

  /**
   * The most pixels that a page's canvas may have. All pages on screen can have as many at the same time, so
   * there is always room to draw each of them that well, and none that was drawn so has to give way to another.
   */
  private limit(target: Target, kind: "canvas" | "detail") {
    const share = Math.floor(MAX_TOTAL / Math.max(1, this.targets.filter(({ visible }) => visible).length));
    if (kind === "canvas" && this.fits(target)) return Math.min(MAX_CANVAS, share);
    const coarse = Math.min(COARSE, Math.floor(share / 4));
    return kind === "canvas" ? coarse : Math.min(MAX_CANVAS, share - coarse);
  }

  /** The size of a canvas for a part of a page, in whole pixels, never more than its limit. */
  private size(target: Target, kind: "canvas" | "detail", { left, top, right, bottom }: Area) {
    const limit = this.limit(target, kind);
    const [wide, high] = [(right - left) * this.options.density(), (bottom - top) * this.options.density()];
    const shrink = Math.min(1, Math.sqrt(limit / (wide * high)));
    // 800 pixels can come out as 799.9999999.
    const whole = (length: number) => Math.max(1, Math.floor(length * shrink + 1e-6));
    const width = Math.min(whole(wide), limit);
    const height = Math.min(whole(high), Math.floor(limit / width));
    return { width, height, pixels: width * height };
  }

  /** Whether drawing it again would make it clearly sharper, or the screen's density has changed. */
  private isPoor(target: Target, kind: "canvas" | "detail") {
    const { area, density } = target[kind]!;
    return density !== this.options.density() || pixels(target[kind]!) < 0.8 * this.size(target, kind, area).pixels;
  }

  /** Makes room for a drawing by giving up another: a blurred copy stays, as large as there is room for. */
  private shrink(target: Target, kind: "canvas" | "detail", needed: number) {
    const drawn = target[kind];
    if (!drawn) return;
    const free = MAX_TOTAL - this.total();
    const size = Math.min(COARSE, free, free + pixels(drawn) - needed);
    const factor = Math.sqrt(Math.max(0, size) / pixels(drawn));
    const [width, height] = [Math.floor(drawn.canvas.width * factor), Math.floor(drawn.canvas.height * factor)];
    // Under a detail is the whole page already.
    if (kind === "canvas" && factor < 1 && width && height) {
      const canvas = this.options.doc.createElement("canvas");
      [canvas.width, canvas.height] = [width, height];
      canvas.getContext("2d", { alpha: false })?.drawImage(drawn.canvas, 0, 0, width, height);
      canvas.style.cssText = drawn.canvas.style.cssText;
      drawn.canvas.before(canvas);
      this.free(target, kind);
      target[kind] = { ...drawn, canvas };
    } else this.free(target, kind);
  }

  private next() {
    if (this.job || this.stopped) return;
    const density = this.options.density();
    const sorted = [...this.targets].sort((a, b) => Number(!a.visible) - Number(!b.visible) || a.distance - b.distance);
    const visible = sorted.filter(target => target.visible);
    const stale = (target: Target) =>
      !!target.canvas && (target.canvas.width !== target.width || !sameArea(target.canvas.crop, target.crop) || this.isPoor(target, "canvas"));
    const whole = (target: Target) => ({ left: 0, top: 0, right: target.width, bottom: target.height });

    // A part of the last zoom's sharpness would be in the wrong place.
    for (const target of this.targets) {
      if (target.detail && (!target.visible || target.detail.width !== target.width || !sameArea(target.detail.crop, target.crop) || this.fits(target))) {
        this.free(target, "detail");
      }
    }
    for (const target of visible) {
      if ((!target.canvas || !sameArea(target.canvas.crop, target.crop)) && !this.hasFailed(target)) {
        return this.start(target, "canvas", whole(target));
      }
    }
    for (const target of visible) {
      if (this.hasFailed(target) || this.fits(target)) continue;
      if (!target.detail || this.isPoor(target, "detail") || !covers(target.detail.area, target.visible!)) {
        return this.start(target, "detail", this.around(target));
      }
    }
    for (const target of visible) {
      if (stale(target) && !this.hasFailed(target)) return this.start(target, "canvas", whole(target));
    }
    for (const target of sorted) {
      if (target.visible || this.hasFailed(target) || (target.canvas && !stale(target))) continue;
      // Drawn ahead only if there is room without giving up something nearer.
      const needed = this.size(target, "canvas", whole(target)).pixels;
      const kept = this.targets.filter(other => other !== target && (other.visible || other.distance <= target.distance))
        .reduce((sum, { canvas, detail }) => sum + (canvas ? pixels(canvas) : 0) + (detail ? pixels(detail) : 0), 0);
      if (kept + needed + (target.canvas ? pixels(target.canvas) : 0) > MAX_TOTAL) return;
      return this.start(target, "canvas", whole(target));
    }
  }

  /** The visible part, and as much around it as a canvas can hold. */
  private around(target: Target): Area {
    const { visible, width, height } = target;
    const { left, top, right, bottom } = visible!;
    const density = this.options.density();
    let area = visible!;
    for (const margin of [0, 0.1, 0.2, 0.3]) {
      const [x, y] = [(right - left) * margin, (bottom - top) * margin];
      const larger = {
        left: Math.max(0, Math.floor(left - x)), top: Math.max(0, Math.floor(top - y)),
        right: Math.min(width, Math.ceil(right + x)), bottom: Math.min(height, Math.ceil(bottom + y)),
      };
      if (margin && (larger.right - larger.left) * (larger.bottom - larger.top) * density ** 2 > this.limit(target, "detail")) break;
      area = larger;
    }
    return area;
  }

  private start(target: Target, kind: "canvas" | "detail", area: Area) {
    const density = this.options.density();
    const size = this.size(target, kind, area);

    // Makes room, first from what is furthest away. A page keeps its old canvas until the new one is there,
    // unless there is no room for both.
    const full = () => this.total() + size.pixels > MAX_TOTAL;
    const furthest = [...this.targets].sort((a, b) => b.distance - a.distance);
    for (const other of furthest) if (full() && !other.visible && other !== target) this.free(other, "canvas");
    if (full()) this.shrink(target, kind, size.pixels);
    // Drawn when fewer pages were on screen, or at another size.
    for (const other of furthest) {
      for (const kind of ["detail", "canvas"] as const) {
        if (full() && other[kind] && pixels(other[kind]) > this.limit(other, kind)) this.shrink(other, kind, size.pixels);
      }
    }

    const canvas = this.options.doc.createElement("canvas");
    [canvas.width, canvas.height] = [size.width, size.height];
    Object.assign(canvas.style, {
      left: area.left + "px", top: area.top + "px", width: area.right - area.left + "px",
      height: area.bottom - area.top + "px", zIndex: kind === "detail" ? "1" : "0",
    });
    // The browser had taken it back. It is empty now.
    canvas.addEventListener("contextrestored", () => this.redraw());
    const drawn: Drawn = { canvas, area, density, width: target.width, crop: target.crop ? { ...target.crop } : null };
    const job: Job = this.job = { target, kind, drawn, task: null, cancelled: false };
    this.running = this.draw(job).then(() => null, (error: unknown) => error ?? new Error("Drawing failed")).then(error => {
      this.job = null;
      const staleCrop = !sameArea(drawn.crop, target.crop);
      if (error || job.cancelled || staleCrop || this.stopped) canvas.width = canvas.height = 0;
      if (this.stopped) return;
      if (!job.cancelled && !staleCrop) {
        if (error) {
          target.failed = { width: drawn.width, crop: drawn.crop ? { ...drawn.crop } : null };
          if (target.canvas && !sameArea(target.canvas.crop, target.crop)) this.free(target, "canvas");
          if (target.detail && !sameArea(target.detail.crop, target.crop)) this.free(target, "detail");
        } else {
          target.failed = null;
          this.free(target, kind);
          target[kind] = drawn;
          target.element.prepend(canvas);
        }
        this.options.onDone(target, error);
      }
      // What it took to draw is only kept for pages that may soon be drawn at another size.
      if (!target.visible) target.proxy.cleanup();
      this.next();
    });
  }

  private async draw(job: Job) {
    const { target, kind, drawn: { canvas, area, crop: drawnCrop } } = job;
    const canvasContext = canvas.getContext("2d", { alpha: false });
    if (!canvasContext) throw new Error("There is no memory left to draw this page");
    const viewport = target.proxy.getViewport({ scale: 1 });
    const crop = drawnCrop ?? { left: 0, top: 0, right: viewport.width, bottom: viewport.height };
    const cropW = Math.max(1e-3, crop.right - crop.left);
    const cropH = Math.max(1e-3, crop.bottom - crop.top);
    const scaleX = target.width / cropW;
    const scaleY = target.height / cropH;
    const x = canvas.width / (area.right - area.left);
    const y = canvas.height / (area.bottom - area.top);
    const printed: number[] = [];
    if (!target.glyphs && kind === "canvas") this.record(canvasContext, printed, cropW / canvas.width, cropH / canvas.height, crop.left, crop.top);
    job.task = target.proxy.render({
      canvasContext,
      viewport: target.proxy.getViewport({ scale: scaleX * x }),
      // Fills the canvas exactly, although its size is a whole number.
      transform: [1, 0, 0, (scaleY * y) / (scaleX * x), -(crop.left * scaleX + area.left) * x, -(crop.top * scaleY + area.top) * y],
    });
    await job.task.promise;
    if (kind === "canvas") target.glyphs ??= printed;
  }

  /** PDF.js draws one character at a time. Where it does is the only exact answer to where they are. */
  private record(context: CanvasRenderingContext2D, printed: number[], x: number, y: number, offsetX = 0, offsetY = 0) {
    const { fillText } = context;
    context.fillText = function (text, left, top, ...rest) {
      const { a, b, c, d, e, f } = this.getTransform();
      if (printed.length < MAX_GLYPHS) printed.push((a * left + c * top + e) * x + offsetX, (b * left + d * top + f) * y + offsetY);
      fillText.call(this, text, left, top, ...rest);
    };
  }
}
