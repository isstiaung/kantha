// Review: how the engine treats a SPLIT row, and what a split does to valuation around its date.
// Synthetic data only: "SAMPLESPLIT" stands for a share bought years before a 4:1 split.
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { D } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { buildAnalytics } from "@/core/analytics/context";
import { realisedPnl } from "@/core/analytics/realised";
import { reconstructAfterSplits } from "@/core/holdings/reconstruct";
import { refreshMarketData } from "@/core/market/refresh";
import { yahooSource } from "@/core/market/sources/yahoo";
import { fakeHttp, fixtureText, response } from "@/core/market/testutil";
import { loadEngineInput } from "@/core/reconcile/load";
import { buildPositionBook } from "./positions";
import { netWorthAt } from "./networth";
import type { EngineInput } from "./valuation";
import { buy, mkAccount, mkInstrument, mkTxn, sell } from "./testutil";

const broker = mkAccount({ id: "sp-broker", type: "broker" });
const STOCK = mkInstrument({ id: "sp-stock", symbol: "SAMPLESPLIT", assetClass: "equity" });
const input = (transactions: EngineInput["transactions"]): EngineInput => ({ transactions, instruments: [STOCK], accounts: [broker], prices: [], fxRates: [], valuations: [] });
// 100 bought at 100 years earlier; the 4:1 split as reconstruction books it (300 extra units, amount 0)
const bought = buy("sp-broker", "sp-stock", "2017-03-07", 100, 100);
const split = mkTxn({ accountId: "sp-broker", instrumentId: "sp-stock", type: "SPLIT", tradeDate: "2023-10-16", quantity: 300, amount: 0 });

describe("a forward split keeps the cost and the acquisition date of the units it multiplies", () => {
  it("selling 300 post-split units realises 9,000 − 300/400 of 10,000 = 1,500, not −1,000", () => {
    const book = buildPositionBook([bought, split, sell("sp-broker", "sp-stock", "2023-11-20", 300, 30)]);
    const pos = book.get("sp-broker|sp-stock")!;
    expect(pos.quantity.toFixed()).toBe("100");
    // FIFO against [100 @ 100, 300 @ 0] takes the whole lot bought (10,000) for 100 of the 300 units
    expect(pos.realizedNative.toFixed()).toBe("1500");
    // and the 100 left carry 100/400 of the cost, not zero (the holdings page's average cost and unrealised P&L)
    expect(pos.costNative.toFixed()).toBe("2500");
  });

  it("realisedPnl agrees, and every unit sold is one of those bought: long-term", () => {
    const r = realisedPnl(buildAnalytics(input([bought, split, sell("sp-broker", "sp-stock", "2023-11-20", 300, 30)])));
    const s = r.sales[0]!;
    expect(s.gainInr!.toFixed()).toBe("1500");
    expect(s.lots.every((l) => l.acquiredDate === "2017-03-07")).toBe(true);
    expect(s.longTermInr!.toFixed()).toBe("1500");
    expect(s.shortTermInr!.toFixed()).toBe("0");
  });

  it("selling everything five months after the split: the total is right but the buckets are not", () => {
    const r = realisedPnl(buildAnalytics(input([bought, split, sell("sp-broker", "sp-stock", "2024-03-18", 400, 30)])));
    const s = r.sales[0]!;
    expect(s.gainInr!.toFixed()).toBe("2000"); // 12,000 − 10,000
    // the 300 split units are dated the split day (short-term) and carry no cost; the 100 carry it all (a long-term loss)
    expect([s.longTermInr!.toFixed(), s.shortTermInr!.toFixed()]).toEqual(["2000", "0"]);
  });
});

describe("net worth across a split, with the price series the feed serves", () => {
  // The repo's own Yahoo fixture: a 2:1 split on 2024-01-08 and closes 101.5, 103.25, 104.5 around it, i.e. split-adjusted
  // closes (Yahoo's `close` is adjusted for splits; only `adjclose` adds dividends): there is no halving on the ex-date.
  it("the value the day before the split is what was held then, not half of it", async () => {
    const { db, close } = await testDb();
    const acct = await repo.createAccount(db, { name: "Demat", institution: "Broker", type: "broker", currency: "INR", country: "IN" });
    const eq = await repo.createInstrument(db, { kind: "equity", name: "Sample Ltd", symbol: "SAMPLE", exchange: "NSE", currency: "INR", assetClass: "equity", geography: "india" });
    // 10 bought on 2024-01-03 at the price the exchange printed then: twice the split-adjusted 101.5
    await repo.createTransaction(db, { accountId: acct.id, instrumentId: eq.id, type: "BUY", tradeDate: "2024-01-03", quantity: D(10), price: D(203), amount: D(2030), fees: D(0), taxes: D(0), currency: "INR" });
    const http = fakeHttp([{ match: "/chart/SAMPLE.NS?", respond: () => response(200, fixtureText("yahoo_chart_like.json")) }]);
    await refreshMarketData(db, http, { asOf: "2024-01-08", sources: [yahooSource], fx: false, sleep: async () => undefined, delayMs: 0 });
    await reconstructAfterSplits(db, "2024-01-08");
    const engine = await loadEngineInput(db);
    const held = (date: string) => netWorthAt(engine, date).valued.find((v) => v.position.instrumentId === eq.id)!;
    expect(held("2024-01-08").position.quantity.toFixed()).toBe("20");
    const before = held("2024-01-05").valueInr!;
    const after = held("2024-01-08").valueInr!;
    expect(after.toFixed()).toBe("2090"); // 20 × 104.5: the split row is there
    // 10 shares × (2 × 103.25) = 2,065 was held on 2024-01-05; the engine shows 10 × 103.25 = 1,032.50 (a 49% "loss" that the split "recovers")
    expect(before.toFixed()).toBe("2065");
    // so a TWR or XIRR window that starts before the ex-date earns the split ratio as return
    const ratio = after.div(before).toNumber();
    expect(ratio).toBeCloseTo(104.5 / 103.25, 2);
    close();
  });
});
