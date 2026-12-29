/**
 * How much of a view's container the bars cover at the top and the bottom, in pixels, also while they are hidden.
 * The reader sets both on the container. The views leave this much room above the first and below the last text,
 * and keep it free when they go to a place. Read it again when the container's size or the appearance changes.
 */
export interface Room { top: number; bottom: number }

export function setRoom(container: HTMLElement, { top, bottom }: Room) {
  container.style.setProperty("--ver-room-top", `${top}px`);
  container.style.setProperty("--ver-room-bottom", `${bottom}px`);
}

/** 0 where nothing is set. */
export function roomOf(container: HTMLElement): Room {
  const read = (side: string) => parseFloat(container.style.getPropertyValue(`--ver-room-${side}`)) || 0;
  return { top: read("top"), bottom: read("bottom") };
}
