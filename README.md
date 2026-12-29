# Vault Ebook Reader

An Obsidian plugin for reading and annotating EPUBs and PDFs.

**Highlights are saved as Markdown in your vault**, one note per book, in the folder `Book notes`. You can read them without the plugin, write anything you like between them, and rename or move the note: it is recognised by its `book-sha256` property. Leave the hidden `%% … %%` line under each highlight as it is, as it holds the place in the book. A highlight whose line is damaged stays in the note, and the reader tells you about it. Removing a highlight never removes anything you wrote: if you edited its quote or comment, that text stays in the note.

**This is an early test build.** It exists to find out whether highlighting by touch works well enough on Windows, Android and iPhone. It shows EPUBs as one continuous scroll and PDFs as their real pages, highlights the text you select, and little else. Try it in a vault you can afford to lose, or keep a backup.

- EPUBs open in the reader. For a PDF, choose **Open in reader** in the file's menu or in the command palette.
- Select text, then tap **Highlight** at the bottom.
- The command **Remove the last highlight added** takes back what you just did. A highlight that you have changed in the note since stays there.

The plugin never changes a book file and never uses the network.

If something goes wrong, run the command **Copy test report** and paste the text into your message. It has versions, sizes, counts and the last errors, but no titles, file names, quotes or paths. Nothing is sent anywhere.

## Install

It needs Obsidian 1.7.2 or later, and iOS 16.4 or later on an iPhone. BRAT itself needs Obsidian 1.11.4 or later, so update Obsidian first.

### With BRAT, the same on Windows, Android and iPhone

[BRAT](https://github.com/TfTHacker/obsidian42-brat) installs plugins that aren't in Obsidian's list yet, and updates them.

1. In Obsidian, open **Settings → Community plugins**. Turn community plugins on if they are off.
2. Choose **Browse**, search for **BRAT**, install it and enable it.
3. Open the command palette and run **BRAT: Plugins: Add a beta plugin for testing (with or without version)**.
4. As the repository, enter `sebastianappelberg/vault-ebook-reader`. Under **Select a version**, choose **Latest version**.
5. Leave **Enable after installing the plugin** on, and choose **Add plugin**.

Do this on each device, unless your sync also carries plugins. To update later, run **BRAT: Plugins: Check for updates to all beta plugins and UPDATE**.

### By hand

1. Download `main.js`, `manifest.json` and `styles.css` from the [latest release](https://github.com/sebastianappelberg/vault-ebook-reader/releases/latest).
2. Put them into the folder `.obsidian/plugins/vault-ebook-reader` of your vault. Windows shows that folder as any other. On Android, the file manager has to show hidden files. The iPhone's Files app can't show it, so use BRAT there.
3. Restart Obsidian, and enable **Vault Ebook Reader** under **Settings → Community plugins**.

### Test books

Each release also has the books that the plugin is tested with, so that you can try the same ones on every device. Put them anywhere in the vault. `large-test-book.pdf` has 320 pages and 33 MB. `sample.epub` and `sample.pdf` are full of difficult cases. `jekyll-and-hyde.epub` and `federal-register.pdf` are real.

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

[AGENTS.md](AGENTS.md) explains the code and the test helpers, and [docs/design.md](docs/design.md) and [docs/full-design.md](docs/full-design.md) the design. To release, run `npm version x.y.z` and merge to `main`: a version that has no release yet is published once the tests pass.

## Licence

MIT. `main.js` also contains [foliate-js](vendor/foliate-js/README.md) (MIT), zip.js (BSD-3-Clause) and @noble/hashes (MIT). `test/fixtures/README.md` says where the test books come from.
