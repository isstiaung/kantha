// Adversarial review: a listed fund priced at its NAV before its exchange feed's first close. Synthetic data only.
// Cases marked FAILS (they did, before the rule) state what a general rule should do; cases marked SOUND were checked and hold.
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import type { Db } from "@/core/db/drizzle";
import { perform } from "@/core/decisions/journal";
import { D } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { refreshMarketData } from "./refresh";
import { AMFI_NAVALL_URL } from "./sources/amfiCodes";
import { fakeHttp, response, type Route } from "./testutil";

const ISIN = "INF000ZZ0G01";
const HEADER = "Scheme Code;ISIN Div Payout/ ISIN Growth;ISIN Div Reinvestment;Scheme Name;Net Asset Value;Date";
const NAVALL = [HEADER, "Open Ended Schemes(Other Scheme - Gold ETF)", "Sample Mutual Fund", `111000;${ISIN};-;Sample Gold ETF;72.5000;02-May-2025`].join("\r\n");
const nav = (rows: [string, string][]) => JSON.stringify({ meta: { scheme_code: 111000, scheme_name: "Sample Gold ETF" }, status: "SUCCESS", data: rows.map(([date, n]) => ({ date, nav: n })) });
const NAVS = nav([["02-05-2025", "72.5000"], ["01-05-2025", "73.0000"], ["19-03-2025", "82.0400"], ["14-03-2025", "81.2500"], ["13-03-2025", "82.1000"], ["20-02-2025", "80.0000"]]);
const unix = (iso: string): number => Date.parse(`${iso}T10:00:00Z`) / 1000;
const chart = (closes: [string, number][]) =>
  JSON.stringify({ chart: { result: [{ meta: { currency: "INR", gmtoffset: 19800 }, timestamp: closes.map(([d]) => unix(d)), indicators: { quote: [{ close: closes.map(([, c]) => c) }] } }], error: null } });
// held for weeks before the feed begins: the ticker answers for the whole range and its first close is 4 Apr
const lateFeed = (first = 83.2) => () => response(200, chart([["2025-04-04", first], ["2025-05-01", 73.4], ["2025-05-02", 72.9]]));

const routes = (over: { navAll?: Route["respond"]; mfapi?: Route["respond"]; yahoo?: Route["respond"] } = {}): Route[] => [
  { match: /finance\/chart\//, respond: over.yahoo ?? lateFeed() },
  { match: /finance\/search/, respond: () => response(200, JSON.stringify({ quotes: [] })) },
  { match: AMFI_NAVALL_URL, respond: over.navAll ?? (() => response(200, NAVALL)) },
  { match: /api\.mfapi\.in\/mf\/111000/, respond: over.mfapi ?? (() => response(200, NAVS)) },
];

async function fund(db: Db, over: { isin?: string; price?: number } = {}) {
  const account = await repo.createAccount(db, { name: "Broker", institution: "Sample", type: "broker", currency: "INR", country: "IN" });
  const instr = await repo.createInstrument(db, { name: "SGOLDETF", symbol: "SGOLDETF", exchange: "NSE", isin: over.isin ?? ISIN, kind: "etf", currency: "INR", assetClass: "gold", geography: "india" });
  const price = over.price ?? 80;
  await repo.createTransaction(db, { accountId: account.id, instrumentId: instr.id, type: "BUY", tradeDate: "2025-02-20", quantity: D(10), price: D(price), amount: D(price * 10), fees: D(0), taxes: D(0), currency: "INR" });
  return instr;
}
const run = (db: Db, http: ReturnType<typeof fakeHttp>, id: string, asOf = "2025-05-04", extra: Parameters<typeof refreshMarketData>[2] = {}) =>
  refreshMarketData(db, http, { instrumentIds: [id], fx: false, delayMs: 0, asOf, retry: { maxRetries: 0 }, ...extra });
const stored = async (db: Db, id: string) => (await repo.pricesFor(db, id)).map((p) => `${p.date} ${p.price.toFixed()} ${p.source}`).sort();
const FILLED = ["2025-02-20 80 mfapi", "2025-03-13 82.1 mfapi", "2025-03-14 81.25 mfapi", "2025-03-19 82.04 mfapi", "2025-04-04 83.2 yahoo", "2025-05-01 73.4 yahoo", "2025-05-02 72.9 yahoo"];

describe("review: what is remembered as \"asked, nothing there\"", () => {
  it("FAILS: AMFI's list cut short on one download (200, no schemes) is remembered as \"not listed\", and the fund is never asked about again", async () => {
    const { db, close } = await testDb();
    const instr = await fund(db);
    await run(db, fakeHttp(routes({ navAll: () => response(200, `${HEADER}\r\n`) })), instr.id);
    await run(db, fakeHttp(routes()), instr.id, "2025-05-05");
    expect(await stored(db, instr.id)).toEqual(FILLED);
    close();
  });

  it("FAILS: the NAV mirror answering once with no rows (200, SUCCESS, empty) is remembered as final", async () => {
    const { db, close } = await testDb();
    const instr = await fund(db);
    await run(db, fakeHttp(routes({ mfapi: () => response(200, nav([])) })), instr.id);
    await run(db, fakeHttp(routes()), instr.id, "2025-05-05");
    expect(await stored(db, instr.id)).toEqual(FILLED);
    close();
  });

  it("FAILS: an ISIN AMFI did not list, corrected on the Instruments page, is still remembered as not listed", async () => {
    const { db, close } = await testDb();
    const instr = await fund(db, { isin: "INF000ZZ0G99" });
    await run(db, fakeHttp(routes()), instr.id);
    await perform(db, "instrument.update", { id: instr.id, patch: { isin: ISIN } });
    await run(db, fakeHttp(routes()), instr.id, "2025-05-05");
    expect(await stored(db, instr.id)).toEqual(FILLED);
    close();
  });

  it("SOUND: a NAV mirror that is down is asked again at the next refresh", async () => {
    const { db, close } = await testDb();
    const instr = await fund(db);
    const report = await run(db, fakeHttp(routes({ mfapi: () => response(503, "busy") })), instr.id);
    expect(report.notes.join("\n")).toMatch(/could not be fetched/);
    await run(db, fakeHttp(routes()), instr.id, "2025-05-05");
    expect(await stored(db, instr.id)).toEqual(FILLED);
    close();
  });
});

describe("review: the series it leaves", () => {
  it("SOUND: a full refresh that replaces the feed's prices ends with the same series, NAV days and feed days", async () => {
    const { db, close } = await testDb();
    const instr = await fund(db);
    await run(db, fakeHttp(routes()), instr.id);
    expect(await stored(db, instr.id)).toEqual(FILLED);
    await run(db, fakeHttp(routes()), instr.id, "2025-05-04", { force: true, replaceFeedPrices: true });
    expect(await stored(db, instr.id)).toEqual(FILLED);
    close();
  });

  it("FAILS (challenges the recorded decision): units bought at a premium to the NAV are marked down by the premium on the day they were bought, and the first close hands it back as a gain", async () => {
    const { db, close } = await testDb();
    // bought at 96 on the exchange while the NAV was 80 (a fund trading 20% over its NAV); first close on the feed 99.5
    const instr = await fund(db, { price: 96 });
    await run(db, fakeHttp(routes({ yahoo: lateFeed(99.5) })), instr.id);
    const prices = await repo.pricesFor(db, instr.id);
    const on = (date: string) => prices.filter((p) => p.date <= date).sort((a, b) => b.date.localeCompare(a.date))[0]?.price ?? D(96);
    // the ledger's own trade says what a unit traded at that day: the price the holding is valued at should not be 16% under it
    expect(on("2025-02-20").div(96).toNumber()).toBeGreaterThan(0.95);
    // and the step from the last NAV day to the first close should be the market's (+1%), not the premium (+21%)
    expect(on("2025-04-04").div(on("2025-04-03")).toNumber()).toBeLessThan(1.05);
    close();
  });
});
