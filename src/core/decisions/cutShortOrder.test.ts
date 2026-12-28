// Decisions the app was closed in the middle of, and the order things apply in after it opens again.
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import type { Db } from "@/core/db/drizzle";
import { decisions, targets } from "@/core/db/schema";
import { testDb } from "@/core/db/testing";
import { loadSetup, parseSetup, perform, replayWaiting, serialiseSetup, settleCutShort, setupStatus } from "@/core/decisions";
import { finishCutShortDecisions, loadDecisions } from "@/core/decisions/journal";
import { commitImport } from "@/core/importers/commit";
import { D } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { whenQuiet } from "@/core/quiet";

const BANK = { institution: "Testbank", name: "Savings", type: "bank", currency: "INR", country: "IN" } as const;
const sha = (c: string) => c.repeat(64);
const cash = (accountId: string, narration = "by hand") => ({ accountId, instrumentId: null, type: "WITHDRAWAL" as const, tradeDate: "2026-06-10", quantity: null, price: null, amount: D(300), fees: D(0), taxes: D(0), currency: "INR", narration });
const last = async (db: Db) => (await repo.listDecisions(db)).at(-1)!;
const cutShort = (db: Db, id: string) => db.update(decisions).set({ status: "applying", appliedAt: null }).where(eq(decisions.id, id));
const targetKeys = async (db: Db) => (await db.select().from(targets)).map((x) => x.key);

describe("a cut-short decision safe to apply twice does not go over a newer choice", () => {
  it("the slab rate chosen again after the app reopened stands", async () => {
    const { db } = await testDb();
    await perform(db, "tax.setting", { what: "slabRate", percent: "20" });
    await cutShort(db, (await last(db)).id);
    await perform(db, "tax.setting", { what: "slabRate", percent: "30" });
    const chosen = JSON.stringify((await db.query.settings.findMany()).filter((s) => s.key.startsWith("tax")).map((s) => s.value));
    expect(chosen).toContain("30");
    await replayWaiting(db); // the end of the next import
    expect(JSON.stringify((await db.query.settings.findMany()).filter((s) => s.key.startsWith("tax")).map((s) => s.value))).toBe(chosen);
  });
  it("the targets chosen again stand", async () => {
    const { db } = await testDb();
    await perform(db, "targets.replace", { dimension: "asset_class", rows: [{ key: "equity", targetPct: D(100) }] });
    await cutShort(db, (await last(db)).id);
    await perform(db, "targets.replace", { dimension: "asset_class", rows: [{ key: "debt", targetPct: D(100) }] });
    await replayWaiting(db);
    expect(await targetKeys(db)).toEqual(["debt"]);
  });
  it("an account whose adding was cut short is there when the app has opened, once", async () => {
    const { db } = await testDb();
    const a = await perform(db, "account.create", BANK);
    await repo.deleteAccount(db, a.id); // closed after the journal line, before the account was made
    await cutShort(db, (await last(db)).id);
    // the app opens again: the account is there before anybody can add it a second time
    await finishCutShortDecisions(db);
    expect(await repo.listAccounts(db)).toHaveLength(1);
    await replayWaiting(db);
    expect(await repo.listAccounts(db)).toHaveLength(1);
  });
});

describe("a replay waits behind a cut-short decision that asks", () => {
  it("a change to the row it makes is not lost", async () => {
    const one = await testDb();
    const bank = await perform(one.db, "account.create", BANK);
    const row = await perform(one.db, "txn.create", cash(bank.id));
    await perform(one.db, "txn.update", { id: row.id, patch: { amount: D(450) } });
    const setup = parseSetup(await serialiseSetup(one.db));
    // on the rebuilt side the app closed as the replay came to txn.create: marked, not yet made; the update still waits
    const { db } = await testDb();
    await loadSetup(db, { ...setup, decisions: setup.decisions.slice(0, 1) });
    const [, create, update] = setup.decisions;
    await repo.insertDecisions(db, [{ ...create!, status: "applying" }, { ...update!, status: "waiting" }]);
    await replayWaiting(db); // carried on
    await settleCutShort(db, create!.seq, false);
    await replayWaiting(db);
    expect((await setupStatus(db)).failed).toEqual([]);
    expect((await repo.allTransactions(db)).map((t) => t.amount.toFixed())).toEqual(["450"]);
  });
});

describe("a decision that needs no statement stays behind an older one about the same thing", () => {
  const at = (n: number) => `2026-06-0${n}T10:00:00.000Z`;
  it("an older target set, from a file that made it wait for statements, does not end up over the newer one", async () => {
    const { db } = await testDb();
    const set = (key: string) => ({ dimension: "asset_class", rows: [{ key, targetPct: "100" }] });
    await loadDecisions(
      db,
      [
        { seq: 1, kind: "transfers.mirrorAll", payload: {}, requires: [sha("a")], recordedAt: at(1) },
        { seq: 2, kind: "targets.replace", payload: set("equity"), requires: [sha("a")], recordedAt: at(2) },
        { seq: 3, kind: "targets.replace", payload: set("debt"), requires: [], recordedAt: at(3) },
      ],
      [{ sha256: sha("a"), filename: "a.csv" }],
    );
    await perform(db, "decision.skipFile", { sha256: sha("a"), filename: "a.csv" });
    await replayWaiting(db);
    expect(await targetKeys(db)).toEqual(["debt"]);
  });
});

describe("Settings offers 'Apply them now' only for what can apply", () => {
  it("a cut-short one whose statement was deleted since is not called ready for ever", async () => {
    const { db } = await testDb();
    const bank = await perform(db, "account.create", BANK);
    await commitImport(db, { source: "sample_csv", accountId: bank.id, currency: "INR", filename: "a.csv", sha256: sha("a"), storedPath: null, params: {}, fresh: [], checkpoint: { date: "2024-01-31", balance: D(0) } });
    await perform(db, "account.update", { id: bank.id, patch: { name: "Salary" } } as never);
    expect((await last(db)).requires).toEqual([sha("a")]);
    await cutShort(db, (await last(db)).id);
    await perform(db, "import.delete", { batchId: (await repo.listImportBatches(db))[0]!.id });
    await replayWaiting(db);
    expect((await setupStatus(db)).ready).toBe(0);
  });
});

describe("a lock of the app waits for queued writes too", () => {
  it("nothing is under way when the wait ends", async () => {
    const { db } = await testDb();
    const bank = await perform(db, "account.create", BANK);
    const one = perform(db, "txn.create", cash(bank.id, "one"));
    const two = perform(db, "txn.create", cash(bank.id, "two"));
    await Promise.resolve();
    await whenQuiet(10_000);
    const statuses = (await repo.listDecisions(db)).map((d) => d.status);
    await Promise.all([one, two]);
    expect(statuses).toEqual(["applied", "applied", "applied"]);
  });
});
