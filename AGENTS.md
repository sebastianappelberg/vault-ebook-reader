# Vault Ebook Reader: notes for agents

`docs/design.md` is settled: modules, types, note format, positions, views. If it proves wrong, say so to the orchestrating session; don't diverge quietly. `test/boundaries.test.ts` checks its import rules, that nothing uses the network, and that `src/contract.ts` equals the design's text.

This repository is public. Commit only generated or public-domain books, and no personal data.

## Who owns what

| Part | Source | Its tests |
|---|---|---|
| Shell | `src/main.ts`, `src/shell/` | `test/shell.test.ts`, `test/report.test.ts`, `test/obsidian/shell.e2e.ts`, `test/obsidian/journey.e2e.ts` |
| Storage | `src/notes/` | `test/notes*.test.ts`, `test/obsidian/notes.e2e.ts` |
| EPUB | `src/epub/` | `test/epub*.test.ts`, `test/engines/epub.engine.ts`, `test/obsidian/epub.e2e.ts` |
| PDF | `src/pdf/` | `test/pdf*.test.ts`, `test/engines/pdf.engine.ts`, `test/obsidian/pdf.e2e.ts` |
| Shared | `src/anchor/`, `src/ui/`, `src/contract.ts` | `test/anchor.test.ts`, `test/ui.test.ts`, `test/engines/ui.engine.ts` |

- `test/engines/contract.engine.ts`, `test/obsidian/shell.e2e.ts` and `test/obsidian/journey.e2e.ts` don't depend on how a view or the store is built.
- Merging to `main` publishes a release if the version in `manifest.json` has none yet (`release.yml`). It waits only for the Test workflow, not for the other two, so run those before.
- Put CSS in a file of your own anywhere in `src/`: `styles.css` is built from all of them (`styles.ts`), and the harness page of the engine tests loads the same. CSS for inside the EPUB's frame has to be a string in TypeScript.
- All packages are there already. `vendor/foliate-js/` holds foliate-js with type declarations of ours; add to those what you use.

## What the shell does for a view

- Gives it an empty element that fills the space between toolbar and bar (`position: relative`, `overflow: hidden`, text selectable, inside `isolateTouch`). The view brings its own scrolling element.
- Calls `onSelection` before `open`, then `open` once, with data the view may keep or transfer.
- Uses the file's name if `title` is empty. So `BookRef.title` is never empty.
- Shows Highlight while there is a capture and for 600 ms after, and keeps it as long as the finger is on it. It calls `clearSelection` once the highlight is saved, then loads the store again and calls `setHighlights` with all of them.
- Runs the store's calls one after another, and loads again after every `onChange`, `add` and `remove`. What it shows always comes from `load`, so `load` must see what `add` and `remove` have just written.
- Counts a highlight that is missing from the result of `setHighlights` as not placed.
- Finds the book of a link among open tabs, then through the `book` and `book-sha256` properties of notes, then by hashing the books in the vault.

## Helpers

`src/anchor`:
- `findQuote(text, quote, { before, after, hint })` returns `{ start, end }` in the original text, or null. `hint` runs from 0 to 1 over the given text, whitespace included. For many quotes in one text, make `indexText(text)` once and pass that.
- `describeQuote(text, start, end)` gives `quote`, `before` and `after` for a Capture. `collapse` applies the whitespace rule, and `sameText` compares by the search's rules, for checking a stored position.

`src/ui`:
- `lineRects(range, { gap, vertical })` gives one rectangle per line, in the coordinates of the range's window. For PDF text layers use a `gap` of about 1, as they have no text between words. `mergeLines` does the same for rectangles you already have.
- `createHighlightLayer(parent, { blend })` draws them. `parent` must be positioned and move with the text. Every rectangle carries `data-highlight`, which the tests look for, so both views must draw with it. Use `blend: "multiply"` where the page is always white.
- `isolateTouch(element)`: the shell has done this for the container already.
- `logError(where, error)` notes an error for **Copy test report**, and shows it in the console. Use it for every error that is caught. The report must be safe to publish: `where` may only have fixed words and numbers, and an error's message is left out, as it can hold any name. What is kept is its kind, the system's code, places in the code and its `cause`: give that to an error you make from another.

`src/epub/archive.ts`: `openEpub(data)` gives a foliate-js `EPUB`, reading the zip without workers.

PDF.js: `createPdfView` gets the library with its worker set up. Obsidian 1.16.2 ships 5.3.34, and `pdfjs-dist` here is 5.3.31, the nearest published version. Character maps, standard fonts and WebAssembly files are at `/lib/pdfjs/cmaps/`, `/lib/pdfjs/standard_fonts/` and `/lib/pdfjs/wasm/`, which is what Obsidian itself uses, and the harness page has them there too.

## Tests

One file per area, so that sessions don't collide.

Wait with `expect.poll` for the very thing the next line needs: chapters and pages load late, and those far from the screen are freed again. How long it waits is set once, in `vitest.engines.config.ts` and `vitest.obsidian.config.ts`.

**Books** (`test/fixtures/books.ts`) lists what the generated books contain: a unique sentence, repeated ones, nested markup, right-to-left text, a hostile chapter, two columns, a rotated page, ligatures and more. `largePdf()` in `generate.ts` gives the path of the 320-page PDF.

**Engines** (`test/engines/harness.ts`): `openBook(engine, file, options)` opens a book in its view, and `openPage(engine)` only the page. The result has `page` (Playwright's), `select`, `locate`, `drag`, `capture`, `highlight`, `show`, `highlights`, `textRects`, `errors` and `requests`. In `page.evaluate`, use `window.harness.view`, `.ui`, `.anchor` and `.captures`.

**Obsidian** (`test/obsidian/app.ts`): `openApp({ books, files })` starts a real Obsidian with a vault of its own. It has `openBook`, `select` (a real mouse drag), `highlight`, `locate`, `click`, `drag`, `tap`, `swipe`, `emulateMobile("phone" | "tablet")`, `restart`, `kill`, `followLink`, `command`, `message`, `notices`, `read`, `write`, `files`, `run` (code in the app), `until`, `cdp`, `errors` and `requests`. Screenshots of failures are in `test-results/`.

**In the page** (`test/support/page.ts`, as `window.testing` in both): finds text and highlights through frames, so tests don't depend on how a view is built. `selectByScript` selects without input. `locate`, and so `select` and `highlight`, scroll through the book to text that isn't loaded; the others (`has`, `textRects`, `highlights`, `selectByScript`) see only what is loaded.

What no test here can show: selecting by touch. A long press in emulation doesn't select a word, and neither the system's handles and menu nor Safari are there. Say so, and never call an emulated check a device check.

In the workbench, run the last two with `with-test-libs`; see `docs/environment.md`.
