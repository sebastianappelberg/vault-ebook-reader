// PLACEHOLDER: shows the book's plain text, enough to test the shell. The EPUB view replaces it.
import type { CreateView } from "../contract";
import { createPlainView } from "../placeholder";
import { openEpub } from "./archive";

export const createEpubView: CreateView = container => createPlainView(container, async data => {
  const book = await openEpub(data);
  const parts: string[] = [];
  for (const section of book.sections) {
    const { body } = await section.createDocument();
    body.querySelectorAll("script, style").forEach(element => element.remove());
    parts.push(body.textContent);
  }
  const { title = "" } = book.metadata;
  book.destroy();
  return { title: typeof title === "string" ? title : Object.values(title)[0] ?? "", parts };
});
