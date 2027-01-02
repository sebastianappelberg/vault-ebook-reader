import type { BookNote, Shelf } from "../contract";

/** A finished copy wins, regardless of the order in which sync delivered the notes. */
export function resolveShelf(notes: readonly BookNote[]): Shelf | null {
  if (notes.some(note => note.shelf === "have-read")) return "have-read";
  return notes.find(note => note.shelf)?.shelf ?? null;
}
