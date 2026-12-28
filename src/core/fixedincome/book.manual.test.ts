// A price typed for a deposit's day stands when its accrual series is written again (a manual price always wins).
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { D } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { createFixedIncomeHolding, rebuildAccrualPrices } from "./book";
import { parseTerms } from "./terms";

describe("rebuilding a deposit's accrual prices", () => {
  it("keeps a price the user typed for one of its days, and writes the series on every other day", async () => {
    const { db, close } = await testDb();
    const bank = await repo.createAccount(db, { name: "Savings", institution: "Sample Bank", type: "bank", currency: "INR", country: "IN" });
    const terms = parseTerms({ kind: "fd", principal: "100000", rate: "7", startDate: "2025-01-01", maturityDate: "2026-01-01", compounding: "quarterly", payout: "cumulative", issuer: "Sample Bank", unit: "deposit" })!;
    const { instrument } = await createFixedIncomeHolding(db, { accountId: bank.id, name: "Sample FD", terms, booking: "opening_balance" });
    const before = (await repo.pricesFor(db, instrument.id)).filter((p) => p.source === "accrual").length;
    await repo.upsertPrices(db, [{ instrumentId: instrument.id, date: "2025-06-30", price: D("103000"), currency: "INR", source: "manual" }]);
    await rebuildAccrualPrices(db, instrument);
    const after = await repo.pricesFor(db, instrument.id);
    const day = after.filter((p) => p.date === "2025-06-30");
    expect(day.map((p) => [p.source, p.price.toFixed(2)])).toEqual([["manual", "103000.00"]]);
    expect(after.filter((p) => p.source === "accrual").length).toBe(before - 1);
    close();
  });
});
