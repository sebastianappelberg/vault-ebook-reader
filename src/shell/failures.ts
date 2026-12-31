// Failures of what is tried again and again: the owner is told once, and again only if it has worked in between.

import { logError } from "../ui";

export const reason = (error: unknown) => (error instanceof Error ? error.message : String(error)) || "unknown error";

export class Failures {
  private readonly failing = new Set<string>();
  private readonly tell: (message: string) => void;

  constructor(tell: (message: string) => void) { this.tell = tell; }

  /** `what` is a fixed text, as it also goes to the test report. */
  failed(what: string, error: unknown) {
    logError(what, error);
    if (this.failing.has(what)) return;
    this.failing.add(what);
    this.tell(`${what}: ${reason(error)}`);
  }

  works(what: string) { this.failing.delete(what); }
}
