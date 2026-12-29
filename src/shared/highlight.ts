import type { Capture, Highlight } from "../contract";

const CHARACTERS = "0123456789abcdefghijklmnopqrstuvwxyz";

/** 10 random characters of 0-9a-z. */
export function newId(): string {
  let id = "";
  while (id.length < 10) {
    for (const byte of crypto.getRandomValues(new Uint8Array(16))) {
      // 252 is the largest multiple of 36 in a byte: no character is likelier than another.
      if (byte < 252 && id.length < 10) id += CHARACTERS[byte % 36];
    }
  }
  return id;
}

/** The current time, as in notes: ISO 8601, UTC, whole seconds. */
export const now = () => new Date().toISOString().replace(/\.\d+Z$/, "Z");

export function newHighlight(capture: Capture): Highlight {
  const { quote, before, after, chapter, at, pos, area } = capture;
  return {
    id: newId(), quote, before, after, chapter, at, pos, comment: "", color: "yellow",
    created: now(), ...area && { area },
  };
}
