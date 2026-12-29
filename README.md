# Vault Ebook Reader

An Obsidian plugin for reading and annotating EPUBs and PDFs.

**Highlights are saved as Markdown in your vault**, one note per book, in the folder `Book notes`. You can read them without the plugin, write anything you like between them, and rename or move the note: it is recognised by its `book-sha256` property. Leave the hidden `%% … %%` line under each highlight as it is, as it holds the place in the book. A highlight whose line is damaged stays in the note, and the reader tells you about it. Removing a highlight never removes anything you wrote: if you edited its quote or comment, that text stays in the note.

**This is an early test build.** It exists to find out whether highlighting by touch works well enough on Windows, Android and iPhone. It shows EPUBs as one continuous scroll and PDFs as their real pages, highlights the text you select, and little else. Try it in a vault you can afford to lose, or keep a backup.

- EPUBs open in the reader. For a PDF, choose **Open in reader** in the file's menu or in the command palette.
- Select text, then tap **Highlight** at the bottom.
- The command **Remove the last highlight added** takes back what you just did.

The plugin never changes a book file and never uses the network.

## Install with BRAT

Add `sebastianappelberg/vault-ebook-reader` in [BRAT](https://github.com/TfTHacker/obsidian42-brat). It needs Obsidian 1.7.2 or later, and iOS 16.4 or later on an iPhone.

## Develop

Needs Node 24.15 or later.

```sh
npm ci
npm run dev            # builds main.js and styles.css after every change
npm test               # type check and unit tests
npm run test:engines   # the views in Chromium and WebKit; first: npx playwright install chromium webkit
npm run test:obsidian  # the plugin in a real Obsidian, which is downloaded; on Linux, needs a screen or xvfb-run
npm run fixtures       # makes the test books again
```

[AGENTS.md](AGENTS.md) explains the code and the test helpers, and [docs/design.md](docs/design.md) the design. To release, run `npm version x.y.z` and merge to `main`: a version that has no release yet is published once the tests pass.

## Licence

MIT. `main.js` also contains [foliate-js](vendor/foliate-js/README.md) (MIT), zip.js (BSD-3-Clause) and @noble/hashes (MIT). `test/fixtures/README.md` says where the test books come from.
