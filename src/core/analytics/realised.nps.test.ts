// NPS units leave to pay a charge, to enter another scheme or as a withdrawal. None is a sale of an investment, so what they
// had gained is a figure of its own per year, beside the realised gains; it still adds up to the position book. Invented data.
import { describe, expect, it } from "vitest";
import { buildPositionBook } from "@/core/engine/positions";
import { buy, mkAccount, mkInstrument, mkTxn, sell } from "@/core/engine/testutil";
import { ZERO, type Dec } from "@/core/model/decimal";
import { capitalGains } from "@/core/tax/gains";
import { openHoldings, ledgerOn } from "@/core/tax/whatIf";
import { buildAnalytics } from "./context";
import { realisedPnl } from "./realised";

const nps = mkAccount({ id: "np-nps", type: "nps" });
const bank = mkAccount({ id: "np-bank", type: "bank" });
const broker = mkAccount({ id: "np-broker", type: "broker" });
const E = mkInstrument({ id: "np-e", kind: "nps_scheme", assetClass: "equity", name: "Sample Pension Scheme E" });
const C = mkInstrument({ id: "np-c", kind: "nps_scheme", assetClass: "debt", name: "Sample Pension Scheme C" });
const FD = mkInstrument({ id: "np-fd", kind: "fd", assetClass: "debt", subClass: "FD", name: "Sample Bank FD" });
const FUND = mkInstrument({ id: "np-fund", kind: "etf", assetClass: "equity", name: "Sample ETF" });
const SHARE = mkInstrument({ id: "np-share", kind: "equity", assetClass: "equity", exchange: "NSE", name: "Sample Limited" });

const txns = [
  buy(nps.id, E.id, "2021-05-03", 1_000, 10),
  // a charge paid by cancelling 5 units: they had gained 10
  sell(nps.id, E.id, "2022-06-01", 5, 12),
  mkTxn({ accountId: nps.id, type: "FEE", tradeDate: "2022-06-01", amount: 60 }),
  // a switch: 400 units leave scheme E at 15 (gained 2,000) and the money buys scheme C
  sell(nps.id, E.id, "2023-08-01", 400, 15),
  buy(nps.id, C.id, "2023-08-03", 300, 20),
  // a withdrawal from what was switched, at a loss of 30
  sell(nps.id, C.id, "2023-12-01", 30, 19),
  buy(broker.id, SHARE.id, "2023-04-10", 10, 100),
  sell(broker.id, SHARE.id, "2023-09-01", 10, 130),
  buy(broker.id, FUND.id, "2023-04-10", 1, 500),
  mkTxn({ accountId: broker.id, instrumentId: FUND.id, type: "FEE", tradeDate: "2023-09-02", quantity: "0.1", amount: 0 }),
  buy(bank.id, FD.id, "2022-07-01", 1, 10_000),
  mkTxn({ accountId: bank.id, instrumentId: FD.id, type: "MATURITY", tradeDate: "2023-07-01", quantity: 1, amount: 10_700 }),
];
const analytics = () => buildAnalytics({ accounts: [nps, bank, broker], instruments: [E, C, FD, FUND, SHARE], prices: [], fxRates: [], valuations: [], transactions: txns });
const sum = (list: readonly Dec[]): Dec => list.reduce((acc, x) => acc.plus(x), ZERO);

describe("NPS units that leave are a figure of their own, not realised gains", () => {
  it("per year, with the growth before a scheme switch kept; a year with nothing else still has its line", () => {
    const r = realisedPnl(analytics());
    expect(r.sales.map((s) => s.instrumentId)).toEqual([SHARE.id]);
    expect(r.byFy.map((y) => [y.label, y.sales.length, y.totalInr.toFixed(), y.nps.length, y.npsInr.toFixed()])).toEqual([
      ["FY 2022-23", 0, "0", 1, "10"],
      ["FY 2023-24", 1, "300", 2, "1970"],
    ]);
    expect([r.totalInr.toFixed(), r.npsInr.toFixed()]).toEqual(["300", "1980"]);
    expect(Object.keys(r.byFy[1]!.byAssetClass)).toEqual(["equity"]);
    expect(r.byFy[1]!.byAssetClass.equity!.totalInr.toFixed()).toBe("300");
  });

  it("sales, deposits and NPS less unit fees are the position book's realised figure", () => {
    const r = realisedPnl(analytics());
    const book = sum(buildPositionBook(txns).positions().filter((p) => p.instrumentId !== null).map((p) => p.realizedNative));
    // 300 + 700 + 1,980 - 50
    expect(book.toFixed()).toBe("2930");
    expect(sum([...r.sales, ...r.deposits, ...r.nps].map((s) => s.gainNative)).minus(r.unitFeesInr).toFixed()).toBe(book.toFixed());
  });

  it("the tax years list it as not a capital gain and agree with the realised gain without it", () => {
    const a = analytics();
    const report = capitalGains(a);
    expect(report.notCapital.filter((l) => l.instead === "retirement").map((l) => l.amount.toFixed())).toEqual(["10", "2000", "-30"]);
    expect(report.years.map((y) => [y.fy, y.reconciliation.lines.toFixed(), y.reconciliation.notCapital.toFixed(), y.reconciliation.realised.toFixed(), y.reconciliation.difference.toFixed()])).toEqual([
      [2022, "0", "0", "0", "0"],
      [2023, "300", "0", "300", "0"],
    ]);
    expect(openHoldings(ledgerOn(a, "2024-01-01"), C.id).map((h) => h.units.toFixed())).toEqual(["270"]);
  });
});

describe("more left than the app has as put in", () => {
  const report = (t: ReturnType<typeof mkTxn>[]) => realisedPnl(buildAnalytics({ accounts: [nps, bank, broker], instruments: [E, C, FD, SHARE], prices: [], fxRates: [], valuations: [], transactions: t }));
  const matured = mkTxn({ accountId: bank.id, instrumentId: FD.id, type: "MATURITY", tradeDate: "2024-05-01", quantity: 100_000, amount: 107_000 });

  it("an FD or RD with no opening transaction, or a part of one, says that the rest counts as interest", () => {
    for (const t of [[matured], [buy(bank.id, FD.id, "2023-05-01", 40_000, 1), matured]]) {
      const r = report(t);
      expect(r.warnings).toEqual([expect.stringMatching(/^1 May 2024: Sample Bank FD paid back more than the app shows was put in, so all of the rest is counted as interest\./)]);
      expect(r.sales).toEqual([]);
    }
    expect(report([buy(bank.id, FD.id, "2023-05-01", 100_000, 1), matured]).warnings).toEqual([]);
  });

  it("so does the app's own closing row, which has no units, once and only with nothing before it", () => {
    const closing = mkTxn({ accountId: bank.id, instrumentId: FD.id, type: "MATURITY", tradeDate: "2024-05-01", quantity: null, amount: 103_250.5 });
    const later = mkTxn({ accountId: bank.id, instrumentId: FD.id, type: "MATURITY", tradeDate: "2024-05-03", quantity: null, amount: 12 });
    const missing = report([closing, later]);
    expect(missing.warnings).toEqual([expect.stringMatching(/^1 May 2024: Sample Bank FD paid back more than the app shows was put in/)]);
    const whole = report([buy(bank.id, FD.id, "2024-03-01", 1, 100_000), closing, later]);
    expect([whole.warnings, whole.deposits.map((d) => d.gainNative.toFixed())]).toEqual([[], ["3250.5", "12"]]);
  });

  it("NPS units never bought say so too", () => {
    expect(report([sell(nps.id, E.id, "2023-08-01", 400, 15)]).warnings).toEqual([expect.stringContaining("more Sample Pension Scheme E was sold than was held")]);
  });
});
