// Appearance sheet: theme, brightness (with dimming note), EPUB typography and PDF zoom/crop/colours.
// Uses clear: true so changes show live on the book behind the sheet.

import type { Appearance, Format } from "../contract";
import { openSheet, segmented, slider, type Sheet } from "../ui";
import type { GlobalSettings, PdfBookSettings } from "./settings";

/** The settings that the controls show. */
export interface ShownSettings {
  global: GlobalSettings;
  pdf: PdfBookSettings;
}

export interface AppearanceSheetOptions extends ShownSettings {
  format: Format;
  onChangeGlobal(patch: Partial<GlobalSettings>): void;
  onChangePdf(patch: Partial<PdfBookSettings>): void;
  onClose?(): void;
}

export interface AppearanceHandle {
  sheet: Sheet;
  /** Has all controls show these, without firing callbacks: for changes by pinching, another tab or another window. */
  show(settings: ShownSettings): void;
}

const FONT_CHOICES = [
  { value: "", label: "Book" },
  { value: "serif", label: "Serif" },
  { value: "sans-serif", label: "Sans" },
  { value: "monospace", label: "Mono" },
] as const;

const ON_OFF = [
  { value: "off", label: "Off" },
  { value: "on", label: "On" },
] as const;

export function openAppearanceSheet(near: HTMLElement, options: AppearanceSheetOptions): AppearanceHandle {
  const { format, onChangeGlobal, onChangePdf, onClose } = options;
  const controls: ((settings: ShownSettings) => void)[] = [];
  /** Makes a control, which from then on shows this value of the settings. */
  const control = <T>(value: (settings: ShownSettings) => T, make: (value: T) => { set(value: T): void }) => {
    const { set } = make(value(options));
    controls.push(settings => set(value(settings)));
  };

  const addSection = (parent: HTMLElement, label?: string) => {
    const group = parent.ownerDocument.createElement("div");
    group.className = "ver-appearance-group";
    if (label) {
      const heading = parent.ownerDocument.createElement("div");
      heading.className = "ver-appearance-label";
      heading.textContent = label;
      group.append(heading);
    }
    parent.append(group);
    return group;
  };

  const sheet = openSheet(near, {
    title: "Appearance",
    clear: true,
    content(body) {
      body.classList.add("ver-appearance-body");

      const themeGroup = addSection(body, "Theme");
      control(({ global }) => global.theme, value => segmented(themeGroup, {
        label: "Theme",
        choices: [
          { value: "obsidian", label: "Obsidian" },
          { value: "sepia", label: "Sepia" },
          { value: "console", label: "Console" },
        ],
        value,
        onChange: theme => onChangeGlobal({ theme }),
      }));

      const brightnessGroup = addSection(body);
      control(({ global }) => Math.round(global.brightness * 100), value => slider(brightnessGroup, {
        label: "Brightness",
        min: 20,
        max: 100,
        step: 5,
        value,
        format: value => `${value} %`,
        onInput: value => onChangeGlobal({ brightness: value / 100 }),
        onChange: value => onChangeGlobal({ brightness: value / 100 }),
      }));
      const note = body.ownerDocument.createElement("div");
      note.className = "ver-appearance-note";
      note.textContent = "Dims the page below your device's brightness. It can't make the screen brighter.";
      brightnessGroup.append(note);

      if (format === "epub") {
        const sizeGroup = addSection(body);
        control(({ global }) => global.fontSize, value => slider(sizeGroup, {
          label: "Font size",
          min: 0.6,
          max: 2.5,
          step: 0.05,
          value,
          format: value => `${Math.round(value * 100)} %`,
          onInput: value => onChangeGlobal({ fontSize: Math.round(value * 100) / 100 }),
          onChange: value => onChangeGlobal({ fontSize: Math.round(value * 100) / 100 }),
        }));

        const fontGroup = addSection(body, "Font");
        control(({ global }) => global.font, value => segmented(fontGroup, {
          label: "Font",
          choices: FONT_CHOICES,
          value,
          onChange: font => onChangeGlobal({ font }),
        }));

        const weightGroup = addSection(body);
        control(({ global }) => global.weight ?? 200, value => slider(weightGroup, {
          label: "Weight",
          min: 200,
          max: 800,
          step: 100,
          value,
          format: value => (value <= 200 ? "Book" : String(value)),
          onInput: value => onChangeGlobal({ weight: value <= 200 ? null : value }),
          onChange: value => onChangeGlobal({ weight: value <= 200 ? null : value }),
        }));

        const spacingGroup = addSection(body);
        control(({ global }) => global.lineSpacing ?? 0.9, value => slider(spacingGroup, {
          label: "Line spacing",
          min: 0.9,
          max: 2.4,
          step: 0.1,
          value,
          format: value => (value < 0.95 ? "Book" : value.toFixed(1)),
          onInput: value => onChangeGlobal({ lineSpacing: value < 0.95 ? null : Math.round(value * 10) / 10 }),
          onChange: value => onChangeGlobal({ lineSpacing: value < 0.95 ? null : Math.round(value * 10) / 10 }),
        }));

        const marginGroup = addSection(body);
        control(({ global }) => global.margin, value => slider(marginGroup, {
          label: "Margins",
          min: 0,
          max: 1,
          step: 0.1,
          value,
          format: value => `${Math.round(value * 100)} %`,
          onInput: value => onChangeGlobal({ margin: Math.round(value * 10) / 10 }),
          onChange: value => onChangeGlobal({ margin: Math.round(value * 10) / 10 }),
        }));

        const hyphenGroup = addSection(body, "Hyphenation");
        control(({ global }) => global.hyphenate ? "on" : "off", value => segmented(hyphenGroup, {
          label: "Hyphenation",
          choices: ON_OFF,
          value,
          onChange: value => onChangeGlobal({ hyphenate: value === "on" }),
        }));
      } else {
        const zoomGroup = addSection(body);
        control(({ pdf }) => pdf.zoom, value => slider(zoomGroup, {
          label: "Zoom",
          min: 0.5,
          max: 3,
          step: 0.05,
          value,
          format: value => `${Math.round(value * 100)} %`,
          onInput: value => onChangePdf({ zoom: Math.round(value * 100) / 100 }),
          onChange: value => onChangePdf({ zoom: Math.round(value * 100) / 100 }),
        }));

        const cropGroup = addSection(body, "Crop margins");
        control(({ pdf }) => pdf.crop ? "on" : "off", value => segmented(cropGroup, {
          label: "Crop margins",
          choices: ON_OFF,
          value,
          onChange: value => onChangePdf({ crop: value === "on" }),
        }));

        const colorGroup = addSection(body, "Original colours");
        control(({ global }) => global.originalColors ? "on" : "off", value => segmented(colorGroup, {
          label: "Original colours",
          choices: ON_OFF,
          value,
          onChange: value => onChangeGlobal({ originalColors: value === "on" }),
        }));
      }
    },
    onClose,
  });

  return {
    sheet,
    show(settings) {
      for (const show of controls) show(settings);
    },
  };
}
