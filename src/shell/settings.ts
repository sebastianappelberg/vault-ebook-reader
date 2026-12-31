// Reader settings: global (theme, brightness, EPUB text, PDF original colours, last highlight colour) and per-book PDF
// settings (zoom, crop) by SHA-256. What is in memory holds while the app runs; the device's storage is only a copy.

import type { Appearance, Color } from "../contract";
import { COLORS } from "../ui";
import { Failures } from "./failures";

export interface GlobalSettings {
  theme: Appearance["theme"];
  brightness: number;           // 0.2 to 1
  fontSize: number;             // 0.6 to 2.5
  font: string;                 // "" (book's own), "serif", "sans-serif", "monospace"
  weight: number | null;        // 300 to 800, or null (book's own)
  lineSpacing: number | null;   // 1 to 2.4, or null (book's own)
  margin: number;               // 0 to 1
  hyphenate: boolean;
  originalColors: boolean;
  lastColor: Color;
}

export interface PdfBookSettings {
  zoom: number;                 // 0.5 to 3
  crop: boolean;
}

export const GLOBAL_SETTINGS_KEY = "ver-reader-settings";
export const pdfSettingsKey = (sha256: string) => `ver-pdf-${sha256}`;

export const DEFAULT_GLOBAL_SETTINGS: Readonly<GlobalSettings> = {
  theme: "obsidian",
  brightness: 1,
  fontSize: 1,
  font: "",
  weight: null,
  lineSpacing: null,
  margin: 0.5,
  hyphenate: false,
  originalColors: false,
  lastColor: "yellow",
};

export const DEFAULT_PDF_SETTINGS: Readonly<PdfBookSettings> = {
  zoom: 1,
  crop: false,
};

const VALID_THEMES = new Set<Appearance["theme"]>(["obsidian", "sepia", "console"]);
const VALID_FONTS = new Set(["", "serif", "sans-serif", "monospace"]);
const VALID_COLORS = new Set<Color>(Object.keys(COLORS) as Color[]);

const clamp = (value: number, min: number, max: number) => Math.min(Math.max(value, min), max);
const finite = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? value : null);

/** Null if it is blocked or missing. */
export function safeLocalStorage(win: Window | null): Storage | null {
  try {
    return win?.localStorage ?? null;
  } catch {
    return null; // a web view may block it. The owner is told once there is something to save
  }
}

type Raw = Record<string, unknown>;

/** Only what is valid; the rest is as it is by default. */
function globalFrom(raw: Raw): GlobalSettings {
  const base: GlobalSettings = { ...DEFAULT_GLOBAL_SETTINGS };
  if (typeof raw["theme"] === "string" && VALID_THEMES.has(raw["theme"] as Appearance["theme"])) {
    base.theme = raw["theme"] as Appearance["theme"];
  }
  const brightness = finite(raw["brightness"]);
  if (brightness !== null) base.brightness = clamp(brightness, 0.2, 1);
  const fontSize = finite(raw["fontSize"]);
  if (fontSize !== null) base.fontSize = clamp(fontSize, 0.6, 2.5);
  if (typeof raw["font"] === "string" && VALID_FONTS.has(raw["font"])) base.font = raw["font"];
  if (raw["weight"] === null) base.weight = null;
  else {
    const weight = finite(raw["weight"]);
    if (weight !== null) base.weight = clamp(Math.round(weight / 100) * 100, 300, 800);
  }
  if (raw["lineSpacing"] === null) base.lineSpacing = null;
  else {
    const lineSpacing = finite(raw["lineSpacing"]);
    if (lineSpacing !== null) base.lineSpacing = clamp(Math.round(lineSpacing * 10) / 10, 1, 2.4);
  }
  const margin = finite(raw["margin"]);
  if (margin !== null) base.margin = clamp(margin, 0, 1);
  if (typeof raw["hyphenate"] === "boolean") base.hyphenate = raw["hyphenate"];
  if (typeof raw["originalColors"] === "boolean") base.originalColors = raw["originalColors"];
  if (typeof raw["lastColor"] === "string" && VALID_COLORS.has(raw["lastColor"] as Color)) {
    base.lastColor = raw["lastColor"] as Color;
  }
  return base;
}

function pdfFrom(raw: Raw): PdfBookSettings {
  const base: PdfBookSettings = { ...DEFAULT_PDF_SETTINGS };
  const zoom = finite(raw["zoom"]);
  if (zoom !== null) base.zoom = clamp(zoom, 0.5, 3);
  if (typeof raw["crop"] === "boolean") base.crop = raw["crop"];
  return base;
}

/** `sha256` is null for the settings of all books. `from` is whoever made the change, if they said so. */
export type SettingsListener = (patch: Partial<GlobalSettings & PdfBookSettings>, sha256: string | null, from?: unknown) => void;

const NOT_READ = "Your reader settings couldn't be read";
const NOT_SAVED = "Your reader settings couldn't be saved, and are lost when Obsidian closes";

/** One for all readers. Storage is read at the start and when another window writes to it, never to see what we wrote. */
export class Settings {
  global: GlobalSettings;
  private readonly books = new Map<string, PdfBookSettings>();
  private readonly storage: Storage | null;
  private readonly listeners = new Set<SettingsListener>();

  private readonly failures: Failures;
  /** Stops listening to other windows. */
  readonly destroy: () => void;

  /** `win` is told of what other windows write, also those of other vaults. */
  constructor(storage: Storage | null, win: Window | null, tell: (message: string) => void) {
    this.storage = storage;
    this.failures = new Failures(tell);
    this.global = globalFrom(this.read(GLOBAL_SETTINGS_KEY) ?? {});
    const onStorage = ({ key }: StorageEvent) => this.changedElsewhere(key);
    win?.addEventListener("storage", onStorage);
    this.destroy = () => win?.removeEventListener("storage", onStorage);
  }

  book(sha256: string): PdfBookSettings {
    let book = this.books.get(sha256);
    if (!book) this.books.set(sha256, book = pdfFrom(this.read(pdfSettingsKey(sha256)) ?? {}));
    return book;
  }

  change(patch: Partial<GlobalSettings>): void {
    this.global = { ...this.global, ...patch };
    this.write(GLOBAL_SETTINGS_KEY, this.global);
    this.tell(patch, null);
  }

  changeBook(sha256: string, patch: Partial<PdfBookSettings>, from?: unknown): void {
    const book = { ...this.book(sha256), ...patch };
    this.books.set(sha256, book);
    this.write(pdfSettingsKey(sha256), book);
    this.tell(patch, sha256, from);
  }

  onChange(listener: SettingsListener): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  private tell(...change: Parameters<SettingsListener>) {
    for (const listener of [...this.listeners]) listener(...change);
  }

  /** What is stored now replaces what is in memory. If nothing is, or it can't be read, the owner's settings stay. */
  private changedElsewhere(key: string | null) {
    const sha256 = [...this.books.keys()].find(sha256 => key === pdfSettingsKey(sha256));
    if (key !== GLOBAL_SETTINGS_KEY && !sha256) return;
    const raw = this.read(key!);
    if (!raw) return;
    if (sha256) {
      const book = pdfFrom(raw);
      this.books.set(sha256, book);
      this.tell(book, sha256);
    } else {
      this.global = globalFrom(raw);
      this.tell(this.global, null);
    }
  }

  /** Null if there is nothing, or it can't be read. */
  private read(key: string): Raw | null {
    try {
      const parsed: unknown = JSON.parse(this.storage?.getItem(key) ?? "null");
      this.failures.works(NOT_READ);
      return parsed && typeof parsed === "object" ? parsed as Raw : null;
    } catch (error) {
      this.failures.failed(NOT_READ, error);
      return null;
    }
  }

  /** If it is full or blocked, they last as long as the app runs. */
  private write(key: string, value: object) {
    try {
      if (!this.storage) throw new Error("the storage is blocked");
      this.storage.setItem(key, JSON.stringify(value));
      this.failures.works(NOT_SAVED);
    } catch (error) {
      this.failures.failed(NOT_SAVED, error);
    }
  }
}

export function toAppearance(global: GlobalSettings, pdf: PdfBookSettings): Appearance {
  return {
    theme: global.theme,
    fontSize: global.fontSize,
    font: global.font,
    weight: global.weight,
    lineSpacing: global.lineSpacing,
    margin: global.margin,
    hyphenate: global.hyphenate,
    zoom: pdf.zoom,
    crop: pdf.crop,
    originalColors: global.originalColors,
  };
}
