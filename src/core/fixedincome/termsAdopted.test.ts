// A bond known first from a depository statement (its name and units, no terms) takes the terms a platform's statement
// prints for it, and is valued by them from then on. Synthetic data.
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import * as repo from "@/core/repo";
import { applyPrintedTerms } from "./book";
import { termsOf } from "./terms";

describe("a bond with no terms yet", () => {
  it("takes the platform's printed terms whole, and gets an accrual series", async () => {
    const { db, close } = await testDb();
    // as the depository statement creates it: no price source, not manually valued
    const bond = await repo.createInstrument(db, { kind: "bond", name: "SAMPLE FINANCE LTD", symbol: "INE000S07011", isin: "INE000S07011", currency: "INR", assetClass: "debt", geography: "india", identifiers: {} });
    expect(termsOf(bond)).toBeNull();
    const printed = { kind: "bond", principal: "118430.55", rate: "11.4", startDate: "2025-03-06", maturityDate: "2027-01-18", faceValue: "10000", couponRate: "11.4", couponFrequency: "monthly", payout: "monthly", compounding: "monthly" };
    expect(await applyPrintedTerms(db, bond, printed)).toBe(true);
    const after = (await repo.getInstrument(db, bond.id))!;
    expect(termsOf(after)).toMatchObject({ kind: "bond", maturityDate: "2027-01-18" });
    expect(termsOf(after)!.couponRate!.toFixed()).toBe("11.4");
    expect([after.priceSource, after.manualValued]).toEqual(["accrual", true]);
    expect((await repo.pricesFor(db, bond.id)).length).toBeGreaterThan(0);
    close();
  });
});
