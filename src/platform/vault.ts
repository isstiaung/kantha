// App lock: the Rust side's commands (src-tauri/src/vault.rs), one function each. With a password set the app's data
// is encrypted on disk and the app starts locked; the key that opens it never leaves the Rust side, and nothing here keeps a
// password: it is passed to the one call it is for and to nothing else. An error is a `VaultError` whose `code` says which it
// is; the words shown for it are the screen's (vaultText.ts), never the code.
//
// The browser preview has no lock: its state is always `none` and every other command says so.
import { invoke, type InvokeArgs, type InvokeOptions } from "@tauri-apps/api/core";
import { isTauri } from "./env";

export type VaultState = "none" | "locked" | "unlocked" | "elsewhere";

export interface VaultStatus {
  /** `none`: no password is set. `locked`: one is set and the data is closed. `unlocked`: one is set and the data is open.
   * `elsewhere`: another copy of the app has the data open, so this one opened nothing and can do nothing with it. */
  state: VaultState;
  touchId: { available: boolean; enabled: boolean };
  /** Set when saved statement passwords are in a file of the app's own, which is deleted when the lock is. */
  passwordsFile?: true;
  /** Set only when what is on disk is a state the app does not leave: what was found, for a person who reads logs. */
  problem?: string;
}

/**
 * The lock as the window sees it: what the Rust side calls locked with a `problem` is `damaged`, for no password opens it and none
 * is to be asked for.
 */
export type LockView = VaultState | "damaged";
export const lockView = (status: VaultStatus): LockView => (status.problem === undefined ? status.state : "damaged");

/** What the Rust side says went wrong, after its `vault:` prefix. */
export const VAULT_ERROR_CODES = [
  "locked",
  "wrong_password",
  "already_set",
  "not_set",
  "weak_password",
  "touch_id_unavailable",
  "touch_id_cancelled",
  "touch_id_stale",
  "io",
  "corrupt",
  "already_open",
] as const;
export type VaultErrorCode = (typeof VAULT_ERROR_CODES)[number] | "unknown";

/** The shortest password the Rust side takes (`vault:weak_password` under it). */
export const MIN_PASSWORD_LENGTH = 8;

export class VaultError extends Error {
  constructor(
    /** Which problem; `unknown` for anything that is not one of the Rust side's codes. */
    readonly code: VaultErrorCode,
    /** What the Rust side added after the code, if anything: for a person who reads logs, not a text of the app. */
    readonly detail = "",
  ) {
    super(detail === "" ? `vault:${code}` : `vault:${code}: ${detail}`);
    this.name = "VaultError";
  }
}

const KNOWN: ReadonlySet<string> = new Set(VAULT_ERROR_CODES);

/**
 * What a command threw, as a `VaultError`: `vault:<code>` or `vault:<code>: <detail>` gives that code; anything else is
 * `unknown` with what was said. Whatever is in `secrets` (the passwords given to the call) never comes through: a message
 * that holds one loses its detail.
 */
export function toVaultError(e: unknown, secrets: readonly string[] = []): VaultError {
  if (e instanceof VaultError) return e;
  const said = typeof e === "string" ? e : e instanceof Error ? e.message : "";
  const safe = (text: string) => (secrets.some((s) => s !== "" && text.includes(s)) ? "" : text);
  const m = /^vault:([a-z_]+)(?::\s*([\s\S]*))?$/.exec(said.trim());
  if (m && KNOWN.has(m[1]!)) return new VaultError(m[1] as VaultErrorCode, safe((m[2] ?? "").trim()));
  return new VaultError("unknown", safe(said.trim()));
}

/** The code of a problem, whatever was thrown. */
export const vaultErrorCode = (e: unknown): VaultErrorCode => toVaultError(e).code;

async function call<T>(command: string, args?: InvokeArgs, secrets: readonly string[] = [], options?: InvokeOptions): Promise<T> {
  // the preview has no lock to set, open or close
  if (!isTauri()) throw new VaultError("not_set", "not available in the browser preview");
  try {
    return await (args === undefined ? invoke<T>(command) : options === undefined ? invoke<T>(command, args) : invoke<T>(command, args, options));
  } catch (e) {
    throw toVaultError(e, secrets);
  }
}

const NO_LOCK: VaultStatus = { state: "none", touchId: { available: false, enabled: false } };

/** Whether a password is set and whether the data is open. In the browser preview: never set. */
export async function vaultStatus(): Promise<VaultStatus> {
  if (!isTauri()) return { state: NO_LOCK.state, touchId: { ...NO_LOCK.touchId } };
  const s = await call<VaultStatus>("vault_status");
  return {
    state: s.state,
    touchId: { available: s.touchId?.available === true, enabled: s.touchId?.enabled === true },
    ...((s.passwordsFile as unknown) === true ? { passwordsFile: true as const } : {}),
    ...(typeof s.problem === "string" && s.problem !== "" ? { problem: s.problem } : {}),
  };
}

/** Sets the first password: the data file and every kept statement copy are encrypted. Resolves to how many copies were, and how
 * many could not be yet: those read as before, and the next unlock tries them again. */
export async function vaultSetPassword(password: string): Promise<{ files: number; notYet: number }> {
  const done = await call<{ files: number; notYet?: number }>("vault_set_password", { password }, [password]);
  return { files: done.files, notYet: done.notYet ?? 0 };
}

/** Opens the data with the password. `wrong_password` leaves it locked. */
export const vaultUnlock = (password: string): Promise<void> => call<null>("vault_unlock", { password }, [password]).then(() => undefined);

/** Asks for Touch ID and opens the data. `touch_id_cancelled`, `touch_id_unavailable`, `touch_id_stale` leave it locked. */
export const vaultUnlockTouchId = (reason: string): Promise<void> => call<null>("vault_unlock_touch_id", { reason }).then(() => undefined);

/** Closes this copy of the app, when its state is `elsewhere`; the copy that has the data open is not closed by it. */
export const vaultCloseSecondCopy = (): Promise<void> => call<null>("vault_close_second_copy").then(() => undefined);

/** Closes the data and forgets the key. Nothing to do when no password is set. */
export const vaultLock = (): Promise<void> => call<null>("vault_lock").then(() => undefined);

/** Changes the password; `current` is checked even while the data is open. */
export const vaultChangePassword = (current: string, next: string): Promise<void> =>
  call<null>("vault_change_password", { current, next }, [current, next]).then(() => undefined);

/** Checks the password, then stores everything without one again. */
export const vaultRemovePassword = (password: string): Promise<void> => call<null>("vault_remove_password", { password }, [password]).then(() => undefined);

/** Turns unlocking with Touch ID on (asks for Touch ID once) or off. */
export const vaultTouchIdSet = (enabled: boolean, reason: string): Promise<void> => call<null>("vault_touch_id_set", { enabled, reason }).then(() => undefined);

/** What a command gives for a file's bytes: raw (an ArrayBuffer), or a list of numbers when it came as JSON. */
function asBytes(raw: unknown): Uint8Array {
  if (raw instanceof Uint8Array) return raw;
  if (raw instanceof ArrayBuffer) return new Uint8Array(raw);
  if (ArrayBuffer.isView(raw)) return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  if (Array.isArray(raw)) return Uint8Array.from(raw as number[]);
  throw new VaultError("io", "the file did not come back as bytes");
}

/** A kept statement copy as it was imported, whether or not it is encrypted on disk. `path` is inside the imports folder. */
export const vaultReadFile = async (path: string): Promise<Uint8Array> => asBytes(await call<unknown>("vault_read_file", { path }));

/**
 * Keeps a statement copy, encrypted when a password is set. `path` is inside the imports folder; its folders are made. The bytes go
 * as they are, with the path beside them: inside the arguments they would be a list of numbers, ten times slower.
 */
export const vaultWriteFile = (path: string, bytes: Uint8Array): Promise<void> => call<null>("vault_write_file", bytes, [], { headers: { path: encodeURIComponent(path) } }).then(() => undefined);

/** Writes a copy of the data file with no password at `dest`, inside the backups folder, for "Export an unlocked copy". */
export const vaultExportPlain = (dest: string): Promise<void> => call<null>("vault_export_plain", { dest }).then(() => undefined);

/**
 * For restoring a backup that has its own lock: `vault` is the text of the backup's `vault.json`. Checks `password` against
 * it (`wrong_password` when it is not that backup's); once the restore has put the backup's files in place the app is locked
 * with the backup's password and Touch ID is off.
 */
export const vaultAdopt = (vault: string, password: string): Promise<void> => call<null>("vault_adopt", { vault, password }, [password]).then(() => undefined);

/**
 * The way out of a forgotten password: deletes the data file, every kept statement copy and the lock itself. Afterwards no
 * password is set and the app is empty.
 */
export const vaultReset = (): Promise<void> => call<null>("vault_reset").then(() => undefined);
