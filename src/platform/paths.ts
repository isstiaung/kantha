import { appDataDir as tauriAppDataDir, documentDir, join } from "@tauri-apps/api/path";
import { exists, mkdir } from "@tauri-apps/plugin-fs";
import { isTauri } from "./env";
import { browserDir } from "./browser/browserFiles";

/** `~/Library/Application Support/<identifier>` on macOS (where finance.sqlite lives). */
export async function appDataDir(): Promise<string> {
  if (!isTauri()) return browserDir("appdata");
  return tauriAppDataDir();
}

/** `<appData>/imports` — copies of every statement file that was imported. */
export async function importsDir(): Promise<string> {
  if (!isTauri()) return browserDir("appdata/imports");
  return join(await appDataDir(), "imports");
}

/** `<appData>/backups` — scratch space for backup/restore snapshots. */
export async function backupsDir(): Promise<string> {
  if (!isTauri()) return browserDir("appdata/backups");
  return join(await appDataDir(), "backups");
}

/** Create `path` (and parents) if it does not exist yet; returns `path`. */
export async function ensureDir(path: string): Promise<string> {
  if (!isTauri()) return path;
  if (!(await exists(path))) {
    await mkdir(path, { recursive: true });
  }
  return path;
}

export async function ensureImportsDir(): Promise<string> {
  return ensureDir(await importsDir());
}

export async function ensureBackupsDir(): Promise<string> {
  return ensureDir(await backupsDir());
}

/**
 * Where the user keeps statement files: `~/Documents/statements` when it exists, else `~/Documents`. A suggestion for a save or
 * open dialog; undefined in the browser preview.
 */
export async function statementsDir(): Promise<string | undefined> {
  if (!isTauri()) return undefined;
  try {
    const docs = await documentDir();
    const dir = await join(docs, "statements");
    return (await exists(dir)) ? dir : docs;
  } catch {
    return undefined;
  }
}
