// Review (replay/data plumbing): adversarial cases on price and FX refresh. Synthetic data only.
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import type { Instrument } from "@/core/db/schema";
import { D } from "@/core/model/decimal";
import { addDays, type IsoDate } from "@/core/model/dates";
import * as repo from "@/core/repo";
import { refreshMarketData } from "./refresh";
import { parseYahooChart } from "./sources/yahoo";
import { createGoldSource } from "./sources/gold";
import type { FxSource, PriceSource } from "./types";

function eachDay(from: IsoDate, to: IsoDate): IsoDate[] {
  const out: IsoDate[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) out.push(d);
  return out;
}
const noHttp = async () => {
  throw new Error("no network in tests");
};
const quiet = { sleep: async () => undefined, delayMs: 0 };

describe("FX history when an earlier statement arrives", () => {
  it("fetches USD/INR back to a week before the new earliest row, as instrument prices are backfilled", async () => {
    const { db, close } = await testDb();
    const calls: { from: IsoDate; to: IsoDate }[] = [];
    const fx: FxSource = {
      id: "fakefx",
      supports: () => true,
      fetchRange: async (_b, _q, from, to) => {
        calls.push({ from, to });
        return eachDay(from, to).map((date) => ({ date, rate: D(80) }));
      },
    };
    const us = await repo.createAccount(db, { name: "US broker", institution: "Sample US", type: "broker", currency: "USD", country: "US" });
    await repo.createTransaction(db, { accountId: us.id, type: "DEPOSIT", tradeDate: "2024-01-10", amount: D(100), fees: D(0), taxes: D(0), currency: "USD" });
    await refreshMarketData(db, noHttp, { ...quiet, asOf: "2024-01-20", fxSources: [fx], sources: [] });
    // an older statement of the same account is imported next (a start-over re-import in another order)
    await repo.createTransaction(db, { accountId: us.id, type: "DEPOSIT", tradeDate: "2021-03-01", amount: D(50), fees: D(0), taxes: D(0), currency: "USD" });
    await refreshMarketData(db, noHttp, { ...quiet, asOf: "2024-01-21", fxSources: [fx], sources: [] });
    const rates = await repo.allFxRates(db);
    const earliestUsd = rates.filter((r) => r.base === "USD" && r.quote === "INR").map((r) => r.date).sort()[0];
    expect(earliestUsd).toBe("2021-02-22");
    close();
  });
});

describe("Yahoo quotes in a minor unit", () => {
  it("a London listing quoted in pence (GBp) is not stored as pounds", () => {
    const raw = { chart: { result: [{ meta: { currency: "GBp", symbol: "SAMPLE.L", gmtoffset: 0 }, timestamp: [1704700800], indicators: { quote: [{ close: [1234] }] } }], error: null } };
    const r = parseYahooChart(raw, "2024-01-01", "2024-01-31");
    const p = r.points[0]!;
    // 1234 pence is 12.34 pounds
    expect(p.currency === "GBP" ? p.price.toFixed(2) : `${p.price.toFixed()} ${p.currency}`).toBe("12.34");
  });
});

describe("IBJA closing rates", () => {
  it("a past day's stored closing rate is not replaced by the home page's opening rate when the PDF cannot be read", async () => {
    const { db, close } = await testDb();
    const gold = await repo.createInstrument(db, { kind: "gold_physical", name: "Gold coin", currency: "INR", assetClass: "gold", geography: "india", identifiers: { gold: "24k" } });
    const acct = await repo.createAccount(db, { name: "Locker", institution: "Home", type: "physical", currency: "INR", country: "IN" });
    await repo.createTransaction(db, { accountId: acct.id, instrumentId: gold.id, type: "BUY", tradeDate: "2026-10-26", quantity: D(10), price: D(7000), amount: D(70000), fees: D(0), taxes: D(0), currency: "INR" });
    const day = "2026-10-27";
    let ibjaRead: { rates: Map<IsoDate, Record<string, ReturnType<typeof D>>>; skipped: string[]; pdfProblem?: string };
    const mk = () =>
      createGoldSource({
        usdInr: () => D(84),
        // international price landed near ₹7,000 a gram, so IBJA passes the check
        fetchGcf: async (from, to) => eachDay(from, to).map((date) => ({ date, price: D("2400"), currency: "USD" })),
        fetchIbja: async () => ibjaRead as never,
      });
    // first refresh: the PDF was read, the day's closing (PM) rate is stored
    ibjaRead = { rates: new Map([[day, { "999": D("7100") }]]), skipped: [] };
    await refreshMarketData(db, noHttp, { ...quiet, asOf: "2026-10-28", fx: false, sources: [mk() as PriceSource] });
    // next refresh: the PDF failed; the home page's "Previous Dates" table carries the same day at its opening (AM) rate
    ibjaRead = { rates: new Map([[day, { "999": D("7050") }]]), skipped: [], pdfProblem: "HTTP 500" };
    await refreshMarketData(db, noHttp, { ...quiet, asOf: "2026-10-29", fx: false, sources: [mk() as PriceSource] });
    const stored = (await repo.pricesFor(db, gold.id)).find((p) => p.date === day)!;
    expect(stored.price.toFixed(2)).toBe("7100.00");
    close();
  });
});

describe("a snapshot's prices are final", () => {
  it("a full refresh after the close in which an instrument failed does not count as making that day's prices final", async () => {
    const { db, close } = await testDb();
    const acct = await repo.createAccount(db, { name: "Demat", institution: "Sample Broker", type: "broker", currency: "INR", country: "IN" });
    const stock = await repo.createInstrument(db, { kind: "equity", name: "Sample Co", symbol: "SAMPLECO", currency: "INR", assetClass: "equity", geography: "india", priceSource: "flaky" });
    await repo.createTransaction(db, { accountId: acct.id, instrumentId: stock.id, type: "BUY", tradeDate: "2026-10-01", quantity: D(1), price: D(100), amount: D(100), fees: D(0), taxes: D(0), currency: "INR" });
    let down = false;
    const flaky: PriceSource = {
      id: "flaky",
      supports: () => true,
      fetchDaily: async (_i: Instrument, from, to) => {
        if (down) throw new Error("HTTP 503");
        return { points: eachDay(from, to).map((date) => ({ date, price: D(100), currency: "INR" })) };
      },
    };
    // a refresh mid-session on the 28th stores a provisional close for the 28th
    await refreshMarketData(db, noHttp, { ...quiet, asOf: "2026-10-28", fx: false, sources: [flaky], now: () => "2026-10-28T08:00:00.000Z" });
    // Refresh all the next morning, after every feed closed the 28th: the feed is down
    down = true;
    const r = await refreshMarketData(db, noHttp, { ...quiet, asOf: "2026-10-29", fx: false, sources: [flaky], now: () => "2026-10-29T02:00:00.000Z" });
    expect(r.errors.length).toBe(1);
    const { getMarketSettings, refreshNeededForFinalPrices } = await import("./refresh");
    // the 28th's close for Sample Co is still the mid-session one: a snapshot as of the 28th must refresh (or say so) first
    expect(refreshNeededForFinalPrices(await getMarketSettings(db), "2026-10-28")).toBe(true);
    close();
  });
});

describe("incomplete history", () => {
  it("a fund's latest NAV after a weekend is not listed as a gap", async () => {
    const { db, close } = await testDb();
    const fund = await repo.createInstrument(db, { kind: "mf", name: "Sample Fund", currency: "INR", assetClass: "equity", geography: "india", priceSource: "navs" });
    const acct = await repo.createAccount(db, { name: "Folio", institution: "Sample AMC", type: "mf_folio_set", currency: "INR", country: "IN" });
    await repo.createTransaction(db, { accountId: acct.id, instrumentId: fund.id, type: "BUY", tradeDate: "2026-10-01", quantity: D(1), price: D(10), amount: D(10), fees: D(0), taxes: D(0), currency: "INR" });
    const weekday = (d: IsoDate) => ![0, 6].includes(new Date(`${d}T00:00:00Z`).getUTCDay());
    let stall = false;
    const navs: PriceSource = {
      id: "navs",
      supports: () => true,
      fetchDaily: async (_i: Instrument, from, to) => {
        const days = eachDay(from, to).filter(weekday);
        // the mirror stalls: only the latest NAV comes, as mfapi's fallback does
        if (stall) return { points: [{ date: days.at(-1)!, price: D(11), currency: "INR" }], partial: true };
        return { points: days.map((date) => ({ date, price: D(10), currency: "INR" })) };
      },
    };
    // Friday 2026-10-23: full history to that day
    await refreshMarketData(db, noHttp, { ...quiet, asOf: "2026-10-23", fx: false, sources: [navs] });
    // Monday's NAV (2026-10-26) comes alone: no NAV was published on the Saturday or Sunday, so nothing is missing
    stall = true;
    const r = await refreshMarketData(db, noHttp, { ...quiet, asOf: "2026-10-26", fx: false, sources: [navs] });
    expect(r.incompleteHistory).toEqual([]);
    close();
  });
});
