// Runs in the harness page, as `window.shell`: the reader with a made-up book.
import { Reader } from "../../src/shell/reader";
import { BOOK, FakeBookView, FakeHighlightStore } from "../fakes";

// The elements that Obsidian has around the reader, for its styles.
const leaf = document.querySelector<HTMLElement>("#book")!;
leaf.className = "workspace-leaf-content";
const root = leaf.appendChild(document.createElement("div"));
root.className = "view-content";
root.style.height = "100%";

const store = new FakeHighlightStore();
const notices: string[] = [];
let view!: FakeBookView;
const reader = new Reader({
  root, path: "Books/a.epub", name: "a", store, read: async () => new ArrayBuffer(8),
  createView: () => container => (view = new FakeBookView(BOOK, container)),
  notify: message => notices.push(message), added: () => [],
});
await reader.open();

const shell = { reader, view, store, notices };
declare global { interface Window { shell: typeof shell } }
window.shell = shell;
