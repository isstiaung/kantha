import { describe, it, expect } from "vitest";
import { D } from "@/core/model/decimal";
import { mkInstrument } from "@/core/engine/testutil";
import { fakeHttp, fixtureJson, fixtureText, response } from "../testutil";
import { parseYahooChart, yahooChartUrl, yahooSymbolFor } from "./yahoo";
import { mfapiUrl, parseMfapi } from "./mfapi";
import { amfiHistoryUrl, createAmfiSource, parseAmfiNavHistory } from "./amfi";
import { frankfurterUrl, parseFrankfurter } from "./frankfurter";
import { chunkRange, formatDdMonYyyy, normalizePrice, parseDdMmYyyy, parseDdMonYyyy } from "../util";

const strs = (xs: { price: { toFixed(): string } }[]) => xs.map((p) => p.price.toFixed());

describe("util", () => {
  it("parses feed date formats and rejects garbage", () => {
    expect(parseDdMmYyyy("05-01-2024")).toBe("2024-01-05");
    expect(parseDdMmYyyy("31-02-2024")).toBeNull();
    expect(parseDdMonYyyy("25-Oct-2024")).toBe("2024-10-25");
    expect(parseDdMonYyyy("25-Foo-2024")).toBeNull();
    expect(formatDdMonYyyy("2024-01-05")).toBe("05-Jan-2024");
  });
  it("strips float noise without losing small-cap precision", () => {
    expect(normalizePrice(100.05000305175781)!.toFixed()).toBe("100.05");
    expect(normalizePrice(0.00541234567890)!.toFixed()).toBe("0.0054123457");
    expect(normalizePrice(0)).toBeNull();
    expect(normalizePrice(null)).toBeNull();
  });
  it("chunks inclusive ranges", () => {
    expect(chunkRange("2024-01-01", "2024-01-10", 4)).toEqual([
      { from: "2024-01-01", to: "2024-01-04" },
      { from: "2024-01-05", to: "2024-01-08" },
      { from: "2024-01-09", to: "2024-01-10" },
    ]);
    expect(chunkRange("2024-01-05", "2024-01-01", 4)).toEqual([]);
  });
});

describe("yahoo", () => {
  it("derives symbols from identifiers, exchange, kind", () => {
    expect(yahooSymbolFor(mkInstrument({ symbol: "INFY", exchange: "NSE", geography: "india" }))).toBe("INFY.NS");
    expect(yahooSymbolFor(mkInstrument({ symbol: "INFY", exchange: "BSE", geography: "india" }))).toBe("INFY.BO");
    expect(yahooSymbolFor(mkInstrument({ symbol: "INFY", exchange: null, geography: "india" }))).toBe("INFY.NS");
    expect(yahooSymbolFor(mkInstrument({ symbol: "AAPL", geography: "us" }))).toBe("AAPL");
    expect(yahooSymbolFor(mkInstrument({ kind: "index", symbol: "^NSEI" }))).toBe("^NSEI");
    expect(yahooSymbolFor(mkInstrument({ kind: "mf", symbol: "X" }))).toBeNull();
    expect(yahooSymbolFor(mkInstrument({ kind: "mf", identifiers: { yahoo: "0P0000XYZ.BO" } }))).toBe("0P0000XYZ.BO");
    expect(yahooSymbolFor(mkInstrument({ symbol: null }))).toBeNull();
  });
  it("builds the chart URL with an exclusive period2", () => {
    expect(yahooChartUrl("GC=F", "2024-01-02", "2024-01-03")).toBe(
      "https://query1.finance.yahoo.com/v8/finance/chart/GC%3DF?period1=1704153600&period2=1704326400&interval=1d&events=div%2Csplits",
    );
  });
  it("parses closes (skipping nulls), currency, exchange-local dates and events", () => {
    const r = parseYahooChart(fixtureJson("yahoo_chart_like.json"), "2024-01-01", "2024-01-31");
    expect(r.points.map((p) => p.date)).toEqual(["2024-01-02", "2024-01-03", "2024-01-05", "2024-01-08"]);
    expect(strs(r.points)).toEqual(["100.05", "101.5", "103.25", "104.5"]);
    expect(r.points.every((p) => p.currency === "INR")).toBe(true);
    expect(r.corporateActions).toEqual([
      { date: "2024-01-04", kind: "dividend", amount: D("1.25") },
      { date: "2024-01-08", kind: "split", ratio: "2:1" },
    ]);
  });
  it("respects the requested window", () => {
    const r = parseYahooChart(fixtureJson("yahoo_chart_like.json"), "2024-01-03", "2024-01-05");
    expect(r.points.map((p) => p.date)).toEqual(["2024-01-03", "2024-01-05"]);
  });
  it("returns no points for an empty chart and throws on a Yahoo error", () => {
    expect(parseYahooChart(fixtureJson("yahoo_empty_like.json"), "2024-01-01", "2024-01-31").points).toEqual([]);
    expect(() => parseYahooChart(fixtureJson("yahoo_error_like.json"), "2024-01-01", "2024-01-31")).toThrow("Not Found: No data found, symbol may be delisted");
    expect(() => parseYahooChart({}, "2024-01-01", "2024-01-31")).toThrow("the answer was not in the form expected");
  });
});

describe("mfapi", () => {
  it("parses dd-MM-yyyy NAVs oldest-first within range", () => {
    const r = parseMfapi(fixtureJson("mfapi_like.json"), "2024-01-01", "2024-01-04");
    expect(r.points.map((p) => [p.date, p.price.toFixed(), p.currency])).toEqual([
      ["2024-01-02", "79.5", "INR"],
      ["2024-01-03", "80.1234", "INR"],
      ["2024-01-04", "80.9876", "INR"],
    ]);
    expect(mfapiUrl("122639")).toBe("https://api.mfapi.in/mf/122639");
    expect(() => parseMfapi({ status: "FAIL", data: [] }, "2024-01-01", "2024-01-04")).toThrow('the answer was "FAIL"');
  });
});

describe("amfi", () => {
  it("matches either ISIN column, skips N.A. and category lines", () => {
    const text = fixtureText("amfi_navhistory_like.txt");
    const growth = parseAmfiNavHistory(text, "INF000A01011", "2024-01-01", "2024-01-31");
    expect(growth.map((p) => [p.date, p.price.toFixed()])).toEqual([
      ["2024-01-03", "80.1234"],
      ["2024-01-04", "80.9876"],
      ["2024-01-05", "81.4321"],
    ]);
    const reinvest = parseAmfiNavHistory(text, "inf000a01037", "2024-01-01", "2024-01-31");
    expect(reinvest.map((p) => [p.date, p.price.toFixed()])).toEqual([["2024-01-03", "25.5"]]);
    expect(parseAmfiNavHistory(text, "INF999999999", "2024-01-01", "2024-01-31")).toEqual([]);
    expect(() => parseAmfiNavHistory("<!DOCTYPE html><html>err</html>", "X", "2024-01-01", "2024-01-31")).toThrow(/^a web page came back in place of the report/);
  });
  it("reads the columns from the report's own header: the layout with a plan and an option column gives the same rows", () => {
    const text = fixtureText("amfi_navhistory_plan_option_like.txt");
    const growth = parseAmfiNavHistory(text, "INF000A01011", "2024-01-01", "2024-01-31");
    expect(growth.map((p) => [p.date, p.price.toFixed()])).toEqual([
      ["2024-01-03", "80.1234"],
      ["2024-01-04", "80.9876"],
      ["2024-01-05", "81.4321"],
    ]);
    expect(parseAmfiNavHistory(text, "inf000a01037", "2024-01-01", "2024-01-31").map((p) => [p.date, p.price.toFixed()])).toEqual([["2024-01-03", "25.5"]]);
    expect(parseAmfiNavHistory(text, "INF000A01045", "2024-01-01", "2024-01-31")).toHaveLength(1);
    // a plan or an option is never taken for an ISIN
    expect(parseAmfiNavHistory(text, "Direct Plan", "2024-01-01", "2024-01-31")).toEqual([]);
  });
  it("fetches one shared 90-day window when no AMC code narrows the report, chunks fully when it does", async () => {
    const http = fakeHttp([{ match: "portal.amfiindia.com", respond: () => response(200, fixtureText("amfi_navhistory_like.txt")) }]);
    const src = createAmfiSource();
    const a = mkInstrument({ kind: "mf", isin: "INF000A01011" });
    const b = mkInstrument({ kind: "mf", isin: "INF000A01045" });
    expect((await src.fetchDaily(a, "2014-01-01", "2024-01-08", http)).points).toHaveLength(3);
    expect((await src.fetchDaily(b, "2014-01-01", "2024-01-08", http)).points).toHaveLength(1);
    expect(http.calls).toEqual(["https://portal.amfiindia.com/DownloadNAVHistoryReport_Po.aspx?frmdt=11-Oct-2023&todt=08-Jan-2024"]);
    const c = mkInstrument({ kind: "mf", isin: "INF000A01011", identifiers: { amfi_mf: "42" } });
    await src.fetchDaily(c, "2023-10-01", "2024-01-08", http);
    expect(http.calls.slice(1)).toEqual([
      "https://portal.amfiindia.com/DownloadNAVHistoryReport_Po.aspx?mf=42&tp=1&frmdt=01-Oct-2023&todt=29-Dec-2023",
      "https://portal.amfiindia.com/DownloadNAVHistoryReport_Po.aspx?mf=42&tp=1&frmdt=30-Dec-2023&todt=08-Jan-2024",
    ]);
  });
  it("formats the report URL", () => {
    expect(amfiHistoryUrl("2024-01-01", "2024-03-30")).toBe(
      "https://portal.amfiindia.com/DownloadNAVHistoryReport_Po.aspx?frmdt=01-Jan-2024&todt=30-Mar-2024",
    );
    expect(amfiHistoryUrl("2024-01-01", "2024-01-02", "42")).toContain("mf=42&tp=1&frmdt=");
  });
});

describe("frankfurter", () => {
  it("parses the rates map for the quote currency and drops out-of-range days", () => {
    const pts = parseFrankfurter(fixtureJson("frankfurter_usd_inr_like.json"), "INR", "2024-01-03", "2024-01-31");
    expect(pts.map((p) => [p.date, p.rate.toFixed()])).toEqual([
      ["2024-01-03", "83.3"],
      ["2024-01-04", "83.25"],
      ["2024-01-05", "83.12"],
    ]);
    expect(parseFrankfurter(fixtureJson("frankfurter_usd_inr_like.json"), "EUR", "2024-01-01", "2024-01-31")).toEqual([]);
    expect(frankfurterUrl("USD", "INR", "2024-01-01", "2024-12-31")).toBe("https://api.frankfurter.app/2024-01-01..2024-12-31?from=USD&to=INR");
  });
});
