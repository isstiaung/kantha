// Reported income lines of one day are taken in an order their content decides, never their ids (new on every import),
// so matching them to bank credits replays the same way. Synthetic data only.
import { describe, expect, it } from "vitest";
import type { ReportedIncomeRow } from "@/core/db/schema";
import { D } from "@/core/model/decimal";
import { compareReportedIncome } from "./index";

const line = (id: string, amount: number, date = "2025-06-27"): ReportedIncomeRow => ({
  id, accountId: "acct", instrumentId: "inst", importBatchId: null, kind: "DIVIDEND", date, quantity: D(10), perUnit: D(amount / 10), amount: D(amount),
  currency: "INR", symbol: "SAMPLECO", isin: "INE123A01016", source: "zerodha_taxpnl", matchedTxnId: null, matchedPriorType: null, createdAt: "2026-10-29T17:37:22.000Z",
});

describe("reported income order", () => {
  it("puts a day's lines in the same order whatever ids they got", () => {
    const a = [line("z", 50), line("a", 70), line("m", 30, "2025-06-20")].sort(compareReportedIncome).map((l) => l.amount.toFixed());
    const b = [line("a", 50), line("z", 70), line("q", 30, "2025-06-20")].reverse().sort(compareReportedIncome).map((l) => l.amount.toFixed());
    expect(a).toEqual(["30", "50", "70"]);
    expect(b).toEqual(a);
  });
});
