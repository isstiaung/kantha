// Saved statement passwords. A protected PDF is tried with no password, then with each password the owner
// chose to save, before anyone is asked. The list lives in the operating system's own password store (the Keychain on macOS,
// Credential Manager on Windows, the Secret Service on Linux) or, on a Linux desktop that has none, in an encrypted file of the
// app while App lock is on, behind `PasswordStore` (src/platform/passwords.ts);
// never in the database, a backup, the decision journal, a log or an error message. This file is
// the list's rules: its text form, adding without duplicates, removing, and the order of trying (the one that worked last goes
// first, so a run of one bank's statements opens each on the first saved try).
import { PdfPasswordError } from "./pdf/extract";
import { t } from "@/strings";

export interface SavedPassword {
  id: string;
  /** What the owner sees in Settings; the password itself is never shown. */
  label: string;
  password: string;
}

/** Where saved passwords are kept on this computer, in the words the owner reads. */
export interface PasswordPlace {
  /**
   * - `system`: the system's own password store;
   * - `app`: an encrypted file of the app's own, for the system has no store (or none that was set up) and App lock is on;
   * - `nowhere`: the system has no store (or none that was set up) and App lock is off, so nothing can be saved;
   * - `unasked`: one of these, not known until the list is first read.
   */
  kind: "system" | "app" | "nowhere" | "unasked";
  /** "this Mac", "this PC", "this computer". */
  computer: string;
  /** The system's store, where it has one: "this Mac's Keychain", "Windows Credential Manager", "this computer's keyring". */
  store: string;
}

/** Where the list is kept. `load` and `save` reject when the store cannot be used; the message never holds a password. */
export interface PasswordStore {
  /** Null: kept in memory only, gone when the page closes (the browser preview). */
  readonly place: PasswordPlace | null;
  load(): Promise<SavedPassword[]>;
  save(list: readonly SavedPassword[]): Promise<void>;
  /** Whether the app's own file of saved passwords is there and could not be opened, when last asked. It is never written over. */
  readonly unopened?: boolean;
  /**
   * Set when the list was read from the app's own file though the system has a store: why it could not be moved there. It still
   * opens statements; nothing can be saved until it is moved, which every read tries again.
   */
  readonly unmoved?: string | null;
  /** Whether a call may wait for the person to answer a window of the store's own, and so for any length of time. */
  readonly mayWait?: boolean;
  /** Remove that file, once the owner has said so. What is saved elsewhere stays. */
  forgetUnopened?(): Promise<void>;
}

// -- The list as text -----------------------------------------------------------------------------------------------------------

/** A label is a few words; a longer one is cut, so an entry stays small enough for any system's store. */
export const MAX_LABEL = 80;

/**
 * The stored text as a list: one JSON list, or several in order (a store that holds little in one entry, such as Windows
 * Credential Manager, keeps the list in parts). Anything that is not a list of entries reads as nothing saved; a broken
 * part or entry is left out, and so is a password already seen.
 */
export function parseSavedPasswords(text: string | readonly string[] | null | undefined): SavedPassword[] {
  const raw: unknown[] = [];
  for (const part of typeof text === "string" ? [text] : (text ?? [])) {
    try {
      const parsed: unknown = JSON.parse(part);
      if (Array.isArray(parsed)) raw.push(...(parsed as unknown[]));
    } catch {
      // not JSON: nothing saved in this part
    }
  }
  const out: SavedPassword[] = [];
  for (const [i, e] of raw.entries()) {
    if (typeof e !== "object" || e === null) continue;
    const { id, label, password } = e as Record<string, unknown>;
    if (typeof password !== "string" || password === "") continue;
    if (out.some((o) => o.password === password)) continue;
    const ownId = typeof id === "string" && id !== "" && !out.some((o) => o.id === id) ? id : `entry-${i + 1}`;
    out.push({ id: ownId, label: typeof label === "string" && label.trim() !== "" ? label.trim().slice(0, MAX_LABEL) : `Password ${out.length + 1}`, password });
  }
  return out;
}

/** Each entry as its own JSON text, in order: what the store is handed, to keep whole or in parts as it must. */
export function serialiseSavedEntries(list: readonly SavedPassword[]): string[] {
  return list.map(({ id, label, password }) => JSON.stringify({ id, label, password }));
}

/** The whole list as one JSON list. */
export function serialiseSavedPasswords(list: readonly SavedPassword[]): string {
  return `[${serialiseSavedEntries(list).join(",")}]`;
}

// -- Adding and removing --------------------------------------------------------------------------------------------------------

/** The label of a password saved from the prompt: the file it first opened. */
export function labelFromFile(filename: string): string {
  return `Opens ${filename}`;
}

export interface NewPassword {
  password: string;
  /** The owner's own words for it. */
  label?: string;
  /** The file it opened, for a label when the owner gave none. */
  filename?: string;
}

/**
 * The list with `entry` first. A password already saved is not saved twice: its entry moves to the front and takes the new
 * label only when the owner typed one. An empty password is not saved. The password is kept as typed, spaces included.
 */
export function addSavedPassword(list: readonly SavedPassword[], entry: NewPassword, id: string): SavedPassword[] {
  if (entry.password === "") return [...list];
  const typed = (entry.label?.trim() ?? "").slice(0, MAX_LABEL);
  const had = list.find((e) => e.password === entry.password);
  if (had) return [{ ...had, label: typed || had.label }, ...list.filter((e) => e !== had)];
  const label = typed || (entry.filename ? labelFromFile(entry.filename).slice(0, MAX_LABEL) : `Password ${list.length + 1}`);
  return [{ id, label, password: entry.password }, ...list];
}

export function removeSavedPassword(list: readonly SavedPassword[], id: string): SavedPassword[] {
  return list.filter((e) => e.id !== id);
}

/** The list with the entry that just opened a file first. */
export function usedFirst(list: readonly SavedPassword[], id: string): SavedPassword[] {
  const hit = list.find((e) => e.id === id);
  return hit ? [hit, ...list.filter((e) => e !== hit)] : [...list];
}

// -- Trying them ----------------------------------------------------------------------------------------------------------------

/** Open the file with this password (none when undefined). Rejects with `PdfPasswordError` when it does not open it. */
export type Attempt<T> = (password: string | undefined) => Promise<T>;

export interface Opened<T> {
  value: T;
  /** The password that opened it; undefined when it needed none. */
  password: string | undefined;
  /** The saved entry that opened it, when one did. */
  entry: SavedPassword | null;
}

/**
 * Try no password, then each saved one in the list's order (the one that worked last is first). Null when none opens the
 * file. Any other failure is the file's own and is thrown as it is.
 * `none: false` leaves out the try without a password (the caller made it); `skip` are passwords the caller tried already.
 */
export async function tryPasswords<T>(saved: readonly SavedPassword[], attempt: Attempt<T>, opts: { none?: boolean; skip?: readonly string[] } = {}): Promise<Opened<T> | null> {
  const tries: (SavedPassword | null)[] = [...(opts.none === false ? [] : [null]), ...saved.filter((e) => !opts.skip?.includes(e.password))];
  for (const entry of tries) {
    try {
      return { value: await attempt(entry?.password), password: entry?.password, entry };
    } catch (e) {
      if (!(e instanceof PdfPasswordError)) throw e;
    }
  }
  return null;
}

/**
 * The saved list for as long as the app is open. The store is read once, the first time a protected file needs it, or
 * Settings is asked to show the list: opening Settings, or an import with no protected file, never touches the system's password store. A store that cannot be read is nothing saved, with
 * `problem()` saying why; nothing is written to it then, so what it holds is not overwritten.
 */
export class SavedPasswords {
  /** The calls the person is offered to go on without, each with its way to give up. */
  private readonly waits = new Set<() => void>();
  private readonly listeners = new Set<() => void>();
  private entries: SavedPassword[] | null = null;
  private failure: string | null = null;
  private reading: Promise<void> | null = null;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly store: PasswordStore,
    private readonly newId: () => string = () => crypto.randomUUID(),
    /** How long the store may take before the person is offered to go on without it. */
    private readonly patienceMs = 3000,
  ) {}

  /** Where a saved password is kept; null when only in memory until the page closes. */
  get place(): PasswordPlace | null {
    return this.store.place;
  }

  /** The saved entries, the one that worked last first. Empty when the store cannot be read. */
  async list(): Promise<readonly SavedPassword[]> {
    if (this.entries === null && this.failure === null) {
      this.reading ??= this.waitedFor(this.store.load())
        .then(
          (list) => {
            this.entries = list;
          },
          (e: unknown) => {
            this.failure = reasonOf(e);
          },
        )
        .finally(() => {
          this.reading = null;
        });
      await this.reading;
    }
    return this.entries ?? [];
  }

  /** The entries when the store has been read already, without reading it: null when it has not, or could not be. */
  known(): readonly SavedPassword[] | null {
    return this.entries;
  }

  /** Why the store could not be read, once it has been tried; null when it could (or was not tried yet). */
  problem(): string | null {
    return this.failure;
  }

  /** Whether a file of saved passwords is there that could not be opened (`PasswordStore.unopened`). */
  get unopened(): boolean {
    return this.store.unopened ?? false;
  }

  /** Why the list is still in the app's own file though the system has a store (`PasswordStore.unmoved`); null when it is not so. */
  get unmoved(): string | null {
    return this.store.unmoved ?? null;
  }

  /** Whether the store has kept the person waiting long enough to be offered a way on. An arrow, as a page subscribes with it. */
  readonly waiting = (): boolean => this.waits.size > 0;

  /** Told whenever `waiting` may have changed; answers with the way to stop. */
  readonly onWaiting = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  };

  /**
   * Go on without the store: what waits for it fails as if the store could not be used, and it is not asked again until
   * `reload`. What it was asked may still be done once it is answered, so the list is read again before it is changed.
   */
  goOnWithout(): void {
    for (const giveUp of [...this.waits]) giveUp();
  }

  private async waitedFor<T>(work: Promise<T>): Promise<T> {
    if (this.store.mayWait !== true) return work;
    const tell = () => this.listeners.forEach((l) => l());
    let giveUp: () => void = () => undefined;
    const given = new Promise<never>((_, reject) => {
      giveUp = () => reject(new NotWaitedFor(t("imports.errors.passwordsNotWaitedFor")));
    });
    const timer = setTimeout(() => {
      this.waits.add(giveUp);
      tell();
    }, this.patienceMs);
    try {
      return await Promise.race([work, given]);
    } finally {
      clearTimeout(timer);
      if (this.waits.delete(giveUp)) tell();
    }
  }

  /** Forget what is in the file that could not be opened, and read what there is now. */
  async forgetUnopened(): Promise<readonly SavedPassword[]> {
    await this.store.forgetUnopened?.();
    return this.reload();
  }

  /**
   * App lock was turned on or off, or a restore brought another: where passwords are kept, and what is there, follows it when the
   * system has no store of its own. The system's store has nothing to do with the lock and is not read again.
   */
  async appLockChanged(): Promise<void> {
    const kind = this.store.place?.kind;
    const read = this.entries !== null || this.failure !== null;
    if ((read && kind !== undefined && kind !== "system") || this.unopened) await this.reload();
  }

  /** Read the store again, for "Try again" after it could not be read. */
  async reload(): Promise<readonly SavedPassword[]> {
    await this.queue.catch(() => undefined);
    this.entries = null;
    this.failure = null;
    return this.list();
  }

  /** No password, then each saved one. The store is read only when the file turns out to be protected. */
  async open<T>(attempt: Attempt<T>): Promise<Opened<T> | null> {
    try {
      return { value: await attempt(undefined), password: undefined, entry: null };
    } catch (e) {
      if (!(e instanceof PdfPasswordError)) throw e;
    }
    return this.trySaved(attempt);
  }

  /** Each saved password but those in `skip`; the one that opens the file goes first from now on. */
  async trySaved<T>(attempt: Attempt<T>, skip: readonly string[] = []): Promise<Opened<T> | null> {
    const opened = await tryPasswords(await this.list(), attempt, { none: false, skip });
    if (opened?.entry) await this.used(opened.entry.id);
    return opened;
  }

  /**
   * Save a password that just opened `filename`, from the prompt. True when it is saved. Never throws: a store that cannot
   * be used leaves the import going with the password in memory.
   */
  async remember(password: string, filename: string): Promise<boolean> {
    try {
      await this.change((list) => addSavedPassword(list, { password, filename }, this.newId()));
      return true;
    } catch {
      return false;
    }
  }

  /** Save a password from Settings. Rejects when the store cannot be used. */
  add(label: string, password: string): Promise<readonly SavedPassword[]> {
    return this.change((list) => addSavedPassword(list, { password, label }, this.newId()));
  }

  /** Remove one from Settings. Rejects when the store cannot be used. */
  remove(id: string): Promise<readonly SavedPassword[]> {
    return this.change((list) => removeSavedPassword(list, id));
  }

  private async used(id: string): Promise<void> {
    // nor while it cannot be written: a locked keyring would ask for its password at every statement
    if (this.entries?.[0]?.id === id || this.failure !== null || this.unmoved !== null) return;
    // the order is a convenience: when it cannot be written, the list stays as it was
    await this.change((list) => usedFirst(list, id)).catch(() => undefined);
  }

  /** One change at a time; the list in memory changes only once the store has taken it. */
  private change(fn: (list: readonly SavedPassword[]) => SavedPassword[]): Promise<readonly SavedPassword[]> {
    const run = async () => {
      const list = await this.list();
      const cannot = this.failure ?? this.unmoved;
      if (cannot !== null) throw new Error(cannot);
      const next = fn(list);
      if (serialiseSavedPasswords(next) === serialiseSavedPasswords(list)) return list;
      const was = this.store.place?.kind;
      try {
        await this.waitedFor(this.store.save(next));
      } catch (e) {
        // it may be saved yet: the list still opens statements, and is read again before the next change
        if (e instanceof NotWaitedFor) this.failure = e.message;
        throw new Error(reasonOf(e));
      }
      this.entries = next;
      if (this.store.place?.kind === was) return next;
      // kept in another place than the list was read from, which may have held some already
      this.entries = null;
      return this.list();
    };
    const done = this.queue.then(run, run);
    this.queue = done.catch(() => undefined);
    return done;
  }
}

/** The person chose not to wait for the store. */
class NotWaitedFor extends Error {}

function reasonOf(e: unknown): string {
  const text = e instanceof Error ? e.message : typeof e === "string" ? e : "";
  return text.trim() || t("imports.errors.passwordsUnreachable");
}
