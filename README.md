# Vault Ebook Reader

An Obsidian plugin for reading the EPUBs and PDFs in your vault, and for keeping what you highlight in them as Markdown notes.

- **Read** in full screen, with contents, search, themes, and sizes and fonts for EPUBs.
- **Highlight** in five colours, add comments, and copy or translate what you selected.
- **Library** of all books in the vault, with covers, progress and shelves, and all your quotes in one place.
- **Import from ReadEra:** highlights, comments, reading progress and shelves.
- **Go on reading on another device**, if you sync your vault.

**This is an early version.** So far it has been tried in Obsidian on a computer and in simulated phones and tablets. Selecting text by touch in this version hasn't been tested on real devices yet. Keep a backup of your vault.

## Start

- **Open the library** with the **Open library** icon in Obsidian's left ribbon, or with the command of the same name. Tap a book to read it. Opening a book in the reader puts it on **Reading Now** if it was on **To Read** or had no shelf. This creates a book note if needed. Its **⋮** button, a long press or a right click has the shelves and more.
- **From the file list,** an EPUB opens in the reader. A PDF opens in Obsidian's own viewer: choose **Open in reader** in the file's menu instead, or run that command.
- **Highlight:** select text, then tap a colour in the bar at the bottom. That bar also has **Comment** (the speech bubble), **Copy** (two sheets) and **Translate** (two letters). On a PDF page, **More → Highlight area** marks a picture or a table with a box.
- **Change a highlight:** tap it. You can then choose another colour, and there are two more buttons: **Adjust** (the sliders), to drag its ends, and **Delete** (the bin). After deleting, **Undo** is there for some seconds.
- **Full screen:** use **Full screen** in the top bar or the **Toggle full screen** command. Tap the page to show or hide both reader bars in either mode. To leave full screen, show the bars and tap **Exit full screen**, press Escape, or use the command again. On mobile, if the page stops responding, send Obsidian to the background and reopen it to show the bars.
- **The bar at the top** has **Contents** (the list, also with the book's highlights), **Search** (the magnifying glass), **Appearance** (the T) and **More** (**⋮**). The arrow leads to the library.

### Import from ReadEra

1. Make a backup in ReadEra, and put the `.bak` file on this device or in your vault. Put the books into the vault too.
2. In the library, open the **Library menu** (**⋮** at the top) and choose **Import from ReadEra**, or run the command **Import from ReadEra backup**. Choose the backup.
3. Look through the list before you go on. Nothing has been written yet. Books marked **Check match** come first: choose the right file under **Vault book**, or **Not in vault (keep highlights)**.
4. Choose **Start import**.

Highlights of a book that isn't in the vault are kept in a note. When you add the book later, the library shows **Found matching book for imported notes**: choose **Connect**.

You can import again, and highlights that are there already are skipped. That goes by what the backup says about each highlight and its book, so after a book was renamed or moved in ReadEra its highlights can be added a second time. Look at the list each time. The reader's own reading places and the shelves you have set are never overwritten.

If something looks wrong, **Copy backup structure** copies only the names and types of the backup's fields, without titles, quotes or comments, to be sent along with a report.

## What is stored where

| What | Where | On your other devices |
|---|---|---|
| Highlights, comments, shelves | One note per book, in the folder `Book notes` | If you sync notes |
| Where you were in each book | One note per device, in `Book notes/Reading places` | If you sync notes |
| The books | Where you put them. They are never changed | If you sync EPUB and PDF files |
| Appearance, how the library is sorted, covers | On the device, outside the vault | No |

- **The notes are yours.** You can read them without the plugin, write anything between the highlights, and rename or move them: a note is recognised by its `book-sha256` property. Leave the `%% … %%` line under each highlight as it is, as it holds the place in the book. Obsidian shows it only in source mode.
- **Nothing is lost by damage.** A highlight whose line is damaged stays in the note, and the reader tells you about it. Deleting a highlight takes out its quote and its comment, and nothing else that you wrote in the note.
- **Syncing:** any tool that syncs your vault will do. Some skip large files or types other than notes until you allow them, so check that the books themselves arrive. If you were further on another device, the reader offers to **Go** there.
- **Network:** the plugin itself never uses it. Only **Translate** opens Google Translate in your browser, with the selected text, when you tap it.

## Known limits

- **In PDFs, a quote breaks at every printed line**, as a PDF doesn't say where paragraphs end.
- **Scanned PDFs** without text can't be searched or selected, only marked with **Highlight area**.
- **Protected books** can't be opened: EPUBs with DRM, and PDFs with a password.
- **A book is known by the contents of its file.** You can rename and move it, but if the file is replaced by another edition or edited, it counts as another book, and its highlights stay with the old one.
- **On phones and tablets,** files over 60 MB show their cover, title and author only once you have opened them.
- The system's own menu also appears when you select text by touch.
- There are no bookmarks, no turning of pages sideways, no reading aloud, and no other formats.

## If something goes wrong

Run the command **Copy test report**, which is also under **More** in the reader, and paste the text into your message. It has versions, sizes, counts and the last errors, but no titles, file names, quotes or paths. Nothing is sent anywhere.

## Install

It needs Obsidian 1.8.7 or later, and iOS 16.4 or later on an iPhone. BRAT itself needs Obsidian 1.11.4 or later, so update Obsidian first.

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
