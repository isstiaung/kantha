import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { commitImport } from "@/core/importers/commit";
import { RECONSTRUCTION_SOURCE } from "@/core/holdings/reconstruct";
import { D } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { buildSetup, loadSetup, parseSetup, serialiseSetup } from "./file";
import { afterImportCommitted, perform, setupStatus } from "./journal";
import { fixtureSha, importFixture } from "./testing";

const HDFC: repo.AccountInput = { name: "Savings", institution: "HDFC Bank", type: "bank", currency: "INR", country: "IN" };
const HDFC_FILE = { file: "presets/hdfc_savings.csv", preset: "hdfc_savings" } as const;

describe("perform", () => {
  it("applies, then appends with the next seq and the statement files imported now, never the app's derived batches", async () => {
    const { db, close } = await testDb();
    const a = await perform(db, "account.create", HDFC);
    expect(a.name).toBe("Savings");
    await importFixture(db, a.id, HDFC_FILE);
    // a derived batch (holdings reconstruction) is no file
    await commitImport(db, { source: RECONSTRUCTION_SOURCE, accountId: a.id, currency: "INR", filename: "Reconstructed", sha256: `${RECONSTRUCTION_SOURCE}:${a.id}:1`, storedPath: null, params: {}, fresh: [], checkpoint: null });
    const t = await perform(db, "txn.create", { accountId: a.id, instrumentId: null, type: "DEPOSIT", tradeDate: "2024-04-30", quantity: null, price: null, amount: D("5000.50"), fees: D(0), taxes: D(0), currency: "INR", narration: "Cash deposit", notes: null });
    expect(t.importBatchId).toBeNull();
    const journal = await repo.listDecisions(db);
    expect(journal.map((d) => [d.seq, d.kind, d.status])).toEqual([
      [1, "account.create", "applied"],
      [2, "txn.create", "applied"],
    ]);
    expect(journal[0]!.requires).toEqual([]);
    expect(journal[1]!.requires).toEqual([await fixtureSha(HDFC_FILE.file)]);
    // the hand row names its account by ref and keeps its amount exactly
    expect(journal[1]!.payload).toMatchObject({ account: { institution: "HDFC Bank", name: "Savings", type: "bank", currency: "INR" }, instrument: null, amount: "5000.5" });
    close();
  });

  it("records nothing when the action fails", async () => {
    const { db, close } = await testDb();
    const a = await perform(db, "account.create", HDFC);
    const gold = await perform(db, "instrument.create", { kind: "gold_physical", name: "Gold coins", currency: "INR", assetClass: "gold", geography: "india" });
    await perform(db, "txn.create", { accountId: a.id, instrumentId: gold.id, type: "BUY", tradeDate: "2024-04-30", quantity: D(10), price: D(6000), amount: D(60000), fees: D(0), taxes: D(0), currency: "INR", narration: null, notes: null });
    // an instrument a row holds refuses to go: the decision is not journalled
    await expect(perform(db, "instrument.delete", { id: gold.id })).rejects.toThrow(/it still has 1 transaction\b/);
    await expect(perform(db, "instrument.delete", { id: "nope" })).rejects.toThrow(/Could not find that instrument/);
    expect((await repo.listDecisions(db)).map((d) => d.kind)).toEqual(["account.create", "instrument.create", "txn.create"]);
    // the hand row names its instrument by ref
    expect((await repo.listDecisions(db)).at(-1)!.payload).toMatchObject({ instrument: { isin: null, kind: "gold_physical", symbol: null, name: "Gold coins" }, quantity: "10" });
    close();
  });

  it("an edit keeps the row as it was before it, and only what changed", async () => {
    const { db, close } = await testDb();
    const a = await perform(db, "account.create", HDFC);
    await importFixture(db, a.id, HDFC_FILE);
    const row = (await repo.allTransactions(db)).find((t) => t.type === "WITHDRAWAL")!;
    // the form sends every field, changed or not
    const { accountId, instrumentId, type, tradeDate, quantity, price, fees, taxes, currency, narration } = row;
    await perform(db, "txn.update", { id: row.id, patch: { accountId, instrumentId, type, tradeDate, quantity, price, amount: D("1300.00"), fees, taxes, currency, narration, notes: "groceries" } });
    const d = (await repo.listDecisions(db)).at(-1)!;
    expect(d.payload).toEqual({ row: { account: { institution: "HDFC Bank", name: "Savings", type: "bank", currency: "INR" }, tradeDate: "2024-04-01", type: "WITHDRAWAL", amount: "1250", narration: row.narration, instrument: null, n: 0 }, patch: { amount: "1300", notes: "groceries" }, otherSide: "follows" });
    expect((await repo.getTransaction(db, row.id))!.amount.toFixed()).toBe("1300");
    close();
  });

  it("closing an account on a past date writes off its balance as of the day the decision was made", async () => {
    const { db, close } = await testDb();
    const a = await perform(db, "account.create", HDFC);
    await importFixture(db, a.id, HDFC_FILE);
    const r = await perform(db, "account.update", { id: a.id, patch: { ...HDFC, closedAt: "2024-05-31" } });
    expect(r.account.status).toBe("closed");
    expect(r.writtenOff).not.toBeNull();
    expect((await repo.listDecisions(db)).at(-1)!.payload).toMatchObject({ patch: { closedAt: "2024-05-31" } });
    close();
  });
});

describe("instrument and import actions", () => {
  it("instrument edits keep only what changed, and replay onto the instrument by its key", async () => {
    const one = await testDb();
    const gold = await perform(one.db, "instrument.create", { kind: "gold_physical", name: "Gold coins", currency: "INR", assetClass: "gold", geography: "india" });
    const bond = await perform(one.db, "instrument.create", { kind: "bond", name: "9.5% Sample Finance 2026", isin: "INE000S07011", currency: "INR", assetClass: "debt", geography: "india" });
    await perform(one.db, "instrument.update", { id: gold.id, patch: { kind: "gold_physical", name: "Gold coins", identifiers: { gold: "22k" }, manualValued: true } });
    await perform(one.db, "instrument.update", { id: bond.id, patch: { name: "9.5% Sample Finance Ltd 2026" } });
    await perform(one.db, "instrument.delete", { id: bond.id });
    const journal = await repo.listDecisions(one.db);
    expect(journal[2]!.payload).toEqual({ instrument: { isin: null, kind: "gold_physical", symbol: null, name: "Gold coins" }, patch: { identifiers: { gold: "22k" }, manualValued: true } });
    // the rename is made on the bond as it was; the delete names it as it is after
    expect(journal[4]!.payload).toEqual({ instrument: { isin: "INE000S07011", kind: "bond", symbol: null, name: "9.5% Sample Finance Ltd 2026" } });

    const two = await testDb();
    const r = await loadSetup(two.db, parseSetup(await serialiseSetup(one.db)));
    expect(r).toMatchObject({ applied: 5, failed: 0, waiting: 0 });
    expect((await repo.listInstruments(two.db)).map((i) => [i.name, i.identifiers, i.manualValued])).toEqual([["Gold coins", { gold: "22k" }, true]]);
    one.close();
    two.close();
  });

  it("deleting a derived batch names it by its source and account, not by a file", async () => {
    const { db, close } = await testDb();
    const a = await perform(db, "account.create", { name: "Equity", institution: "Zerodha", type: "broker", currency: "INR", country: "IN" });
    const r = await commitImport(db, { source: RECONSTRUCTION_SOURCE, accountId: a.id, currency: "INR", filename: "Reconstructed", sha256: `${RECONSTRUCTION_SOURCE}:${a.id}:1`, storedPath: null, params: {}, fresh: [], checkpoint: null });
    await perform(db, "import.delete", { batchId: r.batchId });
    const d = (await repo.listDecisions(db)).at(-1)!;
    expect(d.payload).toEqual({ import: { sha256: null, source: RECONSTRUCTION_SOURCE, account: { institution: "Zerodha", name: "Equity", type: "broker", currency: "INR" }, filename: "Reconstructed" } });
    expect(d.requires).toEqual([]);
    expect(await repo.listImportBatches(db)).toEqual([]);
    close();
  });
});

describe("replay", () => {
  it("waits in order: a decision whose file is not back holds back every later one, except an account decision", async () => {
    const one = await testDb();
    const a = await perform(one.db, "account.create", HDFC);
    await importFixture(one.db, a.id, HDFC_FILE);
    const first = (await repo.allTransactions(one.db)).find((t) => t.type === "INTEREST")!;
    await perform(one.db, "txn.update", { id: first.id, patch: { notes: "interest Q1" } });
    const batch = (await repo.listImportBatches(one.db))[0]!;
    await perform(one.db, "import.delete", { batchId: batch.id });
    // made with no file imported: needs nothing, yet comes after the two above
    await perform(one.db, "account.create", { name: "Wallet", institution: "Cash", type: "bank", currency: "INR", country: "IN" });
    const setup = parseSetup(await serialiseSetup(one.db));
    expect(setup.decisions.map((d) => [d.seq, d.kind, d.requires.length])).toEqual([
      [1, "account.create", 0],
      [2, "txn.update", 1],
      [3, "import.delete", 1],
      [4, "account.create", 0],
    ]);
    expect(setup.files).toEqual([{ sha256: await fixtureSha(HDFC_FILE.file), filename: "hdfc_savings.csv", source: "generic", account: { institution: "HDFC Bank", name: "Savings", type: "bank", currency: "INR" }, period: { from: "2024-04-01", to: "2024-04-22" } }]);

    const two = await testDb();
    const loaded = await loadSetup(two.db, setup);
    // the second account needs no file: it applies now, ahead of the two waiting for the statement
    expect(loaded).toMatchObject({ applied: 2, failed: 0, waiting: 2, blocked: { seq: 2, files: [{ filename: "hdfc_savings.csv" }] } });
    expect((await repo.listAccounts(two.db)).map((x) => x.institution).sort()).toEqual(["Cash", "HDFC Bank"]);
    expect(await setupStatus(two.db)).toMatchObject({ total: 4, applied: 2, waiting: 2, waitingFor: [{ filename: "hdfc_savings.csv" }], failed: [] });

    const hdfc = (await repo.listAccounts(two.db)).find((x) => x.institution === "HDFC Bank")!;
    await importFixture(two.db, hdfc.id, HDFC_FILE);
    const after = await afterImportCommitted(two.db);
    expect(after.outcomes.map((o) => [o.seq, o.status])).toEqual([
      [2, "applied"],
      [3, "applied"],
    ]);
    expect(after).toMatchObject({ applied: 2, failed: 0, waiting: 0, blocked: null });
    expect(await repo.listImportBatches(two.db)).toEqual([]);
    expect((await repo.listAccounts(two.db)).map((x) => x.institution)).toEqual(["Cash", "HDFC Bank"]);
    // replayed, not recorded again: the journal is the one loaded
    const again = await buildSetup(two.db);
    expect(again.decisions).toEqual(setup.decisions);
    one.close();
    two.close();
  });

  it("names an edited row by its place in ledger order among alike rows, which their content decides, not the order they were made in", async () => {
    const one = await testDb();
    const a = await perform(one.db, "account.create", HDFC);
    // alike in date, type, amount and narration; made "5" then "10", while the content key puts fees "10" first
    for (const [fees, notes] of [["5", "made first"], ["10", "made second"]] as const) {
      await perform(one.db, "txn.create", { accountId: a.id, instrumentId: null, type: "WITHDRAWAL", tradeDate: "2024-04-30", quantity: null, price: null, amount: D(100), fees: D(fees), taxes: D(0), currency: "INR", narration: "ATM", notes });
    }
    const target = (await repo.allTransactions(one.db)).find((t) => t.notes === "made first")!;
    await perform(one.db, "txn.update", { id: target.id, patch: { notes: "made first, edited" } });
    expect((await repo.listDecisions(one.db)).at(-1)!.payload).toMatchObject({ row: { n: 1 } });

    const two = await testDb();
    expect(await loadSetup(two.db, parseSetup(await serialiseSetup(one.db)))).toMatchObject({ applied: 4, failed: 0 });
    expect((await repo.allTransactions(two.db)).map((t) => [t.fees.toFixed(), t.notes]).sort()).toEqual([
      ["10", "made second"],
      ["5", "made first, edited"],
    ]);
    one.close();
    two.close();
  });

  it("marks a decision whose target is gone as could not apply, with the reason, and goes on", async () => {
    const one = await testDb();
    const a = await perform(one.db, "account.create", HDFC);
    await perform(one.db, "account.update", { id: a.id, patch: { notes: "salary account" } });
    await perform(one.db, "account.create", { name: "Wallet", institution: "Cash", type: "bank", currency: "INR", country: "IN" });
    const setup = parseSetup(await serialiseSetup(one.db));
    // the account the edit names is not what the first decision creates any more
    (setup.decisions[0]!.payload as Record<string, unknown>).name = "Current";
    const two = await testDb();
    const r = await loadSetup(two.db, setup);
    expect(r.outcomes.map((o) => [o.seq, o.status, o.message])).toEqual([
      [1, "applied", null],
      [2, "failed", "There is no account HDFC Bank · Savings."],
      [3, "applied", null],
    ]);
    expect((await setupStatus(two.db)).failed).toEqual([{ seq: 2, what: "Edit account HDFC Bank · Savings: notes", message: "There is no account HDFC Bank · Savings." }]);
    one.close();
    two.close();
  });

  it("loads only into a database with no decisions", async () => {
    const { db, close } = await testDb();
    await perform(db, "account.create", HDFC);
    const setup = parseSetup(await serialiseSetup(db));
    await expect(loadSetup(db, setup)).rejects.toThrow(/already has 1 decision\b/);
    expect(await repo.countDecisions(db)).toBe(1);
    close();
  });

  it("start over deletes the decisions too", async () => {
    const { db, close } = await testDb();
    await perform(db, "account.create", HDFC);
    await repo.resetAllData(db);
    expect(await repo.countDecisions(db)).toBe(0);
    close();
  });
});

describe("parseSetup", () => {
  const sha = "f".repeat(64);
  const good = { kind: "kantha-setup", version: 1, savedAt: "2026-10-30T10:00:00.000Z", decisions: [{ seq: 1, kind: "account.create", payload: HDFC, requires: [sha], recordedAt: "2026-10-30T09:00:00.000Z" }], files: [{ sha256: sha, filename: "a.csv" }] };
  const text = (over: (x: typeof good) => unknown) => JSON.stringify(over(structuredClone(good)));

  it("reads a valid file", () => {
    expect(parseSetup(JSON.stringify(good))).toEqual(good);
  });

  it.each([
    ["not json", () => "{", /not JSON/],
    ["another file", () => text((x) => ({ ...x, kind: "results-snapshot" })), /Could not read this as a decisions file: it does not say it is one/],
    ["another version", () => text((x) => ({ ...x, version: 2 })), /version 2; this app reads version 1/],
    ["an unknown field", () => text((x) => ({ ...x, extra: 1 })), /fields a decisions file does not have: extra/],
    ["an unknown kind", () => text((x) => ({ ...x, decisions: [{ ...x.decisions[0]!, kind: "magic.do" }] })), /Decision 1 is of a kind this app does not know: magic.do/],
    ["seq out of order", () => text((x) => ({ ...x, decisions: [{ ...x.decisions[0]!, seq: 2 }, { ...x.decisions[0]!, seq: 2 }] })), /Decision 2 comes after decision 2/],
    ["a bad sha", () => text((x) => ({ ...x, decisions: [{ ...x.decisions[0]!, requires: ["abc"] }] })), /invalid list of required files/],
    ["an unnamed file", () => text((x) => ({ ...x, files: [] })), /requires a file the decisions file does not name/],
    ["no payload", () => text((x) => ({ ...x, decisions: [{ ...x.decisions[0]!, payload: [] }] })), /Decision 1 does not say what was decided/],
    ["a bad time", () => text((x) => ({ ...x, decisions: [{ ...x.decisions[0]!, recordedAt: "yesterday" }] })), /Decision 1 does not validly say when it was made/],
  ])("refuses %s", (_name, make, error) => {
    expect(() => parseSetup(make())).toThrow(error);
  });
});
