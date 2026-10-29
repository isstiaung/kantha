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
export { readBytes, writeBytes, listDirRecursive, clearDir } from "./fs";
export { pickFiles, pickSavePath } from "./dialog";
export type { PickFilesOptions, PickSavePathOptions } from "./dialog";
export { createBackup, restoreBackup } from "./backup";
