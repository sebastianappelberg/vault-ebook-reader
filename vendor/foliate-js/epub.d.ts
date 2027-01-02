export interface Section {
  /** The path in the archive. */
  id: string;
  /** A blob URL of the chapter with its images and styles as blob URLs. Not sanitised. */
  load(): Promise<string | null>;
  unload(): void;
  /** The chapter as it is in the file. Positions are computed against this. */
  createDocument(): Promise<Document>;
  size: number;
  /** The chapter's position in the package, such as `epubcfi(/6/8)`. */
  cfi: string;
  /** "no" for chapters outside the reading order. */
  linear: string | null;
  resolveHref(href: string): string;
}
export interface TocItem { label: string; href: string | null; subitems: TocItem[] | null }
/** A text, or one for each language. */
export type LocalizedText = string | Record<string, string>;
export interface Contributor { name: LocalizedText }

export class EPUB {
  constructor(archive: {
    /** Null for a file that isn't there. */
    loadText(path: string): Promise<string | null>;
    loadBlob(path: string, type?: string): Promise<Blob | null>;
    getSize(path: string): number;
    /** For books with obfuscated fonts. The default needs crypto.subtle, which can be missing. */
    sha1?(text: string): Promise<Uint8Array>;
  });
  init(): Promise<this>;
  sections: Section[];
  resources: {
    /** The package document. */
    opf: Document;
    spine: { idref: string; linear: string | null; properties?: string[] }[];
    /** The position of each item of the spine, also of those that `sections` leaves out. */
    cfis: string[];
    cover?: { href: string; mediaType?: string } | null;
  };
  toc?: TocItem[] | null;
  pageList?: TocItem[] | null;
  dir: string | null;
  metadata: {
    title?: LocalizedText;
    author?: LocalizedText | Contributor | (LocalizedText | Contributor)[];
    language?: string | string[];
    [key: string]: unknown;
  };
  rendition: { layout?: string; [key: string]: unknown };
  /** "data" events can replace a resource as it is loaded, and "load" events can refuse it. */
  transformTarget: EventTarget;
  resolveCFI(cfi: string): { index: number; anchor(doc: Document): Range };
  resolveHref(href: string): { index: number; anchor(doc: Document): Element | null | 0 } | null;
  getCover(): Promise<Blob | null>;
  isExternal(uri: string): boolean;
  destroy(): void;
}
