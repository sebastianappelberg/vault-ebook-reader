// A chapter's text, and a safe copy of the chapter for the page.
//
// One walk does both. So the text that is searched, the text on screen and the text that positions count in
// are always the same, whether the chapter is shown or not. Only what is listed here gets into the copy.
import { resolvePath } from "./archive";

const HTML = "http://www.w3.org/1999/xhtml";
const SVG = "http://www.w3.org/2000/svg";
const MATH = "http://www.w3.org/1998/Math/MathML";
const OPS = "http://www.idpf.org/2007/ops";
const XLINK = "http://www.w3.org/1999/xlink";
const XML = "http://www.w3.org/XML/1998/namespace";

const words = (text: string) => new Set(text.split(" "));

/** Left out with everything in them. Any other element that isn't listed leaves its content behind. */
const DROPPED = words("applet audio base button canvas datalist embed frame frameset head iframe input link meta "
  + "noframes optgroup option param rp script select style template textarea title video");
const KEPT = words("a abbr acronym address article aside b bdi bdo big blockquote br caption center cite code col "
  + "colgroup dd del details dfn dir div dl dt em figcaption figure font footer h1 h2 h3 h4 h5 h6 header hgroup hr i "
  + "img ins kbd li main mark menu nav ol p picture pre q rb rt rtc ruby s samp section small span strike strong "
  + "sub summary sup table tbody td tfoot th thead time tr tt u ul var wbr");
const AS_DIV = words("dialog fieldset form legend");
/** Shown as plain blocks of another name, so that nothing in a book can be folded away. styles.ts renames them in rules. */
const UNFOLDED = words("details summary");
/** Text before and after these is apart, also when the file has no space there. */
const BLOCKS = words("address article aside blockquote body br caption center dd details dialog dir div dl dt "
  + "fieldset figcaption figure footer form h1 h2 h3 h4 h5 h6 header hgroup hr legend li main menu nav ol p pre "
  + "section summary table tbody td text tfoot th thead tr ul");
const ATTRIBUTES = words("abbr align alt bgcolor border cellpadding cellspacing cite class clear color colspan "
  + "datetime dir face headers height hspace id lang nowrap noshade open reversed role rowspan rules scope size span "
  + "start title type valign value vspace width");
const SVG_KEPT = words("circle clipPath defs ellipse foreignObject g image line linearGradient marker mask path "
  + "pattern polygon polyline radialGradient rect stop svg switch symbol text textPath tspan use");
const MATH_DROPPED = words("annotation annotation-xml maction");

export interface Content {
  /** The chapter's text, with a line break between blocks. Offsets in a chapter count its UTF-16 units. */
  text: string;
  /** The pieces of the text in order, and the offset where each starts. */
  nodes: Text[];
  starts: number[];
  /** Where each id is in the text. */
  ids: Map<string, number>;
  /** Kept elements in walk order, matching `Copy.elements` 1-to-1. */
  elements: Element[];
}

export interface Copy {
  root: HTMLElement;
  /** The same as the original's, but with the nodes of the copy. */
  nodes: Text[];
  /** Pictures still without their data. */
  images: { element: Element; path: string }[];
  /** For ids with a picture before any text: that picture. The offset of such an id is only that of the text after it. */
  pictures: Map<string, Element>;
  /** Kept elements in walk order, matching `Content.elements` 1-to-1. */
  elements: Element[];
}

interface CopyOptions {
  /** The document that the copy is for. */
  doc: Document;
  path: string;
  /** Whether a link leads somewhere in the book. */
  isInBook(path: string): boolean;
  inlineStyle(css: string): string;
}

/** Reads a chapter's text. `hidden` has the elements that the book's styles don't show. */
export function readContent(source: Document, hidden: ReadonlySet<Element>): Content {
  return walk(source, hidden, null).content;
}

export function copyContent(source: Document, hidden: ReadonlySet<Element>, options: CopyOptions): Copy {
  return walk(source, hidden, options).copy!;
}

function walk(source: Document, hidden: ReadonlySet<Element>, options: CopyOptions | null): { content: Content; copy: Copy | null } {
  const nodes: Text[] = [];
  const starts: number[] = [];
  const ids = new Map<string, number>();
  const elements: Element[] = [];
  const parts: string[] = [];
  let length = 0;
  let apart = false;
  const copy: Copy | null = options && { root: options.doc.createElement("ver-html"), nodes: [], images: [], pictures: new Map(), elements: [] };
  /** Ids since the last text or picture. */
  let waiting: string[] = [];

  const visit = (from: Element, to: Element | null) => {
    for (let node = from.firstChild; node; node = node.nextSibling) {
      if (node.nodeType === 3 || node.nodeType === 4) {
        const { data } = node as Text;
        if (!data) continue;
        if (apart && length) {
          parts.push("\n");
          length++;
        }
        apart = false;
        if (data.trim()) waiting = [];
        nodes.push(node as Text);
        starts.push(length);
        parts.push(data);
        length += data.length;
        if (to) {
          const text = options!.doc.createTextNode(data);
          to.append(text);
          copy!.nodes.push(text);
        }
      } else if (node.nodeType === 1) visitElement(node as Element, to);
    }
  };

  const visitElement = (element: Element, to: Element | null) => {
    const kind = kindOf(element);
    if (kind === "drop" || hidden.has(element) || element.hasAttribute("hidden")) return;
    const block = BLOCKS.has(element.localName);
    apart ||= block;
    for (const name of ["id", "name"]) {
      const id = element.getAttribute(name);
      // Where the text in it will start, after the line break that comes first.
      if (!id || ids.has(id)) continue;
      ids.set(id, length + (apart && length ? 1 : 0));
      waiting.push(id);
    }
    let inner = to;
    if (kind === "keep") elements.push(element);
    if (to && kind === "keep") {
      inner = copyElement(element, options!, copy!);
      copy!.elements.push(inner);
      if (inner.localName === "table") {
        const around = options!.doc.createElement("ver-table");
        around.append(inner);
        to.append(around);
      } else to.append(inner);
      const picture = inner.localName === "img" ? inner : inner.namespaceURI === SVG ? inner.closest("svg") : null;
      if (picture) {
        for (const id of waiting) copy!.pictures.set(id, picture);
        waiting = [];
      }
    }
    // An object's content is only for readers that can't show its picture.
    if (!pictureOf(element)) visit(element, inner);
    apart ||= block;
  };

  const { documentElement } = source;
  const body = documentElement.localName === "html"
    ? [...documentElement.children].find(({ localName }) => localName === "body" || localName === "frameset") : undefined;
  let to: Element | null = null;
  if (copy) {
    const { root } = copy;
    copyAttributes(documentElement.localName === "html" ? documentElement : null, root, options!);
    root.classList.add("ver-root");
    to = options!.doc.createElement("ver-body");
    copyAttributes(body ?? null, to, options!);
    root.append(to);
  }
  if (body) {
    const id = body.getAttribute("id");
    if (id) {
      ids.set(id, 0);
      waiting.push(id);
    }
    visit(body, to);
  } else if (documentElement.localName !== "html") visitElement(documentElement, to);
  return { content: { text: parts.join(""), nodes, starts, ids, elements }, copy };
}

type Kind = "keep" | "drop" | "unwrap";

function kindOf({ namespaceURI, localName }: Element): Kind {
  if (namespaceURI === SVG) return SVG_KEPT.has(localName) ? "keep" : localName === "a" ? "unwrap" : "drop";
  if (namespaceURI === MATH) return MATH_DROPPED.has(localName) || !/^[a-z]+$/i.test(localName) ? "drop" : "keep";
  if (namespaceURI === OPS) return localName === "case" ? "drop" : "unwrap";
  const name = localName.toLowerCase();
  if (DROPPED.has(name)) return "drop";
  return KEPT.has(name) || AS_DIV.has(name) || name === "object" ? "keep" : "unwrap";
}

/** The address of the picture that an <object> stands for. */
function pictureOf(element: Element): string | null {
  if (element.localName !== "object") return null;
  const data = element.getAttribute("data");
  return data && (/^image\//.test(element.getAttribute("type") ?? "") || /\.(svg|png|jpe?g|gif|webp)$/i.test(data)) ? data : null;
}

function copyElement(element: Element, options: CopyOptions, copy: Copy): Element {
  const { doc, path } = options;
  const { namespaceURI, localName } = element;
  const foreign = namespaceURI === SVG || namespaceURI === MATH;
  const picture = pictureOf(element);
  const name = localName.toLowerCase();
  const made = foreign ? doc.createElementNS(namespaceURI, localName)
    : doc.createElement(picture ? "img" : AS_DIV.has(name) || name === "object" ? "div" : UNFOLDED.has(name) ? "ver-" + name : name);
  copyAttributes(element, made, options);

  const addPicture = (href: string | null) => {
    const target = href ? resolvePath(href, path) : null;
    if (target) copy.images.push({ element: made, path: target.path });
  };
  if (made.localName === "img") {
    // Dragging a picture would get in the way of selecting.
    made.setAttribute("draggable", "false");
    addPicture(picture ?? element.getAttribute("src"));
  } else if (namespaceURI === SVG) {
    const href = element.getAttribute("href") ?? element.getAttributeNS(XLINK, "href");
    if (localName === "image") addPicture(href);
    else if (href?.trim().startsWith("#")) made.setAttribute("href", href.trim());
  } else if (name === "a") {
    // Without a real href: that would make a long press open a menu for the link instead of selecting text.
    const target = element.hasAttribute("href") ? resolvePath(element.getAttribute("href")!, path) : null;
    if (target && options.isInBook(target.path)) made.setAttribute("data-href", element.getAttribute("href")!);
  }
  return made;
}

function copyAttributes(from: Element | null, to: Element, { inlineStyle }: CopyOptions) {
  if (!from) return;
  const foreign = from.namespaceURI === SVG || from.namespaceURI === MATH;
  for (const { namespaceURI, localName, name, value } of from.attributes) {
    if (localName === "style" && !namespaceURI) {
      const css = inlineStyle(value);
      if (css) to.setAttribute("style", css);
    } else if (namespaceURI === XML && localName === "lang") to.setAttribute("lang", value);
    else if (namespaceURI === OPS) to.setAttributeNS(OPS, "epub:" + localName, value);
    else if (namespaceURI) continue;
    else if (foreign) {
      if (!/^[a-z][\w-]*$/i.test(name) || /^on|href|^src$/i.test(name) || /url\s*\((?!\s*["']?#)|image-set|\\/i.test(value)) continue;
      to.setAttribute(name, value);
    } else if (ATTRIBUTES.has(name.toLowerCase())) to.setAttribute(name, value);
  }
}

/** Indices into `content.elements` for visual media (or leaf elements if the chapter has no media). */
export function visualElements({ elements }: Content): number[] {
  const media: number[] = [];
  for (let i = 0; i < elements.length; i++) {
    const el = elements[i]!;
    const name = el.localName.toLowerCase();
    if (name === "img" || (name === "svg" && !el.parentElement?.closest("svg")) || !!pictureOf(el)) {
      media.push(i);
    }
  }
  if (media.length) return media;
  const leaves: number[] = [];
  for (let i = 0; i < elements.length; i++) {
    const el = elements[i]!;
    const next = elements[i + 1];
    if (!next || !el.contains(next)) leaves.push(i);
  }
  return leaves;
}

/** The number of the piece that this offset is in: the last that starts at or before it. */
export function pieceAt(starts: readonly number[], offset: number): number {
  let low = 0;
  let high = starts.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (starts[middle]! <= offset) low = middle + 1;
    else high = middle;
  }
  return Math.max(0, low - 1);
}

/**
 * The offset in the text of a place in the document that `nodes` are in. Between two pieces it is where the
 * next one starts, or for the end of a range, where the one before ends.
 */
export function offsetOf(nodes: readonly Text[], { starts }: Content, container: Node, offset: number, atEnd = false): number {
  const place = (container.ownerDocument ?? (container as Document)).createRange();
  place.setStart(container, offset);
  // How many pieces start before the place.
  let low = 0;
  let high = nodes.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (place.comparePoint(nodes[middle]!, 0) < 0) low = middle + 1;
    else high = middle;
  }
  if (nodes[low] === container) return starts[low]! + offset; // its very start
  const before = nodes[low - 1];
  if (before === container) return starts[low - 1]! + offset;
  const end = before ? starts[low - 1]! + before.length : 0;
  return atEnd ? end : starts[low] ?? end;
}

/** A stretch of a chapter's text as the page shows it: apart only where the layout of the copy parts it. */
export function shownText(nodes: readonly Text[], { starts }: Content, start: number, end: number): string {
  const known = new Map<Element, boolean>();
  const parts: string[] = [];
  for (let i = pieceAt(starts, start); i < nodes.length && starts[i]! < end; i++) {
    const from = start - starts[i]!;
    if (i > 0 && from <= 0 && isApart(nodes[i - 1]!, nodes[i]!, known)) parts.push("\n");
    parts.push(nodes[i]!.data.slice(Math.max(0, from), end - starts[i]!));
  }
  return parts.join("");
}

/** Lines of a chapter's text as the page shows them: one line per block break, <br>, or newline in preformatted text. */
export function shownLines(nodes: readonly Text[], { starts }: Content, start: number, end: number): string[] {
  const known = new Map<Element, boolean>();
  const lines: string[] = [];
  let current = "";
  const flush = () => {
    const cleaned = current.replace(/\s+/g, " ").trim();
    if (cleaned) lines.push(cleaned);
    current = "";
  };
  for (let i = pieceAt(starts, start); i < nodes.length && starts[i]! < end; i++) {
    const node = nodes[i]!;
    const from = start - starts[i]!;
    if (i > 0 && from <= 0 && isApart(nodes[i - 1]!, node, known)) flush();
    const slice = node.data.slice(Math.max(0, from), end - starts[i]!);
    const parent = node.parentElement;
    const preserve = !!parent && /^pre|break-spaces/.test(parent.ownerDocument.defaultView!.getComputedStyle(parent).whiteSpace);
    if (preserve && /[\r\n]/.test(slice)) {
      const parts = slice.split(/\r?\n|\r/);
      current += parts[0]!;
      for (let p = 1; p < parts.length; p++) {
        flush();
        current = parts[p]!;
      }
    } else current += slice;
  }
  flush();
  return lines;
}

/** Whether something between two pieces of text puts them on different lines, or in different cells. */
function isApart(before: Text, after: Text, known: Map<Element, boolean>): boolean {
  const parts = (element: Element) => {
    let does = known.get(element);
    if (does === undefined) known.set(element, does = isBlock(element));
    return does;
  };
  let node: Node = before;
  for (;;) {
    if (!node.nextSibling) { // out of an element
      node = node.parentNode!;
      if (parts(node as Element)) return true;
      continue;
    }
    for (let inner: Node | null = node.nextSibling; inner; inner = inner.firstChild) {
      if (inner === after) return false;
      if (inner.nodeType === 1 && parts(inner as Element)) return true;
      node = inner;
    }
  }
}

function isBlock(element: Element): boolean {
  const { namespaceURI } = element;
  const localName = element.localName.replace(/^ver-/, "");
  const { display, float, position } = element.ownerDocument.defaultView!.getComputedStyle(element);
  // These have a display of their own kind, whatever it is called. And all that floats is a block to the browser,
  // but the large first letter of a chapter belongs to its word.
  if (localName === "br" || /^r(uby|b|t|tc)$/.test(localName) || namespaceURI !== HTML || float !== "none" || position === "absolute") {
    return BLOCKS.has(localName);
  }
  return !/^(inline|contents|ruby|none)/.test(display);
}

/** The stretch of a text as a range in the page. It starts and ends in a piece, never between two. */
export function rangeOf(nodes: readonly Text[], { starts }: Content, start: number, end: number): Range | null {
  if (!nodes.length || end <= start) return null;
  const first = pieceAt(starts, start);
  const last = pieceAt(starts, end - 1);
  const range = nodes[first]!.ownerDocument.createRange();
  range.setStart(nodes[first]!, Math.min(start - starts[first]!, nodes[first]!.length));
  range.setEnd(nodes[last]!, Math.min(end - starts[last]!, nodes[last]!.length));
  return range;
}
