// What an FD or RD pays over what was put in is interest, not a gain on a sale: the realised report keeps it apart, and the
// tax module's income counts it, once. Bonds and T-bills stay sales. Invented data.
import { describe, expect, it } from "vitest";
import { buildPositionBook } from "@/core/engine/positions";
import { buy, mkAccount, mkInstrument, mkTxn, sell } from "@/core/engine/testutil";
import { ZERO, type Dec } from "@/core/model/decimal";
import { capitalGains } from "@/core/tax/gains";
import { investmentIncome } from "@/core/tax/income";
import { buildAnalytics } from "./context";
import { realisedPnl } from "./realised";

const bank = mkAccount({ id: "dp-bank", type: "bank" });
const broker = mkAccount({ id: "dp-broker", type: "broker" });
const FD = mkInstrument({ id: "dp-fd", kind: "fd", assetClass: "debt", subClass: "FD", name: "Sample Bank FD" });
const RD = mkInstrument({ id: "dp-rd", kind: "fd", assetClass: "debt", subClass: "RD", name: "Sample Bank RD" });
const TBILL = mkInstrument({ id: "dp-tbill", kind: "bond", assetClass: "debt", name: "Sample 91 day T-bill" });
const SHARE = mkInstrument({ id: "dp-share", kind: "equity", assetClass: "equity", exchange: "NSE", name: "Sample Limited" });

const txns = [
  buy(bank.id, FD.id, "2023-05-01", 100_000, 1),
  // part taken out early: 40,000 of principal came back with 900
  mkTxn({ accountId: bank.id, instrumentId: FD.id, type: "SELL", tradeDate: "2023-11-01", quantity: 40_000, amount: 40_900 }),
  // the rest at maturity, 500 of TDS taken off
  mkTxn({ accountId: bank.id, instrumentId: FD.id, type: "MATURITY", tradeDate: "2024-05-01", quantity: 60_000, amount: 64_500, taxes: 500 }),
  buy(bank.id, RD.id, "2023-06-01", 5_000, 1),
  buy(bank.id, RD.id, "2023-07-01", 5_000, 1),
  mkTxn({ accountId: bank.id, instrumentId: RD.id, type: "MATURITY", tradeDate: "2024-06-01", amount: 10_400 }),
  buy(broker.id, TBILL.id, "2024-04-01", 100, 98),
  mkTxn({ accountId: broker.id, instrumentId: TBILL.id, type: "MATURITY", tradeDate: "2024-07-01", quantity: 100, amount: 10_000 }),
  buy(broker.id, SHARE.id, "2024-04-01", 10, 100),
  sell(broker.id, SHARE.id, "2024-08-01", 10, 130),
];
const analytics = (transactions = txns) => buildAnalytics({ accounts: [bank, broker], instruments: [FD, RD, TBILL, SHARE], prices: [], fxRates: [], valuations: [], transactions });
const sum = (list: readonly Dec[]): Dec => list.reduce((acc, x) => acc.plus(x), ZERO);

describe("what an FD or RD paid is interest, kept apart from the realised gains", () => {
  it("only the T-bill and the share are realised gains; a year with nothing but a deposit has no line", () => {
    const r = realisedPnl(analytics());
    expect(r.sales.map((s) => [s.instrumentId, s.gainInr!.toFixed()])).toEqual([[TBILL.id, "200"], [SHARE.id, "300"]]);
    expect(r.byFy.map((y) => [y.label, y.totalInr.toFixed(), y.byAssetClass.debt?.totalInr.toFixed()])).toEqual([["FY 2024-25", "500", "200"]]);
    expect(r.totalInr.toFixed()).toBe("500");
    expect(r.deposits.map((s) => [s.instrumentId, s.date, s.gainInr!.toFixed()])).toEqual([[FD.id, "2023-11-01", "900"], [FD.id, "2024-05-01", "4000"], [RD.id, "2024-06-01", "400"]]);
    expect(realisedPnl(analytics(), { accountId: broker.id }).deposits).toEqual([]);
  });

  it("nothing is lost: gains and deposit interest together are the position book's realised figure", () => {
    const r = realisedPnl(analytics());
    const book = sum(buildPositionBook(txns).positions().filter((p) => p.instrumentId !== null).map((p) => p.realizedNative));
    expect(book.toFixed()).toBe("5800");
    expect(sum([...r.sales, ...r.deposits].map((s) => s.gainNative)).toFixed()).toBe(book.toFixed());
  });

  it("the tax year counts it once, as interest, and still agrees with the realised gain", () => {
    const a = analytics();
    const report = capitalGains(a);
    const income = investmentIncome(a, report, { links: [] });
    expect(report.years.map((y) => [y.fy, y.interest.toFixed(), y.reconciliation.realised.toFixed(), y.reconciliation.notCapital.toFixed(), y.reconciliation.difference.toFixed()])).toEqual([
      [2023, "900", "0", "0", "0"],
      [2024, "4400", "500", "0", "0"],
    ]);
    // before the TDS that was taken off: 4,000 + 500, and the RD's 400
    expect(income.years.map((y) => [y.fy, y.interest.total.toFixed()])).toEqual([[2023, "900"], [2024, "4900"]]);
  });
});
