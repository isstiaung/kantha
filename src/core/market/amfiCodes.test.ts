import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import * as repo from "@/core/repo";
import { refreshMarketData } from "./refresh";
import { AMFI_NAVALL_URL, fundsWithoutCode, parseNavAll, resolveAmfiCodes } from "./sources/amfiCodes";
import { fakeHttp, response } from "./testutil";

const NAVALL = [
  "Scheme Code;ISIN Div Payout/ ISIN Growth;ISIN Div Reinvestment;Scheme Name;Net Asset Value;Date",
  "Open Ended Schemes(Equity Scheme - Flexi Cap Fund)",
  " ",
  "Sample Mutual Fund",
  " ",
  "122639;INF879O01027;-;Sample Flexi Cap Fund - Direct Plan - Growth;89.1234;28-Oct-2026",
  "122640;INF879O01035;INF879O01043;Sample Flexi Cap Fund - Direct Plan - IDCW;41.0000;28-Oct-2026",
  "Open Ended Schemes(Other Scheme - Index Funds)",
  "123456;INF000ZZ0001;;Sample Nifty Index Fund - Direct Plan - Growth;12.5;28-Oct-2026",
  "bad line without enough fields",
].join("\r\n");

const MFAPI = JSON.stringify({ meta: { scheme_code: 122639, scheme_name: "Sample Flexi Cap Fund - Direct Plan - Growth" }, status: "SUCCESS", data: [{ date: "28-10-2026", nav: "89.1234" }, { date: "27-10-2026", nav: "88.9" }] });

describe("AMFI scheme codes from ISINs", () => {
  it("maps growth, payout and reinvestment ISINs to the scheme, skipping headings", () => {
    const m = parseNavAll(NAVALL);
    expect(m.get("INF879O01027")?.schemeCode).toBe("122639");
    expect(m.get("INF879O01035")?.schemeCode).toBe("122640");
    expect(m.get("INF879O01043")?.schemeCode).toBe("122640");
    expect(m.get("INF000ZZ0001")?.schemeName).toBe("Sample Nifty Index Fund - Direct Plan - Growth");
    expect(m.size).toBe(4);
    expect(() => parseNavAll("<html><body>down</body></html>")).toThrow("a web page came back in place of the list of NAVs");
  });
  it("stores the code on every fund that has an ISIN and no code, and names the ones AMFI does not list", async () => {
    const { db, close } = await testDb();
    const flexi = await repo.createInstrument(db, { name: "SAMPLE FLEXI CAP FUND - DIRECT PLAN", symbol: "SAMPLE FLEXI CAP FUND - DIRECT PLAN", isin: "INF879O01027", kind: "mf", currency: "INR", assetClass: "equity", geography: "india" });
    const gone = await repo.createInstrument(db, { name: "Closed Fund", isin: "INF999999999", kind: "mf", currency: "INR", assetClass: "equity", geography: "india" });
    const coded = await repo.createInstrument(db, { name: "Already coded", isin: "INF879O01035", kind: "mf", currency: "INR", assetClass: "equity", geography: "india", identifiers: { amfi: "1" } });
    const equity = await repo.createInstrument(db, { name: "Not a fund", symbol: "SAMPLECO", isin: "INE000A01001", kind: "equity", currency: "INR", assetClass: "equity", geography: "india" });
    const all = await repo.listInstruments(db);
    expect(fundsWithoutCode(all).map((i) => `${i.name}:${JSON.stringify(i.identifiers)}`).sort()).toEqual([`${flexi.name}:{}`, `${gone.name}:{}`].sort());
    const http = fakeHttp([{ match: AMFI_NAVALL_URL, respond: () => response(200, NAVALL) }]);
    const r = await resolveAmfiCodes(db, http, all);
    expect(r.resolved.map((x) => `${x.instrument.id}:${x.schemeCode}`)).toEqual([`${flexi.id}:122639`]);
    expect(r.unlisted.map((i) => i.id)).toEqual([gone.id]);
    expect((await repo.getInstrument(db, flexi.id))!.identifiers).toEqual({ amfi: "122639", amfi_name: "Sample Flexi Cap Fund - Direct Plan - Growth" });
    expect((await repo.getInstrument(db, coded.id))!.identifiers).toEqual({ amfi: "1" });
    expect((await repo.getInstrument(db, equity.id))!.identifiers).toEqual({});
    expect(http.calls.filter((u) => u === AMFI_NAVALL_URL)).toHaveLength(1);
    // a fund AMFI does not list is asked about again next time (one small download) until it is valued by hand
    const again = fakeHttp([{ match: AMFI_NAVALL_URL, respond: () => response(200, NAVALL) }]);
    await resolveAmfiCodes(db, again, await repo.listInstruments(db));
    expect(again.calls).toEqual([AMFI_NAVALL_URL]);
    await repo.updateInstrument(db, gone.id, { manualValued: true });
    const quiet = fakeHttp([{ match: AMFI_NAVALL_URL, respond: () => response(200, NAVALL) }]);
    await resolveAmfiCodes(db, quiet, await repo.listInstruments(db));
    expect(quiet.calls).toEqual([]);
    close();
  });
  it("a refresh resolves the code first and then prices the fund through mfapi; the report says so", async () => {
    const { db, close } = await testDb();
    const flexi = await repo.createInstrument(db, { name: "SAMPLE FLEXI CAP FUND - DIRECT PLAN", isin: "INF879O01027", kind: "mf", currency: "INR", assetClass: "equity", geography: "india" });
    const http = fakeHttp([
      { match: AMFI_NAVALL_URL, respond: () => response(200, NAVALL) },
      { match: /api\.mfapi\.in\/mf\/122639/, respond: () => response(200, MFAPI) },
      { match: /portal\.amfiindia\.com/, respond: () => response(200, "<html>down</html>") },
    ]);
    const report = await refreshMarketData(db, http, { instrumentIds: [flexi.id], fx: false, delayMs: 0, asOf: "2026-10-28" });
    expect(report.errors).toEqual([]);
    expect(report.notes[0]).toMatch(/Found the AMFI scheme code of 1 fund from its ISIN: SAMPLE FLEXI CAP FUND - DIRECT PLAN \(122639\)/);
    expect(report.instruments[0]).toMatchObject({ source: "mfapi", fetched: 2 });
    expect((await repo.getInstrument(db, flexi.id))!.identifiers.amfi).toBe("122639");
    // the download failing is reported, and the fund is still tried through the history portal
    const broken = await repo.createInstrument(db, { name: "Another fund", isin: "INF000ZZ0001", kind: "mf", currency: "INR", assetClass: "equity", geography: "india" });
    const down = fakeHttp([{ match: AMFI_NAVALL_URL, respond: () => response(503, "nope") }, { match: /portal\.amfiindia\.com/, respond: () => response(200, "<html>down</html>") }]);
    const r2 = await refreshMarketData(db, down, { instrumentIds: [broken.id], fx: false, delayMs: 0, asOf: "2026-10-28", retry: { maxRetries: 0 } });
    // the list could not be fetched and the history portal failed too: the user sees both
    expect(r2.errors.some((e) => /AMFI scheme codes/.test(e))).toBe(true);
    expect(r2.notes).toEqual([]);
    close();
  });
});

describe("what the lookup leaves alone (review suggestions)", () => {
  it("skips foreign ISINs, pinned sources, manual values and a code the user cleared or set to none", async () => {
    const { db, close } = await testDb();
    const base = { kind: "mf" as const, currency: "INR", assetClass: "equity" as const, geography: "india" as const };
    const indian = await repo.createInstrument(db, { ...base, name: "Indian", isin: "INF879O01027" });
    await repo.createInstrument(db, { ...base, name: "Foreign", isin: "LU0123456789" });
    await repo.createInstrument(db, { ...base, name: "Pinned", isin: "INF000ZZ0001", priceSource: "manual" });
    await repo.createInstrument(db, { ...base, name: "Cleared", isin: "INF000ZZ0001", identifiers: { amfi: "" } });
    await repo.createInstrument(db, { ...base, name: "Opted out", isin: "INF000ZZ0001", identifiers: { amfi: "none" } });
    await repo.createInstrument(db, { ...base, name: "By hand", isin: "INF000ZZ0001", manualValued: true });
    expect(fundsWithoutCode(await repo.listInstruments(db)).map((i) => i.id)).toEqual([indian.id]);
    close();
  });
});

describe("a fund whose full history stalls", () => {
  it("is priced from its latest NAV, and the history is tried again next time", async () => {
    const { mfapiSource } = await import("./sources/mfapi");
    const inst = { identifiers: { amfi: "122639" }, name: "Sample" } as unknown as import("@/core/db/schema").Instrument;
    const http = fakeHttp([
      { match: /mf\/122639\/latest/, respond: () => response(200, JSON.stringify({ meta: { scheme_code: 122639 }, status: "SUCCESS", data: [{ date: "28-10-2026", nav: "89.1234" }] })) },
      { match: /mf\/122639$/, respond: () => { throw new Error("The operation was aborted due to timeout"); } },
    ]);
    const r = await mfapiSource.fetchDaily(inst, "2024-01-01", "2026-10-28", http);
    expect(r.partial).toBe(true);
    expect(r.points.map((p) => `${p.date}=${p.price.toFixed()}`)).toEqual(["2026-10-28=89.1234"]);
  });
});
