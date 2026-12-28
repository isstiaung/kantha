// The setup file end to end: decisions made between imports, saved, loaded into a fresh database and replayed as the same
// files are imported again in the same order, give the same results snapshot.

import { describe, expect, it } from "vitest";
import type { Db } from "@/core/db/drizzle";
import { testDb } from "@/core/db/testing";
import { D, ZERO } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { buildSnapshot, diffSnapshots } from "@/core/snapshot";
import { buildSetup, loadSetup, parseSetup, serialiseSetup } from "./file";
import { afterImportCommitted, perform, setupStatus, type ReplayResult } from "./journal";
import { importFixture, type FixtureFile } from "./testing";
import { AUTO_CONFIRM_SCORE, listTransferLinks, suggestTransfers } from "@/core/transfers";
import { settleList } from "@/core/settle";
import { termsOf } from "@/core/fixedincome";
import { paidToCredit } from "@/core/fundevents";
import { today } from "@/core/model/dates";
import { afterImport } from "@/core/importers/afterImport";

const AS_OF = "2024-12-31";
const HDFC: repo.AccountInput = { name: "Savings", institution: "HDFC Bank", type: "bank", currency: "INR", country: "IN" };
const ZERODHA: repo.AccountInput = { name: "Equity", institution: "Zerodha", type: "broker", currency: "INR", country: "IN" };
const AXIS: repo.AccountInput = { name: "Savings", institution: "Axis Bank", type: "bank", currency: "INR", country: "IN" };
const TEMP: repo.AccountInput = { name: "Wallet", institution: "Paytm", type: "bank", currency: "INR", country: "IN" };

/** Each import: the account it goes to (by institution: names change on the way) and the file. */
const IMPORTS: [string, FixtureFile][] = [
  ["HDFC Bank", { file: "presets/hdfc_savings.csv", preset: "hdfc_savings" }],
  ["Zerodha", { file: "zerodha/tradebook_like.csv", parser: "zerodha_tradebook" }],
  ["Axis Bank", { file: "presets/axis_savings.csv", preset: "axis_savings" }],
  ["Zerodha", { file: "zerodha/coin_like.csv", parser: "zerodha_coin" }],
];

/** The nth import; with `auto`, followed by what the app now runs after each import, as the import page does. */
async function importNth(db: Db, n: number, auto = false): Promise<string> {
  const [institution, file] = IMPORTS[n]!;
  const account = (await repo.listAccounts(db)).find((a) => a.institution === institution)!;
  const batchId = (await importFixture(db, account.id, file)).batchId;
  if (auto) await afterImport(db, { accountId: account.id, asOf: AS_OF });
  return batchId;
}

const hand = (accountId: string, over: Partial<repo.TransactionInput>): repo.TransactionInput => ({
  accountId,
  instrumentId: null,
  type: "DEPOSIT",
  tradeDate: "2024-04-25",
  quantity: null,
  price: null,
  amount: D(0),
  fees: ZERO,
  taxes: ZERO,
  currency: "INR",
  narration: null,
  notes: null,
  ...over,
});

/** The original run: accounts first, then imports with decisions in between, one import deleted. */
async function original(db: Db, auto = false): Promise<void> {
  const hdfc = await perform(db, "account.create", HDFC);
  const zerodha = await perform(db, "account.create", ZERODHA);
  await perform(db, "account.create", AXIS);

  await importNth(db, 0, auto);
  // a row entered by hand, and an imported row edited
  await perform(db, "txn.create", hand(hdfc.id, { amount: D("5000.50"), narration: "Cash deposit at branch" }));
  const upi = (await repo.allTransactions(db)).find((t) => t.accountId === hdfc.id && t.type === "WITHDRAWAL" && t.amount.eq(1250))!;
  await perform(db, "txn.update", { id: upi.id, patch: { type: "FEE", notes: "bank charge, not a purchase" } });

  await importNth(db, 1, auto);
  // a hand-entered purchase names its instrument by ref
  const sample = (await repo.listInstruments(db)).find((i) => i.isin === "INE123A01016")!;
  await perform(db, "txn.create", hand(zerodha.id, { instrumentId: sample.id, type: "BUY", tradeDate: "2024-05-20", quantity: D(2), price: D("1500.25"), amount: D("3000.50"), narration: "Off-market purchase" }));
  await perform(db, "account.update", { id: zerodha.id, patch: { name: "Demat" } });
  const sell = (await repo.allTransactions(db)).find((t) => t.accountId === zerodha.id && t.type === "SELL" && t.tradeDate === "2024-03-11")!;
  await perform(db, "txn.delete", { id: sell.id });

  const axisBatch = await importNth(db, 2, auto);
  await perform(db, "import.delete", { batchId: axisBatch });
  await perform(db, "account.update", { id: hdfc.id, patch: { status: "closed", closedAt: "2024-06-30" } });
  const temp = await perform(db, "account.create", TEMP);
  await perform(db, "account.delete", { id: temp.id });

  await importNth(db, 3, auto);
  await afterTheImports(db);
}

/** After the last import (part 2): transfers, found deposits, To settle, a fund event, a goal, a target, a price, an instrument edit. */
async function afterTheImports(db: Db): Promise<void> {
  const by = async (institution: string) => (await repo.listAccounts(db)).find((a) => a.institution === institution)!;
  const zerodha = await by("Zerodha");
  const axis = await by("Axis Bank");
  const icici = await perform(db, "account.create", { name: "Savings", institution: "ICICI Bank", type: "bank", currency: "INR", country: "IN" });
  const row = (accountId: string, over: Partial<repo.TransactionInput>) => perform(db, "txn.create", hand(accountId, over));

  // transfers: a clear pair for Confirm all, a looser one confirmed by hand, a one-sided one for Create all
  await row(axis.id, { type: "WITHDRAWAL", tradeDate: "2024-07-01", amount: D(25000), narration: "NEFT TO ZERODHA BROKING" });
  await row(zerodha.id, { type: "DEPOSIT", tradeDate: "2024-07-01", amount: D(25000), narration: "Funds added via NEFT" });
  await row(axis.id, { type: "WITHDRAWAL", tradeDate: "2024-08-01", amount: D(7000), narration: "IMPS 4321" });
  await row(zerodha.id, { type: "DEPOSIT", tradeDate: "2024-08-03", amount: D(7000), narration: "Funds added" });
  await row(axis.id, { type: "WITHDRAWAL", tradeDate: "2024-09-10", amount: D(3000), narration: "NEFT TO ICICI BANK SAVINGS" });
  const opts = { maxDays: 3, fxTolerancePct: 1.5 };
  await perform(db, "transfers.autoConfirm", { ...opts, minScore: AUTO_CONFIRM_SCORE });
  // linked by Confirm all, or (the app linking after each import) by the Zerodha row taking the place of the other side
  // created for the Axis row at the Coin import
  const clear = (await listTransferLinks(db)).find((l) => l.out.narration === "NEFT TO ZERODHA BROKING")!;
  expect(clear.in.narration).toBe("Funds added via NEFT");
  const loose = (await suggestTransfers(db, opts))[0]!;
  const confirmed = await perform(db, "transfer.confirm", { fromTxnId: loose.from.id, toTxnId: loose.to.id, note: "checked the bank's advice" });
  await perform(db, "transfer.keep", { linkId: clear.link.id });
  await perform(db, "transfer.unlink", { linkId: confirmed.id });
  expect(await perform(db, "transfers.mirrorAll", opts)).toBeGreaterThan(0);
  expect((await repo.allTransactions(db)).some((t) => t.accountId === icici.id)).toBe(true);

  // a deposit found in the bank's rows, added with the app's values
  await row(axis.id, { type: "WITHDRAWAL", tradeDate: "2024-03-01", amount: D(100000), narration: "FD BOOKED THROUGH NET - 123456789" });
  await row(axis.id, { type: "DEPOSIT", tradeDate: "2024-09-01", amount: D("103250.50"), narration: "FD MATURED - 123456789" });
  expect((await perform(db, "deposits.addAll", {})).holdings).toBe(1);

  // a part-redeemed bond with no price: To settle suggests its terms, and they are applied; another item is accepted
  const bond = await perform(db, "instrument.create", { kind: "bond", name: "960SAMPL26", symbol: "960SAMPL26", isin: "INE000B07012", currency: "INR", assetClass: "debt", geography: "india" });
  await row(zerodha.id, { instrumentId: bond.id, type: "DEPOSIT", tradeDate: "2023-02-06", quantity: D(1), price: D(100000), amount: D(100000) });
  for (const [d, amt] of [["2023-03-15", "736.44"], ["2023-04-17", "815.34"], ["2023-05-15", "789.04"], ["2024-03-15", "572.05"]] as const) await row(axis.id, { instrumentId: bond.id, type: "INTEREST", tradeDate: d, amount: D(amt) });
  await row(zerodha.id, { instrumentId: bond.id, type: "MATURITY", tradeDate: "2024-02-15", quantity: D("0.25"), price: D(100000), amount: D(25000) });
  const day = today();
  const list = await settleList(db, day);
  const suggested = list.open.find((i) => i.suggestion)!;
  await perform(db, "settle.apply", { item: suggested, asOf: day });
  expect(termsOf((await repo.getInstrument(db, bond.id))!)).not.toBeNull();
  const other = (await settleList(db, day)).open[0]!;
  await perform(db, "settle.accept", { item: other, reason: "statement no longer served", asOf: day });

  // a fund paid out units into the bank: the event names the credit it reached
  await row(axis.id, { type: "DEPOSIT", tradeDate: "2024-06-20", amount: D(5000), narration: "NEFT CR SAMPLE MUTUAL FUND" });
  const fund = (await repo.listInstruments(db)).find((i) => i.isin === "INF123A01234")!;
  const credit = (await repo.allTransactions(db)).find((t) => t.narration === "NEFT CR SAMPLE MUTUAL FUND")!;
  await perform(db, "fundEvent.save", {
    draft: { instrumentId: fund.id, accountId: zerodha.id, kind: "payout_extinguish", date: "2024-06-20", note: null, params: { units: "10", amount: "5000", final: false, paidBy: ["SAMPLE"], paidTo: paidToCredit({ txnId: credit.id, accountId: credit.accountId, date: credit.tradeDate, amount: credit.amount, narration: credit.narration }) } },
  });

  // a goal and its link, a target, a manual price, an instrument edited
  const goal = await perform(db, "goal.create", { name: "House 2029", targetAmount: D(5000000), targetDate: "2029-03-31", expectedReturnPct: D(8) });
  await perform(db, "goalLink.add", { goalId: goal.id, accountId: zerodha.id, instrumentId: null, allocationPct: D(50) });
  await perform(db, "targets.replace", { dimension: "asset_class", rows: [{ key: "equity", targetPct: D(60) }, { key: "debt", targetPct: D(40) }] });
  const sample = (await repo.listInstruments(db)).find((i) => i.isin === "INE123A01016")!;
  await perform(db, "price.manual.add", { instrumentId: sample.id, date: "2024-12-31", price: "1520.5", currency: "INR" });
  const demo = (await repo.listInstruments(db)).find((i) => i.isin === "INE456B01024")!;
  await perform(db, "instrument.update", { id: demo.id, patch: { subClass: "Mid cap", notes: "edited by hand" } });
}

describe("setup file end to end", () => {
  it("a fresh database loaded with the setup and given the same files in the same order gives the same results", async () => {
    const one = await testDb();
    await original(one.db);
    const text = await serialiseSetup(one.db);

    const two = await testDb();
    const outcomes: ReplayResult[] = [await loadSetup(two.db, parseSetup(text))];
    // the account decisions apply at once (a temporary account made and deleted too), those made later as well when they need no file, and so do the goal and the target; the hand row waits for the HDFC statement
    expect(outcomes[0]).toMatchObject({ applied: 8, failed: 0, blocked: { seq: 4, files: [{ filename: "hdfc_savings.csv" }] } });
    for (let n = 0; n < IMPORTS.length; n++) {
      await importNth(two.db, n);
      outcomes.push(await afterImportCommitted(two.db));
    }
    const total = parseSetup(text).decisions.length;
    // a decision about one account waits only for that account's files, so some apply an import earlier
    expect(outcomes.reduce((s, r) => s + r.applied, 0)).toBe(total);
    expect(outcomes.flatMap((r) => r.outcomes).filter((o) => o.status === "failed")).toEqual([]);
    expect(await setupStatus(two.db)).toMatchObject({ total, applied: total, waiting: 0, waitingFor: [], failed: [] });

    // the decisions did something, and the same thing on both sides
    for (const { db } of [one, two]) {
      const accounts = await repo.listAccounts(db);
      expect(accounts.map((a) => `${a.institution} · ${a.name} · ${a.status}`)).toEqual(["Axis Bank · Savings · active", "HDFC Bank · Savings · closed", "ICICI Bank · Savings · active", "Zerodha · Demat · active"]);
      const rows = await repo.allTransactions(db);
      expect(rows.filter((t) => t.importBatchId === null).map((t) => `${t.tradeDate} ${t.type} ${t.amount.toFixed()} ${t.narration?.slice(0, 22)}`)).toEqual(
        expect.arrayContaining(["2024-04-25 DEPOSIT 5000.5 Cash deposit at branch", "2024-05-20 BUY 3000.5 Off-market purchase", "2024-07-01 OPENING_BALANCE -16643.91 Account closed on 2024"]),
      );
      expect(rows.some((t) => t.type === "SELL" && t.tradeDate === "2024-03-11")).toBe(false);
      expect((await repo.listImportBatches(db)).map((b) => b.filename).sort()).toEqual(["coin_like.csv", "hdfc_savings.csv", "tradebook_like.csv"]);
    }
    const [a, b] = await Promise.all([buildSnapshot(one.db, AS_OF), buildSnapshot(two.db, AS_OF)]);
    expect(diffSnapshots(a, b)).toEqual([]);
    // replayed, not recorded again
    expect((await buildSetup(two.db)).decisions).toEqual(parseSetup(text).decisions);

    // and the check has teeth: the same imports without the decisions differ
    const three = await testDb();
    for (const acc of [HDFC, ZERODHA, AXIS]) await repo.createAccount(three.db, acc);
    for (let n = 0; n < IMPORTS.length; n++) await importNth(three.db, n);
    expect(diffSnapshots(a, await buildSnapshot(three.db, AS_OF)).length).toBeGreaterThan(0);
    one.close();
    two.close();
    three.close();
  });

  it("with the app linking and adding after each import, a journal that still holds the clicked Confirm all, Create all and Add all replays to the same results", async () => {
    // the original run: the app ran its steps after each import, and the user still clicked the three buttons (the journal
    // holds them); on the replay the app runs its steps after each import again, before the saved decisions that import lets
    // through, and the clicked ones find nothing left to do
    const one = await testDb();
    await original(one.db, true);
    const text = await serialiseSetup(one.db);
    expect(parseSetup(text).decisions.map((d) => d.kind)).toEqual(expect.arrayContaining(["transfers.autoConfirm", "transfers.mirrorAll", "deposits.addAll"]));
    const two = await testDb();
    await loadSetup(two.db, parseSetup(text));
    for (let n = 0; n < IMPORTS.length; n++) {
      await importNth(two.db, n, true);
      await afterImportCommitted(two.db);
    }
    expect(await setupStatus(two.db)).toMatchObject({ waiting: 0, failed: [] });
    const [a, b] = await Promise.all([buildSnapshot(one.db, AS_OF), buildSnapshot(two.db, AS_OF)]);
    expect(diffSnapshots(a, b)).toEqual([]);

    // a journal saved before the app did this replays without failures or doubles, to the same rows: the HDFC refund from
    // Zerodha is dated before HDFC closed, so the user's Create all, made after the closing, places it as the import does now
    const old = await testDb();
    await original(old.db);
    const three = await testDb();
    await loadSetup(three.db, parseSetup(await serialiseSetup(old.db)));
    for (let n = 0; n < IMPORTS.length; n++) {
      await importNth(three.db, n, true);
      await afterImportCommitted(three.db);
    }
    expect(await setupStatus(three.db)).toMatchObject({ waiting: 0, failed: [] });
    const rows = async (db: Db) => {
      const name = new Map((await repo.listAccounts(db)).map((x) => [x.id, x.institution]));
      return (await repo.allTransactions(db)).map((t) => `${name.get(t.accountId)} ${t.tradeDate} ${t.type} ${t.amount.toFixed()} ${t.narration}`).sort();
    };
    const before = await rows(old.db);
    const after = await rows(three.db);
    const extra = [...after];
    const missing: string[] = [];
    for (const r of before) {
      const i = extra.indexOf(r);
      if (i < 0) missing.push(r);
      else extra.splice(i, 1);
    }
    expect(missing).toEqual([]);
    expect(extra).toEqual([]);
    expect(after).toContain("Zerodha 2024-04-05 WITHDRAWAL 10000 Other side of: NEFT CR-ZERODHA BROKING LTD-REFUND");
    for (const x of [one, two, old, three]) x.close();
  });
});
