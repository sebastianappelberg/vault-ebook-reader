// The text of "Copy test report". Whoever reads it learns about the device and about sizes, not about what is read.

export interface ReportFacts {
  plugin: string;
  obsidian: string;
  platform: Partial<Record<"isIosApp" | "isAndroidApp" | "isDesktopApp" | "isMobile" | "isPhone" | "isTablet", boolean>>;
  window: Window;
  book: {
    format: string; size: number; zoom: number; opening: number | null; exact: number; moved: number; unplaced: number;
    unreadable: number; width: number; height: number;
  } | null;
  touch: boolean;
  /** Made safe by logError already. */
  errors: readonly string[];
}

/** The system and the engine that a browser says it is, without the device's model. */
export function engineOf(userAgent: string): { system: string; engine: string } {
  const find = (pattern: RegExp) => pattern.exec(userAgent)?.[1]?.replaceAll("_", ".");
  const ios = find(/(?:iPhone|iPad|CPU) OS (\d[\d_]*)/) ?? find(/iPhone OS (\d[\d_]*)/);
  const android = find(/Android (\d[\d.]*)/);
  const windows = find(/Windows NT (\d[\d.]*)/);
  const mac = find(/Mac OS X (\d[\d_.]*)/);
  const system = ios ? `iOS ${ios}` : android ? `Android ${android}` : windows ? `Windows NT ${windows}`
    : mac ? `macOS ${mac}, or an iPad` : /Linux/.test(userAgent) ? "Linux" : "unknown system";
  const chrome = find(/Chrome\/(\d[\d.]*)/);
  const webkit = find(/AppleWebKit\/(\d[\d.]*)/);
  return { system, engine: chrome ? `Chromium ${chrome}` : webkit ? `WebKit ${webkit}` : "unknown web view" };
}

export function testReport({ plugin, obsidian, platform, window, book, touch, errors }: ReportFacts): string {
  const { system, engine } = engineOf(window.navigator.userAgent);
  const app = platform.isIosApp ? "iOS app" : platform.isAndroidApp ? "Android app" : platform.isDesktopApp ? "desktop app" : "unknown app";
  const layout = platform.isPhone ? "phone" : platform.isTablet ? "tablet" : platform.isMobile ? "mobile" : "desktop";
  const { screen, innerWidth, innerHeight, devicePixelRatio } = window;
  const lines = [
    `Vault Ebook Reader ${plugin}, Obsidian ${obsidian}`,
    `Platform: ${app}, ${layout} layout, ${system}`,
    `Web view: ${engine}`,
    `Screen: ${screen.width} × ${screen.height}, density ${Math.round(devicePixelRatio * 100) / 100}, window ${innerWidth} × ${innerHeight}`,
    `Touch used: ${touch ? "yes" : "no"}`,
  ];
  if (book) {
    const { format, size, zoom, opening, exact, moved, unplaced, unreadable, width, height } = book;
    lines.push(
      `Book: ${format.toUpperCase()}, ${(size / 1e6).toFixed(1)} MB, ${opening === null ? "not open" : `opened in ${(opening / 1000).toFixed(1)} s`}`,
      `Zoom: ${Math.round(zoom * 100)} %, book area ${width} × ${height}`,
      `Highlights: ${exact + moved} placed (${moved} of them found again by their text), ${unplaced} unplaced, ${unreadable} unreadable`,
    );
  } else lines.push("Book: none open");
  lines.push(`Last errors: ${errors.length || "none"}`, ...errors);
  return lines.join("\n") + "\n";
}
