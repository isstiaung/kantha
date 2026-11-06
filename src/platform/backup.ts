import { invoke } from "@tauri-apps/api/core";
import { runMigrations } from "@/core/db/migrate";
import { loadMigrations } from "./migrations";
import { tauriExecutor } from "./tauriExecutor";
import { join } from "@tauri-apps/api/path";
import { exists, readDir, remove } from "@tauri-apps/plugin-fs";
import { unzipSync, zipSync } from "fflate";
import { pickFiles, pickSavePath } from "./dialog";
import { isTauri } from "./env";
import { listDirRecursive, readBytes, writeBytes } from "./fs";
import { ensureBackupsDir, ensureImportsDir, importsDir } from "./paths";

const DB_ENTRY = "finance.sqlite";
const IMPORTS_PREFIX = "imports/";

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

function localDateStamp(now = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

async function removeQuietly(path: string): Promise<void> {
  try {
    if (await exists(path)) await remove(path);
  } catch {
    // best effort: a leftover temp file in backups/ is harmless
  }
}

/** Safety-net snapshots are cheap to take but would otherwise accumulate for ever. */
async function prunePreRestoreSnapshots(backups: string, keep: number): Promise<void> {
  try {
    const names = (await readDir(backups))
      .filter((e) => e.isFile && /^pre-restore-\d+\.sqlite$/.test(e.name))
      .map((e) => e.name)
      .sort()
      .reverse();
    for (const name of names.slice(keep)) await removeQuietly(await join(backups, name));
  } catch {
    // pruning is best effort
  }
}

/** True for `a/b.pdf`, false for anything that could escape the imports dir. */
function isSafeRelativePath(rel: string): boolean {
  if (rel === "" || rel.startsWith("/") || /^[A-Za-z]:/.test(rel)) return false;
  return rel.split("/").every((segment) => segment !== "" && segment !== "." && segment !== "..");
}

/**
 * Zip the database plus every imported statement file and let the user choose
 * where to save it. Resolves to the saved path, or `null` if the user cancelled.
 * Throws with a readable message on failure.
 */
export async function createBackup(): Promise<string | null> {
  const dest = await pickSavePath({
    defaultName: `kantha-backup-${localDateStamp()}.zip`,
    extensions: ["zip"],
    title: "Save backup",
  });
  if (dest === null) return null;
  return createBackupAt(dest);
}

/** The same backup, written to `dest` without asking (a rebuild saves it beside the statements). Resolves to `dest`. */
export async function createBackupAt(dest: string): Promise<string> {
  const backups = await ensureBackupsDir();
  const tmp = await join(backups, `tmp-${Date.now()}.sqlite`);
  try {
    await invoke<void>("db_backup", { dest: tmp });
    const entries: Record<string, Uint8Array> = { [DB_ENTRY]: await readBytes(tmp) };
    const imports = await importsDir();
    for (const rel of await listDirRecursive(imports)) {
      entries[`${IMPORTS_PREFIX}${rel}`] = await readBytes(await join(imports, rel));
    }
    const zip = zipSync(entries, { level: 6 });
    await writeBytes(dest, zip);
    return dest;
  } catch (error) {
    throw new Error(`Backup failed: ${errorMessage(error)}`);
  } finally {
    await removeQuietly(tmp);
  }
}

/**
 * Pick a backup zip and restore it: the database is swapped for the archived
 * one and every `imports/*` file is written back (overwriting). The database
 * that was live before the restore is kept at `<backups>/pre-restore-<ts>.sqlite`.
 * Resolves `false` if the user cancelled, `true` on success; throws with a
 * readable message on failure.
 */
export async function restoreBackup(): Promise<boolean> {
  if (!isTauri()) throw new Error("Restore is not available in the browser preview");
  const [picked] = await pickFiles({
    multiple: false,
    extensions: ["zip"],
    title: "Choose a backup to restore",
  });
  if (picked === undefined) return false;

  const backups = await ensureBackupsDir();
  const stamp = Date.now();
  const staged = await join(backups, `restore-${stamp}.sqlite`);
  try {
    const archive = unzipSync(await readBytes(picked));
    const dbBytes = archive[DB_ENTRY];
    if (dbBytes === undefined) {
      throw new Error(`archive does not contain ${DB_ENTRY}`);
    }

    // Safety net: snapshot what is live right now before replacing it.
    await invoke<void>("db_backup", { dest: await join(backups, `pre-restore-${stamp}.sqlite`) });

    await writeBytes(staged, dbBytes);
    await invoke<void>("db_restore", { src: staged });
    // A backup taken before a schema change must be brought forward before the UI reads it.
    await runMigrations(tauriExecutor, loadMigrations());
    await prunePreRestoreSnapshots(backups, 3);

    const imports = await ensureImportsDir();
    for (const [name, bytes] of Object.entries(archive)) {
      if (!name.startsWith(IMPORTS_PREFIX) || name.endsWith("/")) continue;
      const rel = name.slice(IMPORTS_PREFIX.length);
      if (!isSafeRelativePath(rel)) continue;
      await writeBytes(await join(imports, rel), bytes);
    }
    return true;
  } catch (error) {
    throw new Error(`Restore failed: ${errorMessage(error)}`);
  } finally {
    await removeQuietly(staged);
  }
}
