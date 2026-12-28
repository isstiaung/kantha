// AUDIT. The Returns page's "By account" rows against the portfolio they are parts of.
// (1) Income paid into a bank for a holding kept elsewhere (a dividend, a deposit's interest, a coupon) is in
//     the holding's row and in the portfolio's, but not in the row of the account that holds it: that account "earned nothing".
// (2) A bank account that holds a deposit is listed with its whole savings balance, salary as a contribution.
// Synthetic data only.
import { describe, expect, it } from "vitest";
import type { EngineInput } from "@/core/engine/valuation";
import { buy, deposit, mkAccount, mkInstrument, mkPrice, mkTxn, withdrawal } from "@/core/engine/testutil";
import { ZERO } from "@/core/model/decimal";
import { buildAnalytics } from "./context";
import { returnsReport } from "./returns";

const ledger = (o: Partial<EngineInput>): EngineInput => ({ accounts: [], instruments: [], transactions: [], prices: [], fxRates: [], valuations: [], ...o });

describe("income paid to the bank for a holding kept in another account", () => {
  it("a dividend of 500 paid to the bank: the broker's row earns the 500 the portfolio and the holding report", () => {
    const bank = mkAccount({ id: "ra-bank", type: "bank" });
    const broker = mkAccount({ id: "ra-broker", type: "broker" });
    const S = mkInstrument({ id: "ra-share" });
    const r = returnsReport(
      buildAnalytics(
        ledger({
          accounts: [bank, broker],
          instruments: [S],
          prices: [mkPrice(S.id, "2024-01-02", 100), mkPrice(S.id, "2024-12-31", 100)],
          transactions: [deposit(broker.id, "2024-01-02", 10_000), buy(broker.id, S.id, "2024-01-02", 100, 100), mkTxn({ accountId: bank.id, instrumentId: S.id, type: "DIVIDEND", tradeDate: "2024-07-01", amount: 500 })],
        }),
      ),
      "2024-01-01",
      "2024-12-31",
    );
    // by hand: 100 units flat at 100, one dividend of 500. Portfolio gain 500, holding gain 500.
    expect(r.portfolio.gainInr.toFixed()).toBe("500");
    expect(r.instruments.find((x) => x.key === `instrument:${S.id}`)!.gainInr.toFixed()).toBe("500");
    // as built: the broker's row shows gain 0 and XIRR 0.00%; the account rows add to 0, the portfolio to 500
    const brokerRow = r.accounts.find((x) => x.key === `account:${broker.id}`)!;
    expect(brokerRow.gainInr.toFixed()).toBe("500");
    expect(r.accounts.reduce((s, x) => s.plus(x.gainInr), ZERO).toFixed()).toBe(r.portfolio.gainInr.toFixed());
  });

  it("a deposit on an FD platform paying 600 a month into the bank: the platform's row earns it", () => {
    const bank = mkAccount({ id: "rb-bank", type: "bank" });
    const platform = mkAccount({ id: "rb-platform", type: "fd_platform" });
    const FD = mkInstrument({ id: "rb-fd", kind: "fd", assetClass: "debt" });
    const interest = ["2024-02-10", "2024-03-10", "2024-04-10", "2024-05-10", "2024-06-10"].map((d) => mkTxn({ accountId: bank.id, instrumentId: FD.id, type: "INTEREST", tradeDate: d, amount: 600 }));
    const r = returnsReport(
      buildAnalytics(
        ledger({
          accounts: [bank, platform],
          instruments: [FD],
          // a payout deposit is back at its principal on each day its interest lands
          prices: [mkPrice(FD.id, "2024-01-10", 80_000), mkPrice(FD.id, "2024-06-10", 80_000), mkPrice(FD.id, "2024-06-30", 80_000)],
          transactions: [mkTxn({ accountId: platform.id, instrumentId: FD.id, type: "OPENING_BALANCE", tradeDate: "2024-01-10", quantity: 1, amount: 80_000 }), ...interest],
        }),
      ),
      "2024-01-31",
      "2024-06-30",
    );
    // by hand: 5 x 600 = 3,000 on 80,000 over 151 days. Portfolio and holding: gain 3,000, XIRR about 9.5%/yr.
    expect(r.portfolio.gainInr.toFixed()).toBe("3000");
    // as built: the platform's row shows start 80,000, end 80,000, gain 0, XIRR 0.00%
    const row = r.accounts.find((x) => x.key === `account:${platform.id}`)!;
    expect(row.gainInr.toFixed()).toBe("3000");
    expect(row.xirr.rate !== null && row.xirr.rate.gt("0.09")).toBe(true);
  });
});

describe("a bank account that holds a deposit", () => {
  it("its row is the deposit, not the savings balance with salary as a contribution", () => {
    const bank = mkAccount({ id: "rc-bank", type: "bank" });
    const FD = mkInstrument({ id: "rc-fd", kind: "fd", assetClass: "debt" });
    const r = returnsReport(
      buildAnalytics(
        ledger({
          accounts: [bank],
          instruments: [FD],
          prices: [mkPrice(FD.id, "2024-01-10", 1), mkPrice(FD.id, "2024-12-31", "1.07")],
          transactions: [
            deposit(bank.id, "2024-01-01", 500_000),
            mkTxn({ accountId: bank.id, instrumentId: FD.id, type: "BUY", tradeDate: "2024-01-10", quantity: 100_000, amount: 100_000 }),
            deposit(bank.id, "2024-06-01", 300_000, { narration: "salary" }),
            withdrawal(bank.id, "2024-07-01", 200_000, { narration: "rent" }),
          ],
        }),
      ),
      "2024-01-31",
      "2024-12-31",
    );
    // by hand: the portfolio is the deposit alone (bank cash is outside it): 1,00,000 -> 1,07,000, no flows, +7%
    expect(r.portfolio.startValueInr.toFixed()).toBe("100000");
    expect(r.portfolio.endValueInr.toFixed()).toBe("107000");
    // as built: the bank's row reads start 5,00,000, end 6,07,000, net in 1,00,000 (salary less rent), XIRR 1.3%
    const row = r.accounts.find((x) => x.key === `account:${bank.id}`)!;
    expect(row.endValueInr.toFixed()).toBe("107000");
    expect(row.netContributionInr.toFixed()).toBe("0");
    expect(r.accounts.reduce((s, x) => s.plus(x.endValueInr), ZERO).toFixed()).toBe(r.portfolio.endValueInr.toFixed());
  });
});
