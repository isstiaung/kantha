// Anchoring to the values the bank printed, and printed terms replacing the booked ones.
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { D } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { accrualPriceSeriesFor } from "./accrual";
import { anchorAccrualSeries, applyPrintedTerms, rebuildAccrualPrices } from "./book";
import { serialiseTerms, type FixedIncomeTerms } from "./terms";

describe("anchoring a payout FD to the bank's printed balance", () => {
  it("a quarterly-payout FD printed at its principal is never valued below the principal afterwards", () => {
    // a bank prints a payout deposit at its principal: principal, balance and maturity amount are all 45,000.00
    const t: FixedIncomeTerms = { kind: "fd", principal: D(45000), rate: D(7), startDate: "2024-02-07", maturityDate: "2025-02-22", compounding: "quarterly", payout: "quarterly", unit: "deposit" };
    const rows = accrualPriceSeriesFor(t, "i1", "INR", t.startDate, t.maturityDate);
    const anchored = anchorAccrualSeries(t, rows, [{ date: "2024-05-31", value: D(45000) }]);
    const afterPayout = anchored.find((r) => r.date === "2024-08-08")!.price;
    expect(afterPayout.gte(45000)).toBe(true);
  });
});

describe("rebuilding the accrual series after the terms shrink", () => {
  it("drops the old series' prices past the new maturity", async () => {
    const { db, close } = await testDb();
    const inst = await repo.createInstrument(db, {
      kind: "fd", name: "FD 77777 · HDFC Bank", symbol: "FD-77777", isin: null, exchange: null, currency: "INR", assetClass: "debt", subClass: "FD", geography: "india", liquidity: "locked",
      identifiers: serialiseTerms({ kind: "fd", principal: D(75000), rate: D("6.8"), startDate: "2022-06-20", maturityDate: "2025-06-20", compounding: "quarterly", payout: "cumulative", reference: "50300077777777", unit: "deposit" }),
      priceSource: "accrual", manualValued: true, notes: null,
    });
    await rebuildAccrualPrices(db, inst);
    const printed = serialiseTerms({ kind: "fd", principal: D(75000), rate: D("6.3"), startDate: "2022-06-20", maturityDate: "2023-06-20", compounding: "quarterly", payout: "cumulative", reference: "50300077777777", unit: "deposit" });
    expect(await applyPrintedTerms(db, inst, printed)).toBe(true);
    const stale = (await repo.pricesFor(db, inst.id)).filter((p) => p.date > "2023-06-20");
    expect(stale).toEqual([]);
    close();
  });
});
