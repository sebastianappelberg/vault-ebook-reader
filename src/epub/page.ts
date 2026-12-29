// The page inside the frame that holds the chapters.

/** Blocks scripts and everything that isn't already in memory, should anything get past the copying. */
const POLICY = "default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src blob: data:; font-src blob: data:; "
  + "frame-src 'none'; object-src 'none'; form-action 'none'; base-uri 'none'";

/** All that can hold text. Pictures, drawings, formulas and lines keep their height. */
const TEXT = ":not(img, hr, svg, svg *, math, math *)";

/**
 * Rules in a layer are weaker than the book's, but with !important they are stronger, even than the book's
 * own !important.
 */
const STYLES = `
html {
  margin: 0; overflow-x: hidden; overflow-y: scroll; overflow-anchor: none; overscroll-behavior: contain;
  font-size: calc(16px * var(--ver-scale, 1)); line-height: 1.5;
  -webkit-text-size-adjust: 100%; text-size-adjust: 100%; -webkit-tap-highlight-color: transparent;
}
html, body { background: var(--ver-background, #fff); color: var(--ver-text, #000) }
body { margin: 0; display: flow-root }
.ver-chapter {
  position: relative; display: flow-root; box-sizing: border-box; overflow-x: clip;
  padding: 0 max(16px, calc(50% - 22rem));
}
ver-scope { display: block }
.ver-failed { padding-block: 3em; font-style: italic; -webkit-user-select: none; user-select: none }
@layer ver {
  ver-html, ver-body {
    display: block !important; position: static !important; float: none !important; columns: auto !important;
    width: auto !important; min-width: 0 !important; overflow: visible !important;
    writing-mode: horizontal-tb !important;
  }
  ver-html { position: relative !important; z-index: 0 !important; isolation: isolate !important }
  ver-details, ver-summary { display: block }
  ver-body { padding-block: 1.5rem; overflow-wrap: break-word }
  ver-html * { box-sizing: border-box !important; max-width: 100% !important; min-width: 0 !important; --ver-height: 0px }
  ver-html, ver-html ${TEXT} {
    height: auto !important; max-height: none !important; min-height: var(--ver-height) !important;
    aspect-ratio: auto !important;
  }
  img { height: auto; object-fit: contain !important; -webkit-touch-callout: none }
  svg { overflow: hidden }
  pre { white-space: pre-wrap; overflow-wrap: anywhere }
  table { table-layout: auto !important }
  /* Around every table, so that one with long words can be scrolled by itself. */
  ver-table { display: block !important; overflow-x: auto !important; overflow-y: hidden !important }
  td, th { overflow-wrap: normal; white-space: normal !important }
  a[data-href] { color: var(--ver-link, inherit); text-decoration: underline; cursor: pointer }
}
@layer ver {
  .ver-dark ver-html, .ver-dark ver-html :not(svg, svg *) {
    color: inherit !important; -webkit-text-fill-color: currentcolor !important; border-color: currentcolor !important;
    background-color: transparent !important; background-image: none !important; text-shadow: none !important;
  }
  .ver-dark ver-html a[data-href] { color: var(--ver-link, inherit) !important }
  /* Drawings and formulas are often black on nothing. */
  .ver-dark ver-html img, .ver-dark ver-html svg:not(:has(image)) { background-color: #fff !important; color: #000 !important }
}
`;

export const PAGE = `<!doctype html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${POLICY}"><style>${STYLES}</style></head><body><main></main></body></html>`;

export interface Look { text: string; background: string; link: string; dark: boolean }

/** Obsidian's colours, as they are around the book. */
export function lookOf(container: HTMLElement): Look {
  const view = container.ownerDocument.defaultView!;
  const style = view.getComputedStyle(container);
  let background = "";
  for (let element: Element | null = container; element && !background; element = element.parentElement) {
    const color = view.getComputedStyle(element).backgroundColor;
    if (!/^(transparent|rgba\(.*,\s*0\)|.*\/\s*0%?\))$/.test(color)) background = color;
  }
  background ||= "rgb(255, 255, 255)";
  return {
    text: style.color, background,
    link: style.getPropertyValue("--link-color").trim(),
    // Not from the background's brightness alone: a colour can come in many notations.
    dark: brightness(style.color) > brightness(background),
  };
}

function brightness(color: string): number {
  const numbers = (color.match(/[\d.]+/g) ?? []).map(Number);
  // rgb(1, 2, 3) or color(srgb 0.1 0.2 0.3). Newer notations begin with the lightness.
  if (!/^(rgb|color)/.test(color)) return numbers[0] ?? 0;
  const [red = 0, green = 0, blue = 0] = numbers;
  return (0.3 * red + 0.59 * green + 0.11 * blue) / (color.startsWith("rgb") ? 255 : 1);
}
