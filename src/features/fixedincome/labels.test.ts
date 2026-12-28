import { describe, expect, it } from "vitest";
import type { FixedIncomeTerms } from "@/core/fixedincome";
import { D } from "@/core/model/decimal";
import { conventionSummary } from "./labels";

const fd = (more: Partial<FixedIncomeTerms>): FixedIncomeTerms => ({ kind: "fd", principal: D(100000), rate: D("8.1"), startDate: "2024-10-15", maturityDate: "2026-10-15", compounding: "quarterly", payout: "cumulative", convention: "periodic", rounding: "none", ...more });

describe("how a deposit's interest is counted, in a line", () => {
  it("goes by the deposit's own compounding", () => {
    expect((["monthly", "quarterly", "half_yearly", "yearly", "simple"] as const).map((compounding) => conventionSummary(fd({ compounding })).text)).toEqual(["By the month", "By the quarter", "By the half-year", "By the year", "Simple interest"]);
  });
  it("says the rounding after it, and days where the bank counts days", () => {
    expect(conventionSummary(fd({ compounding: "yearly", rounding: "nearest" })).text).toBe("By the year, to the nearest rupee");
    expect(conventionSummary(fd({ convention: "act_act", rounding: "down" })).text).toBe("By actual days, rounded down");
  });
});
