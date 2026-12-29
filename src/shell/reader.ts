// One open book: the view, its toolbar and its highlights. Knows nothing of Obsidian, for tests.

import type { Anchor, Appearance, BookRef, BookView, Capture, CreateView, Highlight, HighlightStore, Placement } from "../contract";
import { DEFAULT_APPEARANCE, newHighlight, sha256Hex } from "../shared";
import { isolateTouch, logError } from "../ui";

/** A highlight that was added, and how the store returned it right after that. Null if it didn't. */
export interface Added { id: string; shown: Highlight | null }

export interface ReaderOptions {
  root: HTMLElement;
  path: string;
  /** Used as the title if the book has none. */
  name: string;
  store: HighlightStore;
  read(): Promise<ArrayBuffer>;
  createView(): CreateView | Promise<CreateView>;
  /** Tells the owner something that needs attention, over whatever is on screen. */
  notify(message: string): void;
  /** The highlights added since the plugin started, for the command that removes the last one. */
  added(sha256: string): Added[];
}

const SCALES = [0.5, 0.6, 0.7, 0.8, 0.9, 1, 1.15, 1.3, 1.5, 1.75, 2, 2.5, 3];
/** How long Highlight stays after the selection is gone. A tap on it can be what cleared the selection. */
const GRACE = 600;
/** After this long without an answer, the bar says what is going on. */
const SLOW = 500;

const reason = (error: unknown) => (error instanceof Error ? error.message : String(error)) || "unknown error";
const count = (n: number, one: string, many: string) => (n === 1 ? `1 ${one}` : `${n} ${many}`);

export class Reader {
  /** Known once the file has been read. */
  book: BookRef | null = null;

  private readonly options: ReaderOptions;
  private readonly container: HTMLElement;
  private readonly message: HTMLElement;
  private readonly button: HTMLButtonElement;
  private readonly undo: (() => void)[] = [];
  private view: BookView | null = null;
  private opened: Promise<void> | null = null;
  private destroyed = false;
  /** How long opening took, in milliseconds. */
  private opening: number | null = null;

  private highlights: Highlight[] = [];
  private placements = new Map<string, Placement>();
  private problems: string[] = [];
  private error = "";

  private capture: Capture | null = null;
  private pressing = false;
  private saving = false;
  /** Saving `capture` failed. It is kept until something else is selected, to try again. */
  private unsaved = false;
  private hiding: ReturnType<typeof setTimeout> | undefined;
  private scale = SCALES.indexOf(1);
  private jobs: Promise<unknown> = Promise.resolve();
  private reloadWaiting = false;

  constructor(options: ReaderOptions) {
    this.options = options;
    const doc = options.root.ownerDocument;
    const element = (parent: HTMLElement, tag: string, className: string) => {
      const child = doc.createElement(tag);
      child.className = className;
      parent.append(child);
      return child;
    };

    const { root } = options;
    root.classList.add("ver-reader");
    const toolbar = element(root, "div", "ver-toolbar");
    for (const [text, label, step] of [["A−", "Smaller", -1], ["A+", "Larger", 1]] as const) {
      const button = element(toolbar, "button", "ver-scale");
      button.textContent = text;
      button.setAttribute("aria-label", label);
      button.addEventListener("click", () => void this.changeScale(step));
    }
    this.container = element(root, "div", "ver-book");
    this.undo.push(isolateTouch(this.container));

    const bar = element(root, "div", "ver-bar");
    this.message = element(bar, "div", "ver-message");
    this.message.setAttribute("role", "status");
    this.button = element(bar, "button", "ver-highlight mod-cta") as HTMLButtonElement;
    this.button.textContent = "Highlight";
    // Keeps the focus, and with it the selection, where the tap allows it.
    this.button.addEventListener("mousedown", event => event.preventDefault());
    this.button.addEventListener("pointerdown", () => { this.pressing = true; });
    for (const type of ["pointerup", "pointercancel"]) {
      this.button.addEventListener(type, () => {
        this.pressing = false;
        if (this.hiding !== undefined) this.hideSoon(); // the click is still to come
      });
    }
    this.button.addEventListener("click", () => void this.highlight());
    this.showButton();
  }

  /** Opens the book and shows its highlights. Failures are shown, not thrown. */
  open(): Promise<void> {
    return this.opened ??= this.load();
  }

  private async load(): Promise<void> {
    const { store, name } = this.options;
    this.say("Opening…");
    const started = performance.now();
    try {
      const data = await this.options.read();
      // Before opening: a view may hand the data over to a worker, which leaves nothing here.
      const sha256 = await sha256Hex(data);
      const create = await this.options.createView();
      if (this.destroyed) return;
      this.view = create(this.container);
      this.undo.push(this.view.onSelection(capture => this.onSelection(capture)));
      const { title, author } = await this.view.open(data, this.appearance());
      if (this.destroyed) return;
      this.opening = performance.now() - started;
      // The path as it is now: the file may have been renamed since.
      this.book = { path: this.options.path, sha256, title: title.trim() || name, author: author.trim() };
    } catch (error) {
      if (this.destroyed) return;
      this.view?.destroy();
      this.view = null;
      this.container.replaceChildren();
      this.fail("This book couldn't be opened", error);
      return;
    }
    this.say("");
    this.undo.push(store.onChange(this.book, () => void this.reload()));
    await this.reload();
  }

  /** The book's file was renamed or moved. */
  moved(path: string) {
    this.options.path = path;
    if (this.book) this.book = { ...this.book, path };
  }

  destroy() {
    this.destroyed = true;
    clearTimeout(this.hiding);
    for (const undo of this.undo.splice(0)) undo();
    this.view?.destroy();
    this.view = null;
    this.options.root.replaceChildren();
    this.options.root.classList.remove("ver-reader");
  }

  /** One at a time, so that a slow reload can't bring back an older state. */
  private inTurn<T>(job: () => Promise<T>): Promise<T> {
    const result = this.jobs.then(job);
    this.jobs = result.catch(() => {});
    return result;
  }

  /**
   * What is shown always comes from the store, also after our own changes: the note may have been
   * changed by a sync or by hand at the same time.
   */
  private reload(): Promise<void> {
    if (this.reloadWaiting) return this.jobs.then(() => {});
    this.reloadWaiting = true;
    return this.inTurn(async () => {
      this.reloadWaiting = false;
      if (!this.book || this.destroyed) return;
      try {
        const { highlights, problems } = await this.options.store.load(this.book);
        this.highlights = highlights;
        this.problems = problems;
      } catch (error) {
        this.fail("The highlights couldn't be loaded", error);
        return;
      }
      await this.show();
    });
  }

  private async show() {
    if (!this.view) return;
    try {
      const placements = await this.view.setHighlights(this.highlights);
      this.placements = new Map(placements.map(placement => [placement.id, placement]));
    } catch (error) {
      if (!this.destroyed) this.fail("The highlights couldn't be shown", error);
      return;
    }
    this.render();
  }

  private onSelection(capture: Capture | null) {
    if (capture) {
      clearTimeout(this.hiding);
      this.hiding = undefined;
      this.capture = capture;
      this.unsaved = false;
      this.showButton();
    } else if (this.capture) this.hideSoon();
  }

  private hideSoon() {
    clearTimeout(this.hiding);
    this.hiding = setTimeout(() => {
      // While the finger is down or the highlight isn't saved yet, it is still needed.
      if (this.pressing || this.saving || this.unsaved) return;
      this.hiding = undefined;
      this.capture = null;
      this.showButton();
    }, GRACE);
  }

  private showButton() {
    // The bar keeps its place without the button: the book mustn't move while text is being selected.
    this.button.classList.toggle("is-hidden", !this.capture);
    this.button.disabled = !this.capture || this.saving;
  }

  /** Saves the selected text as a highlight. It is shown only once it is saved. */
  async highlight(): Promise<void> {
    const { capture, book } = this;
    if (!capture || !book || this.saving) return;
    this.saving = true;
    this.showButton();
    const highlight = newHighlight(capture);
    // The first highlight of a book waits until all notes have been searched, which can take long in a large vault.
    const slow = setTimeout(() => this.say("Saving…"), SLOW);
    try {
      await this.inTurn(async () => {
        await this.options.store.add(this.book ?? book, highlight);
        await this.remember(this.book ?? book, highlight.id);
      }).finally(() => clearTimeout(slow));
    } catch (error) {
      this.saving = false;
      this.unsaved = this.capture === capture;
      this.showButton();
      this.fail("The highlight was NOT saved", error);
      return;
    }
    this.saving = false;
    if (this.destroyed) return;
    if (this.capture === capture) { // not if something else was selected meanwhile
      clearTimeout(this.hiding);
      this.hiding = undefined;
      this.capture = null;
      this.unsaved = false;
      this.view?.clearSelection();
    }
    this.showButton();
    this.error = "";
    await this.reload();
  }

  /** Notes a highlight just added, for `removeLast`. Never fails, as the highlight is saved. */
  private async remember(book: BookRef, id: string): Promise<void> {
    const added: Added = { id, shown: null };
    this.options.added(book.sha256).push(added);
    try {
      const { highlights } = await this.options.store.load(book);
      added.shown = highlights.find(highlight => highlight.id === id) ?? null;
    } catch (error) {
      logError("an added highlight can't be read back", error);
    }
  }

  canRemoveLast(): boolean {
    return !!this.book && this.options.added(this.book.sha256).length > 0;
  }

  /** Removes the highlight added last since the plugin started. For testing. */
  async removeLast(): Promise<void> {
    const { book } = this;
    if (!book) return;
    try {
      // Which one is the last is known only once those before it are gone.
      await this.inTurn(async () => {
        const added = this.options.added(book.sha256);
        const last = added.at(-1);
        if (!last) return;
        const shown = await this.asAdded(this.book ?? book, last);
        if (shown) await this.options.store.remove(this.book ?? book, shown);
        if (added.includes(last)) added.splice(added.indexOf(last), 1);
      });
    } catch (error) {
      this.fail("The highlight couldn't be removed", error);
      return;
    }
    this.error = "";
    await this.reload();
  }

  /**
   * The highlight that was added, as it looked then, or undefined if it is gone. Fails if the notes say anything else
   * by now, or if it isn't known how it looked: the owner can't have meant to delete what no screen of ours has shown.
   */
  private async asAdded(book: BookRef, { id, shown }: Added): Promise<Highlight | undefined> {
    const isIt = (highlight: Highlight) => highlight.id === id;
    let now = this.highlights.find(isIt);
    if (!now) {
      const { store } = this.options;
      await store.searched();
      const { highlights, problems } = await store.load(book);
      now = highlights.find(isIt);
      if (!now && problems[0]) throw new Error(problems[0]); // it may be in what can't be read
    }
    if (!now) return undefined;
    if (!shown) throw new Error("it isn't known how it looked when it was added. Delete it in the note by hand");
    if (now.quote !== shown.quote || now.comment !== shown.comment || now.color !== shown.color) {
      throw new Error("it was changed in the note since it was added. Delete it there by hand");
    }
    return shown;
  }

  private placeOf(id: string): Anchor | null {
    const placement = this.placements.get(id);
    if (placement?.state === "moved") return placement.at;
    return placement?.state === "exact" ? this.highlights.find(highlight => highlight.id === id)?.at ?? null : null;
  }

  /** Scrolls to a highlight, once the book is open. */
  async goToHighlight(id: string): Promise<void> {
    await this.open();
    await this.jobs;
    const isKnown = () => this.highlights.some(highlight => highlight.id === id);
    if (this.view && !this.destroyed && !isKnown()) { // its note may not have been found yet
      this.say("Looking for the highlight…");
      try {
        await this.options.store.searched();
      } catch (error) {
        if (!this.destroyed) this.fail("The highlight couldn't be looked for", error);
        return;
      }
      await this.reload();
    }
    let at = this.placeOf(id);
    // A page that couldn't be read then may be readable now. The view only looks again when it is asked.
    if (!at && isKnown()) {
      await this.inTurn(() => this.show());
      at = this.placeOf(id);
    }
    if (!this.view || this.destroyed) return; // the reason is on screen
    if (!isKnown()) return this.options.notify("This highlight isn't in the book's note any more.");
    if (!at) return this.options.notify("This highlight couldn't be placed in the book.");
    try {
      await this.view.goTo(at);
    } catch (error) {
      this.fail("The highlight couldn't be opened", error);
    }
  }

  /** Goes to a part of the book, from 0 to 1, once it is open. */
  async goToPos(pos: number): Promise<void> {
    await this.open();
    if (!this.view || this.destroyed) return; // the reason is on screen
    try {
      await this.view.goTo(pos);
    } catch (error) {
      if (!this.destroyed) this.fail("The place couldn't be opened", error);
    }
  }

  // STAND-IN (Reader): all but the size
  private appearance(): Appearance {
    const size = SCALES[this.scale]!;
    return { ...DEFAULT_APPEARANCE, fontSize: size, zoom: size };
  }

  private async changeScale(step: number) {
    const next = Math.min(Math.max(this.scale + step, 0), SCALES.length - 1);
    if (!this.view || next === this.scale) return;
    this.scale = next;
    try {
      await this.view.setAppearance(this.appearance());
    } catch (error) {
      if (!this.destroyed) this.fail("The size couldn't be changed", error);
    }
  }

  /** Shows what went wrong. Also if the book was closed meanwhile, over whatever is on screen then. */
  private fail(what: string, error: unknown) {
    logError(what, error);
    this.error = `${what}: ${reason(error)}`;
    this.render();
    this.options.notify(this.error);
  }

  /** Shows the error, or else what the owner should know about the highlights. */
  private render() {
    if (this.destroyed) return;
    const words: string[] = [];
    if (this.error) words.push(this.error);
    const { unplaced } = this.numbers();
    if (unplaced) words.push(count(unplaced, "highlight", "highlights") + " couldn't be placed in the book.");
    if (this.problems.length) {
      words.push(count(this.problems.length, "highlight", "highlights") + " in the book's notes couldn't be read.");
    }
    this.say(words.join(" "));
    this.message.classList.toggle("is-error", !!this.error);
    this.message.title = this.problems.join("\n");
  }

  /** For the test report. Only numbers. */
  numbers() {
    const states = this.highlights.map(({ id }) => this.placements.get(id)?.state ?? "unplaced");
    const of = (wanted: Placement["state"]) => states.filter(state => state === wanted).length;
    return {
      zoom: SCALES[this.scale]!, opening: this.opening, exact: of("exact"), moved: of("moved"), unplaced: of("unplaced"),
      unreadable: this.problems.length, width: this.container.clientWidth, height: this.container.clientHeight,
    };
  }

  private say(text: string) {
    this.message.textContent = text;
  }
}
