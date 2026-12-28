// Review: oversold positions (missing earlier tradebooks) and what happens when the earlier BUYs arrive later.
// Synthetic data only.
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import type { Instrument, Target } from "@/core/db/schema";
import { D, ZERO } from "@/core/model/decimal";
import { eachDay, type IsoDate } from "@/core/model/dates";
import * as repo from "@/core/repo";
import { buildAnalytics } from "@/core/analytics/context";
import { realisedPnl } from "@/core/analytics/realised";
import { allocation, rebalanceMoves } from "@/core/analytics/allocation";
import { refreshMarketData } from "@/core/market/refresh";
import type { PriceSource } from "@/core/market/types";
import { dataHealth } from "@/core/reconcile";
import { buildPositionBook } from "./positions";
import { netWorthAt } from "./networth";
import type { EngineInput } from "./valuation";
import { buy, mkAccount, mkInstrument, mkPrice, sell } from "./testutil";

describe("a BUY after an oversell: the realised report and the position book agree", () => {
  const broker = mkAccount({ id: "os-broker", type: "broker" });
  const STOCK = mkInstrument({ id: "os-stock", symbol: "SAMPLECO" });
  const base = (transactions: EngineInput["transactions"]): EngineInput => ({ transactions, instruments: [STOCK], accounts: [broker], prices: [], fxRates: [], valuations: [] });

  it("the cover's cost is realised in realisedPnl as it is in PositionBook.realizedNative", () => {
    // sold 10 bought in a year whose tradebook is missing, then bought 10 back
    const txns = [sell("os-broker", "os-stock", "2023-01-10", 10, 100), buy("os-broker", "os-stock", "2023-02-10", 10, 120)];
    const book = buildPositionBook(txns);
    const pos = book.get("os-broker|os-stock")!;
    expect(pos.quantity.toFixed()).toBe("0");
    expect(pos.realizedNative.toFixed()).toBe("-200"); // 1,000 proceeds − 1,200 cover cost
    const report = realisedPnl(buildAnalytics(base(txns)));
    const total = report.sales.reduce((acc, s) => acc.plus(s.gainNative), ZERO);
    expect(total.toFixed()).toBe(pos.realizedNative.toFixed());
  });

  it("a later sale is still uncovered (the BUY went to the short), not a sale of a lot the book does not hold", () => {
    const txns = [
      sell("os-broker", "os-stock", "2022-01-10", 10, 100),
      buy("os-broker", "os-stock", "2022-02-10", 10, 120),
      sell("os-broker", "os-stock", "2024-03-10", 10, 130),
    ];
    const book = buildPositionBook(txns);
    expect(book.get("os-broker|os-stock")!.lots).toEqual([]);
    const later = realisedPnl(buildAnalytics(base(txns))).sales.find((s) => s.date === "2024-03-10")!;
    // realised.ts sells the 2022-02-10 lot as long-term (cost 1,200); the book has no lot there
    expect(later.oversold).toBe(true);
    expect(later.lots).toEqual([]);
  });
});

describe("earlier tradebooks imported after prices were fetched", () => {
  it("the next refresh backfills prices back to the new first transaction", async () => {
    const { db, close } = await testDb();
    const broker = await repo.createAccount(db, { name: "Demat", institution: "Broker", type: "broker", currency: "INR", country: "IN" });
    const stock = await repo.createInstrument(db, { kind: "equity", name: "Sample Co", symbol: "SAMPLECO", currency: "INR", assetClass: "equity", geography: "india", priceSource: "fake" });
    const calls: { from: IsoDate; to: IsoDate }[] = [];
    const fake: PriceSource = {
      id: "fake",
      supports: () => true,
      fetchDaily: async (_i: Instrument, from: IsoDate, to: IsoDate) => {
        calls.push({ from, to });
        return { points: eachDay(from, to).map((date) => ({ date, price: D(100), currency: "INR" })) };
      },
    };
    const http = async () => {
      throw new Error("no network in tests");
    };
    const opts = { sources: [fake], fx: false, sleep: async () => undefined, delayMs: 0 };
    // the partial set: a SELL in FY2022-23 (its BUY is in a tradebook not yet downloaded)
    await repo.createTransaction(db, { accountId: broker.id, instrumentId: stock.id, type: "SELL", tradeDate: "2022-11-01", quantity: D(10), price: D(100), amount: D(1000), fees: D(0), taxes: D(0), currency: "INR" });
    await refreshMarketData(db, http, { ...opts, asOf: "2022-11-10" });
    expect(calls[0]!.from).toBe("2022-10-25");
    // the FY2019-20 tradebook arrives: its BUY is now the first transaction
    await repo.createTransaction(db, { accountId: broker.id, instrumentId: stock.id, type: "BUY", tradeDate: "2019-08-01", quantity: D(10), price: D(50), amount: D(500), fees: D(0), taxes: D(0), currency: "INR" });
    await refreshMarketData(db, http, { ...opts, asOf: "2022-11-11" });
    expect(calls[1]!.from).toBe("2019-07-25"); // today: 2022-11-10 (the latest stored price); 2019–2022 is never priced
    close();
  });
});

describe("oversold holdings on the health list and the allocation page", () => {
  it("the health issue names the holding and says what to do, not internal ids", async () => {
    const { db, close } = await testDb();
    const z = await repo.createAccount(db, { name: "Demat", institution: "Zerodha", type: "broker", currency: "INR", country: "IN" });
    const inst = await repo.createInstrument(db, { kind: "equity", name: "Sample Co", symbol: "SAMPLECO", currency: "INR", assetClass: "equity", geography: "india" });
    await repo.createTransaction(db, { accountId: z.id, instrumentId: inst.id, type: "SELL", tradeDate: "2024-01-02", quantity: D(5), price: D(100), amount: D(500), fees: D(0), taxes: D(0), currency: "INR" });
    const issue = (await dataHealth(db, "2024-01-31")).find((i) => i.kind === "ledger_warning")!;
    const text = `${issue.title} ${issue.detail ?? ""}`;
    expect(text).toContain("Sample Co");
    expect(text).not.toContain(inst.id);
    expect(text).toMatch(/import|tradebook|bonus|split/i);
    close();
  });

  it("with a negative portfolio total (oversold holdings), rebalancing never moves money out of a class that holds nothing", () => {
    const broker = mkAccount({ id: "al-broker", type: "broker" });
    const STOCK = mkInstrument({ id: "al-stock", assetClass: "equity" });
    // 30 sold with no history at 100 (cash +3,000); the price doubled: holding −6,000, portfolio −3,000
    const input: EngineInput = { transactions: [sell("al-broker", "al-stock", "2024-01-10", 30, 100)], instruments: [STOCK], accounts: [broker], prices: [mkPrice("al-stock", "2024-06-28", 200)], fxRates: [], valuations: [] };
    const { valued } = netWorthAt(input, "2024-06-30");
    const targets: Target[] = [
      { dimension: "asset_class", key: "equity", targetPct: D(60) },
      { dimension: "asset_class", key: "debt", targetPct: D(40) },
    ];
    const alloc = allocation(valued, targets, "asset_class");
    expect(alloc.totalInr.toFixed()).toBe("-3000");
    const moves = rebalanceMoves(alloc);
    expect(moves.filter((m) => m.fromKey === "debt")).toEqual([]); // today: "move 1,200 from debt (₹0 held) to equity"
  });
});
