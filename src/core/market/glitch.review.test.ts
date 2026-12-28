// Review: feed errors and the splits prices are un-adjusted by. Synthetic data only: a share bought at 100 that splits
// 5:1 on 2025-02-24, served the way Yahoo serves a chart (every close adjusted for the splits the feed knows of).
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import type { Db } from "@/core/db/drizzle";
import type { Instrument } from "@/core/db/schema";
import { D } from "@/core/model/decimal";
import { addDays, type IsoDate } from "@/core/model/dates";
import * as repo from "@/core/repo";
import { INFERRED_SPLIT_SOURCE, reconstructAfterSplits, reconstructHoldings } from "@/core/holdings/reconstruct";
import { buildPositionBook } from "@/core/engine/positions";
import { commitImport } from "@/core/importers/commit";
import type { HashedRow } from "@/core/importers/hash";
import type { CanonicalRow } from "@/core/importers/types";
import { refreshMarketData } from "./refresh";
import type { PriceSource } from "./types";

const SPLIT_DATE = "2025-02-24";
const eachDay = (from: IsoDate, to: IsoDate): IsoDate[] => {
  const out: IsoDate[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) out.push(d);
  return out;
};
const noNet = async () => {
  throw new Error("no network in tests");
};
/** Yahoo once it lists the split: every close split-adjusted (20), and the event inside any window that spans it. */
const adjustedFeed: PriceSource = {
  id: "yahoo",
  reportsCorporateActions: true,
  supports: () => true,
  fetchDaily: async (_i: Instrument, from: IsoDate, to: IsoDate) => ({
    points: eachDay(from, to).map((date) => ({ date, price: D(20), currency: "INR" })),
    corporateActions: from <= SPLIT_DATE && SPLIT_DATE <= to ? [{ date: SPLIT_DATE, kind: "split" as const, ratio: "5:1" }] : [],
  }),
};
const priceOn = async (db: Db, instrumentId: string, date: IsoDate) => (await repo.pricesFor(db, instrumentId)).find((p) => p.date === date)?.price.toFixed();

describe("review: a split the broker's lots showed first, then the feed lists on the same day", () => {
  it("still un-adjusts the feed's pre-split closes on a whole-history fetch", async () => {
    const { db, close } = await testDb();
    const broker = await repo.createAccount(db, { name: "Demat", institution: "Broker", type: "broker", currency: "INR", country: "IN" });
    const stock = await repo.createInstrument(db, { kind: "equity", name: "Sample Split", symbol: "SAMPLESPLIT", exchange: "NSE", currency: "INR", assetClass: "equity", geography: "india" });
    await repo.createTransaction(db, { accountId: broker.id, instrumentId: stock.id, type: "BUY", tradeDate: "2024-11-04", quantity: D(90), price: D(100), amount: D(9000), fees: D(0), taxes: D(0), currency: "INR" });
    // what the daily refreshes stored while the feed was late to list the split: the traded closes, 100 then 20
    await repo.upsertPrices(db, eachDay("2024-10-28", "2025-02-28").map((date) => ({ instrumentId: stock.id, date, price: D(date < SPLIT_DATE ? 100 : 20), currency: "INR", source: "yahoo" })));
    // the reconstruction read the 5:1 from a sold lot of 450 entered with the 90 units' money, dated where the price fell
    await repo.upsertCorporateActions(db, stock.id, INFERRED_SPLIT_SOURCE, [{ date: SPLIT_DATE, ratio: "5:1" }]);
    // a whole-history fetch (Re-fetch full history, or an earlier tradebook arriving): the feed now lists the split
    await refreshMarketData(db, noNet, { sources: [adjustedFeed], asOf: "2025-02-28", fx: false, force: true, sleep: async () => undefined, delayMs: 0 });
    // 90 units held on 2024-12-03 traded at 100 (9,000); a stored 20 values them at 1,800
    expect(await priceOn(db, stock.id, "2024-12-03")).toBe("100");
    close();
  });
});

describe("review: what counts as a feed error", () => {
  it("only closes that sit a factor of three away are dropped, not the recovery days after a real crash", async () => {
    const { glitchDates } = await import("./util");
    const pts = (xs: [string, string][]) => xs.map(([date, p]) => ({ date, price: D(p) }));
    // a real −70% day, then a recovery: only the first close is ≥3× away from 100; 60 and 75 are ordinary closes
    const out = glitchDates(pts([["2026-03-02", "100"], ["2026-03-03", "30"], ["2026-03-04", "60"], ["2026-03-05", "75"], ["2026-03-06", "95"]]));
    expect(out).not.toContain("2026-03-04");
    expect(out).not.toContain("2026-03-05");
  });
});

const trade = (i: number, type: "BUY" | "SELL", date: string, qty: number, price: number): HashedRow => ({
  row: { tradeDate: date, type, amount: D(qty * price), quantity: D(qty), price: D(price), fees: D(0), taxes: D(0), currency: "INR", narration: `${type} ${qty} SAMPLEGOLD @ ${price} #${i}`, instrumentRef: { symbol: "SAMPLEGOLD", isin: "INF000G01019" }, rowIndex: i, raw: { segment: "EQ" } } as CanonicalRow,
  hash: `glitch-review-${i}`,
});

describe("review: a split the lots dated at the entry (prices already adjusted), later listed by the feed on its real date", () => {
  it("the units held and the stored price still agree between the two dates", async () => {
    const { db, close } = await testDb();
    const broker = await repo.createAccount(db, { name: "Demat", institution: "Broker", type: "broker", currency: "INR", country: "IN" });
    const gold = await repo.createInstrument(db, { name: "SAMPLEGOLD", symbol: "SAMPLEGOLD", isin: "INF000G01019", kind: "etf", exchange: "NSE", currency: "INR", assetClass: "gold", geography: "india" });
    const ids = (ref: { symbol?: string }) => (ref.symbol === "SAMPLEGOLD" ? gold.id : null);
    await commitImport(db, { source: "zerodha_tradebook", accountId: broker.id, currency: "INR", filename: "tb.csv", sha256: "tb", storedPath: null, params: {}, checkpoint: null, instrumentIdFor: ids, fresh: [trade(0, "BUY", "2019-09-02", 1, 3000), trade(1, "SELL", "2020-08-11", 100, 44.25)] });
    // the feed's close at the entry is already in post-split units (it adjusted for a 1:100 it did not list)
    await repo.upsertPrices(db, [{ instrumentId: gold.id, date: "2019-09-02", price: D("30"), currency: "INR", source: "yahoo" }]);
    await commitImport(db, { source: "zerodha_taxpnl", accountId: broker.id, currency: "INR", filename: "tp.xlsx", sha256: "tp", storedPath: null, params: { period: { from: "2020-04-01", to: "2021-03-31" } }, checkpoint: null, fresh: [], instrumentIdFor: ids,
      lots: [{ instrumentId: gold.id, symbol: "SAMPLEGOLD", isin: "INF000G01019", section: "Equity - Long Term", entryDate: "2019-09-02", exitDate: "2020-08-11", quantity: D(100), buyValue: D("3000"), sellValue: D("4425") }] });
    await reconstructHoldings(db, broker.id, "2020-08-18");
    expect((await repo.allCorporateActions(db)).map((c) => [c.date, c.source])).toEqual([["2019-09-03", INFERRED_SPLIT_SOURCE]]);
    // later the feed lists the split on its ex-date, with the same adjusted closes
    const feed: PriceSource = {
      id: "yahoo", reportsCorporateActions: true, supports: () => true,
      fetchDaily: async (_i: Instrument, from: IsoDate, to: IsoDate) => ({
        points: eachDay(from, to).map((date) => ({ date, price: D("30"), currency: "INR" })),
        corporateActions: from <= "2019-12-20" && "2019-12-20" <= to ? [{ date: "2019-12-20", kind: "split" as const, ratio: "100:1" }] : [],
      }),
    };
    await refreshMarketData(db, noNet, { sources: [feed], asOf: "2020-08-18", fx: false, force: true, sleep: async () => undefined, delayMs: 0 });
    await reconstructAfterSplits(db, "2020-08-18");
    const units = buildPositionBook(await repo.allTransactions(db), "2019-10-01").positions().find((p) => p.accountId === broker.id && p.instrumentId === gold.id)!.quantity;
    const price = D((await priceOn(db, gold.id, "2019-10-01"))!);
    // what was held on 2019-10-01 is what one unit bought for 3,000 was worth at the same prices: about 3,000
    expect(units.times(price).toFixed(0)).toBe("3000");
    close();
  });
});
