// Runs in the harness page: mounts the real LibraryUI against FakeServices (no `obsidian` import).
import type { BookNote, LibraryBook } from "../../src/contract";
import { LibraryUI } from "../../src/library/ui";
import { BOOK, FakeBookFile, FakeHighlightStore, FakeLibrary, FakePlaceStore, fakeServices, libraryBook } from "../fakes";

// Tiny 1x1 PNG data URL encoded as a Blob so one book shows a real cover image offline.
const PNG_BYTES = new Uint8Array([
  137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0, 144, 119, 83,
  222, 0, 0, 0, 12, 73, 68, 65, 84, 8, 215, 99, 72, 160, 200, 0, 0, 0, 131, 0, 65, 193, 66, 208, 240, 0, 0, 0, 0, 73,
  69, 78, 68, 174, 66, 96, 130,
]);
const COVER_URL = URL.createObjectURL(new Blob([PNG_BYTES], { type: "image/png" }));

const SHA_ONE = "a".repeat(64);
const SHA_TWO = "b".repeat(64);
const SHA_THREE = "c".repeat(64);

const initialBooks: LibraryBook[] = [
  libraryBook({
    path: "Books/Lighthouse.epub",
    title: "The Lighthouse That Wasn't",
    author: "Nobody at All",
    sha256: SHA_ONE,
    cover: COVER_URL,
    added: Date.UTC(2026, 0, 10),
  }),
  libraryBook({
    path: "Books/FieldManual.pdf",
    title: "Field Manual",
    author: "Alice Example",
    sha256: SHA_TWO,
    added: Date.UTC(2026, 0, 20),
  }),
  libraryBook({
    path: "Books/Voyage.epub",
    title: "Quiet Voyage",
    author: "Ben Sample",
    sha256: SHA_THREE,
    added: Date.UTC(2026, 0, 5),
  }),
];

const initialNotes: BookNote[] = [
  {
    path: "Book notes/Lighthouse.md",
    sha256: SHA_ONE,
    bookPath: "Books/Lighthouse.epub",
    title: "The Lighthouse That Wasn't",
    author: "Nobody at All",
    shelf: "to-read",
    favorite: true,
    highlights: [
      {
        id: "hl-blue-1",
        quote: "The tide came in twice that day.",
        comment: "Interesting cadence",
        color: "blue",
        at: { start: "10", end: "42" },
        pos: 0.2,
        before: "",
        after: "",
        chapter: "Arrival",
        created: "2026-06-10T10:00:00Z",
      },
    ],
    problems: [],
  },
  {
    path: "Book notes/Manual.md",
    sha256: SHA_TWO,
    bookPath: "Books/FieldManual.pdf",
    title: "Field Manual",
    author: "Alice Example",
    shelf: "have-read",
    favorite: false,
    highlights: [
      {
        id: "hl-red-1",
        quote: "Check the compass before setting out.",
        comment: "",
        color: "red",
        at: { start: "page=4&char=0", end: "page=5&char=36" },
        pos: 0.1,
        before: "",
        after: "",
        chapter: "Basics",
        created: "2026-06-12T10:00:00Z",
      },
    ],
    problems: [],
  },
  {
    path: "Book notes/DetachedVoyage.md",
    sha256: null,
    bookPath: null,
    title: "Quiet Voyage",
    author: "Ben Sample",
    shelf: null,
    favorite: false,
    highlights: [
      {
        id: "hl-green-1",
        quote: "the lamp",
        comment: "From ReadEra backup",
        color: "green",
        at: null,
        pos: null,
        before: "",
        after: "",
        chapter: "Chapter 1",
        created: "2026-06-15T10:00:00Z",
      },
    ],
    problems: [],
    source: { from: "readera", id: "re-voyage" },
  },
  {
    path: "Book notes/MissingBook.md",
    sha256: null,
    bookPath: null,
    title: "Lost Chronicles",
    author: "Unknown Wanderer",
    shelf: null,
    favorite: false,
    highlights: [
      {
        id: "hl-yellow-1",
        quote: "A quote from a book not in the vault.",
        comment: "Keep this forever",
        color: "yellow",
        at: null,
        pos: null,
        before: "",
        after: "",
        chapter: null,
        created: "2026-06-20T10:00:00Z",
      },
    ],
    problems: [],
    source: { from: "readera", id: "re-missing" },
  },
];

const library = new FakeLibrary(initialBooks);
const highlights = new FakeHighlightStore(initialNotes);
const places = new FakePlaceStore();
places.saveFrom("Phone", { path: "Books/FieldManual.pdf", sha256: SHA_TWO, title: "Field Manual", author: "Alice Example" }, { at: "0", pos: 0.64 }, "2026-06-18T12:00:00Z");
places.saveFrom("Computer", { path: "Books/Lighthouse.epub", sha256: SHA_ONE, title: "The Lighthouse That Wasn't", author: "Nobody at All" }, { at: "0", pos: 0.35 }, "2026-06-17T12:00:00Z");

const services = fakeServices({
  library,
  highlights,
  places,
  openFile: async () => new FakeBookFile({ ...BOOK, title: "Quiet Voyage", author: "Ben Sample" }),
});

const openedNotes: string[] = [];
const revealed: string[] = [];
const notices: string[] = [];

let activeUi: LibraryUI | null = null;

function remount() {
  activeUi?.destroy();
  const container = document.querySelector<HTMLElement>("#book")!;
  container.style.inset = "0";
  activeUi = new LibraryUI(container, {
    services,
    openNote: async path => { openedNotes.push(path); },
    revealInFiles: async path => { revealed.push(path); },
    readBook: async () => new ArrayBuffer(16),
    notify: message => { notices.push(message); },
  });
}

remount();

const libraryTest = { services, library, highlights, openedNotes, revealed, notices, remount };
declare global {
  interface Window {
    services: typeof services;
    libraryTest: typeof libraryTest;
  }
}
window.services = services;
window.libraryTest = libraryTest;
