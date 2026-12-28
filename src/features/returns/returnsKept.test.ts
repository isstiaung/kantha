import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { D } from "@/core/model/decimal";
import { loadEngineInput } from "@/core/reconcile/load";
import * as repo from "@/core/repo";
import { buildAnalytics, returnsReport } from "@/core/analytics";
import { analyticsOf } from "./useAnalytics";

describe("a Returns report is kept for its ledger", () => {
  it("the same window is the same report, another window its own, and a new row makes a new one", async () => {
    const { db } = await testDb();
    const acc = await repo.createAccount(db, { name: "Demat", institution: "Sample Broker", type: "broker", currency: "INR", country: "IN" } as repo.AccountInput);
    const fund = await repo.createInstrument(db, { kind: "mf", name: "Fund", currency: "INR", assetClass: "equity", geography: "india" } as unknown as repo.InstrumentInput);
    const deposit = (tradeDate: string, amount: string) =>
      repo.createTransaction(db, { accountId: acc.id, type: "DEPOSIT", tradeDate, amount: D(amount), fees: D(0), taxes: D(0), currency: "INR" } as unknown as repo.TransactionInput);
    await deposit("2024-01-01", "1000");
    await repo.createTransaction(db, { accountId: acc.id, instrumentId: fund.id, type: "BUY", tradeDate: "2024-01-02", quantity: D(10), price: D(100), amount: D(1000), fees: D(0), taxes: D(0), currency: "INR" } as unknown as repo.TransactionInput);
    await repo.upsertPrices(db, [{ instrumentId: fund.id, date: "2024-06-30", price: D(120), currency: "INR", source: "manual" }]);

    const a = analyticsOf(await loadEngineInput(db), 7);
    const all = returnsReport(a, "2023-12-31", "2024-06-30");
    expect(returnsReport(a, "2023-12-31", "2024-06-30")).toBe(all);
    expect(returnsReport(a, "2024-01-31", "2024-06-30")).not.toBe(all);
    expect(all.portfolio.endValueInr.toFixed()).toBe("1200");
    // the setting that says when a price is old is part of the question
    expect(analyticsOf(await loadEngineInput(db), 30)).not.toBe(a);

    await deposit("2024-06-30", "500");
    const after = analyticsOf(await loadEngineInput(db), 7);
    expect(after).not.toBe(a);
    const now = returnsReport(after, "2023-12-31", "2024-06-30");
    expect(now.portfolio.endValueInr.toFixed()).toBe("1700");
    // and the kept way gives what a fresh one gives
    const fresh = returnsReport(buildAnalytics({ ...(await loadEngineInput(db)), staleDays: 7 }), "2023-12-31", "2024-06-30");
    expect(JSON.stringify(now)).toBe(JSON.stringify(fresh));
  });
});
