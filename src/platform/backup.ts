// Backup and restore (and what a password changes in them). A backup is one zip: the data file, every kept statement copy
// under `imports/`, and, when a password is set, the lock's own file (`vault.json`).
//
// While a password is set a backup holds everything as it is on disk, encrypted, so it opens only with the password of the day
// it was made. A restore brings back the backup's own lock:
//   - the backup has the same lock as the app (same key id): restored as it is;
//   - the backup has another lock, or the app has none: the backup's password is asked for, and it becomes the app's password;
//   - the backup has no lock and the app has one: restored and encrypted with the app's current password.
// "Export an unlocked copy" writes the same zip with nothing encrypted.
import { invoke } from "@tauri-apps/api/core";
import { APP_FILE_NAME } from "@/core/appName";
import { runMigrations } from "@/core/db/migrate";
import { noteWrite } from "@/core/db/once";
import { AddOnMissing, unknownKinds } from "@/core/model/known";
import { D } from "@/core/model/decimal";
import { asWritten, t } from "@/strings";
import { quantity } from "@/strings/format";
import { loadMigrations } from "./migrations";
import { tauriExecutor } from "./tauriExecutor";
import { join } from "@tauri-apps/api/path";
import { exists, readDir, remove } from "@tauri-apps/plugin-fs";
import { pickFiles, pickSavePath } from "./dialog";
import { isTauri } from "./env";
import { clearDir, listDirRecursive, readBytes, readBytesAsStored, writeBytes, writeBytesAsStored } from "./fs";
import { withLockHeld } from "./lockHold";
import type { Say } from "./progress";
import { appDataDir, ensureBackupsDir, ensureImportsDir, importsDir } from "./paths";
import { toVaultError, VaultError, vaultAdopt, vaultExportPlain, vaultStatus } from "./vault";
import { vaultProblemText } from "./vaultText";
import { MOST_FILES, tooMuchForOneZip } from "./packing";
import { unzipAway, zipFilesAway } from "./zip";

const DB_ENTRY = "finance.sqlite";
const IMPORTS_PREFIX = "imports/";
/** The lock's own file: beside the data file on disk, and at the top of a backup made while a password was set. */
const VAULT_ENTRY = "vault.json";
/** How an encrypted kept copy starts on disk (src-tauri/src/vault.rs); a file without it is stored as it was imported. */
const ENCRYPTED_MAGIC = [0x50, 0x46, 0x56, 0x31]; // "PFV1"

function errorMessage(error: unknown): string {
  if (error instanceof VaultError) return vaultProblemText(error);
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return /^vault:/.test(error) ? vaultProblemText(toVaultError(error)) : error;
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

/** Whether these bytes are a database anyone can open: SQLite's own first sixteen bytes. An encrypted one has none. */
export function isPlainDatabase(bytes: Uint8Array): boolean {
  const head = "SQLite format 3\u0000";
  return bytes.length >= head.length && [...head].every((c, i) => bytes[i] === c.charCodeAt(0));
}

/** The key id a lock's file names, or null when the file does not read as one. */
export function keyIdOf(vaultFile: Uint8Array): string | null {
  try {
    const v = JSON.parse(new TextDecoder().decode(vaultFile)) as { keyId?: unknown } | null;
    return v !== null && typeof v === "object" && typeof v.keyId === "string" && v.keyId !== "" ? v.keyId : null;
  } catch {
    return null;
  }
}

const isEncrypted = (bytes: Uint8Array): boolean => ENCRYPTED_MAGIC.every((b, i) => bytes[i] === b);

/** The app's own lock right now: whether a password is set and, when one is, the lock's file as it is on disk. */
async function liveLock(): Promise<{ set: boolean; file: Uint8Array | null; keyId: string | null }> {
  if ((await vaultStatus()).state === "none") return { set: false, file: null, keyId: null };
  try {
    const file = await readBytesAsStored(await join(await appDataDir(), VAULT_ENTRY));
    return { set: true, file, keyId: keyIdOf(file) };
  } catch {
    return { set: true, file: null, keyId: null };
  }
}

/**
 * How a backup is restored:
 * - `plain`: neither the backup nor the app has a lock: as it always was;
 * - `same`: the backup's lock is the app's own (the same key id): restored as it is, the password stays;
 * - `adopt`: the backup has a lock that is not the app's (another key id, or the app has no password): the backup's
 *   password is asked for and becomes the app's;
 * - `encrypt`: the backup has no lock and the app has one: restored, then encrypted with the app's current password.
 */
export type RestoreCase = "plain" | "same" | "adopt" | "encrypt";

export function restoreCase(backup: { locked: boolean; keyId: string | null }, live: { set: boolean; keyId: string | null }): RestoreCase {
  if (!backup.locked) return live.set ? "encrypt" : "plain";
  return live.set && backup.keyId !== null && backup.keyId === live.keyId ? "same" : "adopt";
}

/**
 * What a restore did, for the words said after it: `adopted` and `encrypted` are the two cases that changed a lock.
 * `unfinished` says what went wrong after the data was replaced: it is the backup's by then, and "could not restore"
 * would be untrue.
 */
export interface RestoreOutcome {
  how: "restored" | "adopted" | "encrypted";
  unfinished: string | null;
}

/** Runs the part that replaces the data with nothing else writing (`replacingData`); given by the page. */
export type Replacing = <T>(fn: () => Promise<T>) => Promise<T>;

/**
 * Asks, in the app's own dialog, for the password of the backup being restored. `wrong` is true when the one just given was
 * not that backup's. Resolves to null when the user gives up, which cancels the restore.
 */
export type AskBackupPassword = (wrong: boolean) => Promise<string | null>;

const quiet: Say = () => {};
const count = (n: number): string => quantity(D(n), 0);

/** The kept statement copies, each read by `read`, into `entries`. */
async function addKeptCopies(entries: Record<string, Uint8Array>, read: (path: string) => Promise<Uint8Array>, say: Say): Promise<void> {
  const imports = await importsDir();
  const names = await listDirRecursive(imports);
  for (const [i, rel] of names.entries()) {
    say(t("settings.backup.progress.reading", { done: count(i + 1), total: count(names.length) }), i, names.length);
    entries[`${IMPORTS_PREFIX}${rel}`] = await read(await join(imports, rel));
  }
}

/** Packs the entries and writes the one file. */
async function saveZip(dest: string, entries: Record<string, Uint8Array>, say: Say): Promise<void> {
  // refused before anything is written: such a file would open as a part of the data, and say nothing of the rest
  const tooMuch = tooMuchForOneZip(entries);
  if (tooMuch === "files") throw new Error(t("settings.backup.errors.tooManyFiles", { count: count(Object.keys(entries).length), most: count(MOST_FILES) }));
  if (tooMuch === "bytes") throw new Error(t("settings.backup.errors.tooLarge"));
  const packing = t("settings.backup.progress.packing");
  say(packing, 0, 1);
  const zip = await zipFilesAway(entries, (part) => say(packing, part, 1));
  say(t("settings.backup.progress.writing"));
  await writeBytes(dest, zip);
}

/**
 * Zip the database plus every imported statement file and let the user choose
 * where to save it. Resolves to the saved path, or `null` if the user cancelled.
 * Throws with a readable message on failure.
 */
export async function createBackup(say: Say = quiet): Promise<string | null> {
  const dest = await pickSavePath({
    defaultName: `${APP_FILE_NAME}-backup-${localDateStamp()}.zip`,
    extensions: ["zip"],
    title: t("settings.backup.dialogs.save"),
  });
  if (dest === null) return null;
  return createBackupAt(dest, say);
}

/** The same backup, written to `dest` without asking (a rebuild saves it beside the statements). Resolves to `dest`. */
export async function createBackupAt(dest: string, say: Say = quiet): Promise<string> {
  return withLockHeld(async () => {
    say(t("settings.backup.progress.copying"));
    const backups = await ensureBackupsDir();
    const tmp = await join(backups, `tmp-${Date.now()}.sqlite`);
    try {
      const lock = await liveLock();
      // a locked backup without its lock's file could never be opened again: better no backup than that one
      if (lock.set && lock.file === null) throw new Error(t("settings.backup.errors.lockFileUnread"));
      // the snapshot is encrypted by the Rust side while a password is set; the kept copies go in as they are on disk
      await invoke<void>("db_backup", { dest: tmp });
      const entries: Record<string, Uint8Array> = { [DB_ENTRY]: await readBytesAsStored(tmp) };
      await addKeptCopies(entries, readBytesAsStored, say);
      if (lock.file !== null) entries[VAULT_ENTRY] = lock.file;
      await saveZip(dest, entries, say);
      return dest;
    } catch (error) {
      throw new Error(t("settings.backup.errors.backupFailed", { why: errorMessage(error) }));
    } finally {
      await removeQuietly(tmp);
    }
  });
}

/**
 * "Export an unlocked copy": a backup with nothing encrypted, whatever the app's lock. The user chooses where it goes.
 * Resolves to the saved path, or `null` if the user cancelled. Anyone who has the file can read it; the screen says so.
 */
export async function exportUnlockedCopy(say: Say = quiet): Promise<string | null> {
  const dest = await pickSavePath({
    defaultName: `${APP_FILE_NAME}-unlocked-copy-${localDateStamp()}.zip`,
    extensions: ["zip"],
    title: t("settings.backup.dialogs.saveUnlocked"),
  });
  if (dest === null) return null;
  return withLockHeld(async () => {
    const backups = await ensureBackupsDir();
    const tmp = await join(backups, `tmp-unlocked-${Date.now()}.sqlite`);
    let saved = false;
    try {
      say(t("settings.backup.progress.copying"));
      await vaultExportPlain(tmp);
      const entries: Record<string, Uint8Array> = { [DB_ENTRY]: await readBytesAsStored(tmp) };
      // through the lock: each kept copy comes back as it was imported
      await addKeptCopies(entries, readBytes, say);
      await saveZip(dest, entries, say);
      saved = true;
    } catch (error) {
      throw new Error(t("settings.backup.errors.exportFailed", { why: errorMessage(error) }));
    } finally {
      // the scratch copy is the whole database with no password: it must not stay behind
      let left = false;
      try {
        if (await exists(tmp)) await remove(tmp);
      } catch {
        left = true;
      }
      // said only when nothing else went wrong: an error already on its way says why the export failed
      if (left && saved) throw new Error(t("settings.backup.errors.scratchLeft", { path: asWritten(tmp) }));
    }
    return dest;
  });
}

/**
 * Pick a backup zip and restore it: the database is swapped for the archived
 * one and every `imports/*` file is written back (overwriting). The database
 * that was live before the restore is kept at `<backups>/pre-restore-<ts>.sqlite`.
 * Resolves `false` if the user cancelled (at the file dialog or at the backup's password), else to what was done;
 * throws with a readable message when nothing was replaced.
 *
 * The file is read and the password asked for before `replacing`: nothing waits on a person while it keeps every other
 * write in the app waiting.
 */
export async function restoreBackup(askPassword: AskBackupPassword, replacing: Replacing = (fn) => fn(), say: Say = quiet): Promise<RestoreOutcome | false> {
  if (!isTauri()) throw new Error(t("settings.backup.errors.previewRestore"));
  const [picked] = await pickFiles({
    multiple: false,
    extensions: ["zip"],
    title: t("settings.backup.dialogs.choose"),
  });
  if (picked === undefined) return false;
  return withLockHeld(() => restoreFrom(picked, askPassword, replacing, say));
}

/** The restore itself, from the zip at `picked`. */
export async function restoreFrom(picked: string, askPassword: AskBackupPassword, replacing: Replacing = (fn) => fn(), say: Say = quiet): Promise<RestoreOutcome | false> {
  try {
    say(t("settings.backup.progress.opening"));
    const archive = await unzipAway(await readBytes(picked));
    const dbBytes = archive[DB_ENTRY];
    if (dbBytes === undefined) {
      throw new Error(t("settings.backup.errors.notABackup", { file: asWritten(DB_ENTRY) }));
    }
    const backupLock = archive[VAULT_ENTRY];
    // a locked backup holds an encrypted database: a lock file beside a plain one says nothing about it
    const locked = backupLock !== undefined && !isPlainDatabase(dbBytes);
    const how = restoreCase({ locked, keyId: locked ? keyIdOf(backupLock) : null }, await liveLock());
    const swap = (adopt: { vault: string; password: string } | null) => replacing(() => replaceWith(archive, dbBytes, how, adopt, say));
    if (how !== "adopt" || !locked) return (await swap(null)) as RestoreOutcome;

    // The backup's own password, checked by the Rust side against the backup's lock before anything is replaced. A wrong one is
    // asked for again; giving up cancels the restore with nothing changed.
    const vault = new TextDecoder().decode(backupLock);
    for (let wrong = false; ; wrong = true) {
      say(null); // the question is on screen
      const password = await askPassword(wrong);
      if (password === null) return false;
      say(t("settings.backup.progress.password"));
      const outcome = await swap({ vault, password });
      if (outcome !== "wrong_password") return outcome;
    }
  } catch (error) {
    throw new Error(t("settings.backup.errors.restoreFailed", { why: errorMessage(error) }));
  }
}

/** Replaces the live data with the backup's. Throws only while the data is still the old one. */
async function replaceWith(archive: Record<string, Uint8Array>, dbBytes: Uint8Array, how: RestoreCase, adopt: { vault: string; password: string } | null, say: Say): Promise<RestoreOutcome | "wrong_password"> {
  const backups = await ensureBackupsDir();
  const stamp = Date.now();
  const staged = await join(backups, `restore-${stamp}.sqlite`);
  try {
    if (adopt) {
      try {
        // only checked and remembered for the restore below: nothing is written yet
        await vaultAdopt(adopt.vault, adopt.password);
      } catch (e) {
        if (toVaultError(e).code === "wrong_password") return "wrong_password";
        throw e;
      }
    }
    // Safety net: snapshot what is live right now before replacing it.
    say(t("settings.backup.progress.keeping"));
    const before = await join(backups, `pre-restore-${stamp}.sqlite`);
    await invoke<void>("db_backup", { dest: before });
    say(t("settings.backup.progress.replacing"));
    await writeBytes(staged, dbBytes);
    // The Rust side opens what it is given with the right key: the app's own, the adopted backup's, or, for a backup with no
    // lock restored into a locked app, none, after which it encrypts the restored data file with the app's key.
    const failed: string[] = [];
    try {
      await invoke<void>("db_restore", { src: staged });
    } catch (e) {
      // an error from after the backup's file went in: nothing goes back, so the rest is done and this is said with it
      const after = /^restore:swapped:\s*([\s\S]*)$/.exec(errorMessage(e));
      if (!after) throw e;
      failed.push(after[1]!);
    }

    // A backup made with an add-on this copy does not have: the data that was here goes back. A lock that came with the backup
    // stays (the snapshot is under it by now, vault.rs), and that is said.
    const unknown = await unknownKinds(tauriExecutor).catch(() => [] as string[]); // unreadable just now: the next open looks again
    if (unknown.length > 0) {
      const missing = new AddOnMissing(unknown).message;
      try {
        await invoke<void>("db_restore", { src: before });
      } catch {
        throw new Error(`${missing} ${t("settings.backup.errors.keptAside", { file: asWritten(before) })}`);
      } finally {
        noteWrite();
      }
      throw new Error(how === "adopt" ? `${missing} ${t("settings.backup.errors.lockAdopted")}` : missing);
    }

    // From here on the data is the backup's. Each step is tried whatever became of the one before, and what failed is said.
    noteWrite();
    const attempt = async (step: () => Promise<unknown>) => {
      try {
        await step();
      } catch (e) {
        failed.push(errorMessage(e));
      }
    };
    // A backup taken before a schema change must be brought forward before the UI reads it.
    await attempt(() => runMigrations(tauriExecutor, loadMigrations()));
    noteWrite();
    await prunePreRestoreSnapshots(backups, 3);
    await attempt(async () => {
      const imports = await ensureImportsDir();
      // the kept copies of the lock that was replaced open with no password any more (or were never encrypted): none stays
      if (how === "adopt") await attempt(() => clearDir(imports));
      // a name that would land outside the folder is left out, and not counted either
      const kept = Object.entries(archive).filter(([name]) => name.startsWith(IMPORTS_PREFIX) && !name.endsWith("/") && isSafeRelativePath(name.slice(IMPORTS_PREFIX.length)));
      for (const [i, [name, bytes]] of kept.entries()) {
        say(t("settings.backup.progress.putting", { done: count(i + 1), total: count(kept.length) }), i, kept.length);
        const path = await join(imports, name.slice(IMPORTS_PREFIX.length));
        // A copy the backup holds already encrypted goes back exactly as it is: its key is the app's key now. Any other is
        // written through the lock, which encrypts it when a password is set and leaves it as it is when none is.
        await attempt(() => (archive[VAULT_ENTRY] !== undefined && isEncrypted(bytes) ? writeBytesAsStored(path, bytes) : writeBytes(path, bytes)));
      }
    });
    return { how: how === "adopt" ? "adopted" : how === "encrypt" ? "encrypted" : "restored", unfinished: failed.length > 0 ? [...new Set(failed)].join(" ") : null };
  } finally {
    await removeQuietly(staged);
  }
}
