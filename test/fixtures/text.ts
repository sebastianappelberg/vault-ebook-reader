// Made-up text for the generated books.

/** Repeatable random numbers from 0 up to 1. */
export function random(seed: number): () => number {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const SUBJECTS = ["the lighthouse keeper", "a patient gardener", "the old ferry", "every second visitor", "the clockmaker", "a quiet village", "the north wind", "her younger brother", "the travelling library", "an unfinished map"];
const VERBS = ["remembered", "carried", "followed", "described", "repaired", "ignored", "discovered", "measured", "painted", "forgot"];
const OBJECTS = ["the narrow path", "seven copper bells", "a letter without a name", "the colour of the harbour", "an ordinary morning", "the last page", "three small stones", "the sound of rain", "a borrowed lantern", "the long way home"];
const ENDINGS = ["before the tide came in", "as if nothing had happened", "in the middle of winter", "without saying a word", "for the first time in years", "beside the open window", "until the lamps were lit", "with surprising care", "on the far side of the river", "while the kettle boiled"];

export function sentence(next: () => number): string {
  const pick = (words: string[]) => words[Math.floor(next() * words.length)]!;
  const text = `${pick(SUBJECTS)} ${pick(VERBS)} ${pick(OBJECTS)} ${pick(ENDINGS)}`;
  return text[0]!.toUpperCase() + text.slice(1) + ".";
}

export function paragraph(next: () => number, sentences: number): string {
  return Array.from({ length: sentences }, () => sentence(next)).join(" ");
}
