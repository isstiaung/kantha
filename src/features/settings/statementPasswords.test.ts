// Saved statement passwords as they are shown, for each place the Rust side may keep them in: the card in Settings, the
// prompt at an import, turning App lock off, deleting everything from the lock screen, and what is said after a restore. The
// Rust side is a stand-in that follows its rules (src-tauri/src/secrets.rs has the tests of those). And: what is saved is in
// nothing the app writes from its data.
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: h.invoke }));
vi.mock("@/platform/env", () => ({ isTauri: () => true }));
vi.mock("@/app/DbProvider", () => ({ useDb: () => ({ db: {} }) }));

import { ResetDialog } from "@/app/LockScreen";
import { VaultProvider, type VaultContextValue } from "@/app/VaultGate";
import { testDb } from "@/core/db/testing";
import { perform } from "@/core/decisions";
import { serialiseSetup } from "@/core/decisions/file";
import { exportCsvBundle } from "@/core/export";
import { buildSnapshot } from "@/core/snapshot/build";
import { PdfPasswordError } from "@/core/importers/pdf/extract";
import { savedPasswords } from "@/features/import/savedPasswords";
import { PasswordForm, saveTarget } from "@/features/import/usePasswordPrompt";
import { vaultStatus, type VaultStatus } from "@/platform/vault";
import { TurnOffDialog } from "./AppLockCard";
import { passwordsAfterRestore } from "./appLock";
import { StatementPasswords } from "./StatementPasswords";

/** The Rust side: what the system has, whether App lock is on, and what is kept where. */
const rust = {
  store: "none" as "none" | "works" | "refuses",
  lock: false,
  inStore: [] as string[],
  file: null as string[] | null,
  /** The file is there and does not open with this lock. */
  unopened: false,
};
const FILE_COMMANDS: Record<string, (args: { entries?: string[] }) => unknown> = {
  statement_passwords_get() {
    if (rust.store === "refuses" && rust.lock && rust.file && !rust.unopened) {
      return { place: "app", entries: list(rust.file), unopened: false, unmoved: "The system keyring (Secret Service) could not be opened: it is locked" };
    }
    if (rust.store === "refuses") throw "The system keyring (Secret Service) could not be opened: it is locked";
    if (rust.store === "works") {
      if (rust.lock && rust.file && !rust.unopened) {
        rust.inStore = [...rust.file, ...rust.inStore];
        rust.file = null;
      }
      return { place: "system", entries: list(rust.inStore), unopened: rust.unopened };
    }
    if (!rust.lock) return { place: "nowhere", entries: [], unopened: false };
    if (rust.unopened) throw "passwords:unopened";
    return { place: "app", entries: list(rust.file ?? []), unopened: false };
  },
  statement_passwords_set({ entries = [] }) {
    if (rust.store === "refuses") throw "The system keyring (Secret Service) could not be opened: it is locked";
    if (rust.store === "works") {
      rust.inStore = entries;
      return "system";
    }
    if (!rust.lock) throw "passwords:nowhere";
    if (rust.unopened) throw "passwords:unopened";
    rust.file = entries;
    return "app";
  },
  statement_passwords_forget_unopened() {
    if (rust.unopened) rust.file = null;
    rust.unopened = false;
    return null;
  },
  vault_status: () => ({ state: rust.lock ? "unlocked" : "none", touchId: { available: false, enabled: false }, keyId: null, passwordsFile: rust.file !== null }),
};
const list = (entries: string[]) => (entries.length === 0 ? [] : [`[${entries.join(",")}]`]);

const words = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/\s+/g, " ").trim();
/** The buttons, but the ✕ of the dialog that asks to confirm. */
const buttons = (html: string) => [...html.matchAll(/<button[^>]*>([^<]*)<\/button>/g)].map((m) => m[1]).filter((b) => b !== "✕");
const leaks = (html: string) => words(html).match(/\b(?:app|imports|settings|terms)\.[a-z]\w*(?:\.\w+)+|(?:vault|passwords):[a-z]|synthetic-\d/g) ?? [];
function draw(el: ReactElement, status: Partial<VaultStatus> = {}): string {
  const vault: VaultContextValue = { status: { state: "unlocked", touchId: { available: false, enabled: false }, ...status }, refresh: async () => undefined, lock: () => undefined, setLockAfter: () => undefined };
  const html = renderToStaticMarkup(createElement(VaultProvider, { value: vault }, el));
  expect(leaks(html)).toEqual([]);
  return html;
}
const card = () => draw(createElement(StatementPasswords));
const prompt = () => draw(createElement(PasswordForm, { filename: "a.pdf", reason: "needed", defaultSave: true, onAnswer: () => undefined }));
const called = () => h.invoke.mock.calls.map((c) => c[0] as string);

beforeEach(() => {
  Object.assign(rust, { store: "none", lock: false, inStore: [], file: null, unopened: false });
  h.invoke.mockReset();
  h.invoke.mockImplementation(async (command: string, args: { entries?: string[] } = {}) => {
    const act = FILE_COMMANDS[command === "statement_passwords_delete" ? "statement_passwords_set" : command];
    if (!act) throw new Error(`no such command: ${command}`);
    return act(args);
  });
});

describe("Settings → Statement passwords", () => {
  // first: nothing has been asked of the Rust side in this file yet
  it("before anything was read says both places they may be in, and reads neither", () => {
    const html = card();
    expect(words(html)).toContain("They are saved in this computer's keyring. If none is set up, they are saved in an encrypted file of the app while App lock is on.");
    expect(buttons(html)).toEqual(["Show what is saved", "Save"]);
    expect(h.invoke).not.toHaveBeenCalled();
  });

  it("with a keyring says so, whatever the lock", async () => {
    rust.store = "works";
    await savedPasswords.reload();
    await savedPasswords.add("Synthetic Bank", "synthetic-1");
    const html = card();
    expect(words(html)).toContain("They are saved in this computer's keyring, not in the app's data");
    expect(words(html)).toContain("Synthetic Bank");
    expect(buttons(html)).toEqual(["Remove", "Save"]);
    expect(rust.file).toBeNull();
  });

  it("with no keyring and no App lock says what would let them be saved, and offers no field to type one in", async () => {
    await savedPasswords.reload();
    const html = card();
    expect(words(html)).toContain("They cannot be saved now, because this computer has no keyring set up and App lock is off.");
    expect(words(html)).toContain("turn on App lock on this page, or set up a keyring");
    expect(html).not.toMatch(/<input/);
    expect(buttons(html)).toEqual(["Check again"]);
  });

  it("with no keyring and App lock on says they are in the app's encrypted file", async () => {
    rust.lock = true;
    await savedPasswords.reload();
    await savedPasswords.add("Synthetic Bank", "synthetic-1");
    expect(rust.file).toHaveLength(1);
    const html = card();
    expect(words(html)).toContain("This computer has no keyring set up, so they are saved in an encrypted file of the app, which opens only while the app is unlocked.");
    expect(words(html)).toContain("Turning off App lock deletes it.");
    expect(words(html)).toContain("Synthetic Bank");
    expect(buttons(html)).toEqual(["Remove", "Save"]);
  });

  it("a keyring that is there and refuses is said as before, and is never taken for none", async () => {
    // also when there was none a moment ago, with App lock off and on
    for (const lock of [false, true]) {
      Object.assign(rust, { store: "none", lock });
      await savedPasswords.reload();
      rust.store = "refuses";
      await savedPasswords.reload();
      const html = card();
      expect(words(html)).toContain("Could not save statement passwords on this computer right now. The system keyring (Secret Service) could not be opened: it is locked. Imports still work");
      expect(words(html)).not.toContain("This computer has no keyring");
      expect(buttons(html)).toEqual(["Try again"]);
      expect(rust.file).toBeNull();
    }
  });

  it("a file that cannot be opened is said, with the way to forget it; nothing can be saved over it", async () => {
    Object.assign(rust, { lock: true, file: ["sealed"], unopened: true });
    await savedPasswords.reload();
    const html = card();
    expect(words(html)).toContain("The app's file of saved statement passwords could not be opened.");
    expect(words(html)).toContain("The file is as it was.");
    expect(buttons(html)).toEqual(["Try again", "Forget the passwords in that file…"]);
    await expect(savedPasswords.add("L", "synthetic-1")).rejects.toThrow("Could not open the app's file of saved passwords. Nothing was changed.");
    expect(rust.file).toEqual(["sealed"]);
    expect(called()).not.toContain("statement_passwords_set");

    await savedPasswords.forgetUnopened();
    expect(buttons(card())).toEqual(["Save"]);
    await savedPasswords.add("L", "synthetic-1");
    expect(rust.file).toHaveLength(1);
  });

  it("such a file beside a working keyring is said too, and what is in the keyring is shown and stays", async () => {
    Object.assign(rust, { store: "works", lock: true, file: ["sealed"], unopened: true });
    await savedPasswords.reload();
    await savedPasswords.add("Synthetic Bank", "synthetic-1");
    const html = card();
    expect(words(html)).toContain("An older file of statement passwords is also on this computer and could not be opened.");
    expect(buttons(html)).toEqual(["Forget the passwords in that file…", "Remove", "Save"]);
    await savedPasswords.forgetUnopened();
    expect([rust.file, rust.inStore.length]).toEqual([null, 1]);
    expect(buttons(card())).toEqual(["Remove", "Save"]);
  });

  it("a keyring installed later is used from the next look, and the card says so", async () => {
    rust.lock = true;
    await savedPasswords.reload();
    await savedPasswords.add("Synthetic Bank", "synthetic-1");
    rust.store = "works";
    await savedPasswords.reload();
    expect([rust.file, rust.inStore.length]).toEqual([null, 1]);
    expect(words(card())).toContain("They are saved in this computer's keyring, not in the app's data");
  });

  it("a keyring that appeared and cannot take them yet: those in the file are still listed and tried, and nothing is changed", async () => {
    rust.lock = true;
    await savedPasswords.reload();
    await savedPasswords.add("Synthetic Bank", "synthetic-1");
    await savedPasswords.add("Synthetic Card", "synthetic-2");
    const file = rust.file;
    rust.store = "refuses";
    await savedPasswords.reload();
    const html = card();
    expect(words(html)).toContain("This computer now has a keyring, and they will be moved there.");
    expect(words(html)).toContain("They could not be moved to the keyring yet. The system keyring (Secret Service) could not be opened: it is locked. Imports still use the ones below.");
    expect(words(html)).toContain("Synthetic Bank");
    expect(words(html)).not.toContain("has no keyring");
    expect(html).not.toMatch(/<input/);
    expect(buttons(html)).toEqual(["Try again"]);
    expect(saveTarget()).toBeNull();
    // a statement opens with one of them, and the keyring is not asked again for the sake of their order
    const before = called().length;
    const last = savedPasswords.known()!.at(-1)!.password;
    const opened = await savedPasswords.open(async (p) => {
      if (p !== last) throw new PdfPasswordError("needed");
      return "open";
    });
    expect(opened?.password).toBe(last);
    await expect(savedPasswords.add("L", "synthetic-3")).rejects.toThrow("it is locked");
    expect(called()).toHaveLength(before);
    expect(rust.file).toBe(file);
    // unlocked, they move
    rust.store = "works";
    await savedPasswords.reload();
    expect([rust.file, rust.inStore.length]).toEqual([null, 2]);
    expect(buttons(card())).toEqual(["Remove", "Remove", "Save"]);
  });

  it("a keyring still waiting for an answer to an earlier call is said, with the way to try again", async () => {
    rust.store = "works";
    await savedPasswords.reload();
    h.invoke.mockRejectedValueOnce("passwords:waiting");
    await savedPasswords.reload();
    expect(words(card())).toContain("The keyring is still waiting for an answer. Look for its window and answer or close it, then try again. Imports still work");
    expect(buttons(card())).toEqual(["Try again"]);
  });

  it("what goes wrong never repeats a password", async () => {
    rust.lock = true;
    await savedPasswords.reload();
    h.invoke.mockRejectedValueOnce("cannot write synthetic-7");
    const said = await savedPasswords.add("L", "synthetic-7").catch((e: Error) => e.message);
    expect(said).toBe("The system's password store could not be used");
    h.invoke.mockRejectedValueOnce("passwords:disk");
    await expect(savedPasswords.add("L", "synthetic-7")).rejects.toThrow("Could not write the app's file of saved passwords. Check that the disk is not full. Nothing was changed.");
  });
});

describe("the prompt at an import", () => {
  it("offers to save only where it can, and says where it would be kept", async () => {
    await savedPasswords.reload();
    expect(saveTarget()).toBeNull();
    expect(prompt()).not.toMatch(/type="checkbox"/);
    expect(words(prompt())).toContain("This computer has no keyring set up. To save passwords, turn on App lock in Settings, or set up a keyring.");
    expect(await savedPasswords.remember("synthetic-1", "a.pdf")).toBe(false);

    rust.lock = true;
    await savedPasswords.appLockChanged();
    expect(prompt()).toMatch(/type="checkbox"/);
    expect(words(prompt())).toContain("Kept in an encrypted file of the app, which opens only while the app is unlocked");
    expect(words(prompt())).toContain("Save this password on this computer");

    rust.store = "works";
    await savedPasswords.reload();
    expect(words(prompt())).toContain("Kept in this computer's keyring and tried on later statements");

    rust.store = "refuses";
    await savedPasswords.reload();
    expect(saveTarget()).toBeNull();
    expect(words(prompt())).toContain("Passwords cannot be saved on this computer right now; Settings says why.");
  });
});

describe("the end of the lock", () => {
  const none = { onClose: () => undefined, onDone: () => undefined };
  it("turning App lock off says the saved passwords go with it, only when they are under it", async () => {
    const says = "The statement passwords saved in the app's encrypted file are deleted";
    Object.assign(rust, { lock: true, file: ["one"] });
    const status = await vaultStatus();
    expect(status.passwordsFile).toBe(true);
    expect(words(draw(createElement(TurnOffDialog, { open: true, ...none }), status))).toContain(says);
    rust.file = null;
    expect(await vaultStatus()).not.toHaveProperty("passwordsFile");
    expect(words(draw(createElement(TurnOffDialog, { open: true, ...none })))).not.toContain(says);
  });

  it("deleting everything from the lock screen says so too", () => {
    const says = "The statement passwords saved in the app's encrypted file are deleted too";
    const dialog = (passwordsFile: boolean) => words(draw(createElement(ResetDialog, { open: true, onClose: none.onClose, what: "All of it.", passwordsFile, onFailed: () => undefined })));
    expect(dialog(true)).toContain(says);
    expect(dialog(false)).not.toContain(says);
  });

  it("after a restore, says whether they are in a file the lock now in force cannot open", async () => {
    Object.assign(rust, { lock: true, file: ["sealed"], unopened: true });
    expect(await passwordsAfterRestore(true, savedPasswords)).toBe(true);
    rust.unopened = false;
    rust.file = ['{"id":"a","label":"L","password":"synthetic-1"}'];
    expect(await passwordsAfterRestore(true, savedPasswords)).toBe(false);
    expect(savedPasswords.known()).toHaveLength(1);
    // the app had no file, and its lock came with the backup
    Object.assign(rust, { file: null });
    expect(await passwordsAfterRestore(false, savedPasswords)).toBe(false);
  });
});

describe("what the app writes from its data", () => {
  it("a setup file, the decision journal, a results snapshot, an export: none holds a saved password or asks for one", async () => {
    rust.lock = true;
    await savedPasswords.reload();
    const { db, exec } = await testDb();
    await savedPasswords.add("Synthetic Bank", "synthetic-1");
    await perform(db, "settings.save", { lockAfterMinutes: 60 });
    const asked = called().length;
    const tables = (await exec.query("SELECT name FROM sqlite_master WHERE type = 'table'", [])).map((r) => String((r as unknown[])[0]));
    expect(tables.length).toBeGreaterThan(10);
    const written = [
      await serialiseSetup(db),
      JSON.stringify(await buildSnapshot(db, "2026-12-24")),
      JSON.stringify(await exportCsvBundle(db)),
      ...(await Promise.all(tables.map(async (name) => JSON.stringify(await exec.query(`SELECT * FROM "${name}"`, []))))),
    ];
    // the decision is in there, so the look was at the real thing
    expect(written[0]).toContain("lockAfterMinutes");
    for (const text of written) expect(text).not.toMatch(/synthetic/i);
    expect(called()).toHaveLength(asked);
  });
});
