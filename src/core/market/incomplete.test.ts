// A fund whose full history stalls (only the latest NAV came through): asked again at the end of the run, and remembered until a
// later run fetches it.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import type { Db } from "@/core/db/drizzle";
import { D } from "@/core/model/decimal";
import type { IsoDate } from "@/core/model/dates";
import * as repo from "@/core/repo";
import { getMarketSettings, refreshMarketData } from "./refresh";
import { fakeHttp, fixtureText, response, type Route } from "./testutil";

let db: Db;
let close: () => void;

beforeEach(async () => {
  const t = await testDb();
  db = t.db;
  close = t.close;
});
afterEach(() => close());

const ASOF = "2026-10-29";
const HISTORY: IsoDate[] = ["2021-06-14", "2023-03-31", "2024-03-28", "2025-03-28", "2026-10-27", "2026-10-28"];

/** mfapi's body for these NAV dates, newest first. */
function mfapiBody(code: string, dates: IsoDate[]): string {
  const data = [...dates].sort().reverse().map((d) => ({ date: `${d.slice(8)}-${d.slice(5, 7)}-${d.slice(0, 4)}`, nav: "50.1234" }));
  return JSON.stringify({ meta: { scheme_code: Number(code) }, data, status: "SUCCESS" });
}

/** A scheme on mfapi whose full history times out `stalls` more times before it is served. */
interface Mirror {
  code: string;
  dates: IsoDate[];
  latest: IsoDate;
  stalls: number;
}

function mfapiRoutes(m: Mirror): Route[] {
  return [
    { match: new RegExp(`/mf/${m.code}/latest$`), respond: () => response(200, mfapiBody(m.code, [m.latest])) },
    {
      match: new RegExp(`/mf/${m.code}$`),
      respond: () => {
        if (m.stalls > 0) {
          m.stalls--;
          throw new Error("The operation was aborted due to timeout");
        }
        return response(200, mfapiBody(m.code, m.dates));
      },
    },
  ];
}

const yahooRoute: Route = { match: "/chart/SAMPLE.NS?", respond: () => response(200, fixtureText("yahoo_chart_like.json")) };

/** What each call asked for, in order. */
const asked = (calls: string[]) => calls.map((u) => (u.includes("/latest") ? "latest" : u.includes("mfapi") ? "history" : u.includes("/chart/") ? `yahoo ${/chart\/([^?]+)/.exec(u)![1]}` : u));

async function seed() {
  const broker = await repo.createAccount(db, { name: "Demat", institution: "Broker", type: "broker", currency: "INR", country: "IN" });
  // listed before the stock (same asset class, earlier name), so a retry after the stock shows it waited for the others
  const fund = await repo.createInstrument(db, { kind: "mf", name: "Alpha Sample Fund", currency: "INR", assetClass: "equity", geography: "india", identifiers: { amfi: "100002" } });
  const stock = await repo.createInstrument(db, { kind: "equity", name: "Sample Ltd", symbol: "SAMPLE", exchange: "NSE", currency: "INR", assetClass: "equity", geography: "india" });
  await repo.createTransaction(db, { accountId: broker.id, instrumentId: fund.id, type: "BUY", tradeDate: "2021-06-17", quantity: D(10), price: D(50), amount: D(500), fees: D(0), taxes: D(0), currency: "INR" });
  await repo.createTransaction(db, { accountId: broker.id, instrumentId: stock.id, type: "BUY", tradeDate: "2024-01-03", quantity: D(10), price: D(101.5), amount: D(1015), fees: D(0), taxes: D(0), currency: "INR" });
  return { broker, fund, stock };
}

describe("a fund history that stalls", () => {
  it("is asked again at the end of the run, paced like the rest, and a retry that works is an ordinary backfill", async () => {
    const { fund } = await seed();
    const mirror: Mirror = { code: "100002", dates: HISTORY, latest: "2026-10-28", stalls: 1 };
    const http = fakeHttp([...mfapiRoutes(mirror), yahooRoute]);
    const slept: number[] = [];
    const progress: string[] = [];
    const report = await refreshMarketData(db, http, { asOf: ASOF, fx: false, delayMs: 5, sleep: async (ms) => void slept.push(ms), onProgress: (m) => progress.push(m) });

    // the history stalls, today's NAV comes, the stock is fetched, and only then is the history asked again
    expect(asked(http.calls)).toEqual(["history", "latest", "yahoo SAMPLE.NS", "history"]);
    expect(slept).toEqual([5, 5]);
    const r = report.instruments.find((x) => x.instrumentId === fund.id)!;
    expect(r).toMatchObject({ source: "mfapi", fetched: 6, from: "2021-06-10" });
    expect(r.incompleteFrom).toBeUndefined();
    expect((await repo.pricesFor(db, fund.id)).map((p) => p.date).sort()).toEqual(HISTORY);
    expect(report.incompleteHistory).toEqual([]);
    expect(report.errors).toEqual([]);
    const s = await getMarketSettings(db);
    expect(s.backfilled?.[fund.id]).toBe("2021-06-10|mfapi");
    expect(s.incompleteHistory).toEqual({});
    // the last word on the fund is the outcome, not the first attempt
    expect(progress.filter((m) => m.startsWith("Alpha Sample Fund")).at(-1)).toBe("Alpha Sample Fund: 6 prices from mfapi.in");
  });

  it("a single-instrument refresh is retried the same way", async () => {
    const { fund } = await seed();
    const mirror: Mirror = { code: "100002", dates: HISTORY, latest: "2026-10-28", stalls: 1 };
    const http = fakeHttp([...mfapiRoutes(mirror), yahooRoute]);
    const report = await refreshMarketData(db, http, { asOf: ASOF, instrumentIds: [fund.id], sleep: async () => undefined });
    expect(asked(http.calls)).toEqual(["history", "latest", "history"]);
    expect(report.instruments).toHaveLength(1);
    expect(report.instruments[0]).toMatchObject({ fetched: 6 });
    expect(report.incompleteHistory).toEqual([]);
  });

  it("a history that stalls twice keeps today's price, is listed as incomplete in the report and the settings, until a later run fetches it", async () => {
    const { fund } = await seed();
    const mirror: Mirror = { code: "100002", dates: HISTORY, latest: "2026-10-28", stalls: 2 };
    const http = fakeHttp([...mfapiRoutes(mirror), yahooRoute]);
    const progress: string[] = [];
    const report = await refreshMarketData(db, http, { asOf: ASOF, fx: false, sleep: async () => undefined, onProgress: (m) => progress.push(m) });

    expect(asked(http.calls)).toEqual(["history", "latest", "yahoo SAMPLE.NS", "history", "latest"]);
    expect((await repo.pricesFor(db, fund.id)).map((p) => p.date)).toEqual(["2026-10-28"]);
    expect(report.instruments.find((x) => x.instrumentId === fund.id)).toMatchObject({ fetched: 1, incompleteFrom: "2021-06-10" });
    expect(report.incompleteHistory).toEqual([{ instrumentId: fund.id, name: "Alpha Sample Fund", from: "2021-06-10" }]);
    expect(report.errors).toEqual([]);
    let s = await getMarketSettings(db);
    expect(s.incompleteHistory).toEqual({ [fund.id]: "2021-06-10" });
    expect(s.backfilled?.[fund.id]).toBeUndefined();
    expect(progress.filter((m) => m.startsWith("Alpha Sample Fund")).at(-1)).toMatch(/still incomplete/);

    // the mirror is back: the next refresh fetches the whole history and the fund leaves the list
    const later = await refreshMarketData(db, http, { asOf: "2026-10-30", fx: false, sleep: async () => undefined });
    expect(later.instruments.find((x) => x.instrumentId === fund.id)).toMatchObject({ from: "2021-06-10", fetched: 6 });
    expect((await repo.pricesFor(db, fund.id)).map((p) => p.date).sort()).toEqual(HISTORY);
    expect(later.incompleteHistory).toEqual([]);
    s = await getMarketSettings(db);
    expect(s.incompleteHistory).toEqual({});
    expect(s.backfilled?.[fund.id]).toBe("2021-06-10|mfapi");
  });

  it("a plain error (a symbol Yahoo does not list) is not asked again", async () => {
    await seed();
    const gone = await repo.createInstrument(db, { kind: "equity", name: "Gone Ltd", symbol: "GONE", exchange: "NSE", currency: "INR", assetClass: "equity", geography: "india" });
    const mirror: Mirror = { code: "100002", dates: HISTORY, latest: "2026-10-28", stalls: 1 };
    const http = fakeHttp([...mfapiRoutes(mirror), yahooRoute]);
    const report = await refreshMarketData(db, http, { asOf: ASOF, fx: false, sleep: async () => undefined });
    // the fund's retry ran; the 404 was asked once
    expect(asked(http.calls).filter((c) => c === "yahoo GONE.NS")).toHaveLength(1);
    expect(asked(http.calls).at(-1)).toBe("history");
    expect(report.instruments.find((x) => x.instrumentId === gone.id)!.error).toMatch(/HTTP 404/);
    expect(report.errors).toEqual([expect.stringMatching(/^Gone Ltd: /)]);
    expect(report.incompleteHistory).toEqual([]);
    expect((await getMarketSettings(db)).incompleteHistory).toEqual({});
  });

  it("an instrument deleted since drops out of the list; one a run did not touch stays", async () => {
    const { fund, stock } = await seed();
    // a second fund with no transactions (so it can be deleted): its history starts at the default
    const other = await repo.createInstrument(db, { kind: "mf", name: "Beta Liquid Fund", currency: "INR", assetClass: "debt", geography: "india", identifiers: { amfi: "100003" } });
    const a: Mirror = { code: "100002", dates: HISTORY, latest: "2026-10-28", stalls: 2 };
    const b: Mirror = { code: "100003", dates: HISTORY, latest: "2026-10-28", stalls: 2 };
    const http = fakeHttp([...mfapiRoutes(a), ...mfapiRoutes(b), yahooRoute]);
    await refreshMarketData(db, http, { asOf: ASOF, fx: false, sleep: async () => undefined });
    expect((await getMarketSettings(db)).incompleteHistory).toEqual({ [fund.id]: "2021-06-10", [other.id]: "2014-01-01" });

    await repo.deleteInstrument(db, other.id);
    const report = await refreshMarketData(db, http, { asOf: ASOF, instrumentIds: [stock.id], sleep: async () => undefined });
    expect(report.incompleteHistory).toEqual([{ instrumentId: fund.id, name: "Alpha Sample Fund", from: "2021-06-10" }]);
    expect((await getMarketSettings(db)).incompleteHistory).toEqual({ [fund.id]: "2021-06-10" });
  });

  it("a daily refresh that gets only today's price leaves the days in between to fetch, and the next run fetches them", async () => {
    const { fund } = await seed();
    const mirror: Mirror = { code: "100002", dates: HISTORY.filter((d) => d <= "2025-03-28"), latest: "2025-03-28", stalls: 0 };
    const http = fakeHttp([...mfapiRoutes(mirror), yahooRoute]);
    const opts = { fx: false, instrumentIds: [fund.id], sleep: async () => undefined };
    await refreshMarketData(db, http, { ...opts, asOf: "2025-03-31" });
    expect((await getMarketSettings(db)).incompleteHistory).toEqual({});

    // months later the history stalls on both attempts: the NAVs between the last stored one and today's are missing
    Object.assign(mirror, { dates: HISTORY, latest: "2026-10-28", stalls: 2 });
    const gap = await refreshMarketData(db, http, { ...opts, asOf: ASOF });
    expect(gap.incompleteHistory).toEqual([{ instrumentId: fund.id, name: "Alpha Sample Fund", from: "2025-03-28" }]);
    expect((await repo.pricesFor(db, fund.id)).map((p) => p.date)).not.toContain("2026-10-27");

    // the next run asks from the last stored day before the gap, not from today's price, and the gap closes
    const next = await refreshMarketData(db, http, { ...opts, asOf: "2026-10-30" });
    expect(next.instruments[0]).toMatchObject({ from: "2025-03-28", fetched: 3 });
    expect((await repo.pricesFor(db, fund.id)).map((p) => p.date).sort()).toEqual(HISTORY);
    expect(next.incompleteHistory).toEqual([]);

    // only today's price, when it is the next one after the last stored, misses nothing: not listed, not retried
    Object.assign(mirror, { latest: "2026-10-29", stalls: 2 });
    http.calls.length = 0;
    const daily = await refreshMarketData(db, http, { ...opts, asOf: "2026-10-30" });
    expect(asked(http.calls)).toEqual(["history", "latest"]);
    expect(daily.incompleteHistory).toEqual([]);
  });
});
