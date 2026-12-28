// Replay rules: what a decision requires, what counts as a file back, accounts adopted on a replay, rows a ref cannot name,
// and the replay after a background price fetch. Synthetic data only.
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { commitImport } from "@/core/importers/commit";
import { D } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { afterPricesFetched } from "./afterPrices";
import { loadSetup, parseSetup, serialiseSetup } from "./file";
import { afterImportCommitted, perform, replayWaiting, setupStatus } from "./journal";
import { noteFileReturned } from "./statements";

const BANK: repo.AccountInput = { name: "Savings", institution: "Sample Bank", type: "bank", currency: "INR", country: "IN" };
const CARD: repo.AccountInput = { name: "Card", institution: "Sample Bank", type: "credit_card", currency: "INR", country: "IN" };
const sha = (c: string) => c.repeat(64);
const cash = (accountId: string, date: string) => ({ accountId, instrumentId: null, type: "DEPOSIT" as const, tradeDate: date, quantity: null, price: null, amount: D(100), fees: D(0), taxes: D(0), currency: "INR", narration: "by hand", notes: null });
const fileOf = (accountId: string, c: string) => ({ source: "sample_csv", accountId, currency: "INR", filename: `${c}.csv`, sha256: sha(c), storedPath: null, params: {}, fresh: [], checkpoint: { date: "2024-01-31", balance: D(0) } });

describe("what a decision requires", () => {
  it("a row of one account waits only for that account's files; a setting waits for none", async () => {
    const { db, close } = await testDb();
    const bank = await perform(db, "account.create", BANK);
    const card = await perform(db, "account.create", CARD);
    await commitImport(db, fileOf(bank.id, "a"));
    await commitImport(db, fileOf(card.id, "b"));
    await perform(db, "txn.create", cash(card.id, "2024-02-01"));
    await perform(db, "targets.replace", { dimension: "asset_class", rows: [{ key: "equity", targetPct: D(100) }] });
    await perform(db, "transfers.mirrorAll", {});
    expect((await repo.listDecisions(db)).map((d) => [d.kind, d.requires])).toEqual([
      ["account.create", []],
      ["account.create", []],
      ["txn.create", [sha("b")]],
      ["targets.replace", []],
      ["transfers.mirrorAll", [sha("a"), sha("b")]],
    ]);
    close();
  });
});

describe("a file back", () => {
  it("one the import page saw again but committed nothing from counts as back", async () => {
    const one = await testDb();
    const a = await perform(one.db, "account.create", BANK);
    await commitImport(one.db, fileOf(a.id, "a"));
    await perform(one.db, "txn.create", cash(a.id, "2024-02-01"));
    const setup = parseSetup(await serialiseSetup(one.db));
    const two = await testDb();
    expect((await loadSetup(two.db, setup)).blocked).not.toBeNull();
    await noteFileReturned(two.db, sha("a"));
    expect((await afterImportCommitted(two.db)).blocked).toBeNull();
    one.close();
    two.close();
  });

  it("Stop waiting for this file: the decisions waiting for it apply, and do again on the next replay of the same journal", async () => {
    const one = await testDb();
    const a = await perform(one.db, "account.create", BANK);
    await commitImport(one.db, fileOf(a.id, "a"));
    await perform(one.db, "txn.create", cash(a.id, "2024-02-01"));
    const two = await testDb();
    await loadSetup(two.db, parseSetup(await serialiseSetup(one.db)));
    expect((await setupStatus(two.db)).waitingFor.map((f) => f.filename)).toEqual(["a.csv"]);
    await perform(two.db, "decision.skipFile", { sha256: sha("a"), filename: "a.csv" });
    expect((await replayWaiting(two.db)).applied).toBe(1);
    expect(await setupStatus(two.db)).toMatchObject({ waiting: 0, waitingFor: [] });
    // the skip is the journal's last decision; a replay of it does not wait for the file at the row before it
    const three = await testDb();
    const r = await loadSetup(three.db, parseSetup(await serialiseSetup(two.db)));
    expect(r).toMatchObject({ applied: 3, waiting: 0, blocked: null });
    one.close();
    two.close();
    three.close();
  });

  it("a setup file saved before files carried their source, account and period still loads", () => {
    const text = JSON.stringify({ kind: "kantha-setup", version: 1, savedAt: "2026-10-30T10:00:00.000Z", files: [{ sha256: sha("a"), filename: "a.csv" }], decisions: [{ seq: 1, kind: "account.create", payload: BANK, requires: [sha("a")], recordedAt: "2026-10-30T09:00:00.000Z" }] });
    expect(parseSetup(text).files).toEqual([{ sha256: sha("a"), filename: "a.csv" }]);
    const bad = JSON.stringify({ ...JSON.parse(text), files: [{ sha256: sha("a"), filename: "a.csv", period: { from: "2024-02-01", to: "2024-01-01" } }] });
    expect(() => parseSetup(bad)).toThrow(/invalid period/);
  });
});

describe("account.create on a replay", () => {
  it("adopts the account already there, exactly alike, instead of making it twice", async () => {
    const one = await testDb();
    await perform(one.db, "account.create", BANK);
    const two = await testDb();
    const existing = await repo.createAccount(two.db, BANK); // made again by hand before the setup was loaded
    await loadSetup(two.db, parseSetup(await serialiseSetup(one.db)));
    expect((await repo.listAccounts(two.db)).map((a) => a.id)).toEqual([existing.id]);
    one.close();
    two.close();
  });

  it("two accounts made alike on purpose stay two; one alike in all but its type is not adopted", async () => {
    const one = await testDb();
    await perform(one.db, "account.create", BANK);
    await perform(one.db, "account.create", BANK);
    await perform(one.db, "account.create", { ...BANK, type: "credit_card" });
    const two = await testDb();
    const existing = await repo.createAccount(two.db, BANK);
    await loadSetup(two.db, parseSetup(await serialiseSetup(one.db)));
    const accounts = await repo.listAccounts(two.db);
    expect(accounts).toHaveLength(3);
    expect(accounts.filter((a) => a.id === existing.id)).toHaveLength(1);
    one.close();
    two.close();
  });

  it("a click still makes a new account even when one alike exists", async () => {
    const { db, close } = await testDb();
    await perform(db, "account.create", BANK);
    await perform(db, "account.create", BANK);
    expect(await repo.listAccounts(db)).toHaveLength(2);
    close();
  });
});

describe("decisions and the prices fetched after an import", () => {
  it("a reconstructed row cannot be named by a decision", async () => {
    const { db, close } = await testDb();
    const a = await perform(db, "account.create", { ...BANK, type: "broker", name: "Demat" });
    const share = await repo.createInstrument(db, { kind: "equity", name: "Sample Co", symbol: "SAMPLECO", currency: "INR", assetClass: "equity", geography: "india" });
    const row = await repo.createTransaction(db, { accountId: a.id, instrumentId: share.id, type: "BUY", tradeDate: "2024-01-05", quantity: D(10), price: D(0), amount: D(0), fees: D(0), taxes: D(0), currency: "INR", narration: "Split 1:2", raw: { reconstructed: "split" } });
    await expect(perform(db, "txn.update", { id: row.id, patch: { notes: "mine" } })).rejects.toThrow(/rebuilt from the broker's statements/);
    await expect(perform(db, "txn.delete", { id: row.id })).rejects.toThrow(/rebuilt from the broker's statements/);
    expect((await repo.listDecisions(db)).map((d) => d.kind)).toEqual(["account.create"]);
    close();
  });

  it("after the prices land, the waiting decisions replay; with none waiting nothing runs", async () => {
    const one = await testDb();
    const a = await perform(one.db, "account.create", BANK);
    await commitImport(one.db, fileOf(a.id, "a"));
    await perform(one.db, "txn.create", cash(a.id, "2024-02-01"));
    const two = await testDb();
    await loadSetup(two.db, parseSetup(await serialiseSetup(one.db)));
    const b = (await repo.listAccounts(two.db))[0]!;
    await commitImport(two.db, fileOf(b.id, "a")); // the import's own replay has not run yet
    expect(await afterPricesFetched(two.db)).toMatchObject({ applied: 1, waiting: 0 });
    expect(await afterPricesFetched(two.db)).toBeNull();
    one.close();
    two.close();
  });
});
