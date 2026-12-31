// The highlights that were deleted and can still be brought back. Each has its own state and its own time.

import type { Highlight } from "../contract";

export interface Deletion {
  readonly highlight: Highlight;
  /** `failed`: bringing it back didn't work. It then stays until that works or the owner dismisses it. */
  state: "offered" | "restoring" | "failed";
  /** What comes back instead if the note has the highlight again with another comment. Kept, so that no try adds a second. */
  copy?: Highlight;
}

/** How long a deletion can be undone. */
const UNDO_DELAY = 6000;

export class Deletions {
  /** The last one at the end. */
  readonly all: Deletion[] = [];
  private readonly timers = new Map<Deletion, ReturnType<typeof setTimeout>>();
  private readonly onChange: () => void;

  constructor(onChange: () => void) { this.onChange = onChange; }

  add(highlight: Highlight) {
    const deletion: Deletion = { highlight, state: "offered" };
    this.all.push(deletion);
    this.timers.set(deletion, setTimeout(() => this.drop(deletion), UNDO_DELAY));
    this.onChange();
  }

  /** Brings it back with `add`, which rejects if that failed. */
  async restore(deletion: Deletion, add: (deletion: Deletion) => Promise<void>) {
    if (deletion.state === "restoring" || !this.all.includes(deletion)) return;
    clearTimeout(this.timers.get(deletion));
    deletion.state = "restoring";
    this.onChange();
    try {
      await add(deletion);
    } catch (error) {
      deletion.state = "failed";
      this.onChange();
      throw error;
    }
    this.drop(deletion);
  }

  drop(deletion: Deletion) {
    clearTimeout(this.timers.get(deletion));
    this.timers.delete(deletion);
    const index = this.all.indexOf(deletion);
    if (index < 0) return;
    this.all.splice(index, 1);
    this.onChange();
  }

  destroy() {
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    this.all.length = 0;
  }
}
