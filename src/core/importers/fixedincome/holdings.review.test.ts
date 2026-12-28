// Review: rates as platforms print them. Synthetic rows only.
import { describe, expect, it } from "vitest";
import { parseFile } from "../generic/parseFile";
import { fixedIncomeHoldings } from "./holdings";

async function parse(csv: string) {
  const bytes = new TextEncoder().encode(csv);
  return fixedIncomeHoldings.parse({ filename: "fd_holdings.csv", bytes, grid: parseFile(bytes, "fd_holdings.csv") }, { accountCurrency: "INR" });
}

describe("fixed-income holdings: the rate cell", () => {
  it("'9.25% p.a.' is 9.25, not 0", async () => {
    const r = await parse("Issuer,Product,Invested Amount,Interest Rate,Start Date,Maturity Date\nSample Finance,FD,100000,9.25% p.a.,01/04/2024,01/04/2026\n");
    expect(JSON.parse(r.rows[0]!.raw.terms!).rate).toBe("9.25");
  });

  it("a blank rate is warned about, not silently booked at 0%", async () => {
    const r = await parse("Issuer,Product,Invested Amount,Interest Rate,Start Date,Maturity Date\nSample Finance,FD,100000,,01/04/2024,01/04/2026\n");
    expect(r.warnings.some((w) => /no rate/i.test(w))).toBe(true);
  });
});
