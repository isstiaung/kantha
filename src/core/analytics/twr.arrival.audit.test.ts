// AUDIT. Units that arrive without a purchase in the ledger: an OPENING_BALANCE or an in-kind DEPOSIT carries the
// holding's cost in `amount` (reconstruct.ts "arrived in kind", PropertyDialog), and flows.ts counts
// that cost as the money that came in. The units are worth their market value that day, so the day's TWR factor is
// value / cost: the whole gain made before the app's records begin is chain-linked into the window as one day's return.
// (A zero-cost BONUS for "units transferred in" is no flow at all: its sub-period is skipped and its value is all gain.)
// Synthetic data only.
import { describe, expect, it } from "vitest";
import type { EngineInput } from "@/core/engine/valuation";
import { mkAccount, mkInstrument, mkPrice, mkTxn } from "@/core/engine/testutil";
import { buildAnalytics } from "./context";
import { returnsReport, scopeReturns } from "./returns";

const ledger = (o: Partial<EngineInput>): EngineInput => ({ accounts: [], instruments: [], transactions: [], prices: [], fxRates: [], valuations: [], ...o });

describe("a holding entered as an opening balance at its cost", () => {
  it("held with no further flows: the TWR is the price ratio, +10%, not +230%", () => {
    const folios = mkAccount({ id: "tw-folios", type: "mf_folio_set" });
    const FUND = mkInstrument({ id: "tw-fund", kind: "mf" });
    const input = ledger({
      accounts: [folios],
      instruments: [FUND],
      prices: [mkPrice(FUND.id, "2022-04-01", 300), mkPrice(FUND.id, "2024-12-31", 330)],
      // 100 units that cost 10,000 years ago, entered on 2022-04-01 when the NAV is 300 (worth 30,000)
      transactions: [mkTxn({ accountId: folios.id, instrumentId: FUND.id, type: "OPENING_BALANCE", tradeDate: "2022-04-01", quantity: 100, amount: 10_000 })],
    });
    const r = scopeReturns(buildAnalytics(input), { kind: "portfolio" }, "2022-03-31", "2024-12-31");
    // by hand: the NAV goes 300 -> 330 while the units are held: TWR +10%.
    // as built: the arrival day links (0 + 30,000) / (0 + 10,000) = 3, then 1.1: TWR +230% (54% a year)
    expect(r.twr.cumulative!.toFixed(4)).toBe("0.1000");
  });
});

describe("a deposit in a bank account opened and closed inside the window", () => {
  it("is listed under By holding like every other holding the portfolio total counts", () => {
    const bank = mkAccount({ id: "tw-bank", type: "bank" });
    const FD = mkInstrument({ id: "tw-fd", kind: "fd", assetClass: "debt" });
    const input = ledger({
      accounts: [bank],
      instruments: [FD],
      prices: [mkPrice(FD.id, "2024-03-01", 100_000), mkPrice(FD.id, "2024-09-01", 104_000)],
      transactions: [
        mkTxn({ accountId: bank.id, type: "DEPOSIT", tradeDate: "2024-01-01", amount: 500_000 }),
        mkTxn({ accountId: bank.id, instrumentId: FD.id, type: "BUY", tradeDate: "2024-03-01", quantity: 1, amount: 100_000 }),
        mkTxn({ accountId: bank.id, instrumentId: FD.id, type: "MATURITY", tradeDate: "2024-09-01", quantity: 1, amount: 104_000 }),
      ],
    });
    const r = returnsReport(buildAnalytics(input), "2023-12-31", "2024-12-31");
    // by hand: 1,00,000 in on 1 March, 1,04,000 back on 1 September: the portfolio gained 4,000
    expect(r.portfolio.gainInr.toFixed()).toBe("4000");
    // as built: returns.ts activeScopes skips every row of a non-portfolio account, and the deposit is held on neither end day
    expect(r.instruments.map((x) => x.key)).toContain(`instrument:${FD.id}`);
  });
});
