import type { Appearance, Color } from "../contract";

/**
 * The colours of highlights, in the order in which they are offered. Solid, because the layer of highlights as a
 * whole is see-through. colors.css has the same as `--ver-yellow` and so on; a test compares them.
 */
export const COLORS: Readonly<Record<Color, string>> = {
  yellow: "#ffd000",
  green: "#3ecf5e",
  blue: "#3da5ff",
  red: "#ff5c5c",
  purple: "#b073ff",
};

/** The pages of the themes. "obsidian" has none: its colours are those around the book. */
export const THEMES: Readonly<Record<Exclude<Appearance["theme"], "obsidian">, { background: string; text: string; link: string; dark: boolean }>> = {
  sepia: { background: "#f4ecd8", text: "#4a3a28", link: "#8a4b14", dark: false },
  console: { background: "#0c0f0c", text: "#7fd88f", link: "#c8f7a6", dark: true },
};
