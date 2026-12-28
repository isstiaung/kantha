import { describe, expect, it } from "vitest";
import { brief, fixtureInput } from "@/core/importers/readerFixtures";
import { FIXED_INCOME_PARSERS, fixedIncomeHoldings, stableBondsReport } from "./index";
import { parseTerms } from "@/core/fixedincome/terms";

const INR = { accountCurrency: "INR" };

describe("fixed-income holdings table", () => {
  const input = fixtureInput("fixedincome", "holdings_like.csv");

  it("detects with low confidence only", async () => {
    expect(await fixedIncomeHoldings.detect(input)).toBe(0.5);
    expect(await fixedIncomeHoldings.detect(fixtureInput("retirement", "epfo_passbook_like.xlsx"))).toBe(0);
    expect(FIXED_INCOME_PARSERS).toEqual([stableBondsReport, fixedIncomeHoldings]);
  });

  it("emits one OPENING_BALANCE per holding with terms attached, and warns on rows it cannot date", async () => {
    const r = await fixedIncomeHoldings.parse(input, INR);
    expect(r.rows.map(brief)).toEqual([
      { date: "2024-01-15", type: "OPENING_BALANCE", sym: "FD-SAMPLESMALLF-2024-01-15", qty: "1", price: "100000", amount: "100000", fees: "0", taxes: "0", ccy: "INR", at: null },
      { date: "2024-03-01", type: "OPENING_BALANCE", sym: "FD-ANOTHERBANKL-2024-03-01", qty: "1", price: "50000", amount: "50000", fees: "0", taxes: "0", ccy: "INR", at: null },
      { date: "2024-06-10", type: "OPENING_BALANCE", sym: "INE0SAMPL018", qty: "20", price: "1000", amount: "20000", fees: "0", taxes: "0", ccy: "INR", at: null },
    ]);
    expect(r.warnings).toEqual(["FD 6M: no maturity date; skipped"]);

    expect(r.instrumentsSeen).toHaveLength(3);
    const [fd1, fd2, ncd] = r.instrumentsSeen;
    expect(fd1).toMatchObject({ symbol: "FD-SAMPLESMALLF-2024-01-15", name: "Sample Small Finance Bank FD 24M", kind: "fd", currency: "INR" });
    expect(fd1!.terms).toMatchObject({ kind: "fd", principal: "100000", rate: "8.25", startDate: "2024-01-15", maturityDate: "2026-01-15", compounding: "quarterly", payout: "cumulative", issuer: "Sample Small Finance Bank" });
    expect(fd2!.terms).toMatchObject({ payout: "monthly", compounding: "monthly", rate: "7.5" });
    expect(ncd).toMatchObject({ symbol: "INE0SAMPL018", isin: "INE0SAMPL018", kind: "bond" });
    expect(ncd!.terms).toMatchObject({ kind: "bond", principal: "20000", faceValue: "1000", couponRate: "9.5", couponFrequency: "half_yearly", maturityDate: "2027-06-10" });

    // the terms round-trip through the parser used by the instrument form
    for (const s of r.instrumentsSeen) expect(parseTerms(s.terms!)).not.toBeNull();
    expect(JSON.parse(r.rows[2]!.raw.terms!)).toMatchObject({ faceValue: "1000" });
    expect(r.rows[0]!.instrumentRef).toEqual({ symbol: "FD-SAMPLESMALLF-2024-01-15", name: "Sample Small Finance Bank FD 24M" });
  });
});
