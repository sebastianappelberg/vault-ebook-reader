// What went wrong lately, for the test report that the owner copies. It must be safe to publish, so an error's
// own words are kept only as far as they can't name a book, a note or a folder.

const KEPT = 20;
const kept: string[] = [];

/** Errors of the engine itself. Their messages quote code, not data. */
const isEngine = (error: Error) => ["TypeError", "ReferenceError", "RangeError"].includes(error.name);

/** A message without what can be a name or a path. Rather too much is cut than too little. */
export function redact(message: string, quotesCode = false): string {
  return message
    // Up to the last file, as names can have spaces and quotes in them.
    .replace(/^[^]*\.(md|epub|pdf|x?html?|opf|ncx|css|svg|xml)\b/i, "…")
    .replace(/\b(folder) [^]*( can't be)/i, "$1 …$2")
    .replace(/["“”«»][^]*["“”«»]/, "…")
    .replace(quotesCode ? /'[^']*[^\w.$()[\]'][^']*'/g : /(?<!\w)'[^]*'/, "…")
    .replace(/\S*[\\/](?:[^]*[\\/])?\S*/, "…")
    .slice(0, 200);
}

/**
 * Notes an error, and shows it in the console. `where` is published as it is: only fixed words and numbers.
 */
export function logError(where: string, error: unknown) {
  console.warn(`Vault Ebook Reader: ${where}.`, error);
  let what: string = typeof error;
  let place = "";
  if (error && typeof error === "object") {
    const { name = "Error", message = "", stack = "", code } = error as Error & { code?: unknown };
    what = `${name}${typeof code === "string" ? " " + code : ""}: ${redact(String(message), isEngine(error as Error))}`;
    const at = /plugin:vault-ebook-reader:(\d+:\d+)/.exec(String(stack));
    if (at) place = ` (main.js:${at[1]})`;
  }
  kept.push(`${new Date().toISOString().slice(11, 19)} ${where}: ${what}${place}`);
  if (kept.length > KEPT) kept.shift();
}

/** The last errors, the oldest first. */
export const lastErrors = (): readonly string[] => kept;
