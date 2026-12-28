export interface Part {
  index: number;
  id?: string;
  offset?: number;
  temporal?: number;
  spatial?: number[];
  text?: string[];
  side?: string;
}
/** One list of parts for each document: the package, then the chapter. */
export type Path = Part[][];
export type Parsed = Path | { parent: Path; start: Path; end: Path };
/** Like a TreeWalker's filter: rejected nodes don't count, skipped ones are replaced by their children. */
export type Filter = (node: Node) => number;

export const isCFI: RegExp;
export function joinIndir(...cfis: string[]): string;
export function parse(cfi: string): Parsed;
export function collapse(cfi: string, toEnd?: boolean): string;
export function collapse(cfi: Parsed, toEnd?: boolean): Path;
export function compare(a: string | Parsed, b: string | Parsed): -1 | 0 | 1;
/** The position within a chapter's document. Join it to the chapter's own with joinIndir. */
export function fromRange(range: Range, filter?: Filter): string;
/** Takes the parsed parts within the chapter only: take off the first, for the package. */
export function toRange(doc: Document, parts: Parsed, filter?: Filter): Range;
export function fromElements(elements: Element[]): string[];
export function toElement(doc: Document, parts: Parsed): Element;
export const fake: { fromIndex(index: number): string; toIndex(parts: Part[]): number };
