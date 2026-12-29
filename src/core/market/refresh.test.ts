import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { testDb } from "@/core/db/testing";
import type { Db } from "@/core/db/drizzle";
import { D } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { refreshMarketData, getMarketSettings, fxPairsFor } from "./refresh";
import { addManualPrice, removeManualPrice } from "./manual";
import { latestPrices, latestFxRates } from "./store";
import { derivedGoldInrPerGram } from "./sources/gold";
import { fakeHttp, fixtureText, response } from "./testutil";
import type { PriceSource } from "./types";

let db: Db;
let close: () => void;

beforeEach(async () => {
  const t = await testDb();
  db = t.db;
  close = t.close;
});
afterEach(() => close());

const ASOF = "2024-01-08";
const noSleep = async () => undefined;

function marketHttp() {
  return fakeHttp([
    { match: "/chart/SAMPLE.NS?", respond: () => response(200, fixtureText("yahoo_chart_like.json")) },
    { match: "/chart/GC%3DF?", respond: () => response(200, fixtureText("yahoo_gcf_like.json")) },
    { match: "/chart/SMPL?", respond: () => response(200, fixtureText("yahoo_empty_like.json")) },
    { match: "/chart/DEAD.NS?", respond: () => response(200, fixtureText("yahoo_error_like.json")) },
    { match: "api.mfapi.in/mf/100001", respond: () => response(200, fixtureText("mfapi_like.json")) },
    // AMFI's NAV list knows no ISIN in these tests: funds with an ISIN but no code stay with the history portal
    { match: "spages/NAVAll.txt", respond: () => response(200, "Scheme Code;ISIN Div Payout/ ISIN Growth;ISIN Div Reinvestment;Scheme Name;Net Asset Value;Date\n100001;INF000A01011;-;Sample Flexi Cap;10;28-Oct-2026") },
    { match: "portal.amfiindia.com", respond: () => response(200, fixtureText("amfi_navhistory_like.txt")) },
    { match: "frankfurter.app/", respond: (url) => {
      const q = new URL(url).searchParams;
      const name = `frankfurter_${q.get("from")!.toLowerCase()}_${q.get("to")!.toLowerCase()}_like.json`;
      return response(200, fixtureText(name));
    } },
  ]);
}

async function seed() {
  const broker = await repo.createAccount(db, { name: "Demat", institution: "Broker", type: "broker", currency: "INR", country: "IN" });
  const abroad = await repo.createAccount(db, { name: "US stocks", institution: "Broker abroad", type: "broker", currency: "USD", country: "US" });
  const eq = await repo.createInstrument(db, { kind: "equity", name: "Sample Ltd", symbol: "SAMPLE", exchange: "NSE", currency: "INR", assetClass: "equity", geography: "india" });
  const mf = await repo.createInstrument(db, { kind: "mf", name: "Sample Flexi Cap", currency: "INR", assetClass: "equity", geography: "india", identifiers: { amfi: "100001" } });
  const mfIsin = await repo.createInstrument(db, { kind: "mf", name: "Sample Liquid", isin: "INF000A01045", currency: "INR", assetClass: "debt", geography: "india" });
  const us = await repo.createInstrument(db, { kind: "equity", name: "Sample Inc", symbol: "SMPL", currency: "USD", assetClass: "equity", geography: "us" });
  const gold = await repo.createInstrument(db, { kind: "gold_physical", name: "Gold coin 24k", currency: "INR", assetClass: "gold", geography: "india", identifiers: { gold: "24k" } });
  const fd = await repo.createInstrument(db, { kind: "fd", name: "Bank FD", currency: "INR", assetClass: "debt", geography: "india", manualValued: true });
  const orphan = await repo.createInstrument(db, { kind: "bond", name: "Odd bond", currency: "INR", assetClass: "debt", geography: "india" });
  await repo.createTransaction(db, { accountId: broker.id, instrumentId: eq.id, type: "BUY", tradeDate: "2024-01-03", quantity: D(10), price: D(101.5), amount: D(1015), fees: D(0), taxes: D(0), currency: "INR" });
  await repo.createTransaction(db, { accountId: abroad.id, instrumentId: us.id, type: "BUY", tradeDate: "2024-01-02", quantity: D(10), price: D("42.5"), amount: D(425), fees: D(0), taxes: D(0), currency: "USD" });
  return { eq, mf, mfIsin, us, gold, fd, orphan };
}

describe("fxPairsFor", () => {
  it("the dollar always, every other currency in use against INR, and the dollar against those accounts are kept in", () => {
    expect(fxPairsFor([])).toEqual([["USD", "INR"]]);
    expect(fxPairsFor(["INR", "usd", "GBP", "EUR"], ["INR", "USD", "EUR", "eur"])).toEqual([["USD", "INR"], ["EUR", "INR"], ["GBP", "INR"], ["USD", "EUR"]]);
  });
});

describe("refreshMarketData", () => {
  it("fetches prices and FX for every resolvable instrument and records what happened", async () => {
    const s = await seed();
    const http = marketHttp();
    const progress: string[] = [];
    const report = await refreshMarketData(db, http, { asOf: ASOF, sleep: noSleep, onProgress: (m) => progress.push(m), now: () => "2024-01-08T12:00:00.000Z" });

    const by = new Map(report.instruments.map((r) => [r.instrumentId, r]));
    // Equity via Yahoo: start a week before the first BUY, 4 closes (one null skipped).
    expect(by.get(s.eq.id)).toMatchObject({ source: "yahoo", fetched: 4, from: "2023-12-27", to: ASOF });
    expect(by.get(s.eq.id)!.corporateActions).toHaveLength(2);
    // MF via mfapi: no transactions, so backfill starts in 2014; fixture has 5 rows in range.
    expect(by.get(s.mf.id)).toMatchObject({ source: "mfapi", fetched: 5, from: "2014-01-01" });
    // MF with ISIN only via AMFI.
    expect(by.get(s.mfIsin.id)).toMatchObject({ source: "amfi", fetched: 1 });
    // Yahoo had nothing.
    expect(by.get(s.us.id)).toMatchObject({ fetched: 0, from: "2023-12-26" });
    // Gold derived from GC=F × USD/INR.
    expect(by.get(s.gold.id)).toMatchObject({ source: "gold:india", fetched: 2 });
    expect(by.get(s.fd.id)).toMatchObject({ skipped: "manual", fetched: 0, source: null });
    expect(by.get(s.orphan.id)).toMatchObject({ skipped: "no-source", fetched: 0 });
    expect(report.errors).toEqual(["Sample Inc: Yahoo Finance: no prices"]);

    // the fixture's closes are split-adjusted for its 2:1 on 2024-01-08: the days before it are stored as traded
    const prices = await repo.pricesFor(db, s.eq.id);
    expect(prices.map((p) => [p.date, p.price.toFixed(), p.currency, p.source])).toEqual([
      ["2024-01-08", "104.5", "INR", "yahoo"],
      ["2024-01-05", "206.5", "INR", "yahoo"],
      ["2024-01-03", "203", "INR", "yahoo"],
      ["2024-01-02", "200.1", "INR", "yahoo"],
    ]);
    const gold = await repo.pricesFor(db, s.gold.id);
    expect(gold.map((p) => [p.date, p.price.toFixed()])).toEqual([
      ["2024-01-03", derivedGoldInrPerGram(D("2062.25"), D("83.3"), D("0.999")).times("1.15").toDecimalPlaces(2).toFixed()],
      ["2024-01-02", derivedGoldInrPerGram(D("2050.5"), D("83.21"), D("0.999")).times("1.15").toDecimalPlaces(2).toFixed()],
    ]);
    expect(await repo.pricesFor(db, s.us.id)).toEqual([]);

    // FX: USD/INR alone, the ledger's one foreign currency
    const fx = report.fx.map((r) => [r.base, r.quote, r.source, r.fetched]);
    expect(fx).toEqual([
      ["USD", "INR", "frankfurter", 4],
    ]);
    const latestFx = await latestFxRates(db);
    expect(latestFx.map((r) => `${r.base}/${r.quote}@${r.date}=${r.rate.toFixed()}:${r.source}`)).toEqual([
      "USD/INR@2024-01-05=83.12:frankfurter",
    ]);
    // FX backfill starts a week before the earliest transaction in the ledger.
    expect(http.calls.find((u) => u.includes("frankfurter"))).toContain("/2023-12-26..2024-01-08?from=USD&to=INR");

    const latest = await latestPrices(db);
    expect(latest).toHaveLength(4);
    expect(await getMarketSettings(db)).toMatchObject({ lastRefreshAt: "2024-01-08T12:00:00.000Z", lastFullRefreshAt: "2024-01-08T12:00:00.000Z", lastErrors: ["Sample Inc: Yahoo Finance: no prices"] });
    expect(progress.some((m) => m.includes("Sample Ltd: 4 prices from Yahoo Finance"))).toBe(true);
  });

  it("an account kept in another currency: its rate against INR and against the dollar", async () => {
    await repo.createAccount(db, { name: "Savings", institution: "Bank abroad", type: "bank", currency: "EUR", country: "DE" }).then((a) =>
      repo.createTransaction(db, { accountId: a.id, instrumentId: null, type: "DEPOSIT", tradeDate: "2024-01-02", quantity: null, price: null, amount: D(500), fees: D(0), taxes: D(0), currency: "EUR" }),
    );
    const report = await refreshMarketData(db, marketHttp(), { asOf: ASOF, sleep: noSleep });
    expect(report.errors).toEqual([]);
    expect((await latestFxRates(db)).map((r) => `${r.base}/${r.quote}@${r.date}=${r.rate.toFixed()}`)).toEqual(["EUR/INR@2024-01-05=90.97", "USD/EUR@2024-01-05=0.9138", "USD/INR@2024-01-05=83.12"]);
  });

  it("resumes from the latest stored day, and force re-fetches the whole range", async () => {
    const s = await seed();
    await refreshMarketData(db, marketHttp(), { asOf: ASOF, sleep: noSleep });
    const again = await refreshMarketData(db, marketHttp(), { asOf: "2024-01-10", sleep: noSleep, instrumentIds: [s.eq.id] });
    expect(again.fx).toEqual([]);
    expect(again.instruments).toHaveLength(1);
    expect(again.instruments[0]).toMatchObject({ from: "2024-01-08", to: "2024-01-10", fetched: 1 });
    const forced = await refreshMarketData(db, marketHttp(), { asOf: "2024-01-10", sleep: noSleep, instrumentIds: [s.eq.id], force: true });
    expect(forced.instruments[0]).toMatchObject({ from: "2023-12-27", fetched: 4 });
    // A partial run does not count as a full refresh.
    const settings = await getMarketSettings(db);
    expect(settings.lastRefreshAt).not.toBeNull();
    expect(settings.lastFullRefreshAt).not.toBe(settings.lastRefreshAt);
    // FX resumes the day after the last stored rate, so a second full run is a no-op for pairs that are current.
    const third = await refreshMarketData(db, marketHttp(), { asOf: "2024-01-05", sleep: noSleep });
    expect(third.fx.every((r) => r.skipped === "up-to-date")).toBe(true);
  });

  it("never overwrites a manual price, and manual overwrites a fetched one", async () => {
    const s = await seed();
    await refreshMarketData(db, marketHttp(), { asOf: ASOF, sleep: noSleep });
    const row = await addManualPrice(db, { instrumentId: s.eq.id, date: "2024-01-03", price: "999.5", currency: "inr" });
    expect(row).toMatchObject({ source: "manual", currency: "INR" });
    const report = await refreshMarketData(db, marketHttp(), { asOf: ASOF, sleep: noSleep, instrumentIds: [s.eq.id], force: true });
    expect(report.instruments[0]).toMatchObject({ fetched: 3 });
    const prices = await repo.pricesFor(db, s.eq.id);
    expect(prices.find((p) => p.date === "2024-01-03")).toMatchObject({ source: "manual" });
    expect(prices.find((p) => p.date === "2024-01-03")!.price.toFixed()).toBe("999.5");
    expect(prices.find((p) => p.date === "2024-01-05")).toMatchObject({ source: "yahoo" });

    expect(await removeManualPrice(db, s.eq.id, "2024-01-05")).toBe(false); // not manual
    expect(await removeManualPrice(db, s.eq.id, "2024-01-03")).toBe(true);
    expect((await repo.pricesFor(db, s.eq.id)).some((p) => p.date === "2024-01-03")).toBe(false);

    await expect(addManualPrice(db, { instrumentId: s.eq.id, date: "2024-13-01", price: "1", currency: "INR" })).rejects.toThrow(/Date must be a valid date/);
    await expect(addManualPrice(db, { instrumentId: s.eq.id, date: "2024-01-01", price: "0", currency: "INR" })).rejects.toThrow(/more than zero/);
    await expect(addManualPrice(db, { instrumentId: s.eq.id, date: "2024-01-01", price: "abc", currency: "INR" })).rejects.toThrow(/Price must be a number/);
    await expect(addManualPrice(db, { instrumentId: "nope", date: "2024-01-01", price: "1", currency: "INR" })).rejects.toThrow(/the instrument has been deleted/);
  });

  it("records per-instrument errors without aborting the run, and retries 429s", async () => {
    const s = await seed();
    const dead = await repo.createInstrument(db, { kind: "equity", name: "Delisted Co", symbol: "DEAD", exchange: "NSE", currency: "INR", assetClass: "equity", geography: "india" });
    let mfapiHits = 0;
    const base = marketHttp();
    const http = fakeHttp([
      { match: "api.mfapi.in/mf/100001", respond: () => (++mfapiHits < 3 ? response(429, "rate limited") : response(200, fixtureText("mfapi_like.json"))) },
      { match: "spages/NAVAll.txt", respond: () => response(200, "Scheme Code;ISIN Div Payout/ ISIN Growth;ISIN Div Reinvestment;Scheme Name;Net Asset Value;Date") },
      { match: "portal.amfiindia.com", respond: () => response(500, "oops") },
      { match: /./, respond: (url) => base(url) },
    ]);
    const slept: number[] = [];
    const report = await refreshMarketData(db, http, { asOf: ASOF, sleep: async (ms) => void slept.push(ms), delayMs: 0, retry: { baseDelayMs: 10 } });
    const by = new Map(report.instruments.map((r) => [r.instrumentId, r]));
    expect(by.get(s.mf.id)).toMatchObject({ source: "mfapi", fetched: 5 });
    expect(mfapiHits).toBe(3);
    // mfapi: two 429s → backoffs 10, 20. AMFI: 500 four times (1 + 3 retries) → 10, 20, 40, then give up.
    expect([...slept].sort((a, b) => a - b)).toEqual([10, 10, 20, 20, 40]);
    expect(http.calls.filter((u) => u.includes("portal.amfiindia.com") && !u.includes("NAVAll"))).toHaveLength(4);
    expect(by.get(s.mfIsin.id)!.error).toMatch(/AMFI: HTTP 500/);
    // the price source is named once, by the refresh; what it answered follows in its own words
    expect(by.get(dead.id)!.error).toBe("Yahoo Finance: Not Found: No data found, symbol may be delisted");
    expect(by.get(s.mfIsin.id)!.error).toMatch(/AMFI: HTTP 500 from portal\.amfiindia\.com: oops/);
    expect(by.get(s.mfIsin.id)!.error!.match(/AMFI/g)).toHaveLength(1);
    expect(by.get(s.eq.id)).toMatchObject({ fetched: 4 });
    expect(report.errors).toEqual([expect.stringMatching(/^Sample Liquid: /), expect.stringMatching(/^Delisted Co: /), expect.stringMatching(/^Sample Inc: /)]);
    expect((await getMarketSettings(db)).lastErrors).toHaveLength(3);
  });

  it("flags currencies Frankfurter does not publish instead of failing", async () => {
    await repo.createInstrument(db, { kind: "etf", name: "Weird", symbol: "WRD", currency: "AED", assetClass: "equity", geography: "global" });
    await repo.createInstrument(db, { kind: "equity", name: "Dirham thing", symbol: "DRH", currency: "AED", assetClass: "equity", geography: "global" });
    const report = await refreshMarketData(db, marketHttp(), { asOf: ASOF, sleep: noSleep });
    const aed = report.fx.find((r) => r.base === "AED");
    expect(aed?.error).toMatch(/not published/);
    expect(report.fx.find((r) => r.base === "USD" && r.quote === "INR")?.fetched).toBe(4);
  });

  it("an exchange rate that could not be fetched names its source once, and is kept by what it is about, never by its words", async () => {
    const base = marketHttp();
    // the rates' server answers with something that is no table of rates
    const http = fakeHttp([{ match: "frankfurter.app/", respond: () => response(200, "null") }, { match: /./, respond: (url) => base(url) }]);
    const report = await refreshMarketData(db, http, { asOf: ASOF, sleep: noSleep });
    const usd = report.fx.find((r) => r.base === "USD" && r.quote === "INR")!;
    expect(usd.error).toBe("Frankfurter: the answer was not in the form expected");
    expect(report.errors).toContain("Exchange rate USD/INR: Frankfurter: the answer was not in the form expected");
    const kept = await getMarketSettings(db);
    expect(kept.lastErrorsOf).toEqual(kept.lastErrors.map(() => "fx"));
    // a refresh of the rates that works takes its own old lines away, whatever language they were written in
    await refreshMarketData(db, marketHttp(), { asOf: ASOF, sleep: noSleep });
    expect((await getMarketSettings(db)).lastErrors).toEqual([]);
  });
});

describe("a listing the leading source has only from its later days", () => {
  it("the days before its first close come from a later source that serves them, never over a day the leading one served", async () => {
    const i = await repo.createInstrument(db, { kind: "equity", name: "Sample Ltd", symbol: "SAMPLE", exchange: "NSE", currency: "INR", assetClass: "equity", geography: "india" });
    const broker = await repo.createAccount(db, { name: "Demat", institution: "Broker", type: "broker", currency: "INR", country: "IN" });
    await repo.createTransaction(db, { accountId: broker.id, instrumentId: i.id, type: "BUY", tradeDate: "2024-01-08", quantity: D(1), price: D(100), amount: D(100), fees: D(0), taxes: D(0), currency: "INR" });
    const days = ["2024-01-01", "2024-01-02", "2024-01-03", "2024-01-04", "2024-01-05", "2024-01-08"];
    const source = (id: string, price: number, first: string, fillsEarlierDays: boolean): PriceSource => ({
      id,
      fillsEarlierDays,
      supports: () => true,
      fetchDaily: async (_, from, to) => ({ points: days.filter((d) => d >= first && d >= from && d <= to).map((date) => ({ date, price: D(price), currency: "INR" })) }),
    });
    const sources = [source("leading", 100, "2024-01-04", false), source("no-history", 1, "2024-01-01", false), source("older-days", 90, "2024-01-01", true)];
    await refreshMarketData(db, marketHttp(), { asOf: ASOF, sleep: noSleep, sources });
    expect((await repo.pricesFor(db, i.id)).map((p) => [p.date, p.price.toFixed(), p.source]).sort()).toEqual([
      ["2024-01-01", "90", "older-days"],
      ["2024-01-02", "90", "older-days"],
      ["2024-01-03", "90", "older-days"],
      ["2024-01-04", "100", "leading"],
      ["2024-01-05", "100", "leading"],
      ["2024-01-08", "100", "leading"],
    ]);
  });
});

describe("splits from the feed", () => {
  it("stores the splits a source reports, remembers from when its events are known, and fetches the whole history once for an instrument without that memo", async () => {
    const s = await seed();
    const first = await refreshMarketData(db, marketHttp(), { asOf: ASOF, sleep: noSleep, instrumentIds: [s.eq.id], fx: false });
    const eq = first.instruments.find((r) => r.instrumentId === s.eq.id)!;
    expect([eq.from, eq.splitsStored]).toEqual(["2023-12-27", 1]);
    expect((await repo.allCorporateActions(db)).map((c) => [c.instrumentId, c.date, c.ratio, c.source])).toEqual([[s.eq.id, "2024-01-08", "2:1", "yahoo"]]);
    expect((await getMarketSettings(db)).eventsFrom).toEqual({ [s.eq.id]: "2023-12-27" });
    expect(first.notes.join("\n")).toContain("1 split or bonus reported by Yahoo Finance (2:1 on 8 Jan 2024)");
    // the next refresh is incremental and stores nothing new
    const second = await refreshMarketData(db, marketHttp(), { asOf: ASOF, sleep: noSleep, instrumentIds: [s.eq.id], fx: false });
    expect(second.instruments[0]).toMatchObject({ from: "2024-01-08", splitsStored: 0 });
    // a memo that starts later than the ledger now does (an older tradebook arrived) brings the whole history back once
    await repo.createTransaction(db, { accountId: (await repo.listAccounts(db))[0]!.id, instrumentId: s.eq.id, type: "BUY", tradeDate: "2023-11-01", quantity: D(1), price: D(90), amount: D(90), fees: D(0), taxes: D(0), currency: "INR" });
    const third = await refreshMarketData(db, marketHttp(), { asOf: ASOF, sleep: noSleep, instrumentIds: [s.eq.id], fx: false });
    expect(third.instruments[0]).toMatchObject({ from: "2023-10-25", splitsStored: 0 });
    expect((await getMarketSettings(db)).eventsFrom).toEqual({ [s.eq.id]: "2023-10-25" });
    // sources that report no events (mfapi) leave no memo and store nothing
    const mf = await refreshMarketData(db, marketHttp(), { asOf: ASOF, sleep: noSleep, instrumentIds: [s.mf.id], fx: false });
    expect(mf.instruments[0]!.splitsStored).toBe(0);
    expect((await getMarketSettings(db)).eventsFrom).toEqual({ [s.eq.id]: "2023-10-25" });
    // re-fetching the whole history leaves the traded prices as they were: nothing is multiplied twice
    await refreshMarketData(db, marketHttp(), { asOf: ASOF, sleep: noSleep, instrumentIds: [s.eq.id], fx: false, force: true });
    expect((await repo.pricesFor(db, s.eq.id)).find((p) => p.date === "2024-01-05")!.price.toFixed()).toBe("206.5");
  });

  it("a split the feed no longer lists inside the window it served is removed, and one outside the window stays", async () => {
    const s = await seed();
    await repo.upsertCorporateActions(db, s.eq.id, "yahoo", [{ date: "2024-01-04", ratio: "2:1" }, { date: "2019-06-01", ratio: "3:1" }]);
    const r = await refreshMarketData(db, marketHttp(), { asOf: ASOF, sleep: noSleep, instrumentIds: [s.eq.id], fx: false });
    expect(r.instruments[0]).toMatchObject({ splitsStored: 1, splitsRemoved: 1 });
    expect((await repo.allCorporateActions(db)).map((c) => `${c.date} ${c.ratio}`)).toEqual(["2019-06-01 3:1", "2024-01-08 2:1"]);
    expect(r.notes.join("\n")).toContain("no longer lists 2:1 on 4 Jan 2024");
    // and the prices are un-adjusted by the splits that stand: once, by the 2:1 of 2024-01-08
    expect((await repo.pricesFor(db, s.eq.id)).find((p) => p.date === "2024-01-05")!.price.toFixed()).toBe("206.5");
  });
});

describe("a split the feed withdraws", () => {
  it("rebuilds the holdings of the instrument whose only split went, so its SPLIT row goes too", async () => {
    const { reconstructAfterSplits } = await import("@/core/holdings/reconstruct");
    const s = await seed();
    const broker = (await repo.listAccounts(db)).find((a) => a.type === "broker")!;
    await repo.upsertCorporateActions(db, s.eq.id, "yahoo", [{ date: "2024-01-05", ratio: "3:1" }]);
    await reconstructAfterSplits(db, ASOF);
    const held = async () => (await repo.allTransactions(db)).filter((t) => t.accountId === broker.id && t.instrumentId === s.eq.id && t.type === "SPLIT").length;
    expect(await held()).toBe(1);
    // the feed now lists its split on 2024-01-08 (and a dividend): the stored 2024-01-05 one is withdrawn
    const r = await refreshMarketData(db, marketHttp(), { asOf: ASOF, sleep: noSleep, instrumentIds: [s.eq.id], fx: false, force: true });
    expect(r.instruments[0]).toMatchObject({ splitsRemoved: 1, splitsStored: 1 });
    await reconstructAfterSplits(db, ASOF, r.instruments.filter((x) => (x.splitsRemoved ?? 0) > 0).map((x) => x.instrumentId));
    const rows = (await repo.allTransactions(db)).filter((t) => t.instrumentId === s.eq.id && t.type === "SPLIT");
    expect(rows.map((t) => t.tradeDate)).toEqual(["2024-01-08"]);
  });
});

describe("feed errors", () => {
  it("drops a short run of closes far from both neighbours, and a stored copy of it; a split that does not revert stays", async () => {
    const { glitchDates } = await import("./util");
    const pts = (xs: [string, string][]) => xs.map(([date, p]) => ({ date, price: D(p) }));
    expect(glitchDates(pts([["2019-12-17", "33.503"], ["2019-12-18", "33.596"], ["2019-12-19", "0.3355"], ["2019-12-20", "0.3365"], ["2019-12-23", "33.65"]]))).toEqual(["2019-12-19", "2019-12-20"]);
    // a split: the level never comes back
    expect(glitchDates(pts([["2023-02-10", "500"], ["2023-02-13", "122"], ["2023-02-14", "118"], ["2023-02-15", "110"], ["2023-02-16", "112"], ["2023-02-17", "111"], ["2023-02-20", "115"]]))).toEqual([]);
    // a real crash that recovers only partly is not an error either
    expect(glitchDates(pts([["2020-03-20", "100"], ["2020-03-23", "30"], ["2020-03-24", "40"], ["2020-03-25", "60"]]))).toEqual([]);
  });
});

describe("physical gold (gold_physical)", () => {
  it("is priced per gram at its purity, 24 carat unless it says otherwise", async () => {
    const { goldPurityFor } = await import("./sources/gold");
    const mk = (identifiers: Record<string, string>, manualValued = false) => ({ kind: "gold_physical", identifiers, manualValued }) as unknown as Parameters<typeof goldPurityFor>[0];
    expect(goldPurityFor(mk({}))!.toFixed(3)).toBe("0.999");
    expect(goldPurityFor(mk({ gold: "22k" }))!.toFixed(3)).toBe("0.916");
    expect(goldPurityFor(mk({ gold: "18k" }))!.toFixed(3)).toBe("0.750");
    // marked manually valued: its own valuations, never the feed
    expect(goldPurityFor(mk({}, true))).toBeNull();
  });
});
