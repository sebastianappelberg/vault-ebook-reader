// The sheet in which a comment is written. It knows nothing of notes: `save` does, and may be asked for the same text twice.

import type { Color } from "../contract";
import { openSheet, type Sheet } from "../ui";

export interface SaveRequest {
  /** By a button or Ctrl/Cmd+Enter, not by closing. */
  explicit?: boolean;
  /** "Replace with mine": the comment that was on screen then. No other may be overwritten. */
  replace?: string;
}

export interface CommentSheetOptions {
  quote: string;
  color: Color;
  initial: string;
  /**
   * Rejects with a readable message, or with `ChangedElsewhere`. While it is `writing`, the sheet can't be closed without
   * saving, as that would be too late.
   */
  save(comment: string, how: SaveRequest, writing: (active: boolean) => void): Promise<void>;
  copy(text: string): void;
  /** Close without saving: nothing may be written from now on. `onClose` follows. */
  onAbandon(): void;
  /** Once it is gone, saved or not. */
  onClose(): void;
}

export interface CommentHandle {
  sheet: Sheet;
  text(): string;
  /** Saves and stays open, as when the app goes to the background. */
  save(): Promise<void>;
}

/** The note has a comment that this sheet didn't write. */
export class ChangedElsewhere extends Error {
  readonly comment: string;
  constructor(comment: string) {
    super("the comment was changed in the note meanwhile");
    this.comment = comment;
  }
}

/** The note can't be read to see whether it has what was added. */
export class MaybeSaved extends Error {}

/** After this long, the sheet says that it is saving, and can be left without waiting for that. */
const SLOW = 500;

const reason = (error: unknown) => (error instanceof Error ? error.message : String(error)) || "unknown error";

export function openCommentSheet(near: HTMLElement, { quote, color, initial, save, copy, onAbandon, onClose }: CommentSheetOptions): CommentHandle {
  let textarea!: HTMLTextAreaElement;
  let message!: HTMLElement;
  let saveButton!: HTMLButtonElement;
  let copyButton!: HTMLButtonElement;
  let leaveButton!: HTMLButtonElement;
  /** Saves that aren't over, as closing doesn't wait for the one of the background. */
  let running = 0;
  let slow = false;
  let failure = "";
  let theirsBox!: HTMLElement;
  let replaceButton!: HTMLButtonElement;
  /** The comment in the note that is in the way, as shown. */
  let theirs: string | null = null;
  /** What `close` is asked for. Read at once, so that it can't go to another save. */
  let request: SaveRequest = {};
  let gone = false;

  const render = () => {
    message.textContent = failure || (slow ? "Saving…" : "");
    message.classList.toggle("is-saving", !failure);
    copyButton.hidden = leaveButton.hidden = !failure && !slow;
    theirsBox.hidden = replaceButton.hidden = theirs === null;
    theirsBox.textContent = theirs || "(no comment)";
  };

  /** Saves what is written now. Whether that worked is shown. */
  const attempt = async (how: SaveRequest): Promise<boolean> => {
    running++;
    const timer = setTimeout(() => {
      slow = true;
      render();
    }, SLOW);
    let problem = "";
    let found: string | null = null;
    try {
      await save(textarea.value, how, active => { leaveButton.disabled = active; });
    } catch (error) {
      problem = `${error instanceof MaybeSaved ? "It isn't known whether this was saved" : "Could not save"}: ${reason(error)}`;
      if (error instanceof ChangedElsewhere) {
        found = error.comment;
        problem += ". It is now:";
      }
    }
    clearTimeout(timer);
    if (!--running) slow = false;
    failure = problem;
    theirs = found;
    render();
    return !problem;
  };

  const sheet = openSheet(near, {
    title: "Comment",
    content(body, self) {
      const make = <K extends keyof HTMLElementTagNameMap>(parent: HTMLElement, tag: K, className: string) => {
        const element = body.ownerDocument.createElement(tag);
        element.className = className;
        parent.append(element);
        return element;
      };
      body.classList.add("ver-comment-body");
      const preview = make(body, "div", "ver-comment-quote");
      preview.style.setProperty("--ver-quote-color", `var(--ver-${color})`);
      preview.textContent = quote;

      textarea = make(body, "textarea", "ver-comment-input");
      textarea.setAttribute("aria-label", "Comment");
      textarea.placeholder = "Add a comment…";
      textarea.rows = 5;
      textarea.value = initial;

      message = make(body, "div", "ver-comment-error");
      message.setAttribute("role", "alert");
      theirsBox = make(body, "div", "ver-comment-theirs");

      const actions = make(body, "div", "ver-comment-actions");
      const button = (label: string, onClick: () => void) => {
        const element = make(actions, "button", "ver-comment-button");
        element.type = "button";
        element.textContent = label;
        element.addEventListener("click", onClick);
        return element;
      };
      const saveAndClose = (how: SaveRequest) => {
        request = how;
        void self.close();
        request = {}; // not taken if it is closing already
      };
      copyButton = button("Copy text", () => copy(textarea.value));
      leaveButton = button("Close without saving", () => {
        onAbandon();
        self.destroy();
      });
      replaceButton = button("Replace with mine", () => {
        if (theirs !== null) saveAndClose({ explicit: true, replace: theirs });
      });
      saveButton = button("Save", () => saveAndClose({ explicit: true }));
      render();
      saveButton.classList.add("mod-cta");
      textarea.addEventListener("keydown", event => {
        if (event.key !== "Enter" || !(event.ctrlKey || event.metaKey) || event.isComposing) return;
        event.preventDefault();
        saveAndClose({ explicit: true });
      });
      return textarea;
    },
    async beforeClose() {
      let how = request;
      saveButton.disabled = replaceButton.disabled = true;
      try {
        // It can still be written in while it is being saved.
        let text: string;
        do {
          text = textarea.value;
          if (!await attempt(how)) {
            if (!gone) textarea.focus({ preventScroll: true });
            return false;
          }
          how = { explicit: how.explicit }; // the comment that was to be replaced is
        } while (!gone && text !== textarea.value);
        return true;
      } finally {
        saveButton.disabled = replaceButton.disabled = false;
      }
    },
    onClose() {
      gone = true;
      onClose();
    },
  });

  return {
    sheet,
    text: () => textarea.value,
    save: async () => { await attempt({}); },
  };
}
