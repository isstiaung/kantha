// "Principal" on Fixed income is what was paid in so far: a bond's cost, an RD's instalments paid, a
// deposit's principal; never the RD's whole schedule. The header totals add the rows up per currency. Synthetic data.
import { describe, expect, it } from "vitest";
import { D } from "@/core/model/decimal";
import { buildPositions } from "@/core/engine/positions";
import { mkTxn } from "@/core/engine/testutil";
import { fixedIncomeTotals, principalPaid } from "./principal";

describe("principalPaid", () => {
  const txns = [
    // an RD of ₹5,000 a month for 12 months, three instalments paid: rupee units
    ...["2026-01-05", "2026-02-05", "2026-03-05"].map((d) => mkTxn({ accountId: "bank", instrumentId: "rd", type: "BUY", tradeDate: d, quantity: 5000, price: 1, amount: 5000 })),
    // ten bonds bought at ₹1,020 with ₹10 brokerage
    mkTxn({ accountId: "demat", instrumentId: "bond", type: "BUY", tradeDate: "2025-06-01", quantity: 10, price: 1020, amount: 10200, fees: 10 }),
    // a deposit entered as an opening balance at its principal
    mkTxn({ accountId: "platform", instrumentId: "fd", type: "OPENING_BALANCE", tradeDate: "2025-04-01", quantity: 1, amount: 100000 }),
    // a deposit in rupee units with ₹20,000 taken out early
    mkTxn({ accountId: "bank", instrumentId: "fd2", type: "BUY", tradeDate: "2025-04-01", quantity: 50000, price: 1, amount: 50000 }),
    mkTxn({ accountId: "bank", instrumentId: "fd2", type: "SELL", tradeDate: "2025-10-01", quantity: 20000, price: 1, amount: 20000 }),
    // a deposit paid back in full
    mkTxn({ accountId: "bank", instrumentId: "fd3", type: "BUY", tradeDate: "2024-04-01", quantity: 1, price: 30000, amount: 30000 }),
    mkTxn({ accountId: "bank", instrumentId: "fd3", type: "MATURITY", tradeDate: "2025-04-01", quantity: null, amount: 32400 }),
  ];
  const positions = buildPositions(txns, "2026-03-31");

  it("is the instalments paid, the cost, the principal still in", () => {
    expect(principalPaid(positions, "rd").toFixed()).toBe("15000");
    expect(principalPaid(positions, "bond").toFixed()).toBe("10210");
    expect(principalPaid(positions, "fd").toFixed()).toBe("100000");
    expect(principalPaid(positions, "fd2").toFixed()).toBe("30000");
    expect(principalPaid(positions, "fd3").toFixed()).toBe("0");
    expect(principalPaid(positions, "nothing").toFixed()).toBe("0");
  });
});

describe("fixedIncomeTotals", () => {
  it("adds live rows with a value per currency; incomplete terms are counted but left out of the sums", () => {
    const t = fixedIncomeTotals([
      { currency: "INR", status: "running", principal: D(15000), valueToday: D(15100) },
      { currency: "INR", status: "running", principal: D(10210), valueToday: D(10300) },
      { currency: "INR", status: "matured_unpaid", principal: D(100000), valueToday: D(107000) },
      { currency: "INR", status: "running", principal: D(5000), valueToday: null },
      { currency: "USD", status: "running", principal: D(1000), valueToday: D(1010) },
      { currency: "INR", status: "closed", principal: D(0), valueToday: D(0) },
      { currency: "INR", status: "upcoming", principal: D(2000), valueToday: D(2000) },
    ]);
    expect(t.count).toBe(5);
    expect(t.left).toBe(1);
    expect(t.byCurrency.map((c) => [c.currency, c.principal.toFixed(), c.value.toFixed(), c.interest.toFixed()])).toEqual([
      ["INR", "125210", "132400", "7190"],
      ["USD", "1000", "1010", "10"],
    ]);
  });
});
