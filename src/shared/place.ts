import type { BookNote, BookRef, ImportedProgress, Point, Services } from "../contract";

/** `kept` tells whether the progress is in the book's note. */
export type TakenProgress =
  | { state: "none" }
  | { state: "saved" | "already"; pos: number }
  | { state: "failed"; error: unknown; kept: boolean };

/** Without a date, nothing says that it is newer. */
const timeOf = ({ time }: ImportedProgress) => (time === null ? -Infinity : Date.parse(time));

/**
 * Makes ReadEra's progress the book's reading place, unless there is one already, of any device, and takes it out of the
 * book's notes. Of what waits in them and the backup's, the newest counts. What a sync brings after that stays there.
 */
export async function takeProgress(
  { highlights, places }: Pick<Services, "highlights" | "places">, book: BookRef, backup: ImportedProgress | null,
  pointAt: (pos: number) => Promise<Point | null>, logError: (where: string, error: unknown) => void,
): Promise<TakenProgress> {
  let waiting: BookNote[] = [];
  let next = backup;
  let saved: boolean;
  try {
    waiting = (await highlights.notes()).filter(note => note.sha256 === book.sha256 && note.progress);
    for (const { progress } of waiting) if (!next || timeOf(progress!) >= timeOf(next)) next = progress!;
    if (!next) return { state: "none" };
    saved = await places.saveImported(book, { at: await pointAt(next.pos), pos: next.pos }, next.time);
  } catch (error) {
    let kept = !backup || next !== backup;
    if (!kept && waiting[0]) {
      kept = await highlights.setProgress(waiting[0], backup).catch(failure => {
        logError("newer progress can't be kept in a note", failure);
        return false;
      });
    }
    return { state: "failed", error, kept };
  }
  for (const note of waiting) {
    // Left in the note, it does no harm: the book has a place now.
    await highlights.setProgress(note, null).catch(error => logError("saved progress can't be taken out of a note", error));
  }
  return { state: saved ? "saved" : "already", pos: next.pos };
}
