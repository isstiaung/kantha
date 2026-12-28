// A payment to a broker whose bank narration no longer names the fund rails (the bank masks the UPI handle, or prints only the
// payee's name) is known as a fund payment by what it bought. Synthetic data only.
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { buildPositions } from "@/core/engine/positions";
import { commitImport } from "@/core/importers/commit";
import { hashRows } from "@/core/importers/hash";
import type { CanonicalRow } from "@/core/importers/types";
import { D, ZERO } from "@/core/model/decimal";
import { fundRailFloat } from "@/core/reconcile/balance";
import * as repo from "@/core/repo";
import { dropMirrorsDisprovedByStatements, mirrorAll, suggestMirrors } from "./index";
import { narrationNamesAccount } from "./match";
import { FUND_RAIL_RE } from "@/core/reconcile/balance";

const MASKED = "UPI-SAMPLE BROKING LIMI-********************.BRK@VALIDHDFC-HDFC0MERUPI-630012345678-AB12CD34EF56GH78IJ";
const TOP_UP = "UPI-SAMPLE BROKING LIMI-**************.BRK@VALIDICICI-ICIC0DC0001-630087654321-YQ0000 Z";

async function setup() {
  const { db, close } = await testDb();
  const bank = await repo.createAccount(db, { name: "Savings", institution: "HDFC Bank", type: "bank", currency: "INR", country: "IN" });
  const broker = await repo.createAccount(db, { name: "Demat", institution: "Sample Broking", type: "broker", currency: "INR", country: "IN" });
  const funds = await Promise.all(["A", "B", "C"].map((x) => repo.createInstrument(db, { kind: "mf", name: `Sample Fund ${x} Direct Growth`, symbol: `SAMPLE${x}`, currency: "INR", assetClass: "equity", geography: "india" })));
  const pay = (date: string, amount: string, narration: string) => repo.createTransaction(db, { accountId: bank.id, instrumentId: null, type: "WITHDRAWAL", tradeDate: date, quantity: null, price: null, amount: D(amount), fees: ZERO, taxes: ZERO, currency: "INR", narration });
  const buy = (date: string, fund: number, amount: string) => repo.createTransaction(db, { accountId: broker.id, instrumentId: funds[fund]!.id, type: "BUY", tradeDate: date, quantity: D(10), price: D(amount).div(10), amount: D(amount), fees: ZERO, taxes: ZERO, currency: "INR" });
  // 48,000 less 0.005% stamp duty, over three funds
  const week = async (date: string) => {
    await buy(date, 0, "23998.80");
    await buy(date, 1, "11999.40");
    await buy(date, 2, "11999.40");
  };
  const ledger = async (rows: CanonicalRow[], sha = "fy27") => {
    const hashes = await hashRows("zerodha_ledger", broker.id, rows);
    return commitImport(db, { source: "zerodha_ledger", accountId: broker.id, currency: "INR", filename: "ledger.xlsx", sha256: sha, storedPath: null, params: { period: { from: "2026-04-01", to: "2026-12-20" } }, fresh: rows.map((row, i) => ({ row, hash: hashes[i]! })), checkpoint: null });
  };
  const cash = async () => buildPositions(await repo.allTransactions(db)).find((p) => p.accountId === broker.id && p.instrumentId === null)?.quantity.toFixed(2) ?? "0.00";
  return { db, close, bank, broker, funds, pay, buy, week, ledger, cash };
}
const fee: CanonicalRow = { tradeDate: "2026-10-28", type: "FEE", amount: D("88.50"), fees: ZERO, taxes: ZERO, currency: "INR", narration: "AMC for Demat Account", rowIndex: 0, raw: {} };
const added = (date: string, amount: string, i: number): CanonicalRow => ({ tradeDate: date, type: "DEPOSIT", amount: D(amount), fees: ZERO, taxes: ZERO, currency: "INR", narration: "Funds added using UPI", rowIndex: i, raw: {} });

describe("a payment to a broker that only what it bought shows was for fund units", () => {
  it("bank statement first, then the ledger that covers the day: the created deposit stays and pays for the funds", async () => {
    const { db, close, pay, week, ledger, cash, broker } = await setup();
    await pay("2026-10-13", "48000", MASKED);
    expect(await mirrorAll(db)).toBe(1);
    await week("2026-10-14");
    await ledger([fee]);
    // before the rule the ledger disproved the deposit and the funds were bought with money the broker never got: -48,086.10
    expect(await cash()).toBe("-86.10");
    const mirror = (await repo.allTransactions(db)).find((t) => t.accountId === broker.id && t.type === "DEPOSIT")!;
    expect((mirror.raw as Record<string, unknown>).paysForFunds).toBe(true);
    close();
  });

  it("ledger first, then the bank statement: the other side is created although the ledger covers the day", async () => {
    const { db, close, pay, week, ledger, cash } = await setup();
    await week("2026-10-14");
    await ledger([fee]);
    await pay("2026-10-13", "48000", MASKED);
    const [s] = await suggestMirrors(db);
    expect(s?.paysForFunds).toBe(true);
    expect(await mirrorAll(db)).toBe(1);
    expect(await dropMirrorsDisprovedByStatements(db)).toBe(0);
    expect(await cash()).toBe("-86.10");
    close();
  });

  it("the tradebook last: nothing is created until the purchases are there", async () => {
    const { db, close, pay, week, ledger, cash } = await setup();
    await ledger([fee]);
    await pay("2026-10-13", "48000", MASKED);
    // the ledger covers the day and shows nothing: an unmatched payment to look at, as before
    expect(await mirrorAll(db)).toBe(0);
    await week("2026-10-14");
    expect(await mirrorAll(db)).toBe(1);
    expect(await cash()).toBe("-86.10");
    close();
  });

  it("money added to trade with is the ledger's own row and is never taken for a fund payment, even at the same amount", async () => {
    const { db, close, pay, week, ledger, broker } = await setup();
    await pay("2026-10-13", "48000", TOP_UP);
    await pay("2026-10-14", "48000", MASKED);
    expect(await mirrorAll(db)).toBe(2);
    await week("2026-10-14");
    // the ledger shows one 48,000 added on the 13th: it replaces that day's created row; the other payment bought the funds
    await ledger([added("2026-10-13", "48000", 0)]);
    const rows = (await repo.allTransactions(db)).filter((t) => t.accountId === broker.id && t.type === "DEPOSIT");
    expect(rows.map((t) => [t.tradeDate, t.importBatchId !== null, (t.raw as Record<string, unknown> | null)?.paysForFunds === true]).sort()).toEqual([
      ["2026-10-13", true, false],
      ["2026-10-14", false, true],
    ]);
    close();
  });

  it("a payment the purchases do not account for stays disproved: wrong amount, or bought too long after", async () => {
    const { db, close, pay, week, ledger, broker } = await setup();
    await pay("2026-10-05", "40000", MASKED);
    await pay("2026-10-06", "48000", MASKED);
    await mirrorAll(db);
    await week("2026-10-14");
    await ledger([fee]);
    expect((await repo.allTransactions(db)).filter((t) => t.accountId === broker.id && t.type === "DEPOSIT")).toEqual([]);
    expect(await suggestMirrors(db)).toEqual([]);
    close();
  });

  it("each day's purchases answer for one payment, and a payment naming the rails takes its own day first", async () => {
    const { db, close, pay, week, ledger, cash, broker } = await setup();
    await week("2026-10-14");
    await week("2026-10-19");
    await ledger([fee]);
    await pay("2026-10-13", "48000", MASKED);
    await pay("2026-10-15", "48000", MASKED); // nothing left for this one within reach but the 19th, which the named payment has
    await pay("2026-10-19", "48000", "UPI-NSE SAMPLE COINS-ZERODHA.NSEINVEST.BRK@VALIDHDFC-HDFC0MERUPI-630011112222-ZZ");
    expect(await mirrorAll(db)).toBe(2);
    expect((await repo.allTransactions(db)).filter((t) => t.accountId === broker.id && t.type === "DEPOSIT").map((t) => t.tradeDate).sort()).toEqual(["2026-10-13", "2026-10-19"]);
    expect(await cash()).toBe("-83.70");
    close();
  });

  it("one payment for one fund of a day that had several is recognised by that purchase alone", async () => {
    const { db, close, pay, buy, ledger } = await setup();
    await buy("2026-10-14", 0, "6999.65");
    await buy("2026-10-14", 1, "3999.80");
    await ledger([fee]);
    await pay("2026-10-13", "7000", MASKED);
    await pay("2026-10-13", "4000", MASKED);
    expect(await mirrorAll(db)).toBe(2);
    close();
  });

  it("the money is in the rails, not the trading ledger, between the payment and the allotment", async () => {
    const { db, close, pay, week, ledger, broker, funds } = await setup();
    await ledger([fee]);
    await week("2026-10-14");
    await pay("2026-10-13", "48000", MASKED);
    await mirrorAll(db);
    const all = await repo.allTransactions(db);
    const own = all.filter((t) => t.accountId === broker.id);
    const isFund = (id: string) => funds.some((f) => f.id === id);
    const narr = (id: string) => all.find((t) => t.id === id)?.narration;
    expect(fundRailFloat(own, "2026-10-13", narr, isFund).toFixed(2)).toBe("48000.00");
    expect(fundRailFloat(own, "2026-10-14", narr, isFund).toFixed(2)).toBe("2.40");
    close();
  });
});

describe("a fund order paid by netbanking through a gateway to BSE's own page", () => {
  const zerodha = { institution: "Zerodha", identifiers: {}, type: "broker" as const };
  it("names the broker that pays for funds through BSE, and is rail money", () => {
    expect(narrationNamesAccount("AB12CD34EF56GH/RAZPBSEINDIACOM", zerodha)).toBe(true);
    expect(FUND_RAIL_RE.test("AB12CD34EF56GH/RAZPBSEINDIACOM")).toBe(true);
  });
  it("another merchant behind the same gateway names nobody", () => {
    expect(narrationNamesAccount("AB12CD34EF56GH/RAZPSWIGGY", zerodha)).toBe(false);
    expect(narrationNamesAccount("AB12CD34EF56GH/RAZPRAZORPAYSOFTWARE", zerodha)).toBe(false);
    expect(narrationNamesAccount("AB12CD34EF56GH/RAZPZERODHA", zerodha)).toBe(true);
  });
  it("its other side is created in the broker although the ledger covers the day", async () => {
    const { db, close, bank, ledger, buy } = await setup();
    await repo.updateAccount(db, (await repo.listAccounts(db)).find((a) => a.type === "broker")!.id, { institution: "Zerodha" });
    await ledger([fee]);
    await buy("2026-05-19", 0, "8499.57");
    await repo.createTransaction(db, { accountId: bank.id, instrumentId: null, type: "WITHDRAWAL", tradeDate: "2026-05-18", quantity: null, price: null, amount: D(8500), fees: ZERO, taxes: ZERO, currency: "INR", narration: "AB12CD34EF56GH/RAZPBSEINDIACOM" });
    expect(await mirrorAll(db)).toBe(1);
    close();
  });
});
