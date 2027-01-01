# Vault Ebook Reader: notes for agents

`docs/full-design.md` (features, and how the parts meet) and `docs/design.md` (contract, note format, positions, views) are settled. Where they differ, the first wins. If one proves wrong, say so to the orchestrating session; don't diverge quietly. `test/boundaries.test.ts` checks the import rules, that nothing uses the network, and that `src/contract.ts` equals the text in `docs/design.md`.

This repository is public. Commit only generated or public-domain books, and no personal data.

## Who owns what

| Part | Source | Its tests |
|---|---|---|
| Storage | `src/notes/` (store, format, places, editor extension) | `test/notes*`, `test/places*`, `test/obsidian/notes.e2e.ts` |
| EPUB | `src/epub/` | `test/epub*`, `test/engines/epub.engine.ts`, `test/obsidian/epub.e2e.ts` |
| PDF | `src/pdf/` | `test/pdf*`, `test/engines/pdf.engine.ts`, `test/obsidian/pdf.e2e.ts` |
| Reader | `src/shell/`, `src/main.ts` | `test/shell*`, `test/report.test.ts`, `test/engines/shell.engine.ts`, `test/engines/shell.page.ts`, `test/obsidian/shell.e2e.ts`, `test/obsidian/journey.e2e.ts`, `test/obsidian/reading.e2e.ts` |
| Library | `src/library/` | `test/library*`, `test/engines/library.engine.ts`, `test/engines/library.page.ts`, `test/obsidian/library.e2e.ts`, `test/obsidian/collection.e2e.ts` |
| Import | `src/import/` | `test/import*`, `test/obsidian/import.e2e.ts` |
| Shared | `src/ui/`, `src/anchor/`, `src/shared/`, `src/contract.ts`, `test/fakes/`, `test/support/`, the harness and `app.ts` | `test/ui*`, `test/anchor*`, `test/fakes.test.ts`, `test/boundaries.test.ts`, `test/release-workflow.test.ts`, `test/engines/ui.engine.ts`, `contract.engine.ts`, `support.engine.ts`, `test/obsidian/ui.e2e.ts`, `test/obsidian/release.e2e.ts` |

**Several sessions can work on the parts at the same time, and are merged separately and in any order.** So:
- Edit only your own part's files. Test a part against the fakes, and what happens between parts in Obsidian.
- If you need something of another part or a change to a shared file, say so to the orchestrating session. A small addition to a shared file, such as a missing variable in `test/support/obsidian.css`, is fine if it changes nothing for the others.
- The plugin must work after every merge.
- Merging to `main` publishes a release if the version in `manifest.json` has none yet (`release.yml`). A published one is never replaced, so leave the version alone unless you prepare a release. It waits only for the Test workflow, not for the other two, so run those before.
- Put CSS in a file of your own anywhere in `src/`: `styles.css` is built from all of them (`styles.ts`), and the harness page of the engine tests loads the same. CSS for inside the EPUB's frame has to be a string in TypeScript.
- Obsidian gives every `button` a fixed height, one line, centred content and a surface of its own, with `button:not(.clickable-icon)`, which outweighs a single class. The harness page doesn't have those rules, so look at a button that holds more than a label in Obsidian itself.
- All packages are there already. `@codemirror/state` and `@codemirror/view` are Obsidian's own at run time: never bundle them. `vendor/foliate-js/` holds foliate-js with type declarations of ours; add to those what you use.

## Between the parts

- `src/main.ts` is wired already: it makes the stores, the library and `services`, and calls `registerLibrary` and `registerImport`, which return what `services.openLibrary` and `services.startImport` then run. Keep the entry points and their signatures.
- Reach the plugin's parts from an Obsidian test with `app.plugins.plugins["vault-ebook-reader"].services`.
- The reader sets how much its bars cover with `setRoom(container, { top, bottom })`; views read it with `roomOf(container)`, which is 0 where nothing is set, as for a view without the reader.
- Scrolling inside a view is known only through its `onScroll`, which `onPlace` always follows. The reader calls `library.pause()` while it loads or scrolls, and the library then starts reading no further file in the background.
- The EPUB view passes key presses in its frame on to its container. `docs/full-design.md` says how.

## What the shell does for a view

- Gives it an empty element that fills the space between toolbar and bar (`position: relative`, `overflow: hidden`, text selectable, inside `isolateTouch`). The view brings its own scrolling element.
- Calls `onSelection` before `open`, then `open` once, with data the view may keep or transfer.
- Uses the file's name if `title` is empty. So `BookRef.title` is never empty. `BookRef.author` is what `open` returned, and can be.
- Shows Highlight while there is a capture and for 600 ms after, and keeps it as long as the finger is on it. It calls `clearSelection` once the highlight is saved, then loads the store again and calls `setHighlights` with all of them.
- Runs the store's calls one after another, and loads again after every `onChange`, `add` and `remove`. What it shows always comes from `load`, so `load` must see what `add` and `remove` have just written.
- Counts a highlight that is missing from the result of `setHighlights` as not placed.
- Finds the book of a link among open tabs, then through the `book` and `book-sha256` properties of notes, then by hashing the books in the vault.

## Helpers

`src/shared`: `sha256Hex`, `newId`, `now` (a time as in notes), `newHighlight(capture)`, `formatOf(extension)`, `DEFAULT_APPEARANCE`, `isReadInBackground(size, isMobile)` (whether the library reads a file of this size before it is opened), `takeProgress(services, book, backup, pointAt, logError)` (makes the progress that waits in the book's notes, or a backup's, the reading place, unless there is one).

`src/anchor`:
- `findQuote(text, quote, { before, after, hint })` returns `{ start, end }` in the original text, or null. `hint` runs from 0 to 1 over the given text, whitespace included. For many quotes in one text, make `indexText(text)` once and pass that.
- `describeQuote(text, start, end)` gives `quote`, `before` and `after` for a Capture. `collapse` applies the whitespace rule, and `sameText` compares by the search's rules, for checking a stored position.
- `hitContext(before, after)` gives `before` and `after` of a search result, with "…" where text was left out. The panel shows them as they are.

`src/ui`:
- `lineRects(range, { gap, vertical })` gives one rectangle per line, in the coordinates of the range's window. For PDF text layers use a `gap` of about 1, as they have no text between words. `mergeLines` does the same for rectangles you already have.
- `createHighlightLayer(parent, { blend })` draws them. `parent` must be positioned and move with the text. Every rectangle carries `data-highlight`, which the tests look for, so both views must draw with it. Use `blend: "multiply"` where the page is always white.
- `openSheet(near, { title, wide, tall, clear, content, beforeClose, onClose })` opens a sheet over the window: from below on narrow screens, in the middle or at the side (`wide: "side"`) on others. Fill it in `content(body, sheet)` and return what gets the focus, as an iPhone shows its keyboard only within the tap. `beforeClose` can save and hold it open by returning false. `clear` doesn't darken the book, for appearance. Call `sheet.destroy()` when what it belongs to goes away. It handles Escape, focus and Tab, swipes, the keyboard and safe areas. Add `className = "mod-cta"` to a plain button for the main action.
- `iconButton(parent, { icon, label, onClick })`, with a Lucide name; `segmented(parent, { label, choices, value, onChange })`; `slider(parent, { label, min, max, step, value, format, onInput, onChange, bare })`. Each returns `element` and `set`, which tells nobody. All are at least 44 px. Obsidian draws the icons (`drawIconsWith` in `main.ts`), so on the harness page they are blank.
- `COLORS` has the colours of highlights in their order, and CSS has them as `var(--ver-yellow)` and so on. `THEMES` has the pages of sepia and console. Everything else uses only Obsidian's variables.
- `isolateTouch(element)`: the shell has done this for the container already.
- `logError(where, error)` notes an error for **Copy test report**, and shows it in the console. Use it for every error that is caught. The report must be safe to publish: `where` may only have fixed words and numbers, and an error's message is left out, as it can hold any name. What is kept is its kind, the system's code, places in the code and its `cause`: give that to an error you make from another.

`src/epub/archive.ts`: `openEpub(data)` gives a foliate-js `EPUB`, reading the zip without workers.

PDF.js: `createPdfView` gets the library with its worker set up. Obsidian 1.16.2 ships 5.3.34, and `pdfjs-dist` here is 5.3.31, the nearest published version. Character maps, standard fonts and WebAssembly files are at `/lib/pdfjs/cmaps/`, `/lib/pdfjs/standard_fonts/` and `/lib/pdfjs/wasm/`, which is what Obsidian itself uses, and the harness page has them there too.

## Tests

One file per area, so that sessions don't collide.

Wait with `expect.poll` for the very thing the next line needs: chapters and pages load late, and those far from the screen are freed again. How long it waits is set once, in `vitest.engines.config.ts` and `vitest.obsidian.config.ts`.

**Books** (`test/fixtures/books.ts`) lists what the generated books contain: a unique sentence, repeated ones, nested markup, right-to-left text, a hostile chapter, two columns, a rotated page, ligatures and more. `notes-0.0.1/` has notes that the released 0.0.1 wrote for them: never change those. `largePdf()` in `generate.ts` gives the path of the 320-page PDF.

**Fakes** (`test/fakes/`): `FakeBookView`, `FakeBookFile`, `FakeHighlightStore`, `FakePlaceStore`, `FakeLibrary` and `fakeServices()` follow the contract in memory, in Node, jsdom and the harness page. They hold `BOOK`, or a made-up book of yours (`pages` makes it a PDF).
- What the owner does with a finger is a method of the view: `select`, `tap`, `scrollTo`, `followLink`, `drop` (a handle), `drawArea`, `pinch`. What the view was told is in `appearance`, `highlights`, `marked`, `adjusting`.
- What comes from elsewhere: `store.all` and `store.changed(sha256)`, `places.saveFrom(device, …)`, `library.set(books)`. `library.paused` counts who has paused it. `libraryBook({ path })` makes a book for it.
- `fakeServices().opened` lists what was asked to open. For a failure, use `vi.spyOn(store, "add").mockRejectedValueOnce(…)`.
- If a fake and the contract differ, the contract is right: tell the orchestrating session.

**Engines** (`test/engines/harness.ts`): `openBook(engine, file, options)` opens a book in its view, and `openPage(engine)` only the page. The result has `page` (Playwright's), `select`, `locate`, `drag`, `capture`, `highlight`, `show`, `highlights`, `textRects`, `errors` and `requests`. In `page.evaluate`, use `window.harness.view`, `.ui`, `.anchor`, `.fakes`, `.captures`, `.appearance` (the default), `.resize(size)` and `.openFile(kind, data)`. `load("library.page.ts")` runs a page script of your own there, so nobody has to change `page.ts`.

Both the harness and `openApp` have `press(label)` for any button, choice, slider or menu item that nothing covers, `sheet()` and `noSheet()`, and `tap`, `longPress`, `swipe` and `pinch`. In the engines, touch needs `{ hasTouch: true }`, and `harness.ts` says how it differs from a device: in WebKit only taps are real, and one inside a frame gives no click.

**Obsidian** (`test/obsidian/app.ts`): `openApp({ books, files })` starts a real Obsidian with a vault of its own. It has `openBook`, `select` (a real mouse drag), `highlight`, `locate`, `click`, `drag`, `tap`, `swipe`, `emulateMobile("phone" | "tablet")`, `restart`, `kill`, `followLink`, `command`, `message`, `notices`, `read`, `write`, `files`, `run` (code in the app), `until`, `cdp`, `errors` and `requests`. Screenshots of failures are in `test-results/`.

**In the page** (`test/support/page.ts`, as `window.testing` in both): finds text and highlights through frames, so tests don't depend on how a view is built. `selectByScript` selects without input. `locate`, and so `select` and `highlight`, scroll through the book to text that isn't loaded; the others (`has`, `textRects`, `highlights`, `selectByScript`) see only what is loaded.

What no test here can show: selecting by touch. A long press in emulation doesn't select a word, and neither the system's handles and menu nor Safari are there. Say so, and never call an emulated check a device check.

In the workbench, run the last two with `with-test-libs`; see `docs/environment.md`.
