// Outward remittances: a bank debit printing a foreign amount and its rate is money sent abroad. Nothing is booked until
// the owner says where it went: an account kept in that currency (the deposit is created there and linked) or none (it stays a
// plain debit for good). Its charge is a fee. Synthetic data only.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Db } from "@/core/db/drizzle";
import type { Account, Transaction } from "@/core/db/schema";
import { testDb } from "@/core/db/testing";
import { perform } from "@/core/decisions";
import { ledgerRowRefOf } from "@/core/decisions/refs";
import * as repo from "@/core/repo";
import { buildPositions } from "@/core/engine/positions";
import { D, ZERO } from "@/core/model/decimal";
import { openItems } from "@/core/settle/items";
import { planFolder, runFolderPlan, RunPasswords, type FolderEntry } from "@/core/importers/folder";
import type { StatementFileInput } from "@/core/importers/statementImport";
import { setupStatus } from "@/core/decisions/journal";
import { rebuildFromStatements, type RebuildIo, type RunStep } from "@/core/rebuild/fromStatements";
import { suggestMirrors, unplacedTransfers } from "./index";
import { settleRemittances } from "./remittances";
import { remittanceOf } from "./remittanceText";

const narr = (narration: string, amount: string, currency = "INR") => remittanceOf({ narration, amount: D(amount), currency });

describe("what a bank debit prints of a remittance", () => {
  it("the foreign amount and the rate, when they make up the rupees debited", () => {
    expect(narr("RFX 000001ABC00001 USD200.0@80", "16000")).toMatchObject({ currency: "USD" });
    expect(narr("RFX 000001ABC00001 USD200.0@80", "16000")!.amount.toFixed()).toBe("200");
    expect(narr("RFX 000001ABC00001 USD1,250.50 @ 82.5", "103166.25")!.rate.toFixed()).toBe("82.5");
    expect(narr("RFX 000001ABC00001 COMMISSION", "500")).toBeNull();
    expect(narr("CARD MARKUP USD10.00@83 FEE", "5")).toBeNull();
    expect(narr("INR500@1", "500")).toBeNull();
    expect(narr("REF USD200.0@80", "16000", "USD")).toBeNull();
  });
});

async function setup(usdAccounts: number) {
  const { db } = await testDb();
  const bank = await repo.createAccount(db, { institution: "HDFC", name: "Savings", type: "bank", currency: "INR", country: "IN" });
  const usd: Account[] = [];
  for (let i = 0; i < usdAccounts; i++) usd.push(await repo.createAccount(db, { institution: i === 0 ? "INDmoney" : "Other Broker", name: "US Stocks", type: "broker", currency: "USD", country: "US" }));
  return { db, bank, usd };
}

let n = 0;
async function bankRow(db: Db, bank: Account, date: string, narration: string, amount: string): Promise<Transaction> {
  return repo.createTransaction(db, { accountId: bank.id, instrumentId: null, type: "WITHDRAWAL", tradeDate: date, quantity: null, price: null, amount: D(amount), fees: ZERO, taxes: ZERO, currency: "INR", narration, raw: {}, sourceRowHash: `bank-${++n}` });
}
const usdRows = async (db: Db) => (await repo.allTransactions(db)).filter((t) => t.currency === "USD");
const usdCash = async (db: Db, a: Account) => buildPositions((await repo.allTransactions(db)).filter((t) => t.accountId === a.id)).find((p) => p.instrumentId === null)?.quantity.toFixed() ?? "0";
const asked = async (db: Db) => (await unplacedTransfers(db)).filter((u) => u.remittance).map((u) => [u.leg.tradeDate, u.candidates.map((c) => c.institution)]);
const remitItems = async (db: Db) => (await openItems(db, "2024-12-31")).filter((i) => i.id.startsWith("gap:remittance:")).map((i) => i.title);

describe("a remittance waits for the owner's word", () => {
  it("unasked: no deposit, no cash, never created by Create all; asked on Transfers and To settle; its charge a fee", async () => {
    const { db, bank, usd } = await setup(1);
    await bankRow(db, bank, "2024-04-18", "RFX 000001ABC00001 USD600.0@82", "49200");
    const c = await bankRow(db, bank, "2024-04-18", "RFX 000001ABC00001 COMMISSION", "500");
    const other = await bankRow(db, bank, "2024-04-18", "RFX 000009ZZZ00009 COMMISSION", "500");
    expect((await settleRemittances(db)).lines).toEqual(["Recorded 1 remittance charge as a fee."]);
    expect((await repo.getTransaction(db, c.id))!.type).toBe("FEE");
    expect((await repo.getTransaction(db, other.id))!.type).toBe("WITHDRAWAL");
    expect(await usdRows(db)).toEqual([]);
    expect(await usdCash(db, usd[0]!)).toBe("0");
    expect(await suggestMirrors(db)).toEqual([]);
    await perform(db, "transfers.mirrorAll", {});
    expect(await usdRows(db)).toEqual([]);
    expect(await asked(db)).toEqual([["2024-04-18", ["INDmoney"]]]);
    expect(await remitItems(db)).toEqual(["1 remittance abroad ($600): did it go to INDmoney · US Stocks?"]);
    expect((await settleRemittances(db)).lines).toEqual([]);
  });

  it("chosen: the deposit in that account in its currency at the printed rate, linked; the question closes", async () => {
    const { db, bank, usd } = await setup(1);
    const r = await bankRow(db, bank, "2024-04-18", "RFX 000001ABC00001 USD600.0@82", "49200");
    await perform(db, "transfer.mirror", { legId: r.id, toAccountId: usd[0]!.id });
    const [d] = await usdRows(db);
    expect(d).toMatchObject({ accountId: usd[0]!.id, type: "DEPOSIT", tradeDate: "2024-04-18", narration: "USD 600 remitted at 82", flowClass: "internal" });
    expect(d!.amount.toFixed()).toBe("600");
    expect(d!.fxRateToInr!.toFixed()).toBe("82");
    expect(await usdCash(db, usd[0]!)).toBe("600");
    expect(await asked(db)).toEqual([]);
    expect(await remitItems(db)).toEqual([]);
  });

  it("None of these: a plain debit for good, never asked again", async () => {
    const { db, bank, usd } = await setup(2);
    const r = await bankRow(db, bank, "2024-04-18", "RFX 000001ABC00001 USD600.0@82", "49200");
    expect(await asked(db)).toEqual([["2024-04-18", ["INDmoney", "Other Broker"]]]);
    await perform(db, "transfer.decline", { legId: r.id, accountIds: usd.map((a) => a.id) });
    expect(await usdRows(db)).toEqual([]);
    expect(await asked(db)).toEqual([]);
    expect(await remitItems(db)).toEqual([]);
    expect((await repo.getTransaction(db, r.id))).toMatchObject({ type: "WITHDRAWAL", flowClass: null });
  });

  it("no account kept in the currency: To settle says so; once one is added it is asked", async () => {
    const { db, bank } = await setup(0);
    await bankRow(db, bank, "2024-04-18", "RFX 000001ABC00001 USD600.0@82", "49200");
    expect(await remitItems(db)).toEqual(["1 remittance abroad ($600), and none of your accounts is kept in USD"]);
    await repo.createAccount(db, { institution: "INDmoney", name: "US Stocks", type: "broker", currency: "USD", country: "US" });
    expect(await asked(db)).toEqual([["2024-04-18", ["INDmoney"]]]);
  });

  it("an older journal's confirm or reject of the deposit the app once made by itself replays to the same outcome", async () => {
    const { db, bank, usd } = await setup(1);
    const r1 = await bankRow(db, bank, "2024-04-18", "RFX 000001ABC00001 USD600.0@82", "49200");
    const r2 = await bankRow(db, bank, "2024-07-22", "RFX 000002ABC00002 USD100@83", "8300");
    // the pairs as an earlier version recorded them: the deposit it made, then gone
    const old = async (bankRowT: Transaction, amount: string, rate: string) => {
      const dep = await repo.createTransaction(db, { accountId: usd[0]!.id, instrumentId: null, type: "DEPOSIT", tradeDate: bankRowT.tradeDate, quantity: null, price: null, amount: D(amount), fees: ZERO, taxes: ZERO, currency: "USD", narration: `USD ${amount} remitted at ${rate}`, raw: { remittanceOf: bankRowT.id }, sourceRowHash: `remittance:${bankRowT.sourceRowHash}` });
      const pair = { from: await ledgerRowRefOf(db, bankRowT.id), to: await ledgerRowRefOf(db, dep.id) };
      await repo.deleteTransaction(db, dep.id);
      return pair;
    };
    const p1 = await old(r1, "600", "82");
    const p2 = await old(r2, "100", "83");
    const { transferConfirm, transferReject } = await import("@/core/decisions/actions/transfers");
    const ctx = { recordedAt: "2024-12-31T00:00:00.000Z", today: "2024-12-31", replay: true };
    await transferConfirm.apply(db, { ...p1, note: null }, ctx);
    await transferReject.apply(db, p2, ctx);
    const rows = await usdRows(db);
    expect(rows.map((t) => [t.tradeDate, t.amount.toFixed(), t.flowClass])).toEqual([["2024-04-18", "600", "internal"]]);
    expect(await asked(db)).toEqual([]);
  });

  it("a deposit an earlier version made unasked: linked by the owner it stays theirs, rejected it is declined, else it goes", async () => {
    const { db, bank, usd } = await setup(1);
    const make = async (r: Transaction, amount: string) =>
      repo.createTransaction(db, { accountId: usd[0]!.id, instrumentId: null, type: "DEPOSIT", tradeDate: r.tradeDate, quantity: null, price: null, amount: D(amount), fees: ZERO, taxes: ZERO, currency: "USD", narration: `USD ${amount} remitted`, raw: { remittanceOf: r.id }, sourceRowHash: `remittance:${r.sourceRowHash}` });
    const r1 = await bankRow(db, bank, "2024-04-18", "RFX 000001ABC00001 USD600.0@82", "49200");
    const r2 = await bankRow(db, bank, "2024-07-22", "RFX 000002ABC00002 USD100@83", "8300");
    const r3 = await bankRow(db, bank, "2024-09-05", "RFX 000003ABC00003 USD200@83", "16600");
    const d1 = await make(r1, "600");
    const d2 = await make(r2, "100");
    await make(r3, "200");
    const { confirmTransfer, rejectSuggestion } = await import("./index");
    await confirmTransfer(db, { fromTxnId: r1.id, toTxnId: d1.id, madeBy: "you", reviewed: true });
    await rejectSuggestion(db, r2.id, d2.id);
    await settleRemittances(db);
    expect((await usdRows(db)).map((t) => [t.tradeDate, (t.raw as Record<string, unknown>).mirrorOf === r1.id])).toEqual([["2024-04-18", true]]);
    expect(await asked(db)).toEqual([["2024-09-05", ["INDmoney"]]]);
  });
});

describe("remittances in the folder import, either order", () => {
  const FIX = join(process.cwd(), "fixtures");
  const bankFile = { path: join(FIX, "transfers", "hdfc_remittance_like.csv"), relPath: "banks/hdfc/hdfc_remittance_like.csv" };
  const usFile = { path: join(FIX, "indmoney", "us_trades_like.xlsx"), relPath: "us/indmoney/us_trades_like.xlsx" };
  const read = async (p: string) => new Uint8Array(readFileSync(p));
  const io = { read, passwords: new RunPasswords(async () => null) };

  async function importInTurn(order: (typeof bankFile)[]) {
    const { db } = await testDb();
    for (const f of order) {
      const plan = await planFolder(db, [f], io);
      expect((await runFolderPlan(db, plan.lines, { read })).failed).toEqual([]);
    }
    const us = (await repo.listAccounts(db)).find((a) => a.currency === "USD")!;
    const fees = (await repo.allTransactions(db)).filter((t) => (t.raw as Record<string, unknown> | null)?.remittanceCharge !== undefined).map((t) => [t.tradeDate, t.type, t.amount.toFixed()]);
    return { db, us, fees };
  }

  it("bank first or INDmoney first: nothing booked unasked, the same questions and fee; the owner's word decides the cash", async () => {
    for (const order of [[bankFile, usFile], [usFile, bankFile]]) {
      const { db, us, fees } = await importInTurn(order);
      expect(fees).toEqual([["2024-01-10", "FEE", "500"]]);
      expect((await usdRows(db)).filter((t) => t.type === "DEPOSIT")).toEqual([]);
      // the trades alone: 664.604 + 0.45 bought, 227.5 sold
      expect(await usdCash(db, us)).toBe("-437.554");
      expect(await asked(db)).toEqual([
        ["2024-01-10", ["INDmoney"]],
        ["2024-05-15", ["INDmoney"]],
      ]);
      // the first went to INDmoney, the second to someone else
      const [first, second] = (await unplacedTransfers(db)).filter((u) => u.remittance);
      await perform(db, "transfer.mirror", { legId: first!.leg.id, toAccountId: us.id });
      await perform(db, "transfer.decline", { legId: second!.leg.id, accountIds: [us.id] });
      expect(await usdCash(db, us)).toBe("62.446");
      expect(await asked(db)).toEqual([]);
    }
  }, 120_000);
});

describe("remittances after Start over", () => {
  const FIX = join(process.cwd(), "fixtures");
  const files = new Map<string, Uint8Array>([
    ["/statements/banks/hdfc/hdfc_remittance_like.csv", new Uint8Array(readFileSync(join(FIX, "transfers", "hdfc_remittance_like.csv")))],
    ["/statements/us/us_trades_like.xlsx", new Uint8Array(readFileSync(join(FIX, "indmoney", "us_trades_like.xlsx")))],
  ]);
  const kept = new Map<string, Uint8Array>();
  const entries = (): FolderEntry[] => [...files.keys()].map((p) => ({ path: p, relPath: p.replace(/^\/statements\//, "") }));
  const read = async (p: string) => files.get(p)!;
  const archive = async (f: StatementFileInput) => {
    const path = `/app/imports/${f.sha256.slice(0, 12)}-${f.filename}`;
    kept.set(path, f.bytes);
    return path;
  };
  const runStep: RunStep = async (_id, fn) => (await fn(() => undefined)).value;
  const io = (db: Db): RebuildIo => ({
    folderEntries: async () => entries(),
    read,
    readKept: async (p) => kept.get(p)!,
    passwords: new RunPasswords(async () => null),
    saveSetup: async () => "/statements/setup.json",
    backup: async () => "/statements/backup.zip",
    results: { path: "/statements/results.json", asOf: "2026-06-30" },
    wipe: async () => {
      await repo.resetAllData(db);
      kept.clear();
    },
    archive,
  });
  const ledger = async (db: Db) => {
    const accounts = new Map((await repo.listAccounts(db)).map((a) => [a.id, `${a.institution} · ${a.name}`]));
    return (await repo.allTransactions(db)).map((t) => `${accounts.get(t.accountId)} ${t.tradeDate} ${t.type} ${t.amount.toFixed()} ${t.currency} ${t.flowClass ?? ""} ${t.narration ?? ""}`).sort();
  };

  it("the owner's choices replay: the chosen deposit linked, the declined one a plain debit; an older journal's confirm and reject too", async () => {
    const { db } = await testDb();
    const plan = await planFolder(db, entries(), { read, passwords: new RunPasswords(async () => null) });
    expect((await runFolderPlan(db, plan.lines, { read, archive })).failed).toEqual([]);
    const us = (await repo.listAccounts(db)).find((a) => a.currency === "USD")!;
    const [first, second] = (await unplacedTransfers(db)).filter((u) => u.remittance);
    await perform(db, "transfer.mirror", { legId: first!.leg.id, toAccountId: us.id });
    await perform(db, "transfer.decline", { legId: second!.leg.id, accountIds: [us.id] });
    const before = await ledger(db);
    expect(await usdCash(db, us)).toBe("62.446");
    await rebuildFromStatements(db, io(db), runStep);
    expect((await setupStatus(db)).failed).toEqual([]);
    expect(await ledger(db)).toEqual(before);
    expect(await asked(db)).toEqual([]);

    // a journal of an earlier version: confirm and reject recorded against the deposits it made by itself
    const { db: old } = await testDb();
    kept.clear();
    const plan2 = await planFolder(old, entries(), { read, passwords: new RunPasswords(async () => null) });
    expect((await runFolderPlan(old, plan2.lines, { read, archive })).failed).toEqual([]);
    const us2 = (await repo.listAccounts(old)).find((a) => a.currency === "USD")!;
    const legs = (await unplacedTransfers(old)).filter((u) => u.remittance).map((u) => u.leg);
    const made = [];
    for (const [leg, amount, rate] of [[legs[0]!, "500", "83.12"], [legs[1]!, "250.5", "83.5"]] as const) {
      made.push(await repo.createTransaction(old, { accountId: us2.id, instrumentId: null, type: "DEPOSIT", tradeDate: leg.tradeDate, quantity: null, price: null, amount: D(amount), fees: ZERO, taxes: ZERO, currency: "USD", narration: `USD ${amount} remitted at ${rate}`, raw: { remittanceOf: leg.id }, sourceRowHash: `remittance:${leg.sourceRowHash}` }));
    }
    await perform(old, "transfer.confirm", { fromTxnId: legs[0]!.id, toTxnId: made[0]!.id });
    await perform(old, "transfer.reject", { fromTxnId: legs[1]!.id, toTxnId: made[1]!.id });
    await rebuildFromStatements(old, io(old), runStep);
    expect((await setupStatus(old)).failed).toEqual([]);
    expect(await ledger(old)).toEqual(before);
    expect(await asked(old)).toEqual([]);
  }, 180_000);
});
