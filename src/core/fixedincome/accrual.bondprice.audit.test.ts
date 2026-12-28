// AUDIT. A bond was valued at face + accrued coupon per unit whatever was paid for it (accrual.ts bondValueOn;
// terms.rate, the yield, is "display only"). Bought below or above face, the whole discount or premium was a gain or a loss on
// the first day, and the later periods showed the coupon alone, not the yield.
// A bond bought off face is valued at the yield it was bought at, from what was paid to the
// face at maturity, coupons on top; accrued interest paid at purchase is part of the cost. What was paid is known only from
// the ledger, so this goes through the database and the accrual rebuild (rewritten from the terms-only series, as the reviewer
// described). Synthetic data only.
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { D } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { loadEngineInput } from "@/core/reconcile/load";
import { buildAnalytics } from "@/core/analytics/context";
import { scopeReturns } from "@/core/analytics/returns";
import { createFixedIncomeHolding, rebuildAccrualPrices } from "./book";
import { parseTerms } from "./terms";

describe("a bond bought at a discount", () => {
  it("100 units of face 1,000 (9% yearly coupon) bought at 950: the first week earns the yield bought at, not the 5% discount", async () => {
    const { db, close } = await testDb();
    const platform = await repo.createAccount(db, { name: "Bonds", institution: "Sample Bond Platform", type: "bond_platform", currency: "INR", country: "IN", status: "active" });
    const terms = parseTerms({ kind: "bond", principal: "95000", rate: "11", couponRate: "9", couponFrequency: "yearly", faceValue: "1000", startDate: "2024-01-01", maturityDate: "2026-01-01", compounding: "quarterly", payout: "cumulative" })!;
    const { instrument } = await createFixedIncomeHolding(db, { accountId: platform.id, name: "Sample 9% 2026", terms, units: D(100), booking: "opening_balance" });
    const price = async (date: string) => (await repo.pricesFor(db, instrument.id)).find((p) => p.date === date)?.price.toFixed(2);
    // worked out apart from the code (python, 50 digits): 950 = 90 / (1+y)^(366/365) + 1,090 / (1+y)^(731/365) gives
    // y = 11.9388%; a unit is worth the coupons and face still to come, discounted at y
    expect(await price("2024-01-01")).toBe("950.00");
    expect(await price("2024-01-08")).toBe("952.06");
    expect(await price("2024-07-01")).toBe("1004.96");
    // the coupon of 90 paid on 1 Jan 2025 is cash that day: the unit is worth the rest
    expect(await price("2025-01-01")).toBe("973.75");
    expect(await price("2026-01-01")).toBe("1000.00");
    const r = scopeReturns(buildAnalytics(await loadEngineInput(db)), { kind: "portfolio" }, "2023-12-31", "2024-01-08");
    // 100 x 952.06 - 95,000 (as built: 100 x (1,000 + 1,000 x 9% x 7/365) = 1,00,173: gain 5,173 in the week)
    expect(r.gainInr.toFixed(2)).toBe("206.00");
    close();
  });

  it("units bought on two days at two prices: the day's price is the units' average at their own yields, first in first out", async () => {
    const { db, close } = await testDb();
    const platform = await repo.createAccount(db, { name: "Bonds", institution: "Sample Bond Platform", type: "bond_platform", currency: "INR", country: "IN", status: "active" });
    const terms = parseTerms({ kind: "bond", principal: "95000", rate: "11", couponRate: "9", couponFrequency: "yearly", faceValue: "1000", startDate: "2024-01-01", maturityDate: "2026-01-01", compounding: "quarterly", payout: "cumulative" })!;
    const { instrument } = await createFixedIncomeHolding(db, { accountId: platform.id, name: "Sample 9% 2026", terms, units: D(100), booking: "opening_balance" });
    const row = (type: "BUY" | "SELL", tradeDate: string, amount: number) => repo.createTransaction(db, { accountId: platform.id, instrumentId: instrument.id, type, tradeDate, quantity: D(100), price: D(amount / 100), amount: D(amount), fees: D(0), taxes: D(0), currency: "INR" });
    // 100 more at a premium, 1,060 a unit (above the 1,044.88 face + accrued of that day): a yield of 7.8157%
    await row("BUY", "2024-07-01", 106_000);
    // 100 sold: the first 100 (bought at 950) leave
    await row("SELL", "2024-12-01", 100_000);
    await rebuildAccrualPrices(db, instrument, "2026-12-21");
    const price = async (date: string) => (await repo.pricesFor(db, instrument.id)).find((p) => p.date === date)?.price.toFixed(2);
    // worked out apart from the code (python, 50 digits)
    expect(await price("2024-07-01")).toBe("1032.48");
    expect(await price("2024-10-01")).toBe("1057.12");
    expect(await price("2024-12-01")).toBe("1093.97");
    expect(await price("2025-06-01")).toBe("1042.95");
    expect(await price("2026-01-01")).toBe("1000.00");
    close();
  });

  it("a unit bought at the series' own figure keeps it: face plus the coupon accrued", async () => {
    const { db, close } = await testDb();
    const platform = await repo.createAccount(db, { name: "Bonds", institution: "Sample Bond Platform", type: "bond_platform", currency: "INR", country: "IN", status: "active" });
    const terms = parseTerms({ kind: "bond", principal: "100000", rate: "9", couponRate: "9", couponFrequency: "yearly", faceValue: "1000", startDate: "2024-01-01", maturityDate: "2026-01-01", compounding: "quarterly", payout: "cumulative" })!;
    const { instrument } = await createFixedIncomeHolding(db, { accountId: platform.id, name: "Sample 9% 2026 at par", terms, units: D(100), booking: "opening_balance" });
    const on = (await repo.pricesFor(db, instrument.id)).find((p) => p.date === "2024-07-01")!;
    // 1,000 + 1,000 x 9% x 182/365
    expect(on.price.toFixed(2)).toBe("1044.88");
    close();
  });
});
