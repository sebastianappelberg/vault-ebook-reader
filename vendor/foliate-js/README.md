# foliate-js

Files from https://github.com/johnfactotum/foliate-js at commit
`78914aef4466eb960965702401634c2cb348e9b1` (MIT, see `LICENSE`):

- `epub.js`: parses EPUB packages. Changed by us: `Object.groupBy` and `Map.groupBy`, which iOS 16.4 lacks, are
  replaced by the two functions at its top.
- `epubcfi.js`: EPUB positions. Unchanged.
- `zip.js`: that repository's `vendor/zip.js`, a build of [zip.js](https://github.com/gildas-lormeau/zip.js)
  (BSD-3-Clause, see `LICENSE-zip.js`). Unchanged.

The `.d.ts` files are ours and describe only what we use. To update, copy the files from a newer commit, make
that change again and note the commit here. The build only translates syntax, so look for other functions that
iOS 16.4 doesn't have. foliate-js calls its interface unstable, so run all tests afterwards.
