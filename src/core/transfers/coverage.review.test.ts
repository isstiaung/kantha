// Statement coverage. Synthetic data only.
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { buildPositionBook, cashKey } from "@/core/engine/positions";
import { D, ZERO } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { commitImport } from "@/core/importers/commit";
import type { CanonicalRow } from "@/core/importers/types";
import { runMaintenance, MAINTENANCE_TASKS } from "@/core/maintenance";
import { settleRedemptionsPaidToBank } from "@/core/holdings/settlement";
import { mirrorAll, suggestMirrors } from "./index";

type Db = Awaited<ReturnType<typeof testDb>>["db"];
const row = (type: CanonicalRow["type"], date: string, amount: string, narration: string, i: number, extra: Partial<CanonicalRow> = {}): CanonicalRow => ({ tradeDate: date, type, amount: D(amount), fees: ZERO, taxes: ZERO, currency: "INR", narration, rowIndex: i, raw: {}, ...extra });
const cash = async (db: Db, accountId: string, currency = "INR") => buildPositionBook(await repo.allTransactions(db)).get(cashKey(accountId, currency))?.quantity.toFixed(2) ?? "0.00";
const mirrors = async (db: Db) => (await repo.allTransactions(db)).filter((t) => (t.raw as Record<string, unknown> | null)?.mirrorOf);

/** A statement of `accountId`: deposits on the given days, a closing balance, and (when given) the opening it implies. */
async function statement(db: Db, accountId: string, sha: string, rows: [string, string][], closing: [string, string], openingBalance?: string) {
  const first = rows[0]![0];
  const dayBefore = new Date(Date.parse(`${first}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
  const opening = openingBalance === undefined ? null : { date: dayBefore, balance: D(openingBalance), firstRowDate: first };
  return commitImport(db, { source: "generic", accountId, currency: "INR", filename: `${sha}.csv`, sha256: sha, storedPath: null, params: {}, checkpoint: { date: closing[0], balance: D(closing[1]) }, opening, fresh: rows.map(([d, a], i) => ({ row: row("DEPOSIT", d, a, "INTEREST", i), hash: `${sha}-${i}` })) });
}

async function axisAndUnion(leg: CanonicalRow) {
  const { db, close } = await testDb();
  const axis = await repo.createAccount(db, { name: "Savings", institution: "Axis Bank", type: "bank", currency: "INR", country: "IN" });
  const union = await repo.createAccount(db, { name: "Savings", institution: "Union Bank of India", type: "bank", currency: "INR", country: "IN" });
  await commitImport(db, { source: "generic", accountId: axis.id, currency: "INR", filename: "axis.csv", sha256: "ax", storedPath: null, params: {}, checkpoint: null, fresh: [{ row: leg, hash: "ax-0" }] });
  return { db, close, axis, union };
}

describe("statements imported newest first: the join is judged on plugs re-derived WITH the mirrors", () => {
  it("a transfer between own accounts mirrored into the gap is kept when the older statement arrives (the plug it zeroes is not a join)", async () => {
    // Axis → Union Bank 5,000 on 10 Feb; Union Bank's February statement is never imported
    const { db, close, union } = await axisAndUnion(row("WITHDRAWAL", "2024-02-10", "5000", "NEFT/N123/SELF/UNION BANK OF INDIA/", 0));
    // Union Bank's March statement first, on an empty ledger: it opens at 5,100 (100 from January + the 5,000)
    await statement(db, union.id, "cn-mar", [["2024-03-10", "50"]], ["2024-03-31", "5150"], "5100");
    expect(await mirrorAll(db)).toBe(1); // 10 Feb is outside March's coverage
    // then January's: closes at 100. The March plug is re-derived over the mirror to zero…
    await statement(db, union.id, "cn-jan", [["2024-01-05", "100"]], ["2024-01-31", "100"]);
    // …and the zero plug reads as "the statements join exactly", so the correct mirror is dropped and Union Bank is 5,000 short
    expect((await mirrors(db)).map((m) => m.tradeDate)).toEqual(["2024-02-10"]);
    expect(await cash(db, union.id)).toBe("5150.00");
    close();
  });

  it("a third party's credit mirrored into the gap is dropped when the older statement shows the two join (100 → 100)", async () => {
    const { db, close, union } = await axisAndUnion(row("DEPOSIT", "2024-02-10", "4650", "NEFT/N123/SAMPLE HARDWARE/UNION BANK OF INDIA/", 0));
    // March opens at 100: nothing moved in February
    await statement(db, union.id, "cn-mar", [["2024-03-10", "50"]], ["2024-03-31", "150"], "100");
    expect(await mirrorAll(db)).toBe(1);
    await statement(db, union.id, "cn-jan", [["2024-01-05", "100"]], ["2024-01-31", "100"]);
    // the March plug is re-derived to +4,650 to cancel the mirror: non-zero, and the mirror-free ledger misses 31 March, so the
    // wrong mirror survives and the money stays hidden as a transfer
    expect(await mirrors(db)).toEqual([]);
    close();
  });

  it("a non-zero opening plug in the gap is money that moved there: the balance join must not cover the gap", async () => {
    const { db, close } = await axisAndUnion(row("WITHDRAWAL", "2024-02-10", "5000", "NEFT/N123/SELF/UNION BANK OF INDIA/", 0));
    const union = (await repo.listAccounts(db)).find((a) => a.institution === "Union Bank of India")!;
    await statement(db, union.id, "cn-mar", [["2024-03-10", "50"]], ["2024-03-31", "5150"], "5100");
    await statement(db, union.id, "cn-jan", [["2024-01-05", "100"]], ["2024-01-31", "100"]);
    // March's plug is now 5,000 (Jan closes at 100, Mar opens at 5,100); the plug itself makes the ledger reach 31 March, so
    // "reconciledAt" on both closings is vacuous and the Axis leg is never offered a Union Bank side
    expect((await suggestMirrors(db)).map((m) => m.leg.tradeDate)).toEqual(["2024-02-10"]);
    close();
  });
});

describe("rows the app itself writes are not hand-entered statements", () => {
  it("a redemption settled to the bank does not hide a top-up to the broker four days later", async () => {
    const { db, close } = await testDb();
    const bank = await repo.createAccount(db, { name: "Savings", institution: "HDFC Bank", type: "bank", currency: "INR", country: "IN" });
    const broker = await repo.createAccount(db, { name: "Kite-Coin", institution: "Zerodha", type: "broker", currency: "INR", country: "IN" });
    const fund = await repo.createInstrument(db, { kind: "mf", name: "SAMPLE ABSOLUTE FUND - DIRECT PLAN", currency: "INR", assetClass: "equity", geography: "india" });
    const trades = [
      row("BUY", "2023-02-14", "50000", "BUY SAMPLE FUND", 0, { quantity: D(1000), price: D(50), instrumentRef: { name: fund.name } }),
      row("SELL", "2024-08-22", "61427.3081942", "SELL SAMPLE FUND", 1, { quantity: D(1000), price: D("61.4273081942"), instrumentRef: { name: fund.name } }),
    ];
    await commitImport(db, { source: "zerodha_tradebook", accountId: broker.id, currency: "INR", filename: "tb.csv", sha256: "tb", storedPath: null, params: {}, checkpoint: null, fresh: trades.map((r, i) => ({ row: r, hash: `tb-${i}` })), instrumentIdFor: () => fund.id });
    const bankRows = [row("DEPOSIT", "2024-08-26", "61426.69", "0000123456789-0123456789", 0), row("WITHDRAWAL", "2024-08-30", "50000", "IMPS-412345-ZERODHA BROKING LTD-FUND TRANSFER", 1)];
    await commitImport(db, { source: "generic", accountId: bank.id, currency: "INR", filename: "bank.csv", sha256: "bk", storedPath: null, params: {}, checkpoint: null, fresh: bankRows.map((r, i) => ({ row: r, hash: `bk-${i}` })) });
    expect((await suggestMirrors(db)).map((m) => m.leg.amount.toFixed())).toEqual(["50000"]);
    expect((await settleRedemptionsPaidToBank(db)).linked).toBe(1);
    // the settlement's WITHDRAWAL / TAX rows have no import batch, so suggestMirrors reads them as hand-entered rows and the
    // broker as "covered" for ten days either side: the 50,000 top-up never reaches the broker's cash
    expect((await suggestMirrors(db)).map((m) => m.leg.amount.toFixed())).toEqual(["50000"]);
    close();
  });
});

describe("closing an account whose ledger goes on after the closing date", () => {
  it("a forex card's balance refunded after its closing date is not written off a second time", async () => {
    const { db, close } = await testDb();
    const forex = await repo.createAccount(db, { name: "Forex", institution: "Axis Bank", type: "bank", currency: "USD", country: "IN", closedAt: "2020-02-29" });
    const mk = (type: "DEPOSIT" | "WITHDRAWAL", date: string, amount: string, narration: string) => repo.createTransaction(db, { accountId: forex.id, instrumentId: null, type, tradeDate: date, quantity: null, price: null, amount: D(amount), fees: ZERO, taxes: ZERO, currency: "USD", narration });
    await mk("DEPOSIT", "2019-03-13", "75.25", "LOAD");
    // the bank encashes the leftover after the card expired: the statement's last row is after the closing date
    await mk("WITHDRAWAL", "2020-03-16", "75.25", "ENCASHMENT OF BALANCE");
    await runMaintenance(db, MAINTENANCE_TASKS.filter((t) => t.key === "close-dated-accounts"));
    // the write-off removes 75.25 on 1 March and the encashment removes it again: the closed card reads -75.25 for ever
    expect(await cash(db, forex.id, "USD")).toBe("0.00");
    close();
  });
});
