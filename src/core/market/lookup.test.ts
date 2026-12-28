import { describe, expect, it } from "vitest";
import type { Instrument } from "@/core/db/schema";
import { goldPurityFor } from "./sources/gold";
import { yahooSource } from "./sources/yahoo";
import { fakeHttp, fixtureText, response } from "./testutil";

const inst = (over: Partial<Instrument>): Instrument =>
  ({ id: "i", kind: "equity", name: "Sample", symbol: "OLDNAME", isin: "INE155A01022", exchange: "NSE", currency: "INR", assetClass: "equity", subClass: null, geography: "india", liquidity: "liquid", identifiers: {}, priceSource: null, manualValued: false, notes: null, createdAt: "", updatedAt: "", ...over }) as Instrument;

describe("a renamed ticker is found again from its ISIN", () => {
  it("asks Yahoo's search on a 404, prefers the NSE listing, and hands the new symbol back to be stored", async () => {
    const http = fakeHttp([
      { match: "/chart/OLDNAME.NS?", respond: () => response(404, JSON.stringify({ chart: { result: null, error: { code: "Not Found", description: "No data found, symbol may be delisted" } } })) },
      { match: "/v1/finance/search?q=INE155A01022", respond: () => response(200, JSON.stringify({ quotes: [{ symbol: "NEWNAME.BO", exchange: "BSE" }, { symbol: "NEWNAME.NS", exchange: "NSI", quoteType: "EQUITY" }] })) },
      { match: "/chart/NEWNAME.NS?", respond: () => response(200, fixtureText("yahoo_chart_like.json")) },
    ]);
    const r = await yahooSource.fetchDaily(inst({}), "2024-01-01", "2024-01-08", http);
    expect(r.points.length).toBeGreaterThan(0);
    expect(r.resolved).toEqual({ yahoo: "NEWNAME.NS" });
  });
  it("gives up when Yahoo does not know the ISIN either, and never overrides a symbol the user set", async () => {
    const http = fakeHttp([
      { match: "/chart/", respond: () => response(404, "{}") },
      { match: "/v1/finance/search", respond: () => response(200, JSON.stringify({ quotes: [] })) },
    ]);
    await expect(yahooSource.fetchDaily(inst({}), "2024-01-01", "2024-01-08", http)).rejects.toThrow(/404/);
    await expect(yahooSource.fetchDaily(inst({ identifiers: { yahoo: "MINE.NS" } }), "2024-01-01", "2024-01-08", http)).rejects.toThrow(/404/);
    expect(http.calls.filter((u) => u.includes("/v1/finance/search"))).toHaveLength(1);
  });
});

describe("a sovereign gold bond is gold", () => {
  it("is priced from gold at 999 fineness without any key", () => {
    expect(goldPurityFor(inst({ kind: "sgb", symbol: "SGBMAR29X", isin: "IN0020240019" }))!.toFixed()).toBe("0.999");
    expect(goldPurityFor(inst({ kind: "equity" }))).toBeNull();
    expect(goldPurityFor(inst({ kind: "sgb", identifiers: { gold: "22k" } }))!.toFixed()).toBe("0.916");
  });
});
