/**
 * Everything that touches Tauri lives here. `src/core` never imports from this
 * directory; the UI wires the two together (e.g. `runMigrations(tauriExecutor,
 * loadMigrations())` then `createDb(tauriExecutor)`).
 */
export { tauriExecutor } from "./tauriExecutor";
export { isTauri } from "./env";
export { loadMigrations } from "./migrations";
export {
  appDataDir,
  importsDir,
  backupsDir,
  ensureDir,
  ensureImportsDir,
  ensureBackupsDir,
  statementsDir,
} from "./paths";
export { readBytes, writeBytes, listDirRecursive, clearDir, removeFile, filesUnder, fileDay } from "./fs";
export { pickFiles, pickFolder, pickSavePath } from "./dialog";
export type { PickFilesOptions, PickSavePathOptions } from "./dialog";
export { createBackup, createBackupAt, exportUnlockedCopy, restoreBackup } from "./backup";
export { onFilesDropped } from "./drop";
export { passwordStore } from "./passwords";
