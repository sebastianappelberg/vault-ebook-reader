// Buttons, choices and sliders with one look, large enough for a thumb. controls.css has their styles.

const add = <K extends keyof HTMLElementTagNameMap>(parent: HTMLElement, tag: K, className: string): HTMLElementTagNameMap[K] => {
  const element = parent.ownerDocument.createElement(tag);
  element.className = className;
  parent.append(element);
  return element;
};

type DrawIcon = (parent: HTMLElement, name: string) => void;
let drawIcon: DrawIcon = () => {};
/** Has icons drawn by Obsidian's `setIcon`, which this part can't import. Without it, buttons have only their labels. */
export const drawIconsWith = (draw: DrawIcon) => { drawIcon = draw; };

export interface IconButtonOptions {
  /** The name of a Lucide icon, as for Obsidian's `setIcon`. */
  icon: string;
  /** For screen readers. Obsidian also shows it as a tooltip. */
  label: string;
  onClick(event: MouseEvent): void;
}
export interface IconButton {
  readonly element: HTMLButtonElement;
  /** Another icon and label, for a button that does the opposite the next time. */
  set(icon: string, label: string): void;
  /** Whether what it stands for is on. A button that is never told isn't one of that kind. */
  setPressed(pressed: boolean): void;
}

/** At least 44 pixels in both directions. A press with the mouse leaves the focus, and so the selection, where it is. */
export function iconButton(parent: HTMLElement, { icon, label, onClick }: IconButtonOptions): IconButton {
  const element = add(parent, "button", "clickable-icon ver-icon-button");
  element.type = "button";
  element.addEventListener("mousedown", event => event.preventDefault());
  element.addEventListener("click", onClick);
  const set = (icon: string, label: string) => {
    element.replaceChildren();
    drawIcon(element, icon);
    element.setAttribute("aria-label", label);
  };
  set(icon, label);
  return {
    element, set,
    setPressed(pressed) {
      element.setAttribute("aria-pressed", String(pressed));
      element.classList.toggle("is-active", pressed);
    },
  };
}

let groups = 0;

export interface SegmentedOptions<T extends string> {
  /** What is chosen, for screen readers. */
  label: string;
  choices: readonly { value: T; label: string }[];
  value: T;
  onChange(value: T): void;
}

/** One of a few, all in view. Arrow keys work, as these are radio buttons. */
export function segmented<T extends string>(parent: HTMLElement, { label, choices, value, onChange }: SegmentedOptions<T>) {
  const element = add(parent, "div", "ver-segmented");
  element.setAttribute("role", "radiogroup");
  element.setAttribute("aria-label", label);
  const name = `ver-segmented-${++groups}`;
  const inputs = choices.map(choice => {
    const segment = add(element, "label", "ver-segment");
    const input = add(segment, "input", "");
    Object.assign(input, { type: "radio", name, value: choice.value, checked: choice.value === value });
    input.addEventListener("change", () => { if (input.checked) onChange(choice.value); });
    add(segment, "span", "").textContent = choice.label;
    return input;
  });
  return {
    element,
    /** Shows another choice, without telling `onChange`. */
    set(value: T) { for (const input of inputs) input.checked = input.value === value; },
  };
}

export interface SliderOptions {
  label: string;
  min: number;
  max: number;
  step: number;
  value: number;
  /** The value in words, such as "120 %". Shown beside the label, and read out. */
  format(value: number): string;
  /** While it is being moved. */
  onInput?(value: number): void;
  /** Once it is let go. */
  onChange?(value: number): void;
  /** Only the slider. The label is still there for screen readers. */
  bare?: boolean;
}

export function slider(parent: HTMLElement, { label, min, max, step, value, format, onInput, onChange, bare = false }: SliderOptions) {
  const element = add(parent, "div", "ver-slider");
  const words = bare ? null : add(element, "div", "ver-slider-words");
  if (words) add(words, "span", "").textContent = label;
  const shown = words && add(words, "span", "ver-slider-value");
  const control = add(element, "div", "ver-slider-control");
  const input = add(control, "input", "ver-slider-input");
  const track = add(control, "div", "ver-slider-track");
  track.setAttribute("aria-hidden", "true");
  const fill = add(track, "div", "ver-slider-fill");
  const thumb = add(fill, "div", "ver-slider-thumb");
  Object.assign(input, { type: "range", min: String(min), max: String(max), step: String(step) });
  input.setAttribute("aria-label", label);
  const show = () => {
    const text = format(input.valueAsNumber);
    if (shown) shown.textContent = text;
    input.setAttribute("aria-valuetext", text);
    fill.style.width = `${100 * (input.valueAsNumber - min) / (max - min || 1)}%`;
  };
  const set = (value: number) => {
    input.value = String(value);
    show();
  };
  input.addEventListener("input", () => { show(); onInput?.(input.valueAsNumber); });
  input.addEventListener("change", () => onChange?.(input.valueAsNumber));
  set(value);
  return { element, control, track, fill, thumb, input, /** Shows another value, without telling anyone. */ set };
}
