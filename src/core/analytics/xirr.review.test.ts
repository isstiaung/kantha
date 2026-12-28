// Review: XIRR's bracket grid stops at -99.99%/yr, so a steep loss over a short window has a root the solver never looks for.
// Synthetic flows only.
import { describe, expect, it } from "vitest";
import { D } from "@/core/model/decimal";
import { xirr } from "./xirr";

describe("xirr on a short window with a steep loss", () => {
  it("−100 then +40 thirty days later has a rate (≈ −99.9986%/yr), not 'no root'", () => {
    const r = xirr([
      { date: "2024-01-01", amount: D(-100) },
      { date: "2024-01-31", amount: D(40) },
    ]);
    expect(r.rate).not.toBeNull();
    // (0.4)^(365/30) − 1
    expect(r.rate!.toNumber()).toBeCloseTo(Math.pow(0.4, 365 / 30) - 1, 6);
  });
});
