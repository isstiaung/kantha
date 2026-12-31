// Backup and restore with the app lock, against a stand-in for the Rust side and the disk: what a backup holds
// while a password is set, the three ways a restore meets a lock (the same one, another one, none where the app has one), and
// "Export an unlocked copy". The stand-in "encrypts" by putting the marker and the key's id in front, so every test can see
// which bytes went where and under which key.
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import { beforeEach, describe, expect, it, vi } from "vitest";

const DATA = "/Users/someone/Library/Application Support/app.test";
const PICKED = "/Users/someone/Downloads/backup.zip";
const SAVED = "/Users/someone/Downloads/out.zip";

const h = vi.hoisted(() => ({
  invoke: vi.fn(),
  disk: new Map<string, Uint8Array>(),
  picked: [] as string[],
  savePath: null as string | null,
  migrations: vi.fn(async () => undefined),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: h.invoke }));
vi.mock("@tauri-apps/api/path", () => ({
  appDataDir: async () => "/Users/someone/Library/Application Support/app.test",
  join: async (...parts: string[]) => parts.join("/"),
  dirname: async (p: string) => p.slice(0, p.lastIndexOf("/")),
}));
vi.mock("@tauri-apps/plugin-fs", () => {
  const under = (dir: string) => [...h.disk.keys()].filter((p) => p.startsWith(`${dir}/`));
  return {
    exists: async (p: string) => h.disk.has(p) || under(p).length > 0 || p.endsWith("/imports") || p.endsWith("/backups"),
    mkdir: async () => undefined,
    readFile: async (p: string) => {
      const b = h.disk.get(p);
      if (!b) throw new Error(`no such file: ${p}`);
      return b;
    },
    writeFile: async (p: string, b: Uint8Array) => void h.disk.set(p, b),
    remove: async (p: string) => {
      h.disk.delete(p);
      for (const q of under(p)) h.disk.delete(q);
    },
    readDir: async (dir: string) => {
      const names = new Map<string, boolean>();
      for (const p of under(dir)) {
        const rest = p.slice(dir.length + 1);
        const name = rest.split("/")[0]!;
        names.set(name, rest.includes("/"));
      }
      return [...names].map(([name, isDirectory]) => ({ name, isDirectory, isFile: !isDirectory, isSymlink: false }));
    },
    stat: async () => ({ isDirectory: false }),
  };
});
vi.mock("./env", () => ({ isTauri: () => true }));
vi.mock("./dialog", () => ({ pickFiles: async () => h.picked, pickSavePath: async () => h.savePath }));
vi.mock("./migrations", () => ({ loadMigrations: () => [] }));
vi.mock("@/core/db/migrate", () => ({ runMigrations: h.migrations }));

import { createBackup, exportUnlockedCopy, keyIdOf, restoreBackup, restoreCase } from "./backup";
import { t } from "@/strings";
import { lockHeld } from "./lockHold";

/** The stand-in Rust side: one lock (or none), the live data file, and what a restore has been told to adopt. */
const rust = {
  keyId: null as string | null,
  db: "",
  adopting: null as string | null,
  /** What the next restore says after the file went in. */
  failsAfterSwap: null as string | null,
  passwords: new Map<string, string>(),
};
const vaultFile = (keyId: string) => strToU8(JSON.stringify({ version: 1, keyId, kdf: { alg: "argon2id" }, wrap: { nonce: "n", ct: "c" } }));
const enc = (keyId: string, plain: string) => strToU8(`PFV1[${keyId}]${plain}`);
const encDb = (keyId: string, plain: string) => strToU8(`SQLCIPHER[${keyId}]${plain}`);
const text = (b: Uint8Array | undefined) => (b === undefined ? undefined : strFromU8(b));
const commands = () => h.invoke.mock.calls.map((c) => c[0] as string);

/** Where a kept copy was written: its path goes beside its bytes. */
const writtenTo = (options: unknown) => decodeURIComponent((options as { headers: { path: string } }).headers.path);

function fakeRust(command: string, args: Record<string, unknown> = {}, options?: unknown): unknown {
  const path = (args.path ?? args.dest ?? args.src) as string;
  switch (command) {
    case "vault_status":
      return { state: rust.keyId === null ? "none" : "unlocked", touchId: { available: false, enabled: false } };
    case "db_backup":
      h.disk.set(path, rust.keyId === null ? strToU8(rust.db) : encDb(rust.keyId, rust.db));
      return null;
    case "db_restore": {
      const staged = strFromU8(h.disk.get(path)!);
      if (rust.adopting !== null) {
        rust.keyId = keyIdOf(strToU8(rust.adopting));
        h.disk.set(`${DATA}/vault.json`, strToU8(rust.adopting));
        rust.adopting = null;
        // what the lock in use until now kept in backups/ is under the new one from here on (vault.rs)
        for (const [p, b] of h.disk) {
          const kept = /\/pre-restore-\d+\.sqlite$/.test(p) ? strFromU8(b).replace(/^SQLCIPHER\[\w+\]/, "") : null;
          if (kept !== null) h.disk.set(p, encDb(rust.keyId!, kept));
        }
      }
      const m = /^SQLCIPHER\[(\w+)\](.*)$/.exec(staged);
      if (m && m[1] !== rust.keyId) throw "vault:corrupt: the staged database does not open with the key in use";
      rust.db = m ? m[2]! : staged;
      if (rust.failsAfterSwap !== null) {
        const why = rust.failsAfterSwap;
        rust.failsAfterSwap = null;
        throw `restore:swapped: ${why}`;
      }
      return null;
    }
    // the data as a database: "with <kind>" in it is an account of that type
    case "db_query": {
      const type = /with (\w+)/.exec(rust.db)?.[1];
      if (/sqlite_master/.test(args.sql as string)) return [["accounts"], ["instruments"]];
      return /FROM accounts/.test(args.sql as string) && type ? [[type]] : [];
    }
    case "vault_adopt": {
      const keyId = keyIdOf(strToU8(args.vault as string));
      if (keyId === null) throw "vault:corrupt: not a lock file";
      if (rust.passwords.get(keyId) !== args.password) throw "vault:wrong_password";
      rust.adopting = args.vault as string;
      return null;
    }
    case "vault_read_file": {
      const stored = strFromU8(h.disk.get(path)!);
      const m = /^PFV1\[(\w+)\](.*)$/.exec(stored);
      if (m && m[1] !== rust.keyId) throw "vault:corrupt: a kept copy does not open with the key in use";
      return strToU8(m ? m[2]! : stored).buffer;
    }
    case "vault_write_file":
      h.disk.set(writtenTo(options), rust.keyId === null ? (args as unknown as Uint8Array) : enc(rust.keyId, strFromU8(args as unknown as Uint8Array)));
      return null;
    case "vault_export_plain":
      h.disk.set(path, strToU8(rust.db));
      return null;
    default:
      throw `no such command: ${command}`;
  }
}

/** The app with a password set: its lock's file beside the data, and kept copies encrypted under it. */
function lockedApp(keyId: string, password: string, db: string, kept: Record<string, string>) {
  rust.keyId = keyId;
  rust.db = db;
  rust.passwords.set(keyId, password);
  h.disk.set(`${DATA}/vault.json`, vaultFile(keyId));
  for (const [rel, plain] of Object.entries(kept)) h.disk.set(`${DATA}/imports/${rel}`, enc(keyId, plain));
}
function plainApp(db: string, kept: Record<string, string>) {
  rust.keyId = null;
  rust.db = db;
  for (const [rel, plain] of Object.entries(kept)) h.disk.set(`${DATA}/imports/${rel}`, strToU8(plain));
}
const keptOnDisk = () => Object.fromEntries([...h.disk].filter(([p]) => p.startsWith(`${DATA}/imports/`)).map(([p, b]) => [p.slice(`${DATA}/imports/`.length), strFromU8(b)]));
const scratchLeft = () => [...h.disk.keys()].filter((p) => p.startsWith(`${DATA}/backups/`) && !/\/pre-restore-\d+\.sqlite$/.test(p));

/** A backup zip as the app writes one, put where the file dialog "chooses" it. */
function pickBackup(entries: Record<string, Uint8Array>) {
  h.disk.set(PICKED, zipSync(entries));
  h.picked = [PICKED];
}
const never = async (): Promise<string | null> => {
  throw new Error("no password should have been asked for");
};

beforeEach(() => {
  h.disk.clear();
  h.invoke.mockReset();
  h.invoke.mockImplementation(async (command: string, args?: Record<string, unknown>, options?: unknown) => fakeRust(command, args, options));
  h.migrations.mockClear();
  h.picked = [];
  h.savePath = SAVED;
  rust.keyId = null;
  rust.db = "";
  rust.adopting = null;
  rust.failsAfterSwap = null;
  rust.passwords.clear();
});

describe("a backup", () => {
  it("with no password set holds the data file and the kept copies, and no lock", async () => {
    plainApp("ledger A", { "2026-12-01/a.pdf": "statement a" });
    expect(await createBackup()).toBe(SAVED);
    const zip = unzipSync(h.disk.get(SAVED)!);
    expect(Object.keys(zip).sort()).toEqual(["finance.sqlite", "imports/2026-12-01/a.pdf"]);
    expect([text(zip["finance.sqlite"]), text(zip["imports/2026-12-01/a.pdf"])]).toEqual(["ledger A", "statement a"]);
    expect(scratchLeft()).toEqual([]);
  });

  it("while a password is set holds everything as it is on disk, encrypted, with the lock's own file", async () => {
    lockedApp("k1", "synthetic-pass-1", "ledger A", { "2026-12-01/a.pdf": "statement a", "2026-12-02/b.csv": "statement b" });
    expect(await createBackup()).toBe(SAVED);
    const zip = unzipSync(h.disk.get(SAVED)!);
    expect(Object.keys(zip).sort()).toEqual(["finance.sqlite", "imports/2026-12-01/a.pdf", "imports/2026-12-02/b.csv", "vault.json"]);
    expect(text(zip["finance.sqlite"])).toBe("SQLCIPHER[k1]ledger A");
    expect(text(zip["imports/2026-12-01/a.pdf"])).toBe("PFV1[k1]statement a");
    expect(zip["vault.json"]).toEqual(vaultFile("k1"));
    // nothing was asked to be opened: the copies were read as they are stored
    expect(commands()).not.toContain("vault_read_file");
    expect(scratchLeft()).toEqual([]);
  });

  it("nor an unlocked copy ever holds the app's own file of saved statement passwords", async () => {
    lockedApp("k1", "synthetic-pass-1", "ledger A", { "2026-12-01/a.pdf": "statement a" });
    h.disk.set(`${DATA}/statement-passwords.sealed`, strToU8("KSP1 sealed synthetic"));
    for (const save of [createBackup, exportUnlockedCopy]) {
      expect(await save()).toBe(SAVED);
      const zip = unzipSync(h.disk.get(SAVED)!);
      expect(Object.keys(zip).filter((name) => !["finance.sqlite", "vault.json", "imports/2026-12-01/a.pdf"].includes(name))).toEqual([]);
      expect(Object.values(zip).some((bytes) => strFromU8(bytes).includes("KSP1"))).toBe(false);
    }
    // nor was the Rust side asked for the passwords
    expect(commands().filter((c) => c.startsWith("statement_passwords"))).toEqual([]);
  });

  it("is not written when the lock's file cannot be read: that backup could never be opened", async () => {
    lockedApp("k1", "synthetic-pass-1", "ledger A", { "a.pdf": "statement a" });
    h.disk.delete(`${DATA}/vault.json`);
    await expect(createBackup()).rejects.toThrow(/^Could not save the backup\. The file that keeps the app's lock could not be read/);
    expect(h.disk.has(SAVED)).toBe(false);
  });

  it("cancelled at the save dialog does nothing", async () => {
    h.savePath = null;
    expect(await createBackup()).toBeNull();
    expect(h.invoke).not.toHaveBeenCalled();
  });
});

describe("which way a restore goes", () => {
  it("follows the backup's lock and the app's", () => {
    expect(restoreCase({ locked: false, keyId: null }, { set: false, keyId: null })).toBe("plain");
    expect(restoreCase({ locked: false, keyId: null }, { set: true, keyId: "k1" })).toBe("encrypt");
    expect(restoreCase({ locked: true, keyId: "k1" }, { set: true, keyId: "k1" })).toBe("same");
    expect(restoreCase({ locked: true, keyId: "k2" }, { set: true, keyId: "k1" })).toBe("adopt");
    expect(restoreCase({ locked: true, keyId: "k1" }, { set: false, keyId: null })).toBe("adopt");
    // a lock file that does not say whose it is, on either side, is never taken for the app's own
    expect(restoreCase({ locked: true, keyId: null }, { set: true, keyId: null })).toBe("adopt");
    expect(restoreCase({ locked: true, keyId: "k1" }, { set: true, keyId: null })).toBe("adopt");
  });

  it("reads the key id from a lock's file, or nothing from anything else", () => {
    expect(keyIdOf(vaultFile("0123456789abcdef"))).toBe("0123456789abcdef");
    expect([keyIdOf(strToU8("not json")), keyIdOf(strToU8("{}")), keyIdOf(strToU8('{"keyId":7}')), keyIdOf(strToU8("null"))]).toEqual([null, null, null, null]);
  });
});

describe("restoring a backup with the app's own lock", () => {
  it("puts it back as it is, asks for no password, and the password stays", async () => {
    lockedApp("k1", "synthetic-pass-1", "ledger NOW", { "old/x.pdf": "statement x" });
    pickBackup({ "finance.sqlite": encDb("k1", "ledger THEN"), "imports/2026-12-01/a.pdf": enc("k1", "statement a"), "vault.json": vaultFile("k1") });
    expect(await restoreBackup(never)).toEqual({ how: "restored", unfinished: null });
    expect(rust.db).toBe("ledger THEN");
    expect(rust.keyId).toBe("k1");
    expect(commands()).not.toContain("vault_adopt");
    // already encrypted under the app's key: written back exactly, never encrypted a second time
    expect(commands()).not.toContain("vault_write_file");
    expect(keptOnDisk()).toEqual({ "old/x.pdf": "PFV1[k1]statement x", "2026-12-01/a.pdf": "PFV1[k1]statement a" });
    expect(h.migrations).toHaveBeenCalledTimes(1);
    // what was live is kept, encrypted, as the safety net; the staged file is gone
    expect([...h.disk].filter(([p]) => /\/backups\/pre-restore-\d+\.sqlite$/.test(p)).map(([, b]) => strFromU8(b))).toEqual(["SQLCIPHER[k1]ledger NOW"]);
    expect(scratchLeft()).toEqual([]);
  });
});

describe("restoring a backup made with an add-on this copy does not have", () => {
  it("puts the data that was here back and says why, changing neither", async () => {
    plainApp("ledger NOW", { "old/x.pdf": "statement x" });
    pickBackup({ "finance.sqlite": strToU8("ledger with cellar"), "imports/2026-12-01/a.pdf": strToU8("statement a") });
    await expect(restoreBackup(async () => null)).rejects.toThrow(t("app.addOn.missing", { kinds: "cellar" }));
    expect(rust.db).toBe("ledger NOW");
    expect(keptOnDisk()).toEqual({ "old/x.pdf": "statement x" });
    expect(h.migrations).not.toHaveBeenCalled();
  });

  it("does so under the backup's lock too, and says the password is the backup's now", async () => {
    lockedApp("k1", "synthetic-pass-1", "ledger NOW", { "old/x.pdf": "statement x" });
    rust.passwords.set("k2", "synthetic-pass-2");
    pickBackup({ "finance.sqlite": encDb("k2", "ledger with cellar"), "vault.json": vaultFile("k2") });
    await expect(restoreBackup(async () => "synthetic-pass-2")).rejects.toThrow(t("settings.backup.errors.lockAdopted"));
    expect([rust.keyId, rust.db]).toEqual(["k2", "ledger NOW"]);
  });
});

describe("restoring a backup with another lock", () => {
  const backup = () => pickBackup({ "finance.sqlite": encDb("k2", "ledger THEN"), "imports/2026-12-01/a.pdf": enc("k2", "statement a"), "vault.json": vaultFile("k2") });

  it("asks for the backup's password until it is right, and the backup's lock becomes the app's", async () => {
    lockedApp("k1", "synthetic-pass-1", "ledger NOW", { "old/x.pdf": "statement x" });
    rust.passwords.set("k2", "synthetic-pass-2");
    backup();
    const asked: boolean[] = [];
    const answers = ["synthetic-pass-1", "synthetic-pass-2"];
    const outcome = await restoreBackup(async (wrong) => {
      asked.push(wrong);
      // while the dialog is up the restore is under way: the app does not lock itself under it
      expect(lockHeld()).toBe(true);
      return answers.shift() ?? null;
    });
    expect(outcome).toEqual({ how: "adopted", unfinished: null });
    expect(asked).toEqual([false, true]);
    expect([rust.keyId, rust.db]).toEqual(["k2", "ledger THEN"]);
    expect(h.disk.get(`${DATA}/vault.json`)).toEqual(vaultFile("k2"));
    expect(h.invoke.mock.calls.filter((c) => c[0] === "vault_adopt")).toEqual([
      ["vault_adopt", { vault: strFromU8(vaultFile("k2")), password: "synthetic-pass-1" }],
      ["vault_adopt", { vault: strFromU8(vaultFile("k2")), password: "synthetic-pass-2" }],
    ]);
    // the password checked, and the safety net taken once it is right, before anything is replaced
    const order = commands().filter((c) => ["db_backup", "vault_adopt", "db_restore"].includes(c));
    expect(order).toEqual(["vault_adopt", "vault_adopt", "db_backup", "db_restore"]);
    // the copies kept under the lock that was replaced are gone; the backup's are back as they were stored
    expect(keptOnDisk()).toEqual({ "2026-12-01/a.pdf": "PFV1[k2]statement a" });
    expect(lockHeld()).toBe(false);
  });

  it("does the same where the app had no password: it has the backup's from then on", async () => {
    plainApp("ledger NOW", { "old/x.pdf": "statement x" });
    rust.passwords.set("k2", "synthetic-pass-2");
    backup();
    expect(await restoreBackup(async () => "synthetic-pass-2")).toEqual({ how: "adopted", unfinished: null });
    expect([rust.keyId, rust.db]).toEqual(["k2", "ledger THEN"]);
    // no statement copy stays on disk unencrypted once the app has a lock
    expect(keptOnDisk()).toEqual({ "2026-12-01/a.pdf": "PFV1[k2]statement a" });
  });

  it("is cancelled with nothing replaced when the password is not given", async () => {
    lockedApp("k1", "synthetic-pass-1", "ledger NOW", { "old/x.pdf": "statement x" });
    rust.passwords.set("k2", "synthetic-pass-2");
    backup();
    expect(await restoreBackup(async () => null)).toBe(false);
    expect([rust.keyId, rust.db]).toEqual(["k1", "ledger NOW"]);
    expect(commands()).not.toContain("db_restore");
    expect(commands()).not.toContain("vault_adopt");
    expect(keptOnDisk()).toEqual({ "old/x.pdf": "PFV1[k1]statement x" });
    expect(h.disk.get(`${DATA}/vault.json`)).toEqual(vaultFile("k1"));
    expect(scratchLeft()).toEqual([]);
    expect(lockHeld()).toBe(false);
  });

  it("writes through the lock a copy the backup holds unencrypted, so it is encrypted under the adopted key", async () => {
    plainApp("ledger NOW", {});
    rust.passwords.set("k2", "synthetic-pass-2");
    pickBackup({ "finance.sqlite": encDb("k2", "ledger THEN"), "imports/a.pdf": enc("k2", "statement a"), "imports/b.pdf": strToU8("statement b"), "vault.json": vaultFile("k2") });
    expect(await restoreBackup(async () => "synthetic-pass-2")).toEqual({ how: "adopted", unfinished: null });
    expect(keptOnDisk()).toEqual({ "a.pdf": "PFV1[k2]statement a", "b.pdf": "PFV1[k2]statement b" });
  });

  it("says in words, without the password, when the restore itself fails", async () => {
    lockedApp("k1", "synthetic-pass-1", "ledger NOW", {});
    rust.passwords.set("k2", "synthetic-pass-2");
    pickBackup({ "finance.sqlite": encDb("k3", "ledger of another key"), "vault.json": vaultFile("k2") });
    const e = (await restoreBackup(async () => "synthetic-pass-2").catch((x: unknown) => x)) as Error;
    expect(e.message).toBe("Could not restore the backup. The file that keeps the app's lock is damaged or missing: the staged database does not open with the key in use");
    expect(e.message).not.toContain("synthetic-pass-2");
    expect(scratchLeft()).toEqual([]);
  });
});

describe("what a restore holds up, and what it says when it ends badly", () => {
  it("asks for the password before anything else in the app is made to wait, and takes the locks only to try it", async () => {
    lockedApp("k1", "synthetic-pass-1", "ledger NOW", {});
    rust.passwords.set("k2", "synthetic-pass-2");
    pickBackup({ "finance.sqlite": encDb("k2", "ledger THEN"), "vault.json": vaultFile("k2") });
    let holding = false;
    const said: string[] = [];
    const answers = ["synthetic-wrong", "synthetic-pass-2"];
    const outcome = await restoreBackup(
      async () => {
        said.push(`asked while holding: ${holding}`);
        return answers.shift() ?? null;
      },
      async (fn) => {
        holding = true;
        try {
          return await fn();
        } finally {
          holding = false;
        }
      },
    );
    expect(outcome).toEqual({ how: "adopted", unfinished: null });
    expect(said).toEqual(["asked while holding: false", "asked while holding: false"]);
  });

  it("given up at the password, nothing was held up and no snapshot was taken", async () => {
    lockedApp("k1", "synthetic-pass-1", "ledger NOW", {});
    pickBackup({ "finance.sqlite": encDb("k2", "ledger THEN"), "vault.json": vaultFile("k2") });
    const replacing = vi.fn();
    expect(await restoreBackup(async () => null, replacing)).toBe(false);
    expect(replacing).not.toHaveBeenCalled();
    expect(commands()).not.toContain("db_backup");
  });

  it("an error from after the backup's file went in does not say nothing was replaced", async () => {
    plainApp("ledger NOW", {});
    pickBackup({ "finance.sqlite": strToU8("ledger THEN"), "imports/a.pdf": strToU8("statement a") });
    rust.failsAfterSwap = "disk is full";
    expect(await restoreBackup(never)).toEqual({ how: "restored", unfinished: "disk is full" });
    expect(rust.db).toBe("ledger THEN");
    expect(keptOnDisk()).toEqual({ "a.pdf": "statement a" });
  });

  it("a step that fails once the data is replaced does not say the restore failed: the data is the backup's", async () => {
    plainApp("ledger NOW", {});
    pickBackup({ "finance.sqlite": strToU8("ledger THEN"), "imports/a.pdf": strToU8("statement a") });
    h.migrations.mockRejectedValueOnce(new Error("disk full"));
    expect(await restoreBackup(never)).toEqual({ how: "restored", unfinished: "disk full" });
    expect(rust.db).toBe("ledger THEN");
    // and what comes after it is still done
    expect(keptOnDisk()).toEqual({ "a.pdf": "statement a" });
  });
});

describe("restoring a backup with no lock", () => {
  const backup = () => pickBackup({ "finance.sqlite": strToU8("ledger THEN"), "imports/2026-12-01/a.pdf": strToU8("statement a") });

  it("into an app with a password: it is encrypted with the app's own key and the password stays", async () => {
    lockedApp("k1", "synthetic-pass-1", "ledger NOW", { "old/x.pdf": "statement x" });
    backup();
    expect(await restoreBackup(never)).toEqual({ how: "encrypted", unfinished: null });
    expect([rust.keyId, rust.db]).toEqual(["k1", "ledger THEN"]);
    expect(commands()).not.toContain("vault_adopt");
    // each copy goes through the lock, which encrypts it
    expect(h.invoke.mock.calls.filter((c) => c[0] === "vault_write_file").map((c) => writtenTo(c[2]))).toEqual([`${DATA}/imports/2026-12-01/a.pdf`]);
    expect(keptOnDisk()).toEqual({ "old/x.pdf": "PFV1[k1]statement x", "2026-12-01/a.pdf": "PFV1[k1]statement a" });
    expect(h.disk.get(`${DATA}/vault.json`)).toEqual(vaultFile("k1"));
    expect(scratchLeft()).toEqual([]);
  });

  it("into an app with none: as it always was", async () => {
    plainApp("ledger NOW", {});
    backup();
    expect(await restoreBackup(never)).toEqual({ how: "restored", unfinished: null });
    expect([rust.keyId, rust.db]).toEqual([null, "ledger THEN"]);
    expect(keptOnDisk()).toEqual({ "2026-12-01/a.pdf": "statement a" });
    expect(h.disk.has(`${DATA}/vault.json`)).toBe(false);
  });
});

describe("what a long one says it is at", () => {
  const sayInto = (said: (string | null)[]) => (text: string | null, done?: number, total?: number) => void said.push(text === null ? null : total === undefined ? text : `${text} [${(done! / total).toFixed(1)}]`);

  it("a backup: each statement read, then the one file", async () => {
    plainApp("ledger A", { "a.pdf": "statement a", "b.pdf": "statement b" });
    const said: (string | null)[] = [];
    await createBackup(sayInto(said));
    expect(said.filter((x, i) => x !== said[i - 1])).toEqual(["Copying your data", "Reading your statements: 1 of 2 [0.0]", "Reading your statements: 2 of 2 [0.5]", "Packing everything into one file [0.0]", expect.stringMatching(/^Packing/), expect.stringMatching(/^Packing/), "Packing everything into one file [1.0]", "Saving the file"]);
  });

  it("a restore: nothing while its question is on screen, then each statement put back", async () => {
    rust.passwords.set("k2", "synthetic-pass-2");
    pickBackup({ "finance.sqlite": encDb("k2", "ledger B"), "vault.json": vaultFile("k2"), "imports/a.pdf": enc("k2", "statement a") });
    const said: (string | null)[] = [];
    let onScreen: string | null | undefined;
    await restoreBackup(async () => {
      onScreen = said.at(-1);
      return "synthetic-pass-2";
    }, undefined, sayInto(said));
    expect(onScreen).toBeNull();
    expect(said).toEqual(["Opening the backup", null, "Checking the password", "Keeping a copy of the data you have now", "Putting in the data from the backup", "Putting back your statements: 1 of 1 [0.0]"]);
  });

  it("a restore counts only the statements it puts back: a name that would land outside the folder is neither written nor counted", async () => {
    plainApp("ledger NOW", {});
    pickBackup({ "finance.sqlite": strToU8("ledger THEN"), "imports/a.pdf": strToU8("statement a"), "imports/../outside.pdf": strToU8("not a statement"), "imports/b.pdf": strToU8("statement b") });
    const said: (string | null)[] = [];
    await restoreBackup(never, undefined, sayInto(said));
    expect(said.filter((x) => x?.startsWith("Putting back"))).toEqual(["Putting back your statements: 1 of 2 [0.0]", "Putting back your statements: 2 of 2 [0.5]"]);
    expect(keptOnDisk()).toEqual({ "a.pdf": "statement a", "b.pdf": "statement b" });
  });
});

describe("more than one backup file can hold", () => {
  it("is not written, and the reason is said", async () => {
    plainApp("ledger A", {});
    const one = strToU8("s");
    for (let i = 0; i < 65_535; i++) h.disk.set(`${DATA}/imports/${i}.pdf`, one);
    await expect(createBackup()).rejects.toThrow("Could not save the backup. There are 65,536 files to back up, and one backup file can hold 65,535. Nothing was saved.");
    expect(h.disk.has(SAVED)).toBe(false);
    expect(scratchLeft()).toEqual([]);
  });
});

describe("a file that is not a backup, or no file", () => {
  it("is refused before anything is touched", async () => {
    plainApp("ledger NOW", {});
    pickBackup({ "readme.txt": strToU8("hello") });
    await expect(restoreBackup(never)).rejects.toThrow("Could not restore the backup. The file is not a backup of this app: there is no finance.sqlite in it.");
    expect(commands()).toEqual([]);
  });

  it("never writes outside the imports folder", async () => {
    plainApp("ledger NOW", {});
    pickBackup({ "finance.sqlite": strToU8("ledger THEN"), "imports/../../evil.txt": strToU8("x"), "imports/ok.pdf": strToU8("fine") });
    expect(await restoreBackup(never)).toEqual({ how: "restored", unfinished: null });
    expect(Object.keys(keptOnDisk())).toEqual(["ok.pdf"]);
    expect([...h.disk.keys()].some((p) => p.includes("evil"))).toBe(false);
  });

  it("cancelled at the file dialog does nothing", async () => {
    expect(await restoreBackup(never)).toBe(false);
    expect(h.invoke).not.toHaveBeenCalled();
  });
});

describe("export an unlocked copy", () => {
  it("is a backup with nothing encrypted and no lock, and its scratch copy does not stay behind", async () => {
    lockedApp("k1", "synthetic-pass-1", "ledger A", { "2026-12-01/a.pdf": "statement a" });
    expect(await exportUnlockedCopy()).toBe(SAVED);
    const zip = unzipSync(h.disk.get(SAVED)!);
    expect(Object.keys(zip).sort()).toEqual(["finance.sqlite", "imports/2026-12-01/a.pdf"]);
    expect([text(zip["finance.sqlite"]), text(zip["imports/2026-12-01/a.pdf"])]).toEqual(["ledger A", "statement a"]);
    const [, args] = h.invoke.mock.calls.find((c) => c[0] === "vault_export_plain")!;
    expect((args as { dest: string }).dest).toMatch(new RegExp(`^${DATA}/backups/tmp-unlocked-\\d+\\.sqlite$`));
    expect(scratchLeft()).toEqual([]);
    // the app's own copies are as they were
    expect(keptOnDisk()).toEqual({ "2026-12-01/a.pdf": "PFV1[k1]statement a" });
  });

  it("restores into an app with no password as any backup does", async () => {
    lockedApp("k1", "synthetic-pass-1", "ledger A", { "a.pdf": "statement a" });
    await exportUnlockedCopy();
    const exported = h.disk.get(SAVED)!;
    h.disk.clear();
    plainApp("", {});
    h.disk.set(PICKED, exported);
    h.picked = [PICKED];
    expect(await restoreBackup(never)).toEqual({ how: "restored", unfinished: null });
    expect([rust.db, keptOnDisk()]).toEqual(["ledger A", { "a.pdf": "statement a" }]);
  });
});
