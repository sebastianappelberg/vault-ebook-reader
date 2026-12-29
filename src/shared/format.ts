import type { Format } from "../contract";

/** Of a file's extension, in any capitals. Null if it isn't a book. */
export function formatOf(extension: string): Format | null {
  const format = extension.toLowerCase();
  return format === "epub" || format === "pdf" ? format : null;
}
