// Saved statement passwords: the operating system's own password store, through the Rust side
// (src-tauri/src/secrets.rs): the Keychain on macOS, Credential Manager on Windows, the Secret Service on Linux. The Rust
// side holds fixed entries of its own; nothing here can name another. The browser preview keeps them in memory only.
// A password never goes into an error message: what the store says is passed on only when it holds none of them.
import { invoke } from "@tauri-apps/api/core";
import { parseSavedPasswords, serialiseSavedEntries, type PasswordPlace, type PasswordStore, type SavedPassword } from "@/core/importers/savedPasswords";
import { isTauri } from "./env";
import { browserPasswordStore } from "./browser/browserPasswords";

/** The system's store in the owner's words, from what the webview says it runs on (the Rust side chooses the same way). */
export function placeFor(userAgent: string): PasswordPlace {
  if (/Mac OS X|Macintosh/i.test(userAgent)) return { computer: "this Mac", store: "this Mac's Keychain" };
  if (/Windows/i.test(userAgent)) return { computer: "this PC", store: "Windows Credential Manager" };
  return { computer: "this computer", store: "this computer's keyring" };
}

function failure(e: unknown, secrets: readonly SavedPassword[] = []): Error {
  const said = typeof e === "string" ? e : e instanceof Error ? e.message : "";
  const safe = said !== "" && !secrets.some((s) => said.includes(s.password));
  return new Error(safe ? said : "The system's password store could not be used");
}

const systemStore: PasswordStore = {
  get place() {
    return placeFor(typeof navigator === "undefined" ? "" : navigator.userAgent);
  },
  async load() {
    try {
      return parseSavedPasswords(await invoke<string[]>("statement_passwords_get"));
    } catch (e) {
      throw failure(e);
    }
  },
  async save(list) {
    try {
      if (list.length === 0) await invoke("statement_passwords_delete");
      else await invoke("statement_passwords_set", { entries: serialiseSavedEntries(list) });
    } catch (e) {
      throw failure(e, list);
    }
  },
};

const current = (): PasswordStore => (isTauri() ? systemStore : browserPasswordStore);

/** The system's password store inside the app; memory in the browser preview. */
export const passwordStore: PasswordStore = {
  get place() {
    return current().place;
  },
  load: () => current().load(),
  save: (list) => current().save(list),
};
