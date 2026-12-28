// Prices fetch themselves, one refresh at a time; and a snapshot is saved on final prices.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import type { Db } from "@/core/db/drizzle";
import type { Instrument } from "@/core/db/schema";
import { D } from "@/core/model/decimal";
import type { IsoDate } from "@/core/model/dates";
import * as repo from "@/core/repo";
import { commitImport } from "@/core/importers/commit";
import { indmoneyUsStocks } from "@/core/importers/indmoney/usStocks";
import { instrumentIdLookup, resolveInstruments } from "@/core/importers/resolve";
import { fixtureBytes } from "@/core/importers/bespoke/testing";
import { createSidePocketInstrument, instrumentsReachedByEvents, saveFundEvent } from "@/core/fundevents";
import { createRefreshRunner, instrumentsNeedingPrices, instrumentsToCheckAfterImport, refetchAfterEdit, RefreshDropped, RefreshRunner } from "./autofetch";
import { lastCompleteDay } from "./closes";
import { getMarketSettings, refreshMarketData, refreshNeededForFinalPrices, type RefreshOptions, type RefreshReport } from "./refresh";
import { fakeHttp, fixtureText, response, type Route } from "./testutil";

let db: Db;
let close: () => void;

beforeEach(async () => {
  const t = await testDb();
  db = t.db;
  close = t.close;
});
afterEach(() => close());

const noSleep = async () => undefined;

/** A Yahoo chart body with these closes. */
function yahooChart(symbol: string, currency: string, closes: [IsoDate, number][]): string {
  const result = { meta: { currency, symbol, gmtoffset: 0 }, timestamp: closes.map(([d]) => Date.parse(`${d}T14:30:00Z`) / 1000), indicators: { quote: [{ close: closes.map(([, c]) => c) }] } };
  return JSON.stringify({ chart: { result: [result], error: null } });
}

const frankfurter: Route = {
  match: "frankfurter.app/",
  respond: (url) => {
    const q = new URL(url).searchParams;
    return response(200, fixtureText(`frankfurter_${q.get("from")!.toLowerCase()}_${q.get("to")!.toLowerCase()}_like.json`));
  },
};

/** The app's runner over the core refresh, with the fake network. */
const runnerFor = (http: ReturnType<typeof fakeHttp>, asOf: IsoDate) => createRefreshRunner(db, (opts) => refreshMarketData(db, http, { ...opts, asOf, sleep: noSleep, delayMs: 0 }));

describe("instrumentsNeedingPrices", () => {
  it("picks, of the ids given, the instruments a feed can price that have no feed price yet", async () => {
    const base = { currency: "INR", geography: "india" as const };
    const stock = await repo.createInstrument(db, { ...base, kind: "equity", name: "Sample Ltd", symbol: "SAMPLE", exchange: "NSE", assetClass: "equity" });
    const priced = await repo.createInstrument(db, { ...base, kind: "mf", name: "Priced Fund", assetClass: "equity", identifiers: { amfi: "100001" } });
    const byHand = await repo.createInstrument(db, { ...base, kind: "mf", name: "Fund priced by hand once", assetClass: "equity", identifiers: { amfi: "100002" } });
    const gold = await repo.createInstrument(db, { ...base, kind: "gold_physical", name: "Gold coin", assetClass: "gold" });
    const valued = await repo.createInstrument(db, { ...base, kind: "equity", name: "Valued by hand", symbol: "VAL", exchange: "NSE", assetClass: "equity", manualValued: true });
    const deposit = await repo.createInstrument(db, { ...base, kind: "fd", name: "Bank FD", assetClass: "debt", priceSource: "accrual" });
    const bond = await repo.createInstrument(db, { ...base, kind: "bond", name: "Accruing bond", symbol: "BONDX", assetClass: "debt", priceSource: "accrual" });
    const noFeed = await repo.createInstrument(db, { ...base, kind: "bond", name: "Odd bond", assetClass: "debt" });
    const notAsked = await repo.createInstrument(db, { ...base, kind: "equity", name: "Not asked", symbol: "OTHER", exchange: "NSE", assetClass: "equity" });
    await repo.upsertPrices(db, [
      { instrumentId: priced.id, date: "2024-01-05", price: D(10), currency: "INR", source: "mfapi" },
      { instrumentId: byHand.id, date: "2024-01-05", price: D(10), currency: "INR", source: "manual" },
      { instrumentId: bond.id, date: "2024-01-05", price: D(100), currency: "INR", source: "accrual" },
    ]);
    // the priced fund's series reaches back to a week before its purchase: it needs nothing earlier
    const folio = await repo.createAccount(db, { name: "Folios", institution: "Registrar", type: "mf_folio_set", currency: "INR", country: "IN" });
    await repo.createTransaction(db, { accountId: folio.id, instrumentId: priced.id, type: "BUY", tradeDate: "2024-01-12", quantity: D(1), price: D(10), amount: D(10), fees: D(0), taxes: D(0), currency: "INR" });
    const ids = [stock, priced, byHand, gold, valued, deposit, bond, noFeed].map((i) => i.id);
    expect((await instrumentsNeedingPrices(db, ids)).map((n) => n.instrument.name).sort()).toEqual(["Fund priced by hand once", "Gold coin", "Sample Ltd"]);
    // one not among the ids is left alone, though it would qualify
    expect((await instrumentsNeedingPrices(db, [notAsked.id])).map((n) => n.instrument.name)).toEqual(["Not asked"]);
  });
});

describe("prices fetch themselves", () => {
  it("an import that brings new instruments ends with them priced", async () => {
    const account = await repo.createAccount(db, { name: "US stocks", institution: "INDmoney", type: "broker", currency: "USD", country: "IN" });
    const parsed = await indmoneyUsStocks.parse({ filename: "us_stocks_like.csv", bytes: fixtureBytes("indmoney", "us_stocks_like.csv") }, { accountCurrency: "USD" });
    const resolved = await resolveInstruments(db, parsed.instrumentsSeen, indmoneyUsStocks.id);
    await commitImport(db, {
      source: indmoneyUsStocks.id,
      accountId: account.id,
      currency: "USD",
      filename: "us_stocks_like.csv",
      sha256: "us",
      storedPath: null,
      params: {},
      fresh: parsed.rows.map((row, i) => ({ row, hash: `us-${i}` })),
      checkpoint: null,
      instrumentIdFor: instrumentIdLookup(resolved),
    });
    const ids = await instrumentsToCheckAfterImport(db);
    const imported = (await repo.listInstruments(db)).filter((i) => ids.includes(i.id));
    expect(imported.map((i) => i.symbol).sort()).toEqual(["DEMO", "SMPL", "XMPL"]);

    const closes: [IsoDate, number][] = [["2024-01-12", 180], ["2024-01-16", 185.5], ["2024-03-06", 170.25]];
    const http = fakeHttp([
      { match: "/chart/SMPL?", respond: () => response(200, yahooChart("SMPL", "USD", closes)) },
      { match: "/chart/DEMO?", respond: () => response(200, yahooChart("DEMO", "USD", closes)) },
      { match: "/chart/XMPL?", respond: () => response(200, yahooChart("XMPL", "USD", closes)) },
      frankfurter,
    ]);
    const report = await runnerFor(http, "2024-03-08").fetchMissing(ids);
    expect(report?.errors).toEqual([]);
    // each from a week before its first purchase (XMPL was first bought in March)
    const dates = async (symbol: string) => (await repo.pricesFor(db, imported.find((i) => i.symbol === symbol)!.id)).map((p) => p.date).sort();
    expect(await dates("SMPL")).toEqual(["2024-01-12", "2024-01-16", "2024-03-06"]);
    expect(await dates("DEMO")).toEqual(["2024-01-12", "2024-01-16", "2024-03-06"]);
    expect(await dates("XMPL")).toEqual(["2024-03-06"]);
    expect(await instrumentsNeedingPrices(db, ids)).toEqual([]);
  });

  it("an instrument created by hand after a Refresh all gets priced (physical gold, valued at cost before)", async () => {
    const broker = await repo.createAccount(db, { name: "Demat", institution: "Broker", type: "broker", currency: "INR", country: "IN" });
    const locker = await repo.createAccount(db, { name: "Locker", institution: "Home", type: "physical", currency: "INR", country: "IN" });
    const stock = await repo.createInstrument(db, { kind: "equity", name: "Sample Ltd", symbol: "SAMPLE", exchange: "NSE", currency: "INR", assetClass: "equity", geography: "india" });
    await repo.createTransaction(db, { accountId: broker.id, instrumentId: stock.id, type: "BUY", tradeDate: "2024-01-03", quantity: D(10), price: D(101.5), amount: D(1015), fees: D(0), taxes: D(0), currency: "INR" });
    const http = fakeHttp([
      { match: "/chart/SAMPLE.NS?", respond: () => response(200, fixtureText("yahoo_chart_like.json")) },
      { match: "/chart/GC%3DF?", respond: () => response(200, fixtureText("yahoo_gcf_like.json")) },
      frankfurter,
    ]);
    await refreshMarketData(db, http, { asOf: "2024-01-08", sleep: noSleep, delayMs: 0 });

    // + Instrument: a gold coin, then its purchase
    const gold = await repo.createInstrument(db, { kind: "gold_physical", name: "Gold coin 24k", currency: "INR", assetClass: "gold", geography: "india" });
    await repo.createTransaction(db, { accountId: locker.id, instrumentId: gold.id, type: "BUY", tradeDate: "2024-01-02", quantity: D(10), price: D(6300), amount: D(63000), fees: D(0), taxes: D(0), currency: "INR" });
    expect(await repo.pricesFor(db, gold.id)).toEqual([]);
    const report = await runnerFor(http, "2024-01-08").fetchMissing([gold.id]);
    expect(report?.instruments.map((r) => r.instrumentId)).toEqual([gold.id]);
    expect((await repo.pricesFor(db, gold.id)).map((p) => p.date).sort()).toEqual(["2024-01-02", "2024-01-03"]);
  });

  it("an edit fetches the whole history again only when what prices the instrument changed", () => {
    const mk = (over: Partial<Instrument>) =>
      ({ id: "i", name: "X", kind: "equity", symbol: "SAMPLE", exchange: "NSE", geography: "india", isin: null, currency: "INR", identifiers: {}, priceSource: null, manualValued: false, ...over }) as unknown as Instrument;
    const stock = mk({});
    expect(refetchAfterEdit(stock, mk({ identifiers: { yahoo: "SAMPLE2.NS" } }))).toBe(true);
    expect(refetchAfterEdit(stock, mk({ exchange: "BSE" }))).toBe(true);
    expect(refetchAfterEdit(stock, mk({ name: "Renamed" }))).toBe(false);
    expect(refetchAfterEdit(stock, mk({ manualValued: true }))).toBe(false);
    const fund = mk({ kind: "mf", symbol: null, identifiers: { amfi: "100001" } });
    expect(refetchAfterEdit(fund, mk({ kind: "mf", symbol: null, identifiers: { amfi: "100002" } }))).toBe(true);
    // a gold purity is not a change of feed
    const coin = mk({ kind: "gold_physical", symbol: null, identifiers: { gold: "24k" } });
    expect(refetchAfterEdit(coin, mk({ kind: "gold_physical", symbol: null, identifiers: { gold: "22k" } }))).toBe(false);
    // a feed where there was none
    expect(refetchAfterEdit(mk({ kind: "bond", symbol: null }), mk({ kind: "equity" }))).toBe(true);
  });

  it("an edited feed's re-fetch replaces the old feed's prices; those entered by hand or accrued stay", async () => {
    const stock = await repo.createInstrument(db, { kind: "equity", name: "Sample Ltd", symbol: "OLDSYM", exchange: "NSE", currency: "INR", assetClass: "equity", geography: "india" });
    await repo.upsertPrices(db, [
      { instrumentId: stock.id, date: "2023-12-01", price: D(50), currency: "INR", source: "yahoo" },
      { instrumentId: stock.id, date: "2024-01-03", price: D(51), currency: "INR", source: "yahoo" },
      { instrumentId: stock.id, date: "2023-12-15", price: D(55), currency: "INR", source: "manual" },
      { instrumentId: stock.id, date: "2023-12-20", price: D(56), currency: "INR", source: "accrual" },
      { instrumentId: stock.id, date: "2023-11-01", price: D(49), currency: "INR", source: "gold" }, // a retired feed's row
    ]);
    const after = await repo.updateInstrument(db, stock.id, { identifiers: { yahoo: "NEWSYM.NS" } });
    expect(refetchAfterEdit(stock, after)).toBe(true);
    const http = fakeHttp([{ match: "/chart/NEWSYM.NS?", respond: () => response(200, yahooChart("NEWSYM.NS", "INR", [["2024-01-03", 101], ["2024-01-05", 103]])) }]);
    await refreshMarketData(db, http, { asOf: "2024-01-08", sleep: noSleep, delayMs: 0, instrumentIds: [stock.id], force: true, replaceFeedPrices: true, fx: false });
    expect((await repo.pricesFor(db, stock.id)).map((p) => `${p.date} ${p.price.toFixed()} ${p.source}`).sort()).toEqual([
      "2023-12-15 55 manual",
      "2023-12-20 56 accrual",
      "2024-01-03 101 yahoo",
      "2024-01-05 103 yahoo",
    ]);
  });

  it("a run for a few instruments keeps the error lines of the others", async () => {
    const a = await repo.createInstrument(db, { kind: "equity", name: "Gone Ltd", symbol: "GONE", exchange: "NSE", currency: "INR", assetClass: "equity", geography: "india" });
    const b = await repo.createInstrument(db, { kind: "equity", name: "Sample Ltd", symbol: "SAMPLE", exchange: "NSE", currency: "INR", assetClass: "equity", geography: "india" });
    const http = fakeHttp([{ match: "/chart/SAMPLE.NS?", respond: () => response(200, fixtureText("yahoo_chart_like.json")) }, frankfurter]);
    await refreshMarketData(db, http, { asOf: "2024-01-08", sleep: noSleep, delayMs: 0 });
    expect((await getMarketSettings(db)).lastErrors).toEqual([expect.stringMatching(/^Gone Ltd: /)]);
    await refreshMarketData(db, http, { asOf: "2024-01-08", sleep: noSleep, delayMs: 0, instrumentIds: [b.id] });
    expect((await getMarketSettings(db)).lastErrors).toEqual([expect.stringMatching(/^Gone Ltd: /)]);
    // its own run replaces its line
    await refreshMarketData(db, fakeHttp([{ match: "/chart/GONE.NS?", respond: () => response(200, fixtureText("yahoo_chart_like.json")) }]), { asOf: "2024-01-08", sleep: noSleep, delayMs: 0, instrumentIds: [a.id] });
    expect((await getMarketSettings(db)).lastErrors).toEqual([]);
  });

  it("whose line a run replaces is known by what the line is about, not by reading it: an instrument renamed since, another whose name begins the same", async () => {
    const a = await repo.createInstrument(db, { kind: "equity", name: "Gone Ltd", symbol: "GONE", exchange: "NSE", currency: "INR", assetClass: "equity", geography: "india" });
    const longer = await repo.createInstrument(db, { kind: "equity", name: "Gone Ltd: partly paid", symbol: "GONEPP", exchange: "NSE", currency: "INR", assetClass: "equity", geography: "india" });
    await refreshMarketData(db, fakeHttp([frankfurter]), { asOf: "2024-01-08", sleep: noSleep, delayMs: 0 });
    expect(await getMarketSettings(db)).toMatchObject({ lastErrors: [expect.stringMatching(/^Gone Ltd: Yahoo Finance: /), expect.stringMatching(/^Gone Ltd: partly paid: /)], lastErrorsOf: [a.id, longer.id] });
    // renamed after it failed: its line still goes with its own run, and the other's, whose name its old one begins, stays
    await repo.updateInstrument(db, a.id, { name: "Back Ltd" });
    await refreshMarketData(db, fakeHttp([{ match: "/chart/GONE.NS?", respond: () => response(200, fixtureText("yahoo_chart_like.json")) }]), { asOf: "2024-01-08", sleep: noSleep, delayMs: 0, instrumentIds: [a.id] });
    expect(await getMarketSettings(db)).toMatchObject({ lastErrors: [expect.stringMatching(/^Gone Ltd: partly paid: /)], lastErrorsOf: [longer.id] });
  });

  it("lines saved before each carried what it is about are still replaced by the run that covers them", async () => {
    const a = await repo.createInstrument(db, { kind: "equity", name: "Gone Ltd", symbol: "GONE", exchange: "NSE", currency: "INR", assetClass: "equity", geography: "india" });
    await repo.setSetting(db, "market", { lastRefreshAt: null, lastFullRefreshAt: null, lastErrors: ["Gone Ltd: yahoo: HTTP 404", "Other Ltd: yahoo: no data", "FX AED/INR: AED/INR is not published by frankfurter; enter rates manually"] });
    await refreshMarketData(db, fakeHttp([{ match: "/chart/GONE.NS?", respond: () => response(200, fixtureText("yahoo_chart_like.json")) }]), { asOf: "2024-01-08", sleep: noSleep, delayMs: 0, instrumentIds: [a.id] });
    expect((await getMarketSettings(db)).lastErrors).toEqual(["Other Ltd: yahoo: no data", "FX AED/INR: AED/INR is not published by frankfurter; enter rates manually"]);
    // a full run starts the list afresh
    await refreshMarketData(db, fakeHttp([{ match: "/chart/GONE.NS?", respond: () => response(200, fixtureText("yahoo_chart_like.json")) }, frankfurter]), { asOf: "2024-01-08", sleep: noSleep, delayMs: 0 });
    expect(await getMarketSettings(db)).toMatchObject({ lastErrors: [], lastErrorsOf: [] });
  });
});

describe("earlier history, after an import", () => {
  const HEADER = "Date,Transaction Type,Ticker,Company,Quantity,Price (USD),Amount (USD),Exchange Rate,Amount (INR)";
  const closes: [IsoDate, number][] = [["2024-01-12", 180], ["2024-01-16", 185.5], ["2024-03-01", 172], ["2024-03-06", 170.25]];

  async function importCsv(accountId: string, name: string, lines: string[]) {
    const bytes = new TextEncoder().encode([HEADER, ...lines].join("\n"));
    const parsed = await indmoneyUsStocks.parse({ filename: name, bytes }, { accountCurrency: "USD" });
    const resolved = await resolveInstruments(db, parsed.instrumentsSeen, indmoneyUsStocks.id);
    const fresh = parsed.rows.map((row, i) => ({ row, hash: `${name}-${i}` }));
    await commitImport(db, { source: indmoneyUsStocks.id, accountId, currency: "USD", filename: name, sha256: name, storedPath: null, params: {}, fresh, checkpoint: null, instrumentIdFor: instrumentIdLookup(resolved) });
    return instrumentsToCheckAfterImport(db);
  }

  it("a tradebook whose trades predate the stored prices gets the history fetched back to a week before its first trade", async () => {
    const account = await repo.createAccount(db, { name: "US stocks", institution: "INDmoney", type: "broker", currency: "USD", country: "IN" });
    const http = fakeHttp([{ match: "/chart/SMPL?", respond: () => response(200, yahooChart("SMPL", "USD", closes)) }, frankfurter]);
    const runner = runnerFor(http, "2024-03-08");
    // March's file first: priced from a week before its trade
    const march = await importCsv(account.id, "march.csv", ["06 Mar 2024,Buy,SMPL,Sample Corp,2.0,170.25,340.50,,"]);
    await runner.fetchMissing(march);
    const smpl = (await repo.listInstruments(db)).find((i) => i.symbol === "SMPL")!;
    expect((await repo.pricesFor(db, smpl.id)).map((p) => p.date).sort()).toEqual(["2024-03-01", "2024-03-06"]);
    expect(await instrumentsNeedingPrices(db, march)).toEqual([]);

    // then January's: the same instrument, now held from January
    const january = await importCsv(account.id, "january.csv", ["16 Jan 2024,Buy,SMPL,Sample Corp,1.2345,185.50,229.00,,"]);
    expect(january).toEqual([smpl.id]);
    expect((await instrumentsNeedingPrices(db, january)).map((n) => [n.instrument.symbol, n.earlier])).toEqual([["SMPL", true]]);
    http.calls.length = 0;
    const report = await runner.fetchMissing(january);
    expect(report?.instruments[0]).toMatchObject({ instrumentId: smpl.id, from: "2024-01-09" });
    expect(http.calls.find((u) => u.includes("/chart/SMPL?"))).toContain(`period1=${Date.parse("2024-01-09T00:00:00Z") / 1000}`);
    expect((await repo.pricesFor(db, smpl.id)).map((p) => p.date).sort()).toEqual(["2024-01-12", "2024-01-16", "2024-03-01", "2024-03-06"]);
    // asked once: the refresh recorded the backfill, so the same predicate now says no
    expect(await instrumentsNeedingPrices(db, january)).toEqual([]);
  });

  it("a feed with nothing older is asked once, not after every import", async () => {
    const account = await repo.createAccount(db, { name: "US stocks", institution: "INDmoney", type: "broker", currency: "USD", country: "IN" });
    const http = fakeHttp([{ match: "/chart/SMPL?", respond: () => response(200, yahooChart("SMPL", "USD", closes.slice(2))) }, frankfurter]);
    const runner = runnerFor(http, "2024-03-08");
    await runner.fetchMissing(await importCsv(account.id, "march.csv", ["06 Mar 2024,Buy,SMPL,Sample Corp,2.0,170.25,340.50,,"]));
    const january = await importCsv(account.id, "january.csv", ["16 Jan 2024,Buy,SMPL,Sample Corp,1.2345,185.50,229.00,,"]);
    expect(await runner.fetchMissing(january)).not.toBeNull();
    // the feed starts in March whatever is asked: still after the history wanted, but already asked from there
    expect((await repo.pricesFor(db, january[0]!)).map((p) => p.date).sort()).toEqual(["2024-03-01", "2024-03-06"]);
    expect(await instrumentsNeedingPrices(db, january)).toEqual([]);
    expect(await runner.fetchMissing(january)).toBeNull();
  });

  it("after any import every instrument is checked: one the file never named, now held from earlier, gets its earlier history", async () => {
    const account = await repo.createAccount(db, { name: "US stocks", institution: "INDmoney", type: "broker", currency: "USD", country: "IN" });
    const http = fakeHttp([{ match: "/chart/SMPL?", respond: () => response(200, yahooChart("SMPL", "USD", closes)) }, frankfurter]);
    const runner = runnerFor(http, "2024-03-08");
    await runner.fetchMissing(await importCsv(account.id, "march.csv", ["06 Mar 2024,Buy,SMPL,Sample Corp,2.0,170.25,340.50,,"]));
    const smpl = (await repo.listInstruments(db)).find((i) => i.symbol === "SMPL")!;
    // a rebuild dates a holding of it earlier (a row of no batch of the next file), and the next file names only another share
    await repo.createTransaction(db, { accountId: account.id, instrumentId: smpl.id, type: "DEPOSIT", tradeDate: "2024-01-16", quantity: D(1), price: D(185.5), amount: D(185.5), fees: D(0), taxes: D(0), currency: "USD" });
    const checked = await importCsv(account.id, "demo.csv", ["06 Mar 2024,Buy,DEMO,Demo Technologies Inc,0.5,402.20,201.10,,"]);
    expect((await instrumentsNeedingPrices(db, checked)).map((n) => [n.instrument.symbol, n.earlier]).sort()).toEqual([["DEMO", false], ["SMPL", true]]);
  });
});

describe("instruments created by fund events", () => {
  async function folioWithFund() {
    const folio = await repo.createAccount(db, { name: "Folios", institution: "Sample Registrar", type: "mf_folio_set", currency: "INR", country: "IN" });
    const fund = await repo.createInstrument(db, { kind: "mf", name: "Acme Income Fund", isin: "INF000A01AA1", currency: "INR", assetClass: "debt", geography: "india" });
    await repo.createTransaction(db, { accountId: folio.id, instrumentId: fund.id, type: "BUY", tradeDate: "2023-11-01", quantity: D(100), price: D(10), amount: D(1000), fees: D(0), taxes: D(0), currency: "INR" });
    // the main fund is priced already, from a week before its purchase
    await repo.upsertPrices(db, [{ instrumentId: fund.id, date: "2023-10-25", price: D(10), currency: "INR", source: "amfi" }]);
    return { folio, fund };
  }
  const portal: Route = { match: "portal.amfiindia.com", respond: () => response(200, fixtureText("amfi_navhistory_like.txt")) };

  it("a side pocket's new instrument is priced after the event is saved", async () => {
    const { folio, fund } = await folioWithFund();
    const side = await createSidePocketInstrument(db, fund, { name: "Acme Income Fund Segregated Portfolio", isin: "INF000A01011" });
    await saveFundEvent(db, { kind: "side_pocket", instrumentId: fund.id, accountId: folio.id, date: "2024-01-03", note: null, params: { sideInstrumentId: side.id, units: null, navSide: "3", navTotal: "12" } });
    const reached = await instrumentsReachedByEvents(db, fund.id);
    expect(reached.sort()).toEqual([fund.id, side.id].sort());
    expect((await instrumentsNeedingPrices(db, reached)).map((n) => [n.instrument.id, n.earlier])).toEqual([[side.id, false]]);
    await runnerFor(fakeHttp([portal]), "2024-01-08").fetchMissing(reached);
    expect((await repo.pricesFor(db, side.id)).map((p) => p.date).sort()).toEqual(["2024-01-03", "2024-01-04", "2024-01-05"]);
  });

  it("a merger's scheme, now held from the merger, gets its earlier history", async () => {
    const { folio, fund } = await folioWithFund();
    const target = await repo.createInstrument(db, { kind: "mf", name: "Acme Dynamic Bond Fund", isin: "INF000A01011", currency: "INR", assetClass: "debt", geography: "india" });
    await repo.createTransaction(db, { accountId: folio.id, instrumentId: target.id, type: "BUY", tradeDate: "2024-01-03", quantity: D(1), price: D(80), amount: D(80), fees: D(0), taxes: D(0), currency: "INR" });
    const runner = runnerFor(fakeHttp([portal]), "2024-01-08");
    await runner.fetchMissing([target.id]);
    expect(await instrumentsNeedingPrices(db, [target.id])).toEqual([]);
    await saveFundEvent(db, { kind: "merger", instrumentId: fund.id, accountId: folio.id, date: "2023-11-15", note: null, params: { toInstrumentId: target.id, ratio: "0.125" } });
    const reached = await instrumentsReachedByEvents(db, fund.id);
    expect((await instrumentsNeedingPrices(db, reached)).map((n) => [n.instrument.id, n.earlier])).toEqual([[target.id, true]]);
    const report = await runner.fetchMissing(reached);
    expect(report?.instruments.find((r) => r.instrumentId === target.id)).toMatchObject({ from: "2023-11-08" });
    expect(await instrumentsNeedingPrices(db, reached)).toEqual([]);
  });
});

describe("one refresh at a time", () => {
  /** A fake refresh that holds until released, counting how many run at once. */
  function fakeRuns() {
    const calls: RefreshOptions[] = [];
    const release: (() => void)[] = [];
    let running = 0;
    let most = 0;
    const run = async (opts: RefreshOptions): Promise<RefreshReport> => {
      calls.push(opts);
      most = Math.max(most, ++running);
      await new Promise<void>((r) => release.push(r));
      running--;
      return { asOf: "2024-01-08", startedAt: "", finishedAt: "", instruments: (opts.instrumentIds ?? []).map((id) => ({ instrumentId: id, name: id, source: "x", fetched: 1, from: "2024-01-01", to: "2024-01-08" })), fx: [], errors: [], notes: [], incompleteHistory: [] };
    };
    const tick = () => new Promise((r) => setTimeout(r, 0));
    return { calls, release, run, tick, most: () => most };
  }

  it("never runs two at once; ids asked meanwhile are fetched together after, less those the running one priced", async () => {
    const f = fakeRuns();
    const priced = new Set<string>();
    const runner = new RefreshRunner(f.run, async (ids) => ids.filter((id) => !priced.has(id)));
    const all = runner.refresh({});
    await f.tick();
    expect(runner.busy).toBe(true);
    const first = runner.fetchMissing(["a", "b"]);
    const second = runner.fetchMissing(["c"]);
    await f.tick();
    expect(f.calls).toHaveLength(1); // still the Refresh all
    priced.add("a"); // the Refresh all priced it
    f.release.shift()!();
    await all;
    await f.tick();
    expect(f.calls).toHaveLength(2);
    expect(f.calls[1]).toMatchObject({ instrumentIds: ["b", "c"], fx: true });
    f.release.shift()!();
    expect(await first).toBe(await second);
    expect(f.most()).toBe(1);
    expect(runner.busy).toBe(false);
  });

  it("asks for nothing when every id has prices by its turn, and a failed run does not stop the next", async () => {
    const f = fakeRuns();
    const runner = new RefreshRunner(async (opts) => {
      if (opts.force) throw new Error("offline");
      return f.run(opts);
    }, async () => []);
    await expect(runner.refresh({ force: true })).rejects.toThrow("offline");
    expect(await runner.fetchMissing(["a"])).toBeNull();
    expect(f.calls).toHaveLength(0);
  });
});

describe("Start over and Restore run alone", () => {
  it("wait for the refresh in progress, drop the ones queued behind it, and hold back those asked meanwhile", async () => {
    const order: string[] = [];
    const release: (() => void)[] = [];
    const run = async (opts: RefreshOptions): Promise<RefreshReport> => {
      const name = opts.instrumentIds?.join(",") ?? "all";
      order.push(`start ${name}`);
      await new Promise<void>((r) => release.push(r));
      order.push(`end ${name}`);
      return { asOf: "2024-01-08", startedAt: "", finishedAt: "", instruments: [], fx: [], errors: [], notes: [], incompleteHistory: [] };
    };
    const runner = new RefreshRunner(run, async (ids) => ids);
    const tick = () => new Promise((r) => setTimeout(r, 0));
    const running = runner.refresh({});
    const queued = runner.refresh({ instrumentIds: ["q"] });
    const fetch = runner.fetchMissing(["f"]);
    await tick();
    const reset = runner.runAlone(async () => void order.push("reset"));
    const later = runner.fetchMissing(["later"]);
    await tick();
    expect(order).toEqual(["start all"]);
    release.shift()!();
    await running;
    await reset;
    await expect(queued).rejects.toBeInstanceOf(RefreshDropped);
    expect(await fetch).toBeNull();
    await tick();
    release.shift()!();
    await later;
    expect(order).toEqual(["start all", "end all", "reset", "start later", "end later"]);
    expect(runner.busy).toBe(false);
  });
});

describe("a snapshot is saved on final prices", () => {
  const ist = (t: string) => new Date(`${t}+05:30`).toISOString();

  it("asks for a refresh first unless a full one ran after every feed closed the day: 00:30 UTC the day after", () => {
    // as of the 29th: a refresh at 00:15 IST on the 30th caught the US session and the UTC day still open
    expect(refreshNeededForFinalPrices({ lastFullRefreshAt: ist("2026-10-30T00:15:00") }, "2026-10-29")).toBe(true);
    expect(refreshNeededForFinalPrices({ lastFullRefreshAt: ist("2026-10-30T05:59:00") }, "2026-10-29")).toBe(true);
    expect(refreshNeededForFinalPrices({ lastFullRefreshAt: ist("2026-10-30T06:00:00") }, "2026-10-29")).toBe(false);
    expect(refreshNeededForFinalPrices({ lastFullRefreshAt: ist("2026-10-30T06:30:00") }, "2026-10-29")).toBe(false);
    expect(refreshNeededForFinalPrices({ lastFullRefreshAt: ist("2026-10-29T22:00:00") }, "2026-10-29")).toBe(true);
    expect(refreshNeededForFinalPrices({ lastFullRefreshAt: null }, "2026-10-29")).toBe(true);
    // the as-of date the snapshot takes from the same clock is one such a refresh made final
    const saveAt = new Date(ist("2026-10-30T01:00:00"));
    expect(lastCompleteDay(saveAt)).toBe("2026-10-28");
    expect(refreshNeededForFinalPrices({ lastFullRefreshAt: ist("2026-10-30T00:15:00") }, lastCompleteDay(saveAt))).toBe(false);
  });

  it("a run for one instrument today does not make the others final", async () => {
    const stock = await repo.createInstrument(db, { kind: "equity", name: "Sample Ltd", symbol: "SAMPLE", exchange: "NSE", currency: "INR", assetClass: "equity", geography: "india" });
    const http = fakeHttp([{ match: "/chart/SAMPLE.NS?", respond: () => response(200, fixtureText("yahoo_chart_like.json")) }, frankfurter]);
    const yesterday = ist("2026-10-29T18:00:00");
    const today = ist("2026-10-30T09:00:00");
    await refreshMarketData(db, http, { asOf: "2024-01-08", sleep: noSleep, delayMs: 0, now: () => yesterday });
    await refreshMarketData(db, http, { asOf: "2024-01-08", sleep: noSleep, delayMs: 0, now: () => today, instrumentIds: [stock.id] });
    const s = await getMarketSettings(db);
    expect(s.lastRefreshAt).toBe(today);
    expect(refreshNeededForFinalPrices(s, "2026-10-29")).toBe(true);
    await refreshMarketData(db, http, { asOf: "2024-01-08", sleep: noSleep, delayMs: 0, now: () => today });
    expect(refreshNeededForFinalPrices(await getMarketSettings(db), "2026-10-29")).toBe(false);
  });
});
