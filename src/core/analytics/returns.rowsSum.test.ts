// The Returns page's "By account" rows are the portfolio cut into parts: every account row, the row of a
// bank listed for the deposits it holds included, adds up to the portfolio's start, end, net money in and gain. A sum over
// the investment accounts alone leaves the bank-held deposits out and reads short by exactly their rows' gain.
// Synthetic data only.
import { describe, expect, it } from "vitest";
import type { EngineInput } from "@/core/engine/valuation";
import { buy, deposit, mkAccount, mkInstrument, mkPrice, mkTxn, withdrawal } from "@/core/engine/testutil";
import { ZERO } from "@/core/model/decimal";
import { buildAnalytics } from "./context";
import { returnsReport } from "./returns";

const ledger = (o: Partial<EngineInput>): EngineInput => ({ accounts: [], instruments: [], transactions: [], prices: [], fxRates: [], valuations: [], ...o });

describe("account rows add up to the portfolio", () => {
  it("bank-held deposits, income paid to banks, an opening balance and a transfer between platforms inside the year", () => {
    const bankA = mkAccount({ id: "rs-bank-a", type: "bank" });
    const bankB = mkAccount({ id: "rs-bank-b", type: "bank" });
    const broker = mkAccount({ id: "rs-broker", type: "broker" });
    const bonds = mkAccount({ id: "rs-bonds", type: "bond_platform" });
    const fdPlatform = mkAccount({ id: "rs-fdp", type: "fd_platform" });
    const S = mkInstrument({ id: "rs-share" });
    const FD1 = mkInstrument({ id: "rs-fd1", kind: "fd", assetClass: "debt" }); // held in bank A, matures in the year
    const FD2 = mkInstrument({ id: "rs-fd2", kind: "fd", assetClass: "debt" }); // held in bank B, accrues
    const FD3 = mkInstrument({ id: "rs-fd3", kind: "fd", assetClass: "debt" }); // on the FD platform, pays into bank B
    const BD = mkInstrument({ id: "rs-bond", kind: "bond", assetClass: "debt" });
    const r = returnsReport(
      buildAnalytics(
        ledger({
          accounts: [bankA, bankB, broker, bonds, fdPlatform],
          instruments: [S, FD1, FD2, FD3, BD],
          prices: [
            mkPrice(S.id, "2023-12-01", 100), mkPrice(S.id, "2024-12-31", 110),
            mkPrice(FD1.id, "2023-12-15", 1),
            mkPrice(FD2.id, "2023-12-20", 1), mkPrice(FD2.id, "2024-12-31", "1.05"),
            mkPrice(FD3.id, "2023-06-01", 80_000), mkPrice(FD3.id, "2024-12-31", 80_000),
            mkPrice(BD.id, "2024-03-01", 1_000), mkPrice(BD.id, "2024-12-31", 1_020),
          ],
          transactions: [
            // before the window
            mkTxn({ accountId: fdPlatform.id, instrumentId: FD3.id, type: "OPENING_BALANCE", tradeDate: "2023-06-01", quantity: 1, amount: 80_000 }),
            deposit(broker.id, "2023-12-01", 12_000),
            buy(broker.id, S.id, "2023-12-01", 100, 100),
            mkTxn({ accountId: bankA.id, instrumentId: FD1.id, type: "BUY", tradeDate: "2023-12-15", quantity: 50_000, amount: 50_000 }),
            mkTxn({ accountId: bankB.id, instrumentId: FD2.id, type: "BUY", tradeDate: "2023-12-20", quantity: 20_000, amount: 20_000 }),
            // inside the window
            mkTxn({ accountId: bankB.id, instrumentId: FD3.id, type: "INTEREST", tradeDate: "2024-02-10", amount: 600 }),
            mkTxn({ accountId: bankB.id, instrumentId: FD3.id, type: "INTEREST", tradeDate: "2024-03-10", amount: 600 }),
            mkTxn({ accountId: bonds.id, instrumentId: BD.id, type: "OPENING_BALANCE", tradeDate: "2024-03-01", quantity: 10, amount: 10_000 }),
            withdrawal(broker.id, "2024-05-01", 2_000),
            deposit(bonds.id, "2024-05-03", 2_000),
            mkTxn({ accountId: bankA.id, instrumentId: FD1.id, type: "INTEREST", tradeDate: "2024-06-30", amount: 1_500 }),
            mkTxn({ accountId: bankA.id, instrumentId: S.id, type: "DIVIDEND", tradeDate: "2024-07-01", amount: 500 }),
            mkTxn({ accountId: bankA.id, instrumentId: BD.id, type: "COUPON", tradeDate: "2024-09-01", amount: 300 }),
            mkTxn({ accountId: bankA.id, instrumentId: FD1.id, type: "MATURITY", tradeDate: "2024-10-01", quantity: 50_000, amount: 50_000 }),
          ],
        }),
      ),
      "2024-01-01",
      "2024-12-31",
    );
    const row = (id: string) => r.accounts.find((x) => x.key === `account:${id}`)!;
    // by hand, each row: end − start + money taken out − money put in
    //   broker      11,000 + 0 cash − (10,000 + 2,000 cash) + 2,000 transfer out + 500 dividend          = 1,500
    //   bonds       10,200 + 2,000 cash − 0 − 10,000 opening − 2,000 transfer in + 300 coupon            =   500
    //   FD platform 80,000 − 80,000 + 2 × 600 interest                                                   = 1,200
    //   bank A      (its deposit only) 0 − 50,000 + 1,500 interest + 50,000 maturity                     = 1,500
    //   bank B      (its deposit only) 21,000 − 20,000                                                   = 1,000
    expect(row(broker.id).gainInr.toFixed()).toBe("1500");
    expect(row(bonds.id).gainInr.toFixed()).toBe("500");
    expect(row(fdPlatform.id).gainInr.toFixed()).toBe("1200");
    expect(row(bankA.id).gainInr.toFixed()).toBe("1500");
    expect(row(bankB.id).gainInr.toFixed()).toBe("1000");
    // the portfolio: 1,62,000 → 1,24,200, net money in −43,500, gain 5,700 = the five rows
    expect(r.portfolio.startValueInr.toFixed()).toBe("162000");
    expect(r.portfolio.endValueInr.toFixed()).toBe("124200");
    expect(r.portfolio.netContributionInr.toFixed()).toBe("-43500");
    expect(r.portfolio.gainInr.toFixed()).toBe("5700");
    const sum = (k: "startValueInr" | "endValueInr" | "netContributionInr" | "gainInr") => r.accounts.reduce((s, x) => s.plus(x[k]), ZERO).toFixed();
    expect(sum("startValueInr")).toBe("162000");
    expect(sum("endValueInr")).toBe("124200");
    expect(sum("netContributionInr")).toBe("-43500");
    expect(sum("gainInr")).toBe("5700");
    // the investment accounts alone read 3,200: short by the banks' deposit rows (1,500 + 1,000)
    const investmentOnly = r.accounts.filter((x) => x.scope.kind === "account" && !x.scope.holdingsOnly).reduce((s, x) => s.plus(x.gainInr), ZERO);
    expect(investmentOnly.toFixed()).toBe("3200");
  });
});
