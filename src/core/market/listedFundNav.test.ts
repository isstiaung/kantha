// A listed fund (an ETF) whose exchange ticker has gone quiet is priced at its NAV, found from its ISIN.
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import type { Db } from "@/core/db/drizzle";
import { D } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { refreshMarketData } from "./refresh";
import { AMFI_NAVALL_URL } from "./sources/amfiCodes";
import { fakeHttp, response, type Route } from "./testutil";

const ISIN = "INF000ZZ0G01";
const NAVALL = ["Scheme Code;ISIN Div Payout/ ISIN Growth;ISIN Div Reinvestment;Scheme Name;Net Asset Value;Date", "Open Ended Schemes(Other Scheme - Gold ETF)", "Sample Mutual Fund", `111000;${ISIN};-;Sample Gold ETF;52.4000;24-Apr-2026`].join("\r\n");
const nav = (rows: [string, string][]) => JSON.stringify({ meta: { scheme_code: 111000, scheme_name: "Sample Gold ETF" }, status: "SUCCESS", data: rows.map(([date, n]) => ({ date, nav: n })) });
const NAVS = nav([["24-04-2026", "52.4000"], ["23-04-2026", "52.9000"], ["11-03-2026", "59.7900"], ["06-03-2026", "59.1700"], ["05-03-2026", "59.6000"], ["12-02-2026", "58.2000"]]);

const unix = (iso: string): number => Date.parse(`${iso}T10:00:00Z`) / 1000;
/** A Yahoo chart body with these closes (none: the ticker is known and has nothing in the window). */
const chart = (closes: [string, number][]) =>
  JSON.stringify({ chart: { result: [{ meta: { currency: "INR", gmtoffset: 19800 }, timestamp: closes.map(([d]) => unix(d)), indicators: { quote: [{ close: closes.map(([, c]) => c) }] } }], error: null } });
const NOT_FOUND = JSON.stringify({ chart: { result: null, error: { code: "Not Found", description: "No data found, symbol may be delisted" } } });

const routes = (yahoo: Route["respond"], extra: Route[] = []): Route[] => [
  ...extra,
  { match: /finance\/chart\//, respond: yahoo },
  { match: /finance\/search/, respond: () => response(200, JSON.stringify({ quotes: [] })) },
  { match: AMFI_NAVALL_URL, respond: () => response(200, NAVALL) },
  { match: /api\.mfapi\.in\/mf\/111000/, respond: () => response(200, NAVS) },
];

async function fund(db: Db, over: Partial<Parameters<typeof repo.createInstrument>[1]> = {}) {
  const account = await repo.createAccount(db, { name: "Broker", institution: "Sample", type: "broker", currency: "INR", country: "IN" });
  const instr = await repo.createInstrument(db, { name: "SGOLDETF", symbol: "SGOLDETF", exchange: "NSE", isin: ISIN, kind: "etf", currency: "INR", assetClass: "gold", geography: "india", ...over });
  await repo.createTransaction(db, { accountId: account.id, instrumentId: instr.id, type: "BUY", tradeDate: "2026-02-12", quantity: D(10), price: D("58.2"), amount: D(582), fees: D(0), taxes: D(0), currency: "INR" });
  return instr;
}
const run = (db: Db, http: ReturnType<typeof fakeHttp>, id: string, asOf = "2026-04-26") => refreshMarketData(db, http, { instrumentIds: [id], fx: false, delayMs: 0, asOf, retry: { maxRetries: 0 } });
const stored = async (db: Db, id: string) => (await repo.pricesFor(db, id)).map((p) => `${p.date} ${p.price.toFixed()} ${p.source}`).sort();

describe("a listed fund whose ticker has gone quiet", () => {
  it("a ticker the feed no longer knows, and no symbol for its ISIN: priced at its NAV from the day the ledger needs", async () => {
    const { db, close } = await testDb();
    const instr = await fund(db);
    const http = fakeHttp(routes(() => response(404, NOT_FOUND)));
    const report = await run(db, http, instr.id);
    expect(report.errors).toEqual([]);
    expect(report.instruments[0]).toMatchObject({ source: "mfapi", fetched: 6 });
    expect((await repo.getInstrument(db, instr.id))!.identifiers).toMatchObject({ amfi: "111000", amfi_name: "Sample Gold ETF" });
    expect(report.notes.join("\n")).toMatch(/SGOLDETF: now priced at its fund NAV \(Sample Gold ETF, AMFI scheme code 111000, found from its ISIN\)/);
    expect((await stored(db, instr.id)).at(-1)).toBe("2026-04-24 52.4 mfapi");
    // from then on the NAV source leads: no ticker asked, no list downloaded, only what is new fetched
    const next = fakeHttp(routes(() => response(404, NOT_FOUND)));
    const again = await run(db, next, instr.id, "2026-04-27");
    expect(again.errors).toEqual([]);
    expect(next.calls.filter((u) => /yahoo|NAVAll/.test(u))).toEqual([]);
    expect(again.instruments[0]).toMatchObject({ source: "mfapi", from: "2026-04-24" });
    close();
  });

  it("a renamed ticker that still serves its old closes and nothing since: the NAV replaces the frozen closes", async () => {
    const { db, close } = await testDb();
    const instr = await fund(db);
    // the old ticker's last real close was 5 Mar; the feed repeated it until 11 Mar and then went silent
    await repo.upsertPrices(db, [
      { instrumentId: instr.id, date: "2026-03-05", price: D("59.8"), currency: "INR", source: "yahoo" },
      { instrumentId: instr.id, date: "2026-03-06", price: D("59.8"), currency: "INR", source: "yahoo" },
      { instrumentId: instr.id, date: "2026-03-11", price: D("59.8"), currency: "INR", source: "yahoo" },
    ]);
    const since = (url: string): number => Number(/period1=(\d+)/.exec(url)?.[1] ?? 0);
    const http = fakeHttp(routes((url) => response(200, since(url) > unix("2026-02-24") ? chart([]) : chart([["2026-02-12", 58.4], ["2026-03-05", 59.8]]))));
    const report = await run(db, http, instr.id);
    expect(report.errors).toEqual([]);
    expect(report.instruments[0]).toMatchObject({ source: "mfapi" });
    const prices = await stored(db, instr.id);
    expect(prices).toContain("2026-03-06 59.17 mfapi");
    expect(prices).toContain("2026-03-11 59.79 mfapi");
    expect(prices.at(-1)).toBe("2026-04-24 52.4 mfapi");
    close();
  });

  it("old closes only, on a full fetch: a series that stops weeks short of today has ended", async () => {
    const { db, close } = await testDb();
    const instr = await fund(db);
    const http = fakeHttp(routes(() => response(200, chart([["2026-02-12", 58.4], ["2026-03-05", 59.8]]))));
    const report = await run(db, http, instr.id);
    expect(report.errors).toEqual([]);
    expect(report.instruments[0]).toMatchObject({ source: "mfapi" });
    expect((await stored(db, instr.id)).at(-1)).toBe("2026-04-24 52.4 mfapi");
    close();
  });

  it("a live ticker keeps its traded closes; a quiet few days or a failed request does not move it to the NAV", async () => {
    const { db, close } = await testDb();
    const instr = await fund(db);
    // (its closes reach back to the purchase: a feed that begins later is another case, below)
    const live = fakeHttp(routes(() => response(200, chart([["2026-02-12", 58.3], ["2026-04-23", 52.8], ["2026-04-24", 52.5]]))));
    expect((await run(db, live, instr.id)).instruments[0]).toMatchObject({ source: "yahoo", fetched: 3 });
    expect(live.calls.some((u) => /NAVAll|mfapi/.test(u))).toBe(false);
    // three days later, nothing new yet
    const quiet = fakeHttp(routes(() => response(200, chart([]))));
    const r1 = await run(db, quiet, instr.id, "2026-04-27");
    expect(r1.instruments[0]!.error).toBe("Yahoo Finance: no prices");
    expect(quiet.calls.some((u) => /NAVAll|mfapi/.test(u))).toBe(false);
    // the feed is down
    const down = fakeHttp(routes(() => response(503, "busy")));
    const r2 = await run(db, down, instr.id, "2026-04-27");
    expect(r2.instruments[0]!.error).toMatch(/^Yahoo Finance: /);
    expect(down.calls.some((u) => /NAVAll|mfapi/.test(u))).toBe(false);
    expect((await repo.getInstrument(db, instr.id))!.identifiers["amfi"]).toBeUndefined();
    close();
  });

  it("leaves alone a share, a fund AMFI does not list, and a fund told to take no AMFI code", async () => {
    const { db, close } = await testDb();
    const share = await fund(db, { name: "RIGHTS-RE", symbol: "RIGHTS-RE", isin: "INE000A20018", kind: "equity", assetClass: "equity" });
    const gone = await fund(db, { name: "GONEETF", symbol: "GONEETF", isin: "INF000ZZ0X99" });
    const opted = await fund(db, { name: "OPTEDETF", symbol: "OPTEDETF", identifiers: { amfi: "none" } });
    for (const i of [share, gone, opted]) {
      const http = fakeHttp(routes(() => response(404, NOT_FOUND), [{ match: /api\.mfapi\.in\/mf\/none/, respond: () => response(404, "") }]));
      const r = await run(db, http, i.id);
      expect(r.instruments[0]!.error, i.name).toBeTruthy();
      expect(http.calls.some((u) => /mfapi\.in\/mf\/111000/.test(u)), i.name).toBe(false);
    }
    expect((await run(db, fakeHttp(routes(() => response(404, NOT_FOUND))), gone.id)).instruments[0]!.error).toMatch(/AMFI does not list its ISIN/);
    close();
  });
});

describe("a listed fund whose exchange feed begins after it was first held", () => {
  // held for weeks before the feed begins: the ticker answers for the whole range and its first close is 27 Mar
  const lateFeed = () => response(200, chart([["2026-03-27", 60.3], ["2026-04-23", 53.1], ["2026-04-24", 52.7]]));

  it("the days before the feed's first close are priced at the fund's NAV; from the first close on, the traded price stands", async () => {
    const { db, close } = await testDb();
    const instr = await fund(db);
    const http = fakeHttp(routes(lateFeed));
    const report = await run(db, http, instr.id);
    expect(report.errors).toEqual([]);
    expect(await stored(db, instr.id)).toEqual([
      "2026-02-12 58.2 mfapi",
      "2026-03-05 59.6 mfapi",
      "2026-03-06 59.17 mfapi",
      "2026-03-11 59.79 mfapi",
      "2026-03-27 60.3 yahoo",
      "2026-04-23 53.1 yahoo",
      "2026-04-24 52.7 yahoo",
    ]);
    expect(report.notes.join("\n")).toMatch(/SGOLDETF: priced at its fund NAV \(Sample Gold ETF, AMFI scheme code 111000\) from 12 Feb 2026 until its exchange price source's first close on 27 Mar 2026/);
    // the ticker still leads: the fund is not moved to its NAV
    expect((await repo.getInstrument(db, instr.id))!.identifiers["amfi"]).toBeUndefined();
    // the next refresh asks the ticker for what is new and nothing of AMFI
    const next = fakeHttp(routes(lateFeed));
    const again = await run(db, next, instr.id, "2026-04-27");
    expect(again.errors).toEqual([]);
    expect(next.calls.filter((u) => /NAVAll|mfapi/.test(u))).toEqual([]);
    expect(again.instruments[0]).toMatchObject({ source: "yahoo" });
    close();
  });

  it("an ISIN AMFI does not list is asked once, and a feed that reaches back to the purchase asks nothing", async () => {
    const { db, close } = await testDb();
    const unlisted = await fund(db, { isin: "INF000ZZ0G99" });
    const first = fakeHttp(routes(lateFeed));
    await run(db, first, unlisted.id);
    expect(first.calls.filter((u) => /NAVAll/.test(u))).toHaveLength(1);
    expect((await stored(db, unlisted.id)).filter((p) => p.endsWith("mfapi"))).toEqual([]);
    const second = fakeHttp(routes(lateFeed));
    await run(db, second, unlisted.id, "2026-04-27");
    expect(second.calls.filter((u) => /NAVAll/.test(u))).toEqual([]);
    close();

    const other = await testDb();
    const whole = await fund(other.db);
    const http = fakeHttp(routes(() => response(200, chart([["2026-02-12", 58.4], ["2026-03-27", 60.3], ["2026-04-24", 52.7]]))));
    await run(other.db, http, whole.id);
    expect(http.calls.filter((u) => /NAVAll|mfapi/.test(u))).toEqual([]);
    other.close();
  });
});
