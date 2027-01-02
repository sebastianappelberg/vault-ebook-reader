// Sheet UI for importing a ReadEra backup (.bak): choose, preview, import, and report.
import type { BookNote, LibraryBook, Services } from "../contract";
import { isReadInBackground } from "../shared";
import { logError, openSheet, type Sheet } from "../ui";
import { describeStructure, parseBackup, readBackupZip, type ParsedBackup } from "./backup";
import { basenameOf, matchBooks, type BookMatch } from "./match";
import { runImport, type ImportReport } from "./run";

export interface VaultBackupFile {
  path: string;
  name: string;
  size: number;
}

export interface ImportSheetOptions {
  container: HTMLElement;
  services: Services;
  isMobile: boolean;
  listVaultBackups(): VaultBackupFile[];
  readVaultFile(path: string): Promise<ArrayBuffer>;
  readBook(path: string): Promise<ArrayBuffer>;
  copyText(text: string): Promise<void>;
  notify(message: string): void;
  onClose?(): void;
}

type Stage = "choose" | "preview" | "importing" | "report";

const el = <K extends keyof HTMLElementTagNameMap>(
  parent: HTMLElement,
  tag: K,
  className = "",
  text?: string,
): HTMLElementTagNameMap[K] => {
  const node = parent.ownerDocument.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  parent.append(node);
  return node;
};

const formatSize = (bytes: number): string => {
  if (bytes >= 1_000_000) return `${(bytes / 1_000_000).toFixed(1)} MB`;
  if (bytes >= 1_000) return `${Math.round(bytes / 1_000)} KB`;
  return `${bytes} B`;
};

const formatHighlights = (count: number): string =>
  count === 1 ? "1 highlight" : `${count} highlights`;

const formatVaultLabel = (book: LibraryBook): string => {
  const fileName = book.path.split(/[\\/]/).pop() ?? book.path;
  if (book.title && book.author) return `${book.title} — ${book.author} (${fileName})`;
  if (book.title && book.title !== fileName) return `${book.title} (${fileName})`;
  return fileName;
};

const sortedVaultBooks = (books: readonly LibraryBook[]): LibraryBook[] =>
  books.slice().sort((a, b) => a.path.localeCompare(b.path));

const stillReading = (books: readonly LibraryBook[], isMobile: boolean): string => {
  const count = books.filter(({ sha256, problem, size }) => sha256 === null && problem === null && isReadInBackground(size, isMobile)).length;
  return count ? `Still reading ${count} ${count === 1 ? "book" : "books"} of your vault. More matches can turn up until that is done.` : "";
};

const removeNode = (node: Node): void => {
  node.parentNode?.removeChild(node);
};

const syncSelectOptions = (select: HTMLSelectElement, vaultBooks: readonly LibraryBook[]): void => {
  const desired: [string, string][] = [["", "Not in vault (keep highlights)"]];
  for (const vb of vaultBooks) desired.push([vb.path, formatVaultLabel(vb)]);

  if (select.options.length === desired.length) {
    let same = true;
    for (let i = 0; i < desired.length; i++) {
      const opt = select.options[i]!;
      const [value, label] = desired[i]!;
      if (opt.value !== value || opt.textContent !== label) {
        same = false;
        break;
      }
    }
    if (same) return;
  }

  const desiredValues = new Set(desired.map(([value]) => value));
  const existingByValue = new Map<string, HTMLOptionElement>();
  for (const opt of Array.from(select.options)) {
    if (!desiredValues.has(opt.value) || existingByValue.has(opt.value)) {
      removeNode(opt);
    } else {
      existingByValue.set(opt.value, opt);
    }
  }

  const doc = select.ownerDocument;
  for (let i = 0; i < desired.length; i++) {
    const [value, label] = desired[i]!;
    let opt = existingByValue.get(value);
    if (!opt) {
      opt = doc.createElement("option");
      opt.value = value;
      opt.textContent = label;
    } else if (opt.textContent !== label) {
      opt.textContent = label;
    }
    const atIndex = select.children[i] ?? null;
    if (atIndex !== opt) select.insertBefore(opt, atIndex);
  }
};

interface PreviewRow {
  card: HTMLElement;
  head: HTMLElement;
  badge: HTMLElement | null;
  reason: HTMLElement | null;
  selectWrap: HTMLElement;
  select: HTMLSelectElement;
  /** Whether a better match is waiting until the owner has left the selector. */
  isWaiting: boolean;
}

interface PreviewUi {
  summaryDetailsEl: HTMLElement;
  readingEl: HTMLElement;
  rows: Map<string, PreviewRow>;
}

const updateRowBadge = (row: PreviewRow, confidence: BookMatch["confidence"]): void => {
  if (confidence === "certain") {
    if (row.badge) {
      removeNode(row.badge);
      row.badge = null;
    }
    return;
  }
  const cls = `ver-import-badge is-${confidence}`;
  const text = confidence === "uncertain" ? "Check match" : "Not in vault";
  if (!row.badge) {
    row.badge = el(row.head, "span", cls, text);
  } else {
    if (row.badge.className !== cls) row.badge.className = cls;
    if (row.badge.textContent !== text) row.badge.textContent = text;
  }
};

const updateRowReason = (row: PreviewRow, reason: string | null): void => {
  if (!reason) {
    if (row.reason) {
      removeNode(row.reason);
      row.reason = null;
    }
    return;
  }
  if (!row.reason) {
    const node = row.card.ownerDocument.createElement("div");
    node.className = "ver-import-book-reason";
    node.textContent = reason;
    row.card.insertBefore(node, row.selectWrap);
    row.reason = node;
  } else if (row.reason.textContent !== reason) {
    row.reason.textContent = reason;
  }
};

export function openImportSheet(options: ImportSheetOptions): Sheet {
  const { container, services, isMobile, listVaultBackups, readVaultFile, readBook, copyText, notify, onClose } = options;

  let stage: Stage = "choose";
  let parsed: ParsedBackup | null = null;
  /** What the chosen backup holds, also if no books were found in it: its structure then tells why. */
  let raw: unknown;
  let backupLabel = "";
  let matches: BookMatch[] = [];
  let notes: BookNote[] = [];
  let selectedPaths = new Map<string, string>(); // book.sourceId -> vault path or ""
  let manualChoices = new Set<string>();
  let errorText: string | null = null;
  let loading = false;
  let abortController: AbortController | null = null;
  let activeRun: Promise<void> | null = null;
  let report: ImportReport | null = null;
  let progressText = "";
  let progressCurrent = 0;
  let progressTotal = 0;
  let bodyEl: HTMLElement | null = null;
  let offLibrary: (() => void) | null = null;
  let sheet!: Sheet;

  const copyStructure = async () => {
    if (raw === undefined) return;
    try {
      await copyText(describeStructure(raw));
      notify("Copied backup structure. It contains only field names and types, no values.");
    } catch (error) {
      logError("copying ReadEra backup structure", error);
      notify("Could not copy the backup structure.");
    }
  };

  const addStructureButton = (parent: HTMLElement) => {
    const button = el(parent, "button", "", "Copy backup structure");
    button.type = "button";
    button.addEventListener("click", () => void copyStructure());
    return button;
  };

  const loadBackup = async (name: string, read: () => Promise<ArrayBuffer>) => {
    if (loading) return;
    loading = true;
    errorText = null;
    raw = undefined;
    render();
    try {
      const data = await read();
      raw = await readBackupZip(data);
      const nextParsed = await parseBackup(raw);
      notes = await services.highlights.notes();
      parsed = nextParsed;
      backupLabel = name;
      manualChoices = new Set();
      matches = matchBooks(parsed.books, sortedVaultBooks(services.library.books()), notes);
      selectedPaths = new Map(matches.map(match => [match.book.sourceId, match.target?.path ?? ""]));
      stage = "preview";
    } catch (error) {
      logError("reading ReadEra backup", error);
      errorText = error instanceof Error ? error.message : String(error);
    } finally {
      loading = false;
      render();
    }
  };

  const startRun = () => {
    if (!parsed || activeRun) return;
    const vaultByPath = new Map(services.library.books().map(book => [book.path, book]));
    const plan = matches.map(match => {
      const path = selectedPaths.get(match.book.sourceId) ?? "";
      return {
        book: match.book,
        target: path ? vaultByPath.get(path) ?? null : null,
      };
    });

    abortController = new AbortController();
    stage = "importing";
    progressCurrent = 0;
    progressTotal = plan.length;
    progressText = plan.length > 0 ? `Preparing ${plan.length} ${plan.length === 1 ? "book" : "books"}…` : "Nothing to import.";
    render();

    activeRun = runImport(plan, {
      services,
      readBook,
      signal: abortController.signal,
      onProgress({ current, total, title }) {
        progressCurrent = current;
        progressTotal = total;
        progressText = `Importing ${current} of ${total}: ${title}`;
        updateProgressUi();
      },
    })
      .then(result => {
        report = result;
        stage = "report";
      })
      .catch(error => {
        logError("running ReadEra import", error);
        errorText = error instanceof Error ? error.message : String(error);
        stage = "preview";
      })
      .finally(() => {
        abortController = null;
        activeRun = null;
        render();
      });
  };

  let progressLabelEl: HTMLElement | null = null;
  let progressBarEl: HTMLProgressElement | null = null;
  let previewUi: PreviewUi | null = null;

  const updateSummaryDetails = (summaryDetailsEl: HTMLElement) => {
    const totalCitations = matches.reduce((sum, m) => sum + m.book.citations.length, 0);
    const uncertainCount = matches.filter(m => m.confidence === "uncertain").length;
    const details = [
      `${matches.length} ${matches.length === 1 ? "book" : "books"}`,
      formatHighlights(totalCitations),
      ...(uncertainCount > 0 ? [`${uncertainCount} uncertain ${uncertainCount === 1 ? "match" : "matches"}`] : []),
      ...(parsed && parsed.skippedEmpty > 0 ? [`${parsed.skippedEmpty} empty skipped`] : []),
    ];
    summaryDetailsEl.textContent = details.join(" · ");
  };

  const updateProgressUi = () => {
    if (progressLabelEl) progressLabelEl.textContent = progressText;
    if (progressBarEl) {
      progressBarEl.max = Math.max(1, progressTotal);
      progressBarEl.value = progressCurrent;
    }
  };

  const renderChoose = (body: HTMLElement): HTMLElement => {
    el(body, "p", "ver-import-intro", "Choose a ReadEra backup file (.bak) to preview its books, highlights, and reading progress before anything is written.");
    if (errorText) {
      el(body, "div", "ver-import-error", errorText);
      if (raw !== undefined) addStructureButton(el(body, "div", "ver-import-actions"));
    }

    const fileInput = el(body, "input", "ver-import-file-input");
    fileInput.type = "file";
    fileInput.accept = ".bak,.zip,application/zip,application/octet-stream";
    fileInput.addEventListener("change", () => {
      const file = fileInput.files?.[0];
      if (!file) return;
      void loadBackup(file.name, () => file.arrayBuffer());
      fileInput.value = "";
    });

    const pickButton = el(body, "button", "mod-cta ver-import-primary", loading ? "Reading backup…" : "Choose backup file…");
    pickButton.type = "button";
    pickButton.disabled = loading;
    pickButton.addEventListener("click", () => fileInput.click());

    const vaultBackups = listVaultBackups();
    if (vaultBackups.length > 0) {
      el(body, "div", "ver-import-section-title", "Backups in your vault");
      const list = el(body, "div", "ver-import-vault-list");
      for (const file of vaultBackups) {
        const row = el(list, "button", "ver-import-vault-item");
        row.type = "button";
        row.disabled = loading;
        el(row, "span", "ver-import-vault-name", file.name);
        el(row, "span", "ver-import-vault-meta", `${file.path} · ${formatSize(file.size)}`);
        row.addEventListener("click", () => void loadBackup(file.name, () => readVaultFile(file.path)));
      }
    } else {
      el(body, "p", "ver-import-muted", "No .bak files were found in your vault. You can pick one from your device above.");
    }

    return pickButton;
  };

  const renderPreview = (body: HTMLElement): HTMLElement => {
    const vaultBooks = sortedVaultBooks(services.library.books());

    const summary = el(body, "div", "ver-import-summary");
    el(summary, "div", "ver-import-summary-title", backupLabel || "ReadEra backup");
    const summaryDetailsEl = el(summary, "div", "ver-import-muted");
    updateSummaryDetails(summaryDetailsEl);
    const readingEl = el(summary, "div", "ver-import-reading", stillReading(vaultBooks, isMobile));

    if (errorText) el(body, "div", "ver-import-error", errorText);

    const actions = el(body, "div", "ver-import-actions");
    const startBtn = el(actions, "button", "mod-cta", "Start import");
    startBtn.type = "button";
    startBtn.disabled = matches.length === 0;
    startBtn.addEventListener("click", startRun);

    const structureBtn = addStructureButton(actions);

    const backBtn = el(actions, "button", "", "Choose another file");
    backBtn.type = "button";
    backBtn.addEventListener("click", () => {
      parsed = null;
      raw = undefined;
      errorText = null;
      stage = "choose";
      render();
    });

    if (matches.length === 0) {
      el(body, "p", "ver-import-muted", "This backup has no highlights, reading progress, or shelves to import.");
      return structureBtn;
    }

    const list = el(body, "div", "ver-import-book-list");
    const rows = new Map<string, PreviewRow>();
    for (const match of matches) {
      const { book } = match;
      const card = el(list, "div", `ver-import-book is-${match.confidence}`);
      const head = el(card, "div", "ver-import-book-head");
      el(head, "div", "ver-import-book-title", book.title);

      const metaParts: string[] = [];
      if (book.author) metaParts.push(book.author);
      metaParts.push(formatHighlights(book.citations.length));
      if (book.progress !== null) metaParts.push(`${Math.round(book.progress * 100)} %`);
      if (book.finished) metaParts.push("Finished");
      else if (book.shelf === "reading-now") metaParts.push("Reading Now");
      else if (book.shelf === "to-read") metaParts.push("To Read");
      if (book.favorite) metaParts.push("Favorite");
      el(card, "div", "ver-import-book-meta", metaParts.join(" · "));

      const selectWrap = el(card, "label", "ver-import-match-row");
      el(selectWrap, "span", "ver-import-match-label", "Vault book");
      const select = el(selectWrap, "select", "dropdown ver-import-select");
      select.setAttribute("aria-label", `Vault book for ${book.title}`);
      syncSelectOptions(select, vaultBooks);

      const row: PreviewRow = { card, head, badge: null, reason: null, selectWrap, select, isWaiting: false };
      updateRowBadge(row, match.confidence);
      updateRowReason(row, match.reason);

      const currentValue = selectedPaths.get(book.sourceId) ?? "";
      select.value = vaultBooks.some(vb => vb.path === currentValue) ? currentValue : "";
      select.addEventListener("change", () => {
        manualChoices.add(book.sourceId);
        selectedPaths.set(book.sourceId, select.value);
      });
      select.addEventListener("blur", () => { if (row.isWaiting) refreshPreview(); });
      rows.set(book.sourceId, row);
    }

    previewUi = { summaryDetailsEl, readingEl, rows };
    return startBtn;
  };

  const refreshPreview = () => {
    if (stage !== "preview" || !parsed || !previewUi) return;
    const vaultBooks = sortedVaultBooks(services.library.books());
    const vaultByPath = new Map(vaultBooks.map(vb => [vb.path, vb]));
    const nextMatches = matchBooks(parsed.books, vaultBooks, notes);
    const nextById = new Map(nextMatches.map(m => [m.book.sourceId, m]));
    const activeEl = bodyEl?.ownerDocument.activeElement ?? null;
    const isValid = (p: string) => p !== "" && vaultByPath.has(p);

    const updatedMatches: BookMatch[] = [];
    for (const prevMatch of matches) {
      const id = prevMatch.book.sourceId;
      const nextMatch = nextById.get(id) ?? prevMatch;
      const row = previewUi.rows.get(id);
      if (!row) {
        updatedMatches.push(nextMatch);
        continue;
      }

      syncSelectOptions(row.select, vaultBooks);

      const prevPath = selectedPaths.get(id) ?? "";
      const isFocused = activeEl === row.select;
      const autoPath = nextMatch.target && isValid(nextMatch.target.path) ? nextMatch.target.path : "";

      const selectedBook = vaultByPath.get(prevPath);
      const selfMatch = selectedBook ? matchBooks([prevMatch.book], [selectedBook], notes)[0]! : null;
      // The file of an earlier import replaces any other suggestion once it is read. Otherwise only an empty one is filled:
      // uncertain without the owner having cleared it, it waited for that file.
      const isLastTimes = !!nextMatch.isEarlier && !selfMatch?.isEarlier;
      const isBetter = !manualChoices.has(id) && autoPath !== ""
        && (isLastTimes || (prevPath === "" && (nextMatch.confidence === "certain" || prevMatch.confidence === "uncertain")));
      row.isWaiting = isBetter && isFocused;

      let nextPath: string;
      let displayMatch: BookMatch;
      if (isBetter && !isFocused) {
        nextPath = autoPath;
        displayMatch = nextMatch;
      } else if (prevPath !== "") {
        if (selectedBook && selfMatch) {
          nextPath = prevPath;
          if (autoPath === prevPath) {
            displayMatch = nextMatch;
          } else {
            const reason = isLastTimes
              ? `Last time it went into ${basenameOf(autoPath)}; please check`
              : selfMatch.confidence === "none"
                ? "Selected file no longer matches; please verify"
                : nextMatch.confidence === "uncertain"
                  ? nextMatch.reason
                  : "Another vault file also matches; please verify";
            displayMatch = { book: prevMatch.book, target: selectedBook, confidence: "uncertain", reason };
          }
        } else {
          manualChoices.add(id);
          nextPath = "";
          displayMatch = nextMatch.confidence === "none"
            ? nextMatch
            : { ...nextMatch, target: null, confidence: "none", reason: "Previously selected file is no longer in vault" };
        }
      } else {
        nextPath = "";
        displayMatch = nextMatch.confidence === "none" ? nextMatch : prevMatch;
      }

      selectedPaths.set(id, nextPath);
      if (row.select.value !== nextPath) row.select.value = nextPath;

      updatedMatches.push(displayMatch);

      const nextCardClass = `ver-import-book is-${displayMatch.confidence}`;
      if (row.card.className !== nextCardClass) row.card.className = nextCardClass;
      updateRowBadge(row, displayMatch.confidence);
      updateRowReason(row, displayMatch.reason);
    }

    matches = updatedMatches;
    updateSummaryDetails(previewUi.summaryDetailsEl);
    previewUi.readingEl.textContent = stillReading(vaultBooks, isMobile);
  };

  const renderImporting = (body: HTMLElement): HTMLElement => {
    progressLabelEl = el(body, "p", "ver-import-progress-label", progressText);
    progressBarEl = el(body, "progress", "ver-import-progress-bar");
    updateProgressUi();
    el(body, "p", "ver-import-muted", "Cancelling stops safely between books.");
    const cancelBtn = el(body, "button", "", "Cancel");
    cancelBtn.type = "button";
    cancelBtn.addEventListener("click", () => {
      cancelBtn.disabled = true;
      cancelBtn.textContent = "Cancelling…";
      abortController?.abort();
    });
    return cancelBtn;
  };

  const renderReport = (body: HTMLElement): HTMLElement => {
    if (!report) return body;
    el(
      body,
      "p",
      "ver-import-intro",
      report.cancelled ? "Import cancelled. Books already imported are summarized below." : "Import finished.",
    );

    const totals = el(body, "div", "ver-import-totals");
    const stat = (label: string, value: number) => {
      const box = el(totals, "div", "ver-import-stat");
      el(box, "span", "ver-import-stat-value", String(value));
      el(box, "span", "ver-import-stat-label", label);
    };
    stat("Found", report.found);
    stat("Placed", report.placed);
    stat("Not placed", report.unplaced);
    stat("Already there", report.alreadyThere);
    if (report.failed > 0) stat("Failed", report.failed);

    if (report.detachedCount > 0) {
      const failed = report.metaFailedCount;
      el(
        body,
        "p",
        "ver-import-note",
        `${report.detachedCount} ${report.detachedCount === 1 ? "book isn't" : "books aren't"} in the vault. The highlights are kept in notes all the same${failed ? "" : ", with reading progress and shelf"}, and the library offers to connect them once a book's file is there.${failed ? ` ${failed < report.detachedCount ? `For ${failed} of them, reading` : "Reading"} progress or shelf couldn't be kept: see below.` : ""}`,
      );
    }
    if (report.metaLostCount > 0) {
      const isOne = report.metaLostCount === 1;
      el(
        body,
        "p",
        "ver-import-note",
        `${report.metaLostCount} ${isOne ? "book" : "books"} without highlights ${isOne ? "isn't" : "aren't"} in the vault either, so ${isOne ? "its" : "their"} reading progress and shelf aren't saved. Import again once the ${isOne ? "file is" : "files are"} there.`,
      );
    }

    const actions = el(body, "div", "ver-import-actions");
    const doneBtn = el(actions, "button", "mod-cta", "Done");
    doneBtn.type = "button";
    doneBtn.addEventListener("click", () => void sheet.close());
    addStructureButton(actions);

    const list = el(body, "div", "ver-import-book-list");
    for (const item of report.books) {
      const row = el(list, "div", `ver-import-book${item.error ? " is-error" : ""}`);
      const head = el(row, "div", "ver-import-book-head");
      el(head, "div", "ver-import-book-title", item.title);
      if (item.detached) el(head, "span", "ver-import-badge is-none", "Not in vault");
      else if (item.attached) el(head, "span", "ver-import-badge is-attached", "Connected");

      const counts = [
        `${item.found} found`,
        `${item.placed} placed`,
        `${item.unplaced} not placed`,
        `${item.alreadyThere} already there`,
        ...(item.failed > 0 ? [`${item.failed} failed`] : []),
      ];
      el(row, "div", "ver-import-book-meta", counts.join(" · "));

      const extras: string[] = [];
      if (item.progressSaved) extras.push("Progress saved");
      if (item.shelfSet === "have-read") extras.push("Marked Have Read");
      else if (item.shelfSet === "reading-now") extras.push("Marked Reading Now");
      else if (item.shelfSet === "to-read") extras.push("Marked To Read");
      if (item.favoriteSet) extras.push("Marked Favorite");
      if (extras.length > 0) el(row, "div", "ver-import-book-reason", extras.join(" · "));
      for (const note of item.notes) el(row, "div", "ver-import-muted", note);
      if (item.error) el(row, "div", "ver-import-error", item.error);
    }

    return doneBtn;
  };

  const render = () => {
    if (!bodyEl) return;
    progressLabelEl = null;
    progressBarEl = null;
    previewUi = null;
    bodyEl.replaceChildren();
    let focusTarget: HTMLElement | null = null;
    if (stage === "choose") focusTarget = renderChoose(bodyEl);
    else if (stage === "preview") focusTarget = renderPreview(bodyEl);
    else if (stage === "importing") focusTarget = renderImporting(bodyEl);
    else focusTarget = renderReport(bodyEl);
    focusTarget?.focus({ preventScroll: true });
  };

  offLibrary = services.library.onChange(() => {
    refreshPreview();
  });

  sheet = openSheet(container, {
    title: "Import from ReadEra",
    wide: "center",
    tall: true,
    content(body) {
      bodyEl = body;
      render();
      return body.querySelector<HTMLElement>("button, select") ?? undefined;
    },
    beforeClose() {
      if (activeRun && abortController) {
        abortController.abort();
        return false;
      }
      return true;
    },
    onClose() {
      abortController?.abort();
      offLibrary?.();
      offLibrary = null;
      previewUi = null;
      bodyEl = null;
      onClose?.();
    },
  });

  return sheet;
}
