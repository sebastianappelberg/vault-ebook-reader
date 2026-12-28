// PLACEHOLDER: shows the book's plain text, enough to test the shell. The PDF view replaces it.
import type { CreateView } from "../contract";
import { createPlainView } from "../placeholder";

// PDF.js has types only in pdfjs-dist, and Obsidian's copy is another version. Hence `any`.
export const createPdfView = (pdfjs: any): CreateView => container => createPlainView(container, async data => {
  const task = pdfjs.getDocument({ data });
  try {
    const document = await task.promise;
    const parts: string[] = [];
    for (let page = 1; page <= document.numPages; page++) {
      const { items } = await (await document.getPage(page)).getTextContent();
      parts.push(items.map((item: { str: string; hasEOL: boolean }) => item.str + (item.hasEOL ? "\n" : "")).join(""));
    }
    const { info } = await document.getMetadata();
    return { title: info?.Title ?? "", parts };
  } finally {
    await task.destroy();
  }
});
