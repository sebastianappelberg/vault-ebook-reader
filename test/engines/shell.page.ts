// Runs in the harness page, as `window.shell`: the full reader wired to fakes.
import * as pdfjs from "pdfjs-dist";
import { createEpubView } from "../../src/epub";
import { createPdfView } from "../../src/pdf";
import { Reader } from "../../src/shell/reader";
import { BOOK, FakeBookView, FakeHighlightStore, FakeLibrary, FakePlaceStore } from "../fakes";

const params = new URLSearchParams(location.search);
const isPdf = params.get("book") === "pdf";

// Fill the whole viewport inside the elements Obsidian wraps around a reader.
const bar = document.querySelector<HTMLElement>("#bar");
if (bar) bar.style.display = "none";
const leaf = document.querySelector<HTMLElement>("#book")!;
leaf.className = "workspace-leaf-content";
leaf.style.inset = "0";
const root = leaf.appendChild(document.createElement("div"));
root.className = "view-content";
root.style.height = "100%";

localStorage.clear();

const store = new FakeHighlightStore();
const places = new FakePlaceStore("Computer h1r2");
const library = new FakeLibrary();
const notices: string[] = [];
const fullScreenLog: boolean[] = [];
let view!: FakeBookView;

const reader = new Reader({
  root,
  path: isPdf ? "Books/a.pdf" : "Books/a.epub",
  name: "a",
  format: isPdf ? "pdf" : "epub",
  store,
  places,
  library,
  onFullScreen: active => {
    fullScreenLog.push(active);
    document.body.classList.toggle("ver-fullscreen", active);
  },
  read: async () => new ArrayBuffer(8),
  createView: () => container => (view = new FakeBookView(isPdf ? { ...BOOK, pages: 10 } : BOOK, container)),
  notify: message => notices.push(message),
});
await reader.open();

/** Opens a book in its real view instead. Of a PDF, one page can be unreadable, or come only once `window.release` is called. */
async function openReal(kind: "epub" | "pdf", base64: string, { unreadable, late }: { unreadable?: number; late?: number } = {}): Promise<Reader> {
  const data = Uint8Array.from(atob(base64), c => c.charCodeAt(0));
  if (unreadable || late) {
    const released = new Promise<void>(resolve => { (window as any).release = resolve; });
    const proto = Object.getPrototypeOf(await pdfjs.getDocument({ data: data.slice() }).promise);
    const { getPage } = proto;
    proto.getPage = function (page: number) {
      if (page === late) return released.then(() => getPage.call(this, page));
      return page === unreadable ? Promise.reject(new Error("unreadable")) : getPage.call(this, page);
    };
  }
  reader.destroy();
  root.replaceChildren();
  const real = new Reader({
    root, path: "Books/b." + kind, name: "b", format: kind,
    store: new FakeHighlightStore(), places: new FakePlaceStore("Computer h1r2"), library,
    read: async () => data.buffer,
    createView: () => kind === "pdf" ? createPdfView(pdfjs) : createEpubView,
    notify: message => notices.push(message),
  });
  await real.open();
  return real;
}

const shell = { openReal, reader, view, store, places, library, notices, fullScreenLog };
declare global { interface Window { shell: typeof shell } }
window.shell = shell;
