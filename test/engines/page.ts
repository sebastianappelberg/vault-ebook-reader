// Runs in the harness page, as `window.harness`. It stands in for the shell: it makes a view and holds it.
import * as pdfjs from "pdfjs-dist";
import * as anchor from "../../src/anchor";
import type { BookView, Capture, Highlight, Placement } from "../../src/contract";
import { createEpubView } from "../../src/epub";
import { createPdfView } from "../../src/pdf";
import { newHighlight } from "../../src/shell/highlight";
import { Reader } from "../../src/shell/reader";
import * as ui from "../../src/ui";

pdfjs.GlobalWorkerOptions.workerSrc = "lib/pdfjs/build/pdf.worker.mjs";

let shown: Highlight[] = [];

const harness = {
  anchor,
  ui,
  view: null as BookView | null,
  /** What onSelection has said so far. */
  captures: [] as (Capture | null)[],

  create(kind: "epub" | "pdf"): BookView {
    const container = document.querySelector<HTMLElement>("#book")!;
    ui.isolateTouch(container);
    const view = (kind === "pdf" ? createPdfView(pdfjs) : createEpubView)(container);
    view.onSelection(capture => harness.captures.push(capture));
    return harness.view = view;
  },

  async read(name: string): Promise<ArrayBuffer> {
    const response = await fetch("books/" + name);
    if (!response.ok) throw new Error("no such book: " + name);
    return response.arrayBuffer();
  },

  /** Highlights the current selection, as the shell does. */
  async highlight(): Promise<{ highlight: Highlight; placements: Placement[] }> {
    const capture = harness.view!.capture();
    if (!capture) throw new Error("Nothing is selected");
    const highlight = newHighlight(capture);
    harness.view!.clearSelection();
    return { highlight, placements: await harness.show([...shown, highlight]) };
  },

  /** Opens a PDF in the real shell, with highlights that are in its notes. `notices` gets what it tells the owner. */
  async openReader(data: ArrayBuffer, highlights: Highlight[], notices: string[]): Promise<Reader> {
    // Inside the elements that Obsidian has around it, for the shell's styles.
    const book = document.querySelector<HTMLElement>("#book")!;
    book.className = "workspace-leaf-content";
    const root = book.appendChild(document.createElement("div"));
    root.className = "view-content";
    root.style.height = "100%";
    const reader = new Reader({
      root, path: "a.pdf", name: "a", read: async () => data,
      store: { load: async () => ({ highlights, problems: [] }), add: async () => {}, remove: async () => {}, searched: async () => {}, onChange: () => () => {} },
      createView: () => createPdfView(pdfjs), notify: message => notices.push(message), added: () => [],
    });
    await reader.open();
    return reader;
  },

  /** Replaces all highlights. */
  show(highlights: Highlight[]): Promise<Placement[]> {
    shown = highlights;
    return harness.view!.setHighlights(highlights);
  },
};

export type Harness = typeof harness;
declare global { interface Window { harness: Harness; testing: typeof import("../support/page.ts") } }
window.harness = harness;
