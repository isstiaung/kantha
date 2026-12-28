// AUDIT. An in-kind transfer between own accounts should preserve lots (cost and acquisition date). The
// position book and the realised-gain replay both book the receiving side as a new lot costing the row's `amount`, dated the
// transfer day, and the sending side as "transfer out: no P&L". Readers put
// the units' market value in `amount`, so the gain made before the move is
// realised nowhere, and the holding period restarts.
// Synthetic data only.
import { describe, expect, it } from "vitest";
import type { EngineInput } from "@/core/engine/valuation";
import { buy, deposit, mkAccount, mkInstrument, mkPrice, mkTxn, sell } from "@/core/engine/testutil";
import { buildPositionBook, instrumentKey } from "@/core/engine/positions";
import { buildAnalytics } from "./context";
import { realisedPnl } from "./realised";

const ledger = (o: Partial<EngineInput>): EngineInput => ({ accounts: [], instruments: [], transactions: [], prices: [], fxRates: [], valuations: [], ...o });

describe("units moved from one account to another, then sold", () => {
  const first = mkAccount({ id: "rt-first", type: "broker" });
  const second = mkAccount({ id: "rt-second", type: "broker" });
  const SHARE = mkInstrument({ id: "rt-share" });
  // 1 share bought for 10,00,000 on 2019-01-05; moved to the second account on 2023-06-01 when it is worth 30,00,000 (both rows carry
  // that value, as the importers write them); sold there the next day for 30,00,000.
  const transactions = [
    deposit(first.id, "2019-01-05", 1_000_000),
    buy(first.id, SHARE.id, "2019-01-05", 1, 1_000_000),
    mkTxn({ accountId: first.id, instrumentId: SHARE.id, type: "WITHDRAWAL", tradeDate: "2023-06-01", quantity: 1, amount: 3_000_000 }),
    mkTxn({ accountId: second.id, instrumentId: SHARE.id, type: "DEPOSIT", tradeDate: "2023-06-01", quantity: 1, amount: 3_000_000 }),
    sell(second.id, SHARE.id, "2023-06-02", 1, 3_000_000),
  ];
  const input = ledger({ accounts: [first, second], instruments: [SHARE], prices: [mkPrice(SHARE.id, "2019-01-05", 1_000_000), mkPrice(SHARE.id, "2023-06-01", 3_000_000)], transactions });

  it("the second account's lot keeps the 10,00,000 cost and the 2019 purchase date", () => {
    const lot = buildPositionBook(transactions, "2023-06-01").get(instrumentKey(second.id, SHARE.id))!.lots[0]!;
    // as built: cost 30,00,000, dated 2023-06-01
    expect(lot.costNative.toFixed()).toBe("1000000");
    expect(lot.date).toBe("2019-01-05");
  });

  it("the sale realises 20,00,000, long-term (held 53 months)", () => {
    const r = realisedPnl(buildAnalytics(input));
    // by hand: 30,00,000 - 10,00,000 = 20,00,000 in FY 2023-24. as built: 0, short-term, acquired 2023-06-01
    expect(r.totalInr.toFixed()).toBe("2000000");
    expect(r.sales[0]!.lots[0]!.acquiredDate).toBe("2019-01-05");
    expect(r.sales[0]!.longTermInr!.toFixed()).toBe("2000000");
  });
});
