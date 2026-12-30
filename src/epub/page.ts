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
body > main { position: relative; padding-top: var(--ver-room-top, 0px); padding-bottom: var(--ver-room-bottom, 0px) }
.ver-chapter {
  position: relative; display: flow-root; box-sizing: border-box; overflow-x: clip;
  padding: 0 var(--ver-pad-inline, max(16px, calc(50% - 22rem)));
}
ver-scope { display: block }
.ver-failed { padding-block: 3em; font-style: italic; -webkit-user-select: none; user-select: none }
.ver-marks {
  position: absolute; inset: 0; margin: 0; padding: 0; border: 0; overflow: hidden; z-index: 2;
  pointer-events: none; -webkit-user-select: none; user-select: none;
}
.ver-mark {
  position: absolute; border-radius: 2px; background: rgba(61, 165, 255, 0.24);
  outline: 2px solid var(--ver-link, #3da5ff);
}
.ver-handles {
  position: absolute; inset: 0; pointer-events: none; z-index: 10;
  -webkit-user-select: none; user-select: none;
}
.ver-handle {
  position: absolute; width: 44px; height: 44px; pointer-events: auto; touch-action: none;
  cursor: ew-resize; display: flex; align-items: center; justify-content: center;
}
.ver-handle-pin { width: 4px; height: 22px; border-radius: 2px; background: var(--ver-link, #3da5ff); position: relative }
.ver-handle-pin::after {
  content: ""; position: absolute; width: 14px; height: 14px; border-radius: 50%;
  background: var(--ver-link, #3da5ff); left: 50%; transform: translateX(-50%); bottom: -7px;
  box-shadow: 0 1px 3px rgba(0, 0, 0, 0.35);
}
.ver-handle[data-side="left"] .ver-handle-pin { transform: translateX(12px) }
.ver-handle[data-side="right"] .ver-handle-pin { transform: translateX(-12px) }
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
  .ver-dark ver-html, .ver-dark ver-html :not(svg, svg *),
  .ver-themed ver-html, .ver-themed ver-html :not(svg, svg *) {
    color: inherit !important; -webkit-text-fill-color: currentcolor !important; border-color: currentcolor !important;
    background-color: transparent !important; background-image: none !important; text-shadow: none !important;
  }
  .ver-dark ver-html a[data-href], .ver-themed ver-html a[data-href] { color: var(--ver-link, inherit) !important }
  /* Drawings and formulas are often black on nothing. */
  .ver-dark ver-html img, .ver-dark ver-html svg:not(:has(image)) { background-color: #fff !important; color: #000 !important }
  .ver-custom-font ver-html, .ver-custom-font ver-html :not(code, pre, kbd, samp, tt, svg, svg *, math, math *) {
    font-family: var(--ver-font) !important;
  }
  .ver-custom-weight ver-html, .ver-custom-weight ver-html :not(b, strong, h1, h2, h3, h4, h5, h6, th, svg, svg *, math, math *) {
    font-weight: var(--ver-weight) !important;
  }
  .ver-custom-line ver-html, .ver-custom-line ver-html :not(sub, sup, svg, svg *, math, math *) {
    line-height: var(--ver-line) !important;
  }
  .ver-hyphenate ver-html, .ver-hyphenate ver-html :not(code, pre, kbd, samp, tt, svg, svg *, math, math *) {
    -webkit-hyphens: auto !important; hyphens: auto !important;
  }
  .ver-no-hyphenate ver-html, .ver-no-hyphenate ver-html :not(code, pre, kbd, samp, tt, svg, svg *, math, math *) {
    -webkit-hyphens: none !important; hyphens: none !important;
  }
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
