import { describe, expect, it } from "vitest";
import { buy, mkAccount, mkInstrument, mkTxn, sell } from "@/core/engine/testutil";
import { buildAnalytics } from "./context";
import { realisedPnl } from "./realised";

// What the tax module reads off a sale beyond its gain: what happened to each lot since it was bought, the sale's amount
// before fees and taxes, and what kind of event it was.
const broker = mkAccount({ id: "broker", type: "broker" });
const other = mkAccount({ id: "other", type: "broker" });
const SHARE = mkInstrument({ id: "SHARE" });
const BOND = mkInstrument({ id: "BOND", kind: "bond", assetClass: "debt" });
const report = (transactions: ReturnType<typeof mkTxn>[]) => realisedPnl(buildAnalytics({ transactions, instruments: [SHARE, BOND], accounts: [broker, other], prices: [], fxRates: [], valuations: [] }));
const split = (date: string, quantity: number) => mkTxn({ accountId: "broker", instrumentId: "SHARE", type: "SPLIT", tradeDate: date, quantity, amount: 0 });

describe("realisedPnl: what changed a lot, the gross amount and the event", () => {
  it("a split and a consolidation are on every lot open that day, oldest first; a lot bought after has none", () => {
    const r = report([buy("broker", "SHARE", "2017-01-10", 10, 100), split("2019-05-01", 10), buy("broker", "SHARE", "2019-06-01", 5, 60), split("2021-05-01", -5), sell("broker", "SHARE", "2022-01-01", 20, 90)]);
    const lots = r.sales[0]!.lots.map((l) => [l.acquiredDate, l.quantity.toFixed(), l.changes.map((c) => `${c.date} ${c.kind} ${c.factor.toFixed()}`)]);
    expect(lots).toEqual([
      ["2017-01-10", "16", ["2019-05-01 units 2", "2021-05-01 units 0.8"]],
      ["2019-06-01", "4", ["2021-05-01 units 0.8"]],
    ]);
    // a plain lot has an empty list
    expect(report([buy("broker", "SHARE", "2017-01-10", 10, 100), sell("broker", "SHARE", "2022-01-01", 10, 90)]).sales[0]!.lots[0]!.changes).toEqual([]);
  });

  it("a part sold earlier and the part still held both carry the changes; so does a lot moved to another account", () => {
    const out = mkTxn({ accountId: "broker", instrumentId: "SHARE", type: "WITHDRAWAL", tradeDate: "2020-01-01", quantity: 8, amount: 0 });
    const into = mkTxn({ accountId: "other", instrumentId: "SHARE", type: "DEPOSIT", tradeDate: "2020-01-01", quantity: 8, amount: 0 });
    const r = report([buy("broker", "SHARE", "2017-01-10", 10, 100), split("2019-05-01", 10), sell("broker", "SHARE", "2019-07-01", 4, 60), out, into, sell("other", "SHARE", "2021-01-01", 8, 70), sell("broker", "SHARE", "2021-02-01", 8, 70)]);
    expect(r.sales.map((s) => [s.accountId, s.lots[0]!.acquiredDate, s.lots[0]!.changes.map((c) => c.factor.toFixed())])).toEqual([
      ["broker", "2017-01-10", ["2"]],
      ["other", "2017-01-10", ["2"]],
      ["broker", "2017-01-10", ["2"]],
    ]);
  });

  it("a demerger's cost apportionment is a change of cost", () => {
    const demerger = mkTxn({ accountId: "broker", instrumentId: "SHARE", type: "CORP_ACTION", tradeDate: "2019-05-01", quantity: 0, amount: 0, raw: { costFraction: "0.25" } });
    const lot = report([buy("broker", "SHARE", "2017-01-10", 10, 100), demerger, sell("broker", "SHARE", "2022-01-01", 10, 90)]).sales[0]!.lots[0]!;
    expect([lot.costNative.toFixed(), lot.changes.map((c) => `${c.date} ${c.kind} ${c.factor.toFixed()}`)]).toEqual(["750", ["2019-05-01 cost 0.75"]]);
  });

  it("the amount before fees and taxes, and whether it was a sale, a maturity or a purchase covering units sold short", () => {
    const r = report([
      buy("broker", "SHARE", "2020-01-10", 10, 100),
      sell("broker", "SHARE", "2021-01-01", 10, 150, { fees: 20, taxes: 5 }),
      buy("broker", "BOND", "2020-01-10", 1, 1000),
      mkTxn({ accountId: "broker", instrumentId: "BOND", type: "MATURITY", tradeDate: "2022-01-10", quantity: 1, amount: 1000 }),
      sell("other", "SHARE", "2021-03-01", 3, 150),
      buy("other", "SHARE", "2021-04-01", 3, 140),
    ]);
    expect(r.sales.map((s) => [s.event, s.grossNative.toFixed(), s.grossInr?.toFixed(), s.proceedsNative.toFixed()])).toEqual([
      ["sale", "1500", "1500", "1475"],
      ["sale", "450", "450", "450"],
      ["cover", "0", "0", "0"],
      ["maturity", "1000", "1000", "1000"],
    ]);
  });
});
