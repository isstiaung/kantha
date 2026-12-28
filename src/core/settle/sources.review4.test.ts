// REVIEW 4: the due list, one document per guide. Synthetic data.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { testDb } from "@/core/db/testing";
import { D, ZERO } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { sourcesOverview } from "./sources";

const at = (day: string) => vi.setSystemTime(new Date(`${day}T12:00:00`));
beforeAll(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
});
afterAll(() => {
  vi.useRealTimers();
});

describe("REVIEW4 due list: the fund tradebook is read by the equity tradebook's reader", () => {
  it("a fund (MF segment) tradebook downloaded on 18 Dec does not make the equity tradebook, last taken in March, up to date", async () => {
    const { db, close } = await testDb();
    at("2026-03-21");
    const z = await repo.createAccount(db, { name: "Kite", institution: "Zerodha", type: "broker", currency: "INR", country: "IN" });
    const share = await repo.createInstrument(db, { kind: "equity", name: "Sample Ltd", symbol: "SAMPLE", isin: "INE000A01010", currency: "INR", assetClass: "equity", geography: "india" });
    const fund = await repo.createInstrument(db, { kind: "mf", name: "Sample Flexi Cap Fund", symbol: "SAMPLEFLEXI", isin: "INF000A01010", currency: "INR", assetClass: "equity", geography: "india" });
    const eq = await repo.createImportBatch(db, { source: "zerodha_tradebook", accountId: z.id, filename: "tradebook-AB1234-EQ-FY2025-26.csv", sha256: "eq", storedPath: null, rowCount: 1, params: { span: { from: "2026-03-20", to: "2026-03-20" } } });
    await repo.createTransaction(db, { accountId: z.id, instrumentId: share.id, type: "BUY", tradeDate: "2026-03-20", quantity: D(10), price: D(100), amount: D(1000), fees: ZERO, taxes: ZERO, currency: "INR", narration: "buy", importBatchId: eq.id, raw: { segment: "EQ" } });
    at("2026-12-19");
    const mf = await repo.createImportBatch(db, { source: "zerodha_tradebook", accountId: z.id, filename: "tradebook-AB1234-MF-FY2026-27.csv", sha256: "mf", storedPath: null, rowCount: 1, params: { span: { from: "2026-12-18", to: "2026-12-18" } } });
    await repo.createTransaction(db, { accountId: z.id, instrumentId: fund.id, type: "BUY", tradeDate: "2026-12-18", quantity: D(10), price: D(50), amount: D(500), fees: ZERO, taxes: ZERO, currency: "INR", narration: "buy", importBatchId: mf.id, raw: { segment: "MF" } });
    at("2026-12-21");
    const due = (await sourcesOverview(db, "2026-12-21", { withOpenItems: false })).groups.flatMap((g) => g.sources).find((s) => s.id === "zerodha")!.due!;
    // the equity tradebook's own file ends 20 Mar: the quarter to 31 Mar was out on 5 Apr (and two more since)
    expect(due.guides.find((g) => g.guideId === "zerodha-tradebook-equity")!.periodEnd).toBe("2026-03-31");
    expect(due.dueGuides).toContain("zerodha-tradebook-equity");
    close();
  });
});
