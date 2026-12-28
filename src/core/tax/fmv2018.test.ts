import { strToU8, zipSync } from "fflate";
import { describe, expect, it } from "vitest";
import type { Account, Instrument, Transaction } from "@/core/db/schema";
import { buildAnalytics } from "@/core/analytics/context";
import { testDb } from "@/core/db/testing";
import { perform } from "@/core/decisions";
import { buy, mkAccount, mkInstrument, mkTxn, sell } from "@/core/engine/testutil";
import type { HttpGet, HttpResponse } from "@/core/market/http";
import { D } from "@/core/model/decimal";
import {
  FMV2018_FETCHED_KEY,
  amfiNavDayUrl,
  bseBhavcopyUrl,
  exchangeValue,
  fetchFmv2018,
  fmv2018ToFetch,
  fmv2018Wanted,
  loadFmv2018,
  nseBhavcopyUrl,
  ownerFmv2018,
  parseAmfiNavDay,
  parseBseBhavcopy,
  parseNseBhavcopy,
  saveFmv2018Fetched,
  type Fmv2018Fetched,
  type Fmv2018Wanted,
} from "./fmv2018";
import { taxLines } from "./gains";
import { getSetting } from "@/core/repo/settings";

// -- the three files, synthetic ---------------------------------------------------------------------------------------------------

const BSE_HEAD = "SC_CODE,SC_NAME,SC_GROUP,SC_TYPE,OPEN,HIGH,LOW,CLOSE,LAST,PREVCLOSE,NO_TRADES,NO_OF_SHRS,NET_TURNOV,TDCLOINDI,ISIN_CODE,TRADING_DATE,FILLER2,FILLER3";
const bseRow = (isin: string, high: string, name = "SAMPLE LTD. ") => `599001,${name},A ,Q,100.00,${high},99.00,100.50,100.50,100.00,10,500,50000.00,,${isin},31-Jan-18,,`;
const bseFile = (...rows: string[]) => [BSE_HEAD, ...rows, ""].join("\r\n");

const NSE_HEAD = "SYMBOL,SERIES,OPEN,HIGH,LOW,CLOSE,LAST,PREVCLOSE,TOTTRDQTY,TOTTRDVAL,TIMESTAMP,TOTALTRADES,ISIN,";
const nseRow = (isin: string, high: string, series = "EQ") => `SAMPLE,${series},100,${high},99,100.5,100.5,100,500,50000,31-JAN-2018,10,${isin},`;
const nseFile = (...rows: string[]) => [NSE_HEAD, ...rows, ""].join("\n");

const AMFI_2018 = ["Scheme Code;Scheme Name;Plan;Option;ISIN Div Payout/ISIN Growth;ISIN Div Reinvestment;Net Asset Value;Date", "", "Open Ended Schemes ( Growth )", "", "Sample Mutual Fund", "900001;Sample Flexi Cap Fund - Growth;;;INF000A01AA1;;46.7762;31-Jan-2018", "900002;Sample Flexi Cap Fund - Dividend;;;INF000A01AB9;INF000A01AC7;13.4574;31-Jan-2018", "900003;Sample Overseas Fund;;;INF000A01AD5;;N.A.;31-Jan-2018", "900004;Sample Other Day Fund;;;INF000A01AE3;;10.0000;30-Jan-2018", ""].join("\r\n");
const AMFI_OTHER_LAYOUT = ["Scheme Code;ISIN Div Payout/ ISIN Growth;ISIN Div Reinvestment;Scheme Name;Plan;Option;Net Asset Value;Date", " ", "Sample Mutual Fund", "900001;INF000A01AA1;-;Sample Flexi Cap Fund;Direct Plan;Growth Option;46.7762;31-Jan-2018", ""].join("\r\n");

describe("the three public files", () => {
  it("BSE's bhavcopy with ISIN gives the day's HIGH per ISIN, not the close", () => {
    const highs = parseBseBhavcopy(bseFile(bseRow("INE000A01011", "1670.00"), bseRow("INE000B01019", "250.10")))!;
    expect([...highs].map(([isin, high]) => [isin, high.toFixed()])).toEqual([["INE000A01011", "1670"], ["INE000B01019", "250.1"]]);
  });

  it("a row whose cells do not read as an ISIN and a price is left out, and so is one with no trade", () => {
    const shifted = bseRow("INE000C01017", "55.00", "SAMPLE, LTD.");
    const highs = parseBseBhavcopy(bseFile(shifted, bseRow("INE000D01015", "0.00"), bseRow("INE000A01011", "12.5")))!;
    expect([...highs.keys()]).toEqual(["INE000A01011"]);
  });

  it("NSE's bhavcopy: the highest of the highs over every series the ISIN traded in", () => {
    const highs = parseNseBhavcopy(nseFile(nseRow("INE000A01011", "53.1"), nseRow("INE000A01011", "53.9", "BL"), nseRow("INE000B01019", "6.5")))!;
    expect([highs.get("INE000A01011")!.toFixed(), highs.get("INE000B01019")!.toFixed(), highs.size]).toEqual(["53.9", "6.5", 2]);
  });

  it("the plain BSE bhavcopy has no ISIN column, and a web page is no bhavcopy: null, never an empty day", () => {
    expect(parseBseBhavcopy("SC_CODE,SC_NAME,SC_GROUP,SC_TYPE,OPEN,HIGH,LOW,CLOSE\r\n599001,SAMPLE,A,Q,1,2,1,2\r\n")).toBeNull();
    expect(parseNseBhavcopy("<!DOCTYPE html><html><head><title>Not found</title></head></html>")).toBeNull();
    // each parser reads its own exchange's file only
    expect(parseBseBhavcopy(nseFile(nseRow("INE000A01011", "53.1")))).toBeNull();
  });

  it("AMFI's report for the day: NAV per ISIN, under both ISIN columns, in either layout", () => {
    const navs = parseAmfiNavDay(AMFI_2018)!;
    expect([...navs].map(([isin, nav]) => [isin, nav.toFixed()])).toEqual([
      ["INF000A01AA1", "46.7762"],
      ["INF000A01AB9", "13.4574"],
      ["INF000A01AC7", "13.4574"],
    ]);
    expect(parseAmfiNavDay(AMFI_OTHER_LAYOUT)!.get("INF000A01AA1")!.toFixed()).toBe("46.7762");
  });

  it("a NAV that is not a number, or of another day, is not a NAV of 31 Jan 2018; a web page is not the report", () => {
    const navs = parseAmfiNavDay(AMFI_2018)!;
    expect([navs.has("INF000A01AD5"), navs.has("INF000A01AE3")]).toEqual([false, false]);
    expect(parseAmfiNavDay(AMFI_2018, "2018-01-30")!.get("INF000A01AE3")!.toFixed()).toBe("10");
    expect(parseAmfiNavDay("<html><body>Error</body></html>")).toBeNull();
  });

  it("the addresses name a day and nothing else", () => {
    expect(bseBhavcopyUrl("2018-01-31")).toBe("https://www.bseindia.com/download/BhavCopy/Equity/EQ_ISINCODE_310118.zip");
    expect(nseBhavcopyUrl("2018-01-31")).toBe("https://nsearchives.nseindia.com/content/historical/EQUITIES/2018/JAN/cm31JAN2018bhav.csv.zip");
    expect(nseBhavcopyUrl("2017-12-29")).toBe("https://nsearchives.nseindia.com/content/historical/EQUITIES/2017/DEC/cm29DEC2017bhav.csv.zip");
    expect(amfiNavDayUrl("2018-01-31")).toBe("https://portal.amfiindia.com/DownloadNAVHistoryReport_Po.aspx?frmdt=31-Jan-2018&todt=31-Jan-2018");
  });
});

describe("listed on both exchanges", () => {
  it("the higher of the two highs, not sure when they differ, both kept", () => {
    const v = exchangeValue("2018-01-31", D("1670"), D("1672.5"))!;
    expect([v.perUnit.toFixed(), v.sure, v.reason, v.bse!.toFixed(), v.nse!.toFixed(), v.basis]).toEqual(["1672.5", false, "exchanges_differ", "1670", "1672.5", "exchange_high"]);
  });

  it("sure when they agree, or when it is on one exchange only", () => {
    expect([exchangeValue("2018-01-31", D("53.10"), D("53.1"))!.sure, exchangeValue("2018-01-31", D("53.1"), null)!.sure, exchangeValue("2018-01-31", null, D("6.5"))!.reason]).toEqual([true, true, null]);
    expect(exchangeValue("2018-01-31", null, null)).toBeNull();
  });

  it("one exchange's file not read: what the other gives is not sure", () => {
    const v = exchangeValue("2018-01-31", D("53.1"), null, true)!;
    expect([v.perUnit.toFixed(), v.sure, v.reason]).toEqual(["53.1", false, "other_exchange_not_read"]);
  });
});

// -- fetch, against a fake of the three hosts -------------------------------------------------------------------------------------

const zip = (name: string, text: string): Uint8Array => zipSync({ [name]: strToU8(text) });
const ok = (body: Uint8Array | string): HttpResponse => {
  const bytes = typeof body === "string" ? strToU8(body) : body;
  return { status: 200, text: async () => new TextDecoder().decode(bytes), bytes: async () => bytes };
};
const status = (code: number, body = ""): HttpResponse => ({ status: code, text: async () => body, bytes: async () => strToU8(body) });
const HOME_PAGE = "<!DOCTYPE html><html><head><title>Exchange</title></head></html>";

/** Answers by address; an address not given is BSE's home page (no file that day) or NSE's 404. */
function fake(files: Record<string, HttpResponse | (() => HttpResponse)>): { http: HttpGet; asked: string[] } {
  const asked: string[] = [];
  const http: HttpGet = async (url) => {
    asked.push(url);
    const f = files[url];
    if (f) return typeof f === "function" ? f() : f;
    return url.includes("bseindia") ? ok(HOME_PAGE) : status(404, "not found");
  };
  return { http, asked };
}
const bseDay = (day: string, ...rows: string[]) => ({ [bseBhavcopyUrl(day)]: ok(zip("EQ_ISINCODE.CSV", bseFile(...rows))) });
const nseDay = (day: string, ...rows: string[]) => ({ [nseBhavcopyUrl(day)]: ok(zip("cmbhav.csv", nseFile(...rows))) });
const want = (key: string, o: Partial<Fmv2018Wanted> = {}): Fmv2018Wanted => ({ key, instrumentId: key, isin: key, listed: true, sold: { plain: 1, restructured: 0 }, held: { plain: 0, restructured: 0 }, ownerOnly: false, ...o });
const brief = (v: Fmv2018Fetched | undefined) => (v ? `${v.perUnit.toFixed()} ${v.basis} ${v.day} bse ${v.bse?.toFixed() ?? "-"} nse ${v.nse?.toFixed() ?? "-"}${v.sure ? "" : ` ? ${v.reason}`}` : "none");

describe("fetchFmv2018", () => {
  it("a share by the exchanges' high of 31 Jan 2018, a fund's unit by its NAV of that day", async () => {
    const { http, asked } = fake({
      ...bseDay("2018-01-31", bseRow("INE000A01011", "1670.00"), bseRow("INE000B01019", "250.10")),
      ...nseDay("2018-01-31", nseRow("INE000A01011", "1672.5"), nseRow("INE000B01019", "250.1")),
      [amfiNavDayUrl("2018-01-31")]: ok(AMFI_2018),
    });
    const r = await fetchFmv2018([want("INE000A01011"), want("INE000B01019"), want("INF000A01AA1", { listed: false }), want("INF000A01AD5", { listed: false })], http);
    expect(brief(r.values["INE000A01011"])).toBe("1672.5 exchange_high 2018-01-31 bse 1670 nse 1672.5 ? exchanges_differ");
    expect(brief(r.values["INE000B01019"])).toBe("250.1 exchange_high 2018-01-31 bse 250.1 nse 250.1");
    expect(brief(r.values["INF000A01AA1"])).toBe("46.7762 nav 2018-01-31 bse - nse -");
    expect(r.notFound).toEqual({ INF000A01AD5: "no_nav_on_day" });
    expect([r.errors, r.daysRead]).toEqual([[], ["2018-01-31"]]);
    // three whole-market files of one day: no address names an instrument
    expect(asked.sort()).toEqual([amfiNavDayUrl("2018-01-31"), bseBhavcopyUrl("2018-01-31"), nseBhavcopyUrl("2018-01-31")].sort());
    expect(asked.some((url) => /INE000|INF000/.test(url))).toBe(false);
  });

  it("not traded on 31 Jan 2018: the high of the last earlier day it traded, days with no file passed over", async () => {
    const { http } = fake({
      ...bseDay("2018-01-31", bseRow("INE000B01019", "250.10")),
      ...nseDay("2018-01-31", nseRow("INE000B01019", "250.1")),
      // 30 Jan: no file from either (BSE's home page, NSE's 404); 29 Jan: traded on BSE only
      ...bseDay("2018-01-29", bseRow("INE000A01011", "41.25")),
      ...nseDay("2018-01-29", nseRow("INE000B01019", "249")),
    });
    const days: string[] = [];
    const r = await fetchFmv2018([want("INE000A01011"), want("INE000B01019")], http, { onDay: (day, left) => days.push(`${day}:${left}`) });
    expect(brief(r.values["INE000A01011"])).toBe("41.25 exchange_high 2018-01-29 bse 41.25 nse -");
    expect(brief(r.values["INE000B01019"])).toBe("250.1 exchange_high 2018-01-31 bse 250.1 nse 250.1");
    expect([days, r.errors, r.notFound]).toEqual([["2018-01-31:2", "2018-01-30:1", "2018-01-29:1"], [], {}]);
  });

  it("in no file within the limit: not found, and said why; the walk stops at the limit", async () => {
    const { http, asked } = fake({ ...bseDay("2018-01-31", bseRow("INE000B01019", "250.10")), ...nseDay("2018-01-31", nseRow("INE000B01019", "250.1")) });
    const r = await fetchFmv2018([want("INE000A01011")], http, { maxDaysBack: 3 });
    expect([r.values, r.notFound, r.daysRead, asked.length]).toEqual([{}, { INE000A01011: "not_in_exchange_files" }, ["2018-01-31", "2018-01-30", "2018-01-29", "2018-01-28"], 8]);
  });

  it("units out of another holding, and an instrument with no ISIN, are never asked for: only the owner can give them", async () => {
    const { http, asked } = fake({});
    const r = await fetchFmv2018([want("INE000A01011", { ownerOnly: true }), want("name:Sample Unlisted", { isin: null })], http);
    expect([r.notFound, asked]).toEqual([{ INE000A01011: "owner_only", "name:Sample Unlisted": "no_isin" }, []]);
  });

  it("AMFI's report is asked for only when a fund's unit is wanted, the exchanges only when something listed is", async () => {
    const shares = fake({ ...bseDay("2018-01-31", bseRow("INE000A01011", "10")), ...nseDay("2018-01-31", nseRow("INE000A01011", "10")) });
    await fetchFmv2018([want("INE000A01011")], shares.http);
    expect(shares.asked.some((url) => url.includes("amfiindia"))).toBe(false);
    const units = fake({ [amfiNavDayUrl("2018-01-31")]: ok(AMFI_2018) });
    await fetchFmv2018([want("INF000A01AA1", { listed: false })], units.http);
    expect(units.asked).toEqual([amfiNavDayUrl("2018-01-31")]);
  });

  it("an exchange that refuses is an error kept as data, is not asked again, and what the other alone gives is not sure", async () => {
    const { http, asked } = fake({
      ...bseDay("2018-01-31", bseRow("INE000B01019", "250.10")),
      [nseBhavcopyUrl("2018-01-31")]: status(403, "Access   Denied\n by the gate"),
      ...bseDay("2018-01-30", bseRow("INE000A01011", "41.25")),
    });
    const r = await fetchFmv2018([want("INE000A01011"), want("INE000B01019")], http);
    expect(r.errors).toEqual([{ source: "nse", day: "2018-01-31", code: "http", status: 403, said: "Access Denied by the gate" }]);
    expect(brief(r.values["INE000B01019"])).toBe("250.1 exchange_high 2018-01-31 bse 250.1 nse - ? other_exchange_not_read");
    expect(brief(r.values["INE000A01011"])).toBe("41.25 exchange_high 2018-01-30 bse 41.25 nse - ? other_exchange_not_read");
    expect(asked.filter((url) => url.includes("nseindia"))).toHaveLength(1);
  });

  it("31 Jan 2018's own file is known to exist: a web page in its place is a failure, never 'did not trade'", async () => {
    const { http } = fake({ ...nseDay("2018-01-31", nseRow("INE000B01019", "250.1")) });
    const r = await fetchFmv2018([want("INE000A01011")], http, { maxDaysBack: 1 });
    expect(r.errors).toEqual([{ source: "bse", day: "2018-01-31", code: "not_a_zip", status: 200, said: null }]);
    expect(r.notFound).toEqual({ INE000A01011: "source_failed" });
  });

  it("no network, a platform that gives no bytes, a file that is not the bhavcopy, AMFI answering a web page: each a code", async () => {
    const offline: HttpGet = async () => {
      throw new Error("offline");
    };
    const r = await fetchFmv2018([want("INE000A01011"), want("INF000A01AA1", { listed: false })], offline);
    expect(r.errors.map((e) => `${e.source} ${e.code} ${e.said}`).sort()).toEqual(["amfi network offline", "bse network offline", "nse network offline"]);
    expect(r.notFound).toEqual({ INE000A01011: "source_failed", INF000A01AA1: "source_failed" });

    const textOnly: HttpGet = async () => ({ status: 200, text: async () => "PK" });
    expect((await fetchFmv2018([want("INE000A01011")], textOnly)).errors.map((e) => e.code)).toEqual(["no_bytes", "no_bytes"]);

    const wrong = fake({ [bseBhavcopyUrl("2018-01-31")]: ok(zip("readme.txt", "nothing")), [nseBhavcopyUrl("2018-01-31")]: ok(zip("cm.csv", "A,B\n1,2\n")), [amfiNavDayUrl("2018-01-31")]: ok(HOME_PAGE) });
    const w = await fetchFmv2018([want("INE000A01011"), want("INF000A01AA1", { listed: false })], wrong.http);
    expect(w.errors.map((e) => `${e.source} ${e.code}`).sort()).toEqual(["amfi layout", "bse layout", "nse layout"]);
  });
});

// -- what is wanted ---------------------------------------------------------------------------------------------------------------

const broker = mkAccount({ id: "broker", type: "broker" });
const folio = mkAccount({ id: "folio", type: "mf_folio_set" });
const ACCOUNTS: Account[] = [broker, folio];
const SHARE = mkInstrument({ id: "SHARE", kind: "equity", exchange: "NSE", isin: "INE000A01011", name: "Sample Limited" });
const OTHER = mkInstrument({ id: "OTHER", kind: "equity", exchange: "BSE", isin: "INE000B01019", name: "Other Limited" });
const CHILD = mkInstrument({ id: "CHILD", kind: "equity", exchange: "NSE", isin: "INE000C01017", name: "Demerged Limited" });
const EQMF = mkInstrument({ id: "EQMF", kind: "mf", isin: "INF000A01AA1", name: "Sample Flexi Cap Fund" });
const DEBTMF = mkInstrument({ id: "DEBTMF", kind: "mf", assetClass: "debt", subClass: "Debt fund", isin: "INF000A01AB9", name: "Sample Corporate Bond Fund" });
const NOISIN = mkInstrument({ id: "NOISIN", kind: "equity", exchange: "BSE", symbol: "SMPL", name: "Sample Old Limited" });
const INSTRUMENTS: Instrument[] = [SHARE, OTHER, CHILD, EQMF, DEBTMF, NOISIN];
const analytics = (transactions: Transaction[]) => buildAnalytics({ transactions, instruments: INSTRUMENTS, accounts: ACCOUNTS, prices: [], fxRates: [], valuations: [] });
const wantedOf = (transactions: Transaction[]) => {
  const a = analytics(transactions);
  return fmv2018Wanted(a, taxLines(a));
};
const line = (w: Fmv2018Wanted) => `${w.key} ${w.listed ? "listed" : "unit"} isin ${w.isin ?? "-"} sold ${w.sold.plain}+${w.sold.restructured} held ${w.held.plain}+${w.held.restructured}${w.ownerOnly ? " owner only" : ""}`;

describe("fmv2018Wanted", () => {
  it("lots sold as long-term s.112A gains and open lots, both bought on or before 31 Jan 2018; nothing else", () => {
    const wanted = wantedOf([
      buy("broker", "SHARE", "2017-01-10", 10, 100),
      buy("broker", "SHARE", "2018-01-31", 5, 120),
      buy("broker", "SHARE", "2018-02-01", 5, 120), // a day late
      sell("broker", "SHARE", "2025-06-01", 12, 300), // the first lot and part of the second
      buy("folio", "EQMF", "2016-05-01", 100, 20), // still held
      buy("folio", "DEBTMF", "2016-05-01", 100, 20), // no step-up for a debt fund
      buy("broker", "OTHER", "2019-01-01", 10, 50), // bought after
      buy("broker", "NOISIN", "2015-01-01", 10, 50),
    ]);
    expect(wanted.map(line)).toEqual(["INE000A01011 listed isin INE000A01011 sold 2+0 held 1+0", "INF000A01AA1 unit isin INF000A01AA1 sold 0+0 held 1+0", "symbol:SMPL listed isin - sold 0+0 held 1+0"]);
  });

  it("a share sold short-term, or before long-term gains were taxed, took no 31 Jan 2018 value", () => {
    expect(wantedOf([buy("broker", "SHARE", "2017-06-01", 10, 100), sell("broker", "SHARE", "2018-03-01", 10, 150)])).toEqual([]);
  });

  it("units that came out of another holding after that day, or whose cost was apportioned since, are the owner's to value", () => {
    const demerger = mkTxn({ accountId: "broker", instrumentId: "SHARE", type: "CORP_ACTION", tradeDate: "2019-05-01", quantity: 0, amount: 0, raw: { costFraction: "0.25" } });
    const arrived = mkTxn({ accountId: "broker", instrumentId: "CHILD", type: "BONUS", tradeDate: "2019-05-01", quantity: 10, amount: 0, raw: { acquiredDate: "2017-01-10" } });
    const wanted = wantedOf([buy("broker", "SHARE", "2017-01-10", 20, 100), sell("broker", "SHARE", "2019-04-01", 5, 150), demerger, arrived, sell("broker", "SHARE", "2020-06-01", 5, 200), sell("broker", "CHILD", "2020-06-01", 4, 80)]);
    // the parent: one lot sold before the demerger (the public value applies), one after it and what is still held (it does not)
    expect(wanted.map(line)).toEqual(["INE000A01011 listed isin INE000A01011 sold 1+1 held 0+1", "INE000C01017 listed isin INE000C01017 sold 0+1 held 0+1 owner only"]);
  });
});

// -- kept -------------------------------------------------------------------------------------------------------------------------

const fetched = (perUnit: string, o: Partial<Fmv2018Fetched> = {}): Fmv2018Fetched => ({ perUnit: D(perUnit), basis: "exchange_high", day: "2018-01-31", bse: D(perUnit), nse: null, sure: true, reason: null, ...o });

describe("what is kept", () => {
  it("fetched values are a cache under one settings key; loadFmv2018 gives them in the shape capitalGains takes", async () => {
    const { db } = await testDb();
    expect(await loadFmv2018(db)).toEqual({ values: {}, sources: {}, owner: {}, notFound: {}, fetchedAt: null });
    await saveFmv2018Fetched(
      db,
      { values: { INE000A01011: fetched("1672.5", { bse: D("1670"), nse: D("1672.5"), sure: false, reason: "exchanges_differ" }), INF000A01AA1: fetched("46.7762", { basis: "nav", bse: null }) }, notFound: { INE000C01017: "not_in_exchange_files", INE000B01019: "source_failed" }, errors: [], daysRead: [] },
      "2026-12-25T10:00:00.000Z",
    );
    const loaded = await loadFmv2018(db);
    expect(loaded.values).toEqual({ INE000A01011: "1672.5", INF000A01AA1: "46.7762" });
    const s = loaded.sources["INE000A01011"]!;
    expect([s.from, s.perUnit.toFixed(), s.sure, s.reason, s.fetched!.bse!.toFixed(), s.fetched!.nse!.toFixed()]).toEqual(["fetched", "1672.5", false, "exchanges_differ", "1670", "1672.5"]);
    // a file that failed says nothing about the instrument: not remembered as not found
    expect([loaded.notFound, loaded.fetchedAt, loaded.owner]).toEqual([{ INE000C01017: "not_in_exchange_files" }, "2026-12-25T10:00:00.000Z", {}]);
    expect(Object.keys((await getSetting<{ values: object }>(db, FMV2018_FETCHED_KEY))!.values)).toEqual(["INE000A01011", "INF000A01AA1"]);
  });

  it("a later fetch adds to what is kept, and a value found later clears the earlier 'not found'", async () => {
    const { db } = await testDb();
    await saveFmv2018Fetched(db, { values: { INE000A01011: fetched("10") }, notFound: { INE000B01019: "not_in_exchange_files" }, errors: [], daysRead: [] });
    await saveFmv2018Fetched(db, { values: { INE000B01019: fetched("20") }, notFound: { INE000A01011: "not_in_exchange_files" }, errors: [], daysRead: [] });
    const loaded = await loadFmv2018(db);
    // and a value once found is not forgotten because a later fetch missed it
    expect([loaded.values, loaded.notFound]).toEqual([{ INE000A01011: "10", INE000B01019: "20" }, {}]);
  });

  it("the owner's own value is a journalled decision under the tax key, and wins over the fetched one", async () => {
    const { db } = await testDb();
    await saveFmv2018Fetched(db, { values: { INE000A01011: fetched("1672.5") }, notFound: {}, errors: [], daysRead: [] });
    await perform(db, "tax.fmv2018", { key: "INE000A01011", name: "Sample Limited", value: "1650.250" });
    await perform(db, "tax.fmv2018", { key: "INE000C01017", name: "Demerged Limited", value: "80" });
    expect((await db.query.decisions.findMany()).map((d) => [d.kind, d.status])).toEqual([["tax.fmv2018", "applied"], ["tax.fmv2018", "applied"]]);
    const loaded = await loadFmv2018(db);
    expect(loaded.values).toEqual({ INE000A01011: "1650.25", INE000C01017: "80" });
    expect(loaded.owner).toEqual({ INE000A01011: "1650.25", INE000C01017: "80" });
    const s = loaded.sources["INE000A01011"]!;
    expect([s.from, s.sure, s.fetched!.perUnit.toFixed(), loaded.sources["INE000C01017"]!.fetched]).toEqual(["owner", true, "1672.5", null]);

    // taken back: the fetched value applies again
    await perform(db, "tax.fmv2018", { key: "INE000A01011", name: "Sample Limited", value: null });
    const again = await loadFmv2018(db);
    expect([again.values["INE000A01011"], again.sources["INE000A01011"]!.from, await ownerFmv2018(db)]).toEqual(["1672.5", "fetched", { INE000C01017: "80" }]);
  });

  it("what is worth asking the public files for: no fetched value yet, not the owner's alone to value, not already missed", async () => {
    const { db } = await testDb();
    await saveFmv2018Fetched(db, { values: { INE000A01011: fetched("10") }, notFound: { INE000B01019: "not_in_exchange_files" }, errors: [], daysRead: [] });
    await perform(db, "tax.fmv2018", { key: "INF000A01AA1", name: "Sample Flexi Cap Fund", value: "40" });
    const loaded = await loadFmv2018(db);
    const wanted = [want("INE000A01011"), want("INE000B01019"), want("INE000C01017", { ownerOnly: true }), want("INE000D01015"), want("INF000A01AA1", { listed: false }), want("symbol:SMPL", { isin: null })];
    // the owner's own value does not stop the public one being fetched to show beside it
    expect(fmv2018ToFetch(wanted, loaded).map((w) => w.key)).toEqual(["INE000D01015", "INF000A01AA1"]);
    expect(fmv2018ToFetch(wanted, loaded, true).map((w) => w.key)).toEqual(["INE000B01019", "INE000D01015", "INF000A01AA1"]);
  });

  it("a value that is not a number above zero is refused and nothing is kept", async () => {
    const { db } = await testDb();
    for (const value of ["0", "-5", "abc", ""]) await expect(perform(db, "tax.fmv2018", { key: "INE000A01011", name: "Sample Limited", value })).rejects.toThrow("The value on 31 Jan 2018 must be a number above zero.");
    expect(await ownerFmv2018(db)).toEqual({});
  });

  it("the loaded map goes straight into the lines: the owner's value is the one the step-up takes", async () => {
    const { db } = await testDb();
    await saveFmv2018Fetched(db, { values: { INE000A01011: fetched("150") }, notFound: {}, errors: [], daysRead: [] });
    const a = analytics([buy("broker", "SHARE", "2017-01-10", 10, 100), sell("broker", "SHARE", "2025-06-01", 10, 300)]);
    expect(taxLines(a, { fmv2018: (await loadFmv2018(db)).values }).lines[0]!.costForTax!.toFixed()).toBe("1500");
    await perform(db, "tax.fmv2018", { key: "INE000A01011", name: "Sample Limited", value: "180" });
    expect(taxLines(a, { fmv2018: (await loadFmv2018(db)).values }).lines[0]!.costForTax!.toFixed()).toBe("1800");
  });
});
