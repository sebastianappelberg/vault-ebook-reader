import type { App, TFile } from "obsidian";
import { sha256Hex } from "./hash";
import { EXTENSIONS } from "./view";

/** Finds books by their hash, wherever they are in the vault. Remembers the hashes it has worked out. */
export class BookFinder {
  private readonly app: App;
  private readonly hashes = new Map<string, { stamp: string; sha256: string }>();

  constructor(app: App) {
    this.app = app;
  }

  async find(sha256: string): Promise<TFile | null> {
    const linked = this.linkedFromNotes(sha256);
    // Reading every book can take a while, so the ones a note names come first, then the small ones.
    const rest = this.app.vault.getFiles()
      .filter(file => EXTENSIONS.includes(file.extension.toLowerCase()) && !linked.includes(file))
      .sort((a, b) => a.stat.size - b.stat.size);
    for (const file of [...linked, ...rest]) {
      if (await this.hash(file) === sha256) return file;
    }
    return null;
  }

  private async hash(file: TFile): Promise<string | null> {
    const stamp = `${file.stat.mtime} ${file.stat.size}`;
    const known = this.hashes.get(file.path);
    if (known?.stamp === stamp) return known.sha256;
    try {
      const sha256 = await sha256Hex(await this.app.vault.readBinary(file));
      this.hashes.set(file.path, { stamp, sha256 });
      return sha256;
    } catch {
      return null; // one unreadable book mustn't hide the others
    }
  }

  /** The books that notes with this hash link to in their `book` property. Only a shortcut: it can be outdated. */
  private linkedFromNotes(sha256: string): TFile[] {
    const { metadataCache, vault } = this.app;
    const found = new Set<TFile>();
    for (const note of vault.getMarkdownFiles()) {
      const properties = metadataCache.getFileCache(note)?.frontmatter;
      if (properties?.["book-sha256"] !== sha256) continue;
      const link = /^\[\[([^\]|#]+)/.exec(String(properties["book"]))?.[1];
      const file = link && metadataCache.getFirstLinkpathDest(link, note.path);
      if (file && EXTENSIONS.includes(file.extension.toLowerCase())) found.add(file);
    }
    return [...found];
  }
}
