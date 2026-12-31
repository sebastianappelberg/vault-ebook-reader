// Runs in the harness page, as `window.shell`: the full reader wired to fakes.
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

const shell = { reader, view, store, places, library, notices, fullScreenLog };
declare global { interface Window { shell: typeof shell } }
window.shell = shell;
