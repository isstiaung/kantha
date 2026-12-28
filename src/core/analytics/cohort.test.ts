// "Bought in the period" (cohort) returns: synthetic ledgers, figures worked by hand, XIRR against an independent bisection.
import { describe, expect, it } from "vitest";
import type { EngineInput } from "@/core/engine/valuation";
import { buy, deposit, mkAccount, mkFx, mkInstrument, mkPrice, mkTxn, mkValuation, sell } from "@/core/engine/testutil";
import { buildAnalytics } from "./context";
import { cohortReport } from "./cohort";

const ledger = (o: Partial<EngineInput>): EngineInput => ({ accounts: [], instruments: [], transactions: [], prices: [], fxRates: [], valuations: [], ...o });
const days = (a: string, b: string) => (Date.parse(b) - Date.parse(a)) / 86_400_000;
/** XIRR by bisection on plain numbers: nothing shared with the app's solver. */
function bisectXirr(flows: [string, number][]): number {
  const sorted = [...flows].sort((x, y) => (x[0] < y[0] ? -1 : 1));
  const t0 = sorted[0]![0];
  const f = (r: number) => sorted.reduce((s, [d, a]) => s + a / Math.pow(1 + r, days(t0, d) / 365), 0);
  let lo = -0.99;
  let hi = 10;
  for (let i = 0; i < 300; i++) {
    const mid = (lo + hi) / 2;
    if (f(lo) * f(mid) <= 0) hi = mid;
    else lo = mid;
  }
  return (lo + hi) / 2;
}

const FIRST = "2025-01-01";
const LAST = "2025-12-31";
const AS_OF = "2025-12-31";

function mixedLedger(): EngineInput {
  const bank = mkAccount({ id: "ch-bank", type: "bank" });
  const broker = mkAccount({ id: "ch-broker", type: "broker" });
  const broker2 = mkAccount({ id: "ch-broker2", type: "broker" });
  const platform = mkAccount({ id: "ch-platform", type: "fd_platform" });
  const us = mkAccount({ id: "ch-us", type: "broker", currency: "USD", country: "US" });
  const S = mkInstrument({ id: "ch-share" });
  const T = mkInstrument({ id: "ch-moved" });
  const FD = mkInstrument({ id: "ch-fd", kind: "fd", assetClass: "debt" });
  const U = mkInstrument({ id: "ch-usd", currency: "USD", geography: "us" });
  return ledger({
    accounts: [bank, broker, broker2, platform, us],
    instruments: [S, T, FD, U],
    prices: [mkPrice(S.id, AS_OF, 170), mkPrice(T.id, AS_OF, 80), mkPrice(FD.id, "2025-03-01", 100_000), mkPrice(FD.id, AS_OF, 100_000), mkPrice(U.id, AS_OF, 150, "USD")],
    fxRates: [mkFx("USD", "INR", "2025-05-01", 83), mkFx("USD", "INR", AS_OF, 85)],
    transactions: [
      deposit(broker.id, "2024-01-01", 1_000_000),
      // an old lot, then a lot in the window with fees
      buy(broker.id, S.id, "2024-06-01", 10, 100),
      buy(broker.id, S.id, "2025-02-01", 10, 120, { fees: 10 }),
      // sells the old lot's 5 first: nothing of the cohort
      sell(broker.id, S.id, "2025-06-01", 5, 150, { fees: 5 }),
      // dividend paid to the bank, 60 on 15 units: the cohort holds 10 of them
      mkTxn({ accountId: bank.id, instrumentId: S.id, type: "DIVIDEND", tradeDate: "2025-08-01", amount: 60 }),
      // 8 sold: the old lot's last 5, then 3 of the cohort's
      sell(broker.id, S.id, "2025-10-01", 8, 160, { fees: 8 }),
      // an old lot moved between own accounts inside the window keeps its 2024 purchase: not bought in the period
      buy(broker.id, T.id, "2024-03-01", 20, 50),
      mkTxn({ accountId: broker.id, instrumentId: T.id, type: "WITHDRAWAL", tradeDate: "2025-04-01", quantity: 20, amount: 0 }),
      mkTxn({ accountId: broker2.id, instrumentId: T.id, type: "DEPOSIT", tradeDate: "2025-04-01", quantity: 20, amount: 1000 }),
      // a deposit bought on a platform, paying its interest into the bank
      mkTxn({ accountId: platform.id, instrumentId: FD.id, type: "BUY", tradeDate: "2025-03-01", quantity: 1, amount: 100_000 }),
      ...["2025-06-01", "2025-09-01", "2025-12-01"].map((d) => mkTxn({ accountId: bank.id, instrumentId: FD.id, type: "INTEREST", tradeDate: d, amount: 2000 })),
      // a US share bought at 83 a dollar
      buy(us.id, U.id, "2025-05-01", 2, 100, { currency: "USD", fees: 1, fxRateToInr: 83 }),
    ],
  });
}

describe("bought in the period", () => {
  it("a broker's lots before and inside the window, FIFO sales, a dividend paid to the bank, a deposit, a moved old lot, a US share", () => {
    const r = cohortReport(buildAnalytics(mixedLedger()), FIRST, LAST, AS_OF);
    // by hand:
    //  share: -1,210 (10 x 120 + 10) on 1 Feb; dividend 60 x 10/15 = +40; second sale 8 x 160 - 8 = 1,272, of which 3/8 = +477;
    //         7 units left at 170 = 1,190
    //  deposit: -1,00,000 on 1 Mar; 3 x 2,000 interest; 1,00,000 at the end
    //  US share: (200 + 1) x 83 = -16,683 on 1 May; 2 x 150 x 85 = 25,500 at the end
    //  the moved lot: nothing
    expect(r.total.investedInr.toFixed()).toBe("117893");
    expect(r.total.receivedInr.toFixed()).toBe("6517");
    expect(r.total.valueInr.toFixed()).toBe("126690");
    expect(r.total.gainInr.toFixed()).toBe("15314");
    expect(r.total.purchases).toBe(3);

    const share = r.instruments.find((x) => x.instrumentId === "ch-share")!;
    expect(share.investedInr.toFixed()).toBe("1210");
    expect(share.receivedInr.toFixed()).toBe("517");
    expect(share.valueInr.toFixed()).toBe("1190");
    expect(r.instruments.find((x) => x.instrumentId === "ch-moved")).toBeUndefined();
    const usd = r.instruments.find((x) => x.instrumentId === "ch-usd")!;
    expect(usd.investedInr.toFixed()).toBe("16683");
    expect(usd.valueInr.toFixed()).toBe("25500");

    // the deposit's interest, paid into the bank, is the platform's: the account the money went into
    const platform = r.accounts.find((x) => x.accountId === "ch-platform")!;
    expect(platform.receivedInr.toFixed()).toBe("6000");
    expect(r.accounts.find((x) => x.accountId === "ch-bank")).toBeUndefined();
    expect(r.accounts.find((x) => x.accountId === "ch-broker2")).toBeUndefined();

    const want = bisectXirr([
      ["2025-02-01", -1210], ["2025-08-01", 40], ["2025-10-01", 477],
      ["2025-03-01", -100_000], ["2025-06-01", 2000], ["2025-09-01", 2000], ["2025-12-01", 2000],
      ["2025-05-01", -16_683],
      [AS_OF, 1190 + 100_000 + 25_500],
    ]);
    expect(r.total.xirr.rate).not.toBeNull();
    expect(Math.abs(r.total.xirr.rate!.toNumber() - want)).toBeLessThan(1e-7);
    const wantShare = bisectXirr([["2025-02-01", -1210], ["2025-08-01", 40], ["2025-10-01", 477], [AS_OF, 1190]]);
    expect(Math.abs(share.xirr.rate!.toNumber() - wantShare)).toBeLessThan(1e-7);
  });

  it("the rows are the parts of the total", () => {
    const r = cohortReport(buildAnalytics(mixedLedger()), FIRST, LAST, AS_OF);
    for (const rows of [r.accounts, r.instruments]) {
      expect(rows.reduce((s, x) => s.plus(x.gainInr), r.total.gainInr.times(0)).toFixed()).toBe(r.total.gainInr.toFixed());
      expect(rows.reduce((s, x) => s.plus(x.investedInr), r.total.investedInr.times(0)).toFixed()).toBe(r.total.investedInr.toFixed());
    }
  });

  it("does not depend on the order rows were stored in", () => {
    const input = mixedLedger();
    const a = cohortReport(buildAnalytics(input), FIRST, LAST, AS_OF);
    const b = cohortReport(buildAnalytics({ ...input, transactions: [...input.transactions].reverse() }), FIRST, LAST, AS_OF);
    expect(b.total.gainInr.toFixed()).toBe(a.total.gainInr.toFixed());
    expect(b.total.xirr.rate?.toFixed()).toBe(a.total.xirr.rate?.toFixed());
  });

  it("a wider window takes in the older lot: its sale and its share of the dividend", () => {
    const r = cohortReport(buildAnalytics(mixedLedger()), "2024-01-01", LAST, AS_OF);
    // everything of the share is the cohort now: -1,000 and -1,210 in, 745 + 60 + 1,272 out, 7 x 170 = 1,190 held;
    // the moved lot (bought 2024) too: -1,000 in, 20 x 80 = 1,600 held
    const share = r.instruments.find((x) => x.instrumentId === "ch-share")!;
    expect(share.investedInr.toFixed()).toBe("2210");
    expect(share.receivedInr.toFixed()).toBe("2077");
    expect(share.valueInr.toFixed()).toBe("1190");
    const moved = r.instruments.find((x) => x.instrumentId === "ch-moved")!;
    expect(moved.investedInr.toFixed()).toBe("1000");
    expect(moved.valueInr.toFixed()).toBe("1600");
    // reported where the money went in, wherever the units are now
    expect(r.accounts.find((x) => x.accountId === "ch-broker2")).toBeUndefined();
  });

  it("a bonus is the cohort's by its share of the units, a reward in the window costs nothing", () => {
    const broker = mkAccount({ id: "cb-broker", type: "broker" });
    const S = mkInstrument({ id: "cb-share" });
    const R = mkInstrument({ id: "cb-reward" });
    const r = cohortReport(
      buildAnalytics(
        ledger({
          accounts: [broker],
          instruments: [S, R],
          prices: [mkPrice(S.id, AS_OF, 60), mkPrice(R.id, AS_OF, 60)],
          transactions: [
            buy(broker.id, S.id, "2024-01-01", 10, 100),
            buy(broker.id, S.id, "2025-02-01", 10, 100),
            mkTxn({ accountId: broker.id, instrumentId: S.id, type: "BONUS", tradeDate: "2025-06-01", quantity: 20 }),
            mkTxn({ accountId: broker.id, instrumentId: R.id, type: "REWARD", tradeDate: "2025-07-01", quantity: 2, amount: 0 }),
          ],
        }),
      ),
      FIRST,
      LAST,
      AS_OF,
    );
    // 10 bought + half the 20 bonus units = 20 at 60 = 1,200; the reward's 2 at 60 = 120; 1,000 invested
    expect(r.total.investedInr.toFixed()).toBe("1000");
    expect(r.total.valueInr.toFixed()).toBe("1320");
    expect(r.total.gainInr.toFixed()).toBe("320");
  });

  it("a recurring deposit's maturity is shared as if every rupee earned one rate for its own time, not by rupees alone", () => {
    const bank = mkAccount({ id: "cr-bank", type: "bank" });
    const RD = mkInstrument({ id: "cr-rd", kind: "fd", assetClass: "debt" });
    const r = cohortReport(
      buildAnalytics(
        ledger({
          accounts: [bank],
          instruments: [RD],
          transactions: [
            deposit(bank.id, "2023-01-01", 5000),
            mkTxn({ accountId: bank.id, instrumentId: RD.id, type: "BUY", tradeDate: "2023-01-01", quantity: 1000, amount: 1000 }),
            mkTxn({ accountId: bank.id, instrumentId: RD.id, type: "BUY", tradeDate: "2025-01-01", quantity: 1000, amount: 1000 }),
            mkTxn({ accountId: bank.id, instrumentId: RD.id, type: "MATURITY", tradeDate: "2025-12-31", amount: 2400 }),
          ],
        }),
      ),
      FIRST,
      LAST,
      AS_OF,
    );
    // by hand (python): 1000(1+g)^3 + 1000(1+g)^(364/365) = 2400 gives g = 9.3331%; the 2025 instalment's part is
    // 1000(1+g)^(364/365) = 1,093.06 (by rupees alone it would be 1,200, a 20% return in a year for a 9.3% deposit)
    expect(r.total.investedInr.toFixed()).toBe("1000");
    expect(r.total.receivedInr.toFixed(2)).toBe("1093.06");
    expect(Math.abs(r.total.xirr.rate!.toNumber() - 0.0933306)).toBeLessThan(1e-5);
  });

  it("a purchase in an account valued as a whole is not measured, and says so", () => {
    const epf = mkAccount({ id: "cv-epf", type: "epf" });
    const F = mkInstrument({ id: "cv-fund", assetClass: "debt" });
    const r = cohortReport(
      buildAnalytics(
        ledger({
          accounts: [epf],
          instruments: [F],
          valuations: [mkValuation({ accountId: epf.id, date: "2025-12-01", value: 5000 })],
          transactions: [buy(epf.id, F.id, "2025-02-01", 1, 4000)],
        }),
      ),
      FIRST,
      LAST,
      AS_OF,
    );
    expect(r.total.investedInr.toFixed()).toBe("0");
    expect(r.notSeparable).toBe(1);
  });
});
