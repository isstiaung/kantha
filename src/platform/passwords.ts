// Saved statement passwords: the operating system's own password store, through the Rust side
// (src-tauri/src/secrets.rs): the Keychain on macOS, Credential Manager on Windows, the Secret Service on Linux. Where a Linux
// desktop has none, the Rust side keeps them in an encrypted file of its own while App lock is on. It alone chooses, and says
// which with every answer. It holds fixed entries of its own; nothing here can name another, or a file, or a key. The browser
// preview keeps them in memory only.
// A password never goes into an error message: what the store says is passed on only when it holds none of them.
import { invoke } from "@tauri-apps/api/core";
import { parseSavedPasswords, serialiseSavedEntries, type PasswordPlace, type PasswordStore, type SavedPassword } from "@/core/importers/savedPasswords";
import { t, type StringKey } from "@/strings";
import { isTauri } from "./env";
import { browserPasswordStore } from "./browser/browserPasswords";

/**
 * The system's store in the owner's words, from what the webview says it runs on (the Rust side chooses the same way). Whether
 * a Linux desktop has one is known only once the Rust side was asked.
 */
export function placeFor(userAgent: string): PasswordPlace {
  if (/Mac OS X|Macintosh/i.test(userAgent)) return { kind: "system", computer: "this Mac", store: "this Mac's Keychain" };
  if (/Windows/i.test(userAgent)) return { kind: "system", computer: "this PC", store: "Windows Credential Manager" };
  return { kind: "unasked", computer: "this computer", store: "this computer's keyring" };
}

/** What `statement_passwords_get` answers. */
interface Answer {
  place: "system" | "app" | "nowhere";
  entries: string[];
  unopened: boolean;
  /** They are the file's though the system has a store: why they could not be moved there. */
  unmoved?: string | null;
}

/** The Rust side's own refusals (`passwords:<code>`), in words. */
const REFUSALS: Readonly<Record<string, StringKey>> = {
  "passwords:nowhere": "imports.errors.passwordsNowhere",
  "passwords:locked": "imports.errors.passwordsLocked",
  "passwords:unopened": "imports.errors.passwordsUnopened",
  "passwords:disk": "imports.errors.passwordsDisk",
};

/** Where the Rust side last said they are, and whether a file it cannot open is there. */
let kind: Answer["place"] | null = null;
let unopened = false;
let unmoved: string | null = null;

function failure(e: unknown, secrets: readonly SavedPassword[] = []): Error {
  const said = typeof e === "string" ? e : e instanceof Error ? e.message : "";
  const refusal = REFUSALS[said];
  // it says only that nobody was asked: what was known stays
  if (said === "passwords:waiting") return new Error(t("imports.errors.passwordsWaiting"));
  if (refusal !== undefined) {
    // each is about the app's own file, which is asked only when the system has no store
    kind = said === "passwords:nowhere" ? "nowhere" : "app";
    unopened = said === "passwords:unopened";
    unmoved = null;
    return new Error(t(refusal));
  }
  // anything else is a store that is there and does not work: what was so of the app's own file is not said with it
  kind = null;
  unopened = false;
  unmoved = null;
  const safe = said !== "" && !secrets.some((s) => said.includes(s.password));
  return new Error(safe ? said : "The system's password store could not be used");
}

const systemStore: PasswordStore = {
  get place() {
    const place = placeFor(typeof navigator === "undefined" ? "" : navigator.userAgent);
    return kind === null ? place : { ...place, kind };
  },
  get unopened() {
    return unopened;
  },
  get unmoved() {
    return unmoved;
  },
  // only a Linux keyring: the Keychain and Credential Manager are waited for as they always were
  get mayWait() {
    return placeFor(typeof navigator === "undefined" ? "" : navigator.userAgent).kind === "unasked";
  },
  async load() {
    try {
      const answer = await invoke<Answer>("statement_passwords_get");
      kind = answer.place;
      unopened = answer.unopened;
      unmoved = answer.unmoved ?? null;
      return parseSavedPasswords(answer.entries);
    } catch (e) {
      throw failure(e);
    }
  },
  async save(list) {
    try {
      if (list.length === 0) kind = await invoke<Answer["place"]>("statement_passwords_delete");
      else kind = await invoke<Answer["place"]>("statement_passwords_set", { entries: serialiseSavedEntries(list) });
    } catch (e) {
      throw failure(e, list);
    }
  },
  async forgetUnopened() {
    try {
      await invoke("statement_passwords_forget_unopened");
      unopened = false;
    } catch (e) {
      throw failure(e);
    }
  },
};

const current = (): PasswordStore => (isTauri() ? systemStore : browserPasswordStore);

/** The system's password store (or the app's own file) inside the app; memory in the browser preview. */
export const passwordStore: PasswordStore = {
  get place() {
    return current().place;
  },
  load: () => current().load(),
  save: (list) => current().save(list),
  get unopened() {
    return current().unopened ?? false;
  },
  get unmoved() {
    return current().unmoved ?? null;
  },
  get mayWait() {
    return current().mayWait ?? false;
  },
  forgetUnopened: async () => current().forgetUnopened?.(),
};
