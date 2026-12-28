// Valuation with partial prices: what a holding is worth on the days before its
// first price, and how a refresh fills that history once a fund gets its scheme code.
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { D, ZERO } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { buildAnalytics } from "@/core/analytics/context";
import { scopeReturns } from "@/core/analytics/returns";
import { refreshMarketData } from "@/core/market/refresh";
import { AMFI_NAVALL_URL } from "@/core/market/sources/amfiCodes";
import { fakeHttp, response } from "@/core/market/testutil";
import { loadEngineInput } from "@/core/reconcile/load";
import { netWorthAt, netWorthSeries } from "./networth";
import type { EngineInput } from "./valuation";
import { buy, deposit, mkAccount, mkInstrument, mkPrice } from "./testutil";

describe("a fund bought before its first NAV", () => {
  // Broker holds ₹10,00,000 of a stock at a flat price; ₹1,00,000 is paid in and put into a fund on
  // 3 March whose first NAV (at cost) is 10 March. Nothing moved in value, so every return is zero.
  const broker = mkAccount({ id: "rv-broker", type: "broker" });
  const STOCK = mkInstrument({ id: "rv-stock", symbol: "SAMPLE" });
  const FUND = mkInstrument({ id: "rv-fund", kind: "mf", identifiers: { amfi: "100001" } });
  const input: EngineInput = {
    accounts: [broker],
    instruments: [STOCK, FUND],
    transactions: [
      deposit("rv-broker", "2025-01-01", 1_000_000),
      buy("rv-broker", "rv-stock", "2025-01-01", 1000, 1000),
      deposit("rv-broker", "2025-03-03", 100_000),
      buy("rv-broker", "rv-fund", "2025-03-03", 10_000, 10),
    ],
    prices: [mkPrice("rv-stock", "2025-01-01", 1000), mkPrice("rv-stock", "2025-06-30", 1000), mkPrice("rv-fund", "2025-03-10", 10), mkPrice("rv-fund", "2025-06-30", 10)],
    fxRates: [],
    valuations: [],
  };

  it("portfolio TWR over a window where nothing changed in value is zero, not -1%", () => {
    const r = scopeReturns(buildAnalytics(input), { kind: "portfolio" }, "2025-01-01", "2025-06-30");
    // today: 0.9 on 3 March (the ₹1,00,000 paid in is counted as contribution but the fund is worth nothing yet),
    // then 1.1 on 10 March when it is first priced: 0.99, a -1% return that never happened
    expect(r.twr.cumulative!.toNumber()).toBeCloseTo(0, 6);
  });

  it("a returns window that starts between the purchase and the first NAV shows no gain (XIRR)", () => {
    const r = scopeReturns(buildAnalytics(input), { kind: "portfolio" }, "2025-03-05", "2025-06-30");
    // today the start value misses the fund, so its first NAV reads as ₹1,00,000 of gain
    expect(r.gainInr.toFixed()).toBe("0");
  });

  it("net worth between the purchase and the first NAV still holds the money that went into the fund", () => {
    const [p] = netWorthSeries(input, ["2025-03-05"]);
    expect(p!.unpricedCount).toBe(1);
    expect(p!.totalInr.toFixed()).toBe("1100000");
  });
});

describe("a fund that got a few weeks of portal NAVs first, then its scheme code", () => {
  const ISIN = "INF000ZZ0009";
  const portalReport = ["Scheme Code;Scheme Name;ISIN Div Payout/ISIN Growth;ISIN Div Reinvestment;Net Asset Value;Repurchase Price;Sale Price;Date", `900001;Sample Fund - Direct Plan - Growth;${ISIN};;10.5;;;27-Oct-2026`].join("\r\n");
  const navAll = ["Scheme Code;ISIN Div Payout/ ISIN Growth;ISIN Div Reinvestment;Scheme Name;Net Asset Value;Date", "Open Ended Schemes(Equity Scheme - Flexi Cap Fund)", `900001;${ISIN};-;Sample Fund - Direct Plan - Growth;10.6;28-Oct-2026`].join("\r\n");
  const mfapi = JSON.stringify({
    meta: { scheme_code: 900001, scheme_name: "Sample Fund - Direct Plan - Growth" },
    status: "SUCCESS",
    data: [
      { date: "28-10-2026", nav: "10.6" },
      { date: "27-10-2026", nav: "10.5" },
      { date: "30-06-2025", nav: "10.2" },
      { date: "10-01-2024", nav: "10.0" },
      { date: "05-01-2024", nav: "9.9" },
    ],
  });

  it("the full mfapi history is stored once the code is known, so the fund is priced back to its first purchase", async () => {
    const { db, close } = await testDb();
    const account = await repo.createAccount(db, { name: "Coin", institution: "Zerodha", type: "broker", currency: "INR", country: "IN", status: "active", openedAt: null, closedAt: null, identifiers: {}, notes: null });
    const fund = await repo.createInstrument(db, { name: "SAMPLE FUND - DIRECT PLAN", isin: ISIN, kind: "mf", currency: "INR", assetClass: "equity", geography: "india" });
    await repo.createTransaction(db, { accountId: account.id, instrumentId: fund.id, type: "BUY", tradeDate: "2024-01-10", tradeAt: null, quantity: D(100), price: D(10), amount: D(1000), fees: ZERO, taxes: ZERO, currency: "INR", fxRateToInr: null, narration: "Sample fund purchase", notes: null, groupId: null, flowClass: null, importBatchId: null, sourceRowHash: null, raw: null });

    // first refresh: NAVAll.txt does not answer, the history portal serves its latest 90-day window
    const first = fakeHttp([
      { match: AMFI_NAVALL_URL, respond: () => response(503, "busy") },
      { match: /DownloadNAVHistoryReport/, respond: () => response(200, portalReport) },
    ]);
    const r1 = await refreshMarketData(db, first, { instrumentIds: [fund.id], fx: false, delayMs: 0, asOf: "2026-10-27", retry: { maxRetries: 0 } });
    expect(r1.instruments[0]).toMatchObject({ source: "amfi", fetched: 1 });

    // next refresh: the code is found and mfapi has the whole history
    const second = fakeHttp([
      { match: AMFI_NAVALL_URL, respond: () => response(200, navAll) },
      { match: /api\.mfapi\.in\/mf\/900001/, respond: () => response(200, mfapi) },
      { match: /DownloadNAVHistoryReport/, respond: () => response(200, "<html>refused</html>") },
    ]);
    const r2 = await refreshMarketData(db, second, { instrumentIds: [fund.id], fx: false, delayMs: 0, asOf: "2026-10-28", retry: { maxRetries: 0 } });
    expect(r2.instruments[0]?.source).toBe("mfapi");

    // today the refresh resumes from the portal's 27 Oct 2026 row, so 2024–2026 stays unpriced for good
    const { point } = netWorthAt(await loadEngineInput(db), "2025-06-30");
    expect(point.unpricedCount).toBe(0);
    close();
  });
});
