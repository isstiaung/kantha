import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import type { Db } from "@/core/db/drizzle";
import type { Transaction } from "@/core/db/schema";
import { commitImport } from "@/core/importers/commit";
import type { CanonicalRow } from "@/core/importers/types";
import { D } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { accountBaseKey } from "@/core/snapshot/build";
import {
  accountRefOf,
  importRefFor,
  instrumentRefOf,
  ledgerRowRefOf,
  resolveAccount,
  resolveImport,
  resolveInstrument,
  resolveLedgerRow,
  type Resolved,
} from "./refs";
import { importFixture } from "./testing";

const ACCOUNTS: repo.AccountInput[] = [
  { name: "Savings", institution: "HDFC Bank", type: "bank", currency: "INR", country: "IN" },
  { name: "Equity", institution: "Zerodha", type: "broker", currency: "INR", country: "IN" },
  // same institution and name: told apart by currency, then by tail, then by creation order
  { name: "Savings", institution: "Axis Bank", type: "bank", currency: "INR", country: "IN" },
  { name: "Savings", institution: "Axis Bank", type: "bank", currency: "SGD", country: "IN" },
  { name: "Card", institution: "Wise", type: "credit_card", currency: "INR", country: "IN", identifiers: { last4: "1111" } },
  { name: "Card", institution: "Wise", type: "credit_card", currency: "INR", country: "IN", identifiers: { last4: "2222" } },
  { name: "Wallet", institution: "Cash", type: "bank", currency: "INR", country: "IN" },
  { name: "Wallet", institution: "Cash", type: "bank", currency: "INR", country: "IN" },
];

const INSTRUMENTS: repo.InstrumentInput[] = [
  { kind: "equity", name: "Gold coins", currency: "INR", assetClass: "gold", geography: "india" },
  { kind: "equity", name: "Unlisted Co", symbol: "UNLISTED", currency: "INR", assetClass: "equity", geography: "india" },
  // one security entered twice
  { kind: "mf", name: "Twice Fund", isin: "INF000T01011", currency: "INR", assetClass: "equity", geography: "india" },
  { kind: "mf", name: "Twice Fund", isin: "INF000T01011", currency: "INR", assetClass: "equity", geography: "india" },
];

function row(i: number, over: Partial<CanonicalRow> = {}): CanonicalRow {
  return { tradeDate: "2024-03-01", type: "DEPOSIT", amount: D(100), fees: D(0), taxes: D(0), currency: "INR", narration: "UPI CASHBACK", rowIndex: i, raw: { line: String(i) }, ...over };
}

/** The same inputs, in the same order; `noise` adds unrelated accounts and instruments first, so nothing lines up by id or position. */
async function build(noise: boolean): Promise<{ db: Db; close: () => void }> {
  const { db, close } = await testDb();
  if (noise) {
    await repo.createAccount(db, { name: "Other", institution: "Elsewhere", type: "bank", currency: "INR", country: "IN" });
    await repo.createInstrument(db, { kind: "equity", name: "Noise", symbol: "NOISE", currency: "INR", assetClass: "equity", geography: "india" });
  }
  const ids: string[] = [];
  for (const a of ACCOUNTS) ids.push((await repo.createAccount(db, a)).id);
  for (const i of INSTRUMENTS) await repo.createInstrument(db, i);
  await importFixture(db, ids[0]!, { file: "presets/hdfc_savings.csv", preset: "hdfc_savings" });
  await importFixture(db, ids[1]!, { file: "zerodha/tradebook_like.csv", parser: "zerodha_tradebook" });
  await importFixture(db, ids[1]!, { file: "zerodha/coin_like.csv", parser: "zerodha_coin" });
  // rows alike in date, type, amount and narration: two in one file (their raw tells them apart), and one in each wallet
  await commitImport(db, { source: "generic", accountId: ids[2]!, currency: "INR", filename: "dup.csv", sha256: "a".repeat(64), storedPath: null, params: {}, fresh: [0, 1, 2].map((i) => ({ row: row(i), hash: `dup-${i}-${noise}` })), checkpoint: null });
  // alike in date, type, amount and narration; in the second wallet their fees set their ledger order (written "10" before "5",
  // which content puts the other way round)
  for (const [id, fees, notes] of [[ids[6]!, "0", "first wallet"], [ids[7]!, "10", "second wallet"], [ids[7]!, "5", "second wallet, again"]] as const) {
    await repo.createTransaction(db, { accountId: id, instrumentId: null, type: "DEPOSIT", tradeDate: "2024-03-01", quantity: null, price: null, amount: D(100), fees: D(fees), taxes: D(0), currency: "INR", narration: "UPI CASHBACK", notes });
  }
  // the same file imported into two accounts
  for (const id of [ids[4]!, ids[5]!]) await commitImport(db, { source: "generic", accountId: id, currency: "INR", filename: "shared.csv", sha256: "b".repeat(64), storedPath: null, params: {}, fresh: [{ row: row(9, { narration: "CARD FEE", type: "FEE" }), hash: `fee-${id}` }], checkpoint: null });
  return { db, close };
}

const found = <T>(r: Resolved<T>): T => {
  if ("missing" in r) throw new Error(r.missing);
  return r.found;
};

async function accountKey(db: Db, id: string): Promise<string> {
  const a = (await repo.getAccount(db, id))!;
  // the two alike wallets are told apart here by the notes of their rows
  const notes = a.institution === "Cash" ? (await repo.listTransactions(db, { accountId: id })).rows.map((t) => t.notes ?? "").sort().join(";") : "";
  return [accountBaseKey(a), a.type, a.currency, a.identifiers.last4 ?? "", notes].join("|");
}

async function content(db: Db, t: Transaction): Promise<string> {
  const inst = t.instrumentId ? (await repo.getInstrument(db, t.instrumentId))! : null;
  return JSON.stringify([await accountKey(db, t.accountId), t.tradeDate, t.type, t.amount.toFixed(), t.quantity?.toFixed() ?? null, t.price?.toFixed() ?? null, t.fees.toFixed(), t.narration, t.notes, t.raw, inst?.isin ?? inst?.name ?? null]);
}

describe("stable references", () => {
  it("name the same accounts, instruments, rows and imports in two databases built from the same inputs with other ids", async () => {
    const a = await build(false);
    const b = await build(true);

    // accounts: every one, the alike ones included
    const accountsA = await repo.listAccounts(a.db);
    const seenB = new Set<string>();
    for (const acc of accountsA) {
      const target = found(await resolveAccount(b.db, await accountRefOf(a.db, acc.id)));
      expect(target.id).not.toBe(acc.id);
      expect(await accountKey(b.db, target.id)).toBe(await accountKey(a.db, acc.id));
      seenB.add(target.id);
    }
    expect(seenB.size).toBe(accountsA.length);
    // the two alike wallets are numbered by creation, and each finds its own counterpart
    const wallets = accountsA.filter((x) => x.institution === "Cash");
    expect((await Promise.all(wallets.map((w) => accountRefOf(a.db, w.id)))).map((r) => r.n).sort()).toEqual([0, 1]);

    // instruments: by ISIN, by symbol, by name, and one entered twice
    const instrumentsA = await repo.listInstruments(a.db);
    const instSeen = new Set<string>();
    for (const i of instrumentsA) {
      const target = found(await resolveInstrument(b.db, await instrumentRefOf(a.db, i.id)));
      expect([target.isin, target.kind, target.symbol, target.name]).toEqual([i.isin, i.kind, i.symbol, i.name]);
      instSeen.add(target.id);
    }
    expect(instSeen.size).toBe(instrumentsA.length);

    // ledger rows: every row maps to one row with the same content, and no two to the same
    const rowsA = await repo.allTransactions(a.db);
    const rowSeen = new Set<string>();
    for (const t of rowsA) {
      const ref = await ledgerRowRefOf(a.db, t.id);
      const target = found(await resolveLedgerRow(b.db, ref));
      expect(await content(b.db, target)).toBe(await content(a.db, t));
      rowSeen.add(target.id);
    }
    expect(rowSeen.size).toBe(rowsA.length);
    const dups = await Promise.all(rowsA.filter((t) => t.narration === "UPI CASHBACK" && t.importBatchId !== null).map((t) => ledgerRowRefOf(a.db, t.id)));
    expect(dups.map((r) => r.n).sort()).toEqual([0, 1, 2]);
    // the second wallet's rows by ledger order (fees "10" sorts before "5" in the content key), whatever order they were written in
    const second = rowsA.filter((t) => t.notes?.startsWith("second wallet"));
    const ns = await Promise.all(second.map(async (t) => [t.notes, (await ledgerRowRefOf(a.db, t.id)).n] as const));
    expect(Object.fromEntries(ns)).toEqual({ "second wallet": 0, "second wallet, again": 1 });

    // imports: the shared file is told apart by its account
    for (const batch of await repo.listImportBatches(a.db)) {
      const target = found(await resolveImport(b.db, await importRefFor(a.db, batch, false)));
      expect([target.sha256, target.filename, await accountKey(b.db, target.accountId!)]).toEqual([batch.sha256, batch.filename, await accountKey(a.db, batch.accountId!)]);
    }
    a.close();
    b.close();
  });

  it("say clearly what is missing", async () => {
    const { db, close } = await testDb();
    const acc = await repo.createAccount(db, { name: "Savings", institution: "HDFC Bank", type: "bank", currency: "INR", country: "IN" });
    const ref = await accountRefOf(db, acc.id);
    expect(await resolveAccount(db, { ...ref, name: "Current" })).toEqual({ missing: "There is no account HDFC Bank · Current." });
    expect(await resolveInstrument(db, { isin: "INE000A01011", kind: "equity", symbol: null, name: "Gone Ltd" })).toEqual({ missing: "There is no instrument Gone Ltd (INE000A01011)." });
    expect(await resolveLedgerRow(db, { account: ref, tradeDate: "2024-01-01", type: "DEPOSIT", amount: "5", narration: null, instrument: null, n: 0 })).toEqual({ missing: "There is no transaction HDFC Bank · Savings 1 Jan 2024 Deposit ₹5." });
    await repo.createTransaction(db, { accountId: acc.id, instrumentId: null, type: "DEPOSIT", tradeDate: "2024-01-01", quantity: null, price: null, amount: D(5), fees: D(0), taxes: D(0), currency: "INR", narration: null });
    expect(await resolveLedgerRow(db, { account: ref, tradeDate: "2024-01-01", type: "DEPOSIT", amount: "5.00", narration: null, instrument: null, n: 1 })).toEqual({ missing: "There is only 1 transaction HDFC Bank · Savings 1 Jan 2024 Deposit ₹5, and this decision is about number 2 of them." });
    expect(await resolveImport(db, { sha256: "c".repeat(64), source: "generic", account: ref, filename: "jan.csv" })).toEqual({ missing: "There is no import of jan.csv (HDFC Bank · Savings)." });
    close();
  });
});
