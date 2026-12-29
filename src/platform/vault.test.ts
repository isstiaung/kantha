// App lock at the platform edge: every command goes to the Rust side under its own name with its own arguments,
// what the Rust side says went wrong comes back as a code, a password never comes back in an error, and the browser preview
// has no lock at all.
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ invoke: vi.fn(), inApp: true }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: h.invoke }));
vi.mock("./env", () => ({ isTauri: () => h.inApp }));

import {
  lockView,
  MIN_PASSWORD_LENGTH,
  toVaultError,
  VAULT_ERROR_CODES,
  vaultAdopt,
  vaultChangePassword,
  VaultError,
  vaultErrorCode,
  vaultExportPlain,
  vaultLock,
  vaultReadFile,
  vaultRemovePassword,
  vaultReset,
  vaultSetPassword,
  vaultStatus,
  vaultTouchIdSet,
  vaultUnlock,
  vaultUnlockTouchId,
  vaultWriteFile,
} from "./vault";
import { vaultProblemText } from "./vaultText";

beforeEach(() => {
  h.invoke.mockReset();
  h.invoke.mockResolvedValue(null);
  h.inApp = true;
});

const calls = () => h.invoke.mock.calls;

describe("the lock's commands", () => {
  it("each goes out under its name with its arguments", async () => {
    const bytes = new Uint8Array([1, 2, 3]);
    await vaultUnlock("synthetic-pass-1");
    await vaultUnlockTouchId("open your data");
    await vaultLock();
    await vaultChangePassword("synthetic-old-1", "synthetic-new-1");
    await vaultRemovePassword("synthetic-pass-1");
    await vaultTouchIdSet(true, "turn on Touch ID");
    await vaultTouchIdSet(false, "turn on Touch ID");
    await vaultWriteFile("/data/imports/2026-12-28/a.pdf", bytes);
    await vaultExportPlain("/data/backups/tmp-unlocked-1.sqlite");
    await vaultAdopt('{"version":1,"keyId":"aa"}', "synthetic-pass-2");
    await vaultReset();
    expect(calls()).toEqual([
      ["vault_unlock", { password: "synthetic-pass-1" }],
      ["vault_unlock_touch_id", { reason: "open your data" }],
      ["vault_lock"],
      ["vault_change_password", { current: "synthetic-old-1", next: "synthetic-new-1" }],
      ["vault_remove_password", { password: "synthetic-pass-1" }],
      ["vault_touch_id_set", { enabled: true, reason: "turn on Touch ID" }],
      ["vault_touch_id_set", { enabled: false, reason: "turn on Touch ID" }],
      ["vault_write_file", bytes, { headers: { path: "%2Fdata%2Fimports%2F2026-12-28%2Fa.pdf" } }],
      ["vault_export_plain", { dest: "/data/backups/tmp-unlocked-1.sqlite" }],
      ["vault_adopt", { vault: '{"version":1,"keyId":"aa"}', password: "synthetic-pass-2" }],
      ["vault_reset"],
    ]);
  });

  it("is seen as damaged, not locked, when the Rust side says what is wrong with it", () => {
    const touchId = { available: false, enabled: false };
    for (const state of ["none", "locked", "unlocked"] as const) expect(lockView({ state, touchId })).toBe(state);
    expect(lockView({ state: "locked", touchId, problem: "no vault.json" })).toBe("damaged");
  });

  it("gives back what the Rust side answers: the state, how many copies were encrypted, a file's bytes", async () => {
    h.invoke.mockResolvedValueOnce({ state: "locked", touchId: { available: true, enabled: false } });
    expect(await vaultStatus()).toEqual({ state: "locked", touchId: { available: true, enabled: false } });
    expect(calls()[0]).toEqual(["vault_status"]);

    h.invoke.mockResolvedValueOnce({ files: 42, notYet: 2 });
    expect(await vaultSetPassword("synthetic-pass-1")).toEqual({ files: 42, notYet: 2 });
    expect(calls()[1]).toEqual(["vault_set_password", { password: "synthetic-pass-1" }]);

    // raw bytes arrive as an ArrayBuffer; a list of numbers is read the same way
    h.invoke.mockResolvedValueOnce(new Uint8Array([9, 8, 7]).buffer);
    expect([...(await vaultReadFile("/data/imports/a.pdf"))]).toEqual([9, 8, 7]);
    expect(calls()[2]).toEqual(["vault_read_file", { path: "/data/imports/a.pdf" }]);
    h.invoke.mockResolvedValueOnce([9, 8, 7]);
    expect(await vaultReadFile("/data/imports/a.pdf")).toEqual(new Uint8Array([9, 8, 7]));
    h.invoke.mockResolvedValueOnce("not bytes");
    await expect(vaultReadFile("/data/imports/a.pdf")).rejects.toMatchObject({ code: "io" });
  });
});

describe("what went wrong", () => {
  it("is the code after the prefix, with whatever the Rust side added", async () => {
    for (const code of VAULT_ERROR_CODES) {
      h.invoke.mockRejectedValueOnce(`vault:${code}`);
      const e = await vaultLock().catch((x: unknown) => x);
      expect(e).toBeInstanceOf(VaultError);
      expect([(e as VaultError).code, (e as VaultError).detail]).toEqual([code, ""]);
    }
    h.invoke.mockRejectedValueOnce("vault:corrupt: vault.json beside a plain database");
    await expect(vaultUnlock("synthetic-pass-1")).rejects.toMatchObject({ code: "corrupt", detail: "vault.json beside a plain database" });
    expect(vaultErrorCode("vault:wrong_password")).toBe("wrong_password");
    expect(vaultErrorCode(new Error("vault:io: disk full"))).toBe("io");
  });

  it("anything else is an unknown problem that keeps what was said", () => {
    expect(toVaultError("database is locked")).toMatchObject({ code: "unknown", detail: "database is locked" });
    expect(toVaultError("vault:something_new: x")).toMatchObject({ code: "unknown", detail: "vault:something_new: x" });
    expect(toVaultError(undefined)).toMatchObject({ code: "unknown", detail: "" });
    const same = new VaultError("io", "x");
    expect(toVaultError(same)).toBe(same);
  });

  it("never carries a password that was given to the call", async () => {
    h.invoke.mockRejectedValueOnce("vault:io: could not use synthetic-pass-1");
    const e = (await vaultUnlock("synthetic-pass-1").catch((x: unknown) => x)) as VaultError;
    expect([e.code, e.detail, e.message.includes("synthetic-pass-1")]).toEqual(["io", "", false]);
    h.invoke.mockRejectedValueOnce("synthetic-new-1 is not good");
    const e2 = (await vaultChangePassword("synthetic-old-1", "synthetic-new-1").catch((x: unknown) => x)) as VaultError;
    expect([e2.code, e2.detail, e2.message]).toEqual(["unknown", "", "vault:unknown"]);
  });

  it("is shown in words, never as its code", () => {
    for (const code of [...VAULT_ERROR_CODES, "unknown" as const]) {
      const shown = vaultProblemText(new VaultError(code));
      expect(shown).not.toMatch(/vault:|_|app\.lock/);
      expect(shown.length).toBeGreaterThan(10);
    }
    expect(vaultProblemText("vault:weak_password")).toBe(`Password must be ${MIN_PASSWORD_LENGTH} characters or more.`);
    expect(vaultProblemText("vault:wrong_password")).toBe("That is not the password.");
    expect(vaultProblemText("vault:io: disk full")).toBe("The app could not read or write its data on this computer: disk full");
    expect(vaultProblemText(new Error("no such command"))).toBe("no such command");
  });
});

describe("the browser preview", () => {
  it("has no lock: the state is always none and nothing is asked of the Rust side", async () => {
    h.inApp = false;
    expect(await vaultStatus()).toEqual({ state: "none", touchId: { available: false, enabled: false } });
    await expect(vaultSetPassword("synthetic-pass-1")).rejects.toMatchObject({ code: "not_set" });
    await expect(vaultLock()).rejects.toMatchObject({ code: "not_set" });
    expect(calls()).toEqual([]);
  });
});
