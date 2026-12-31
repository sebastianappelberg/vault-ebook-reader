// Moves highlights and reading progress over from a ReadEra backup.
import { Notice, Platform, TFile, type Plugin } from "obsidian";
import type { Services } from "../contract";
import type { Sheet } from "../ui";
import { openImportSheet } from "./sheet";

export { describeStructure, mapColor, parseBackup, parseTimestamp, readBackupZip, type BackupBook, type BackupCitation, type ParsedBackup } from "./backup";
export { matchBooks, type BookMatch, type MatchConfidence } from "./match";
export { runImport, type BookImportReport, type ImportPlanItem, type ImportProgress, type ImportReport, type RunImportOptions } from "./run";
export { openImportSheet, type ImportSheetOptions, type VaultBackupFile } from "./sheet";

/** Adds the import's command. Returns what starts it, for the library's menu. */
export function registerImport(plugin: Plugin, services: Services): () => Promise<void> {
  let activeSheet: Sheet | null = null;
  plugin.register(() => activeSheet?.destroy());

  const readFile = async (path: string): Promise<ArrayBuffer> => {
    const file = plugin.app.vault.getAbstractFileByPath(path);
    if (!(file instanceof TFile)) throw new Error(`File not found: ${path}`);
    return plugin.app.vault.readBinary(file);
  };

  const startImport = async (): Promise<void> => {
    if (activeSheet) {
      activeSheet.element.focus({ preventScroll: true });
      return;
    }
    activeSheet = openImportSheet({
      container: plugin.app.workspace.containerEl ?? document.body,
      services,
      isMobile: Platform.isMobile,
      listVaultBackups: () => plugin.app.vault.getFiles()
        .filter(file => file.extension.toLowerCase() === "bak")
        .map(file => ({ path: file.path, name: file.name, size: file.stat.size }))
        .sort((a, b) => a.path.localeCompare(b.path)),
      readVaultFile: readFile,
      readBook: readFile,
      copyText: text => navigator.clipboard.writeText(text),
      notify: message => { new Notice(message); },
      onClose: () => { activeSheet = null; },
    });
  };

  plugin.addCommand({
    id: "import-readera",
    name: "Import from ReadEra backup",
    // The vault's books are read in only while the library is open, and without that few would be found.
    callback: () => { void services.openLibrary().then(startImport); },
  });

  return startImport;
}
