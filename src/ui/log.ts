// What went wrong lately, for the test report that the owner copies. It must be safe to publish. An error's message
// can hold the name of a book, a note or a file in any form, so it stays out: it is on screen and in the console.

const KEPT = 20;
const kept: string[] = [];

/** The kind of an error, the system's code, where in the code it happened, and the same of its cause. */
function describe(error: unknown): string {
  if (!error || typeof error !== "object") return typeof error;
  const { name, code, stack, cause } = error as Record<string, unknown>;
  const kind = /^[A-Za-z]*(Error|Exception)$/.exec(String(name))?.[0] ?? "Error";
  const known = /^E[A-Z0-9]+$/.exec(String(code))?.[0];
  // Only these files, as the stack of Chromium begins with the message.
  const places = [...String(stack).matchAll(/(plugin:vault-ebook-reader|\/app\.js|\/pdf(?:\.worker)?\.min\.m?js):(\d+:\d+)/g)]
    .slice(0, 4).map(([, file, at]) => `${file!.startsWith("/") ? file!.slice(1) : "main.js"}:${at}`);
  return kind + (known ? ` ${known}` : "") + (places.length ? ` (${places.join(", ")})` : "")
    + (cause && cause !== error ? `, from ${describe(cause)}` : "");
}

/**
 * Notes an error, and shows it in the console. `where` is published as it is: only fixed words and numbers.
 */
export function logError(where: string, error: unknown) {
  console.warn(`Vault Ebook Reader: ${where}.`, error);
  kept.push(`${new Date().toISOString().slice(11, 19)} ${where}: ${describe(error)}`);
  if (kept.length > KEPT) kept.shift();
}

/** The last errors, the oldest first. */
export const lastErrors = (): readonly string[] => kept;
