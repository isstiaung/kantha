import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { D } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { buildPositions } from "@/core/engine/positions";
import { buildValuationContext, valuePositions } from "@/core/engine/valuation";
import { createFixedIncomeHolding, fixedIncomeSymbol, updateFixedIncomeHolding } from "./book";
import { fdValueOn, type FixedIncomeTerms } from "./index";

const fd: FixedIncomeTerms = {
  kind: "fd",
  principal: D(100000),
  rate: D(8),
  startDate: "2024-01-15",
  maturityDate: "2024-07-15",
  compounding: "quarterly",
  payout: "cumulative",
  issuer: "Sample Small Finance Bank",
  platform: "Sample FD Platform",
};

const bond: FixedIncomeTerms = {
  kind: "bond",
  principal: D(20000),
  rate: D("9.5"),
  startDate: "2024-06-10",
  maturityDate: "2025-06-10",
  compounding: "simple",
  payout: "half_yearly",
  faceValue: D(1000),
  couponRate: D(8),
  couponFrequency: "half_yearly",
  issuer: "Sample NBFC Ltd",
};

let t: Awaited<ReturnType<typeof testDb>>;
let accountId: string;

beforeEach(async () => {
  t = await testDb();
  const acc = await repo.createAccount(t.db, { name: "FDs", institution: "Sample FD Platform", type: "fd_platform", currency: "INR", country: "IN", status: "active" });
  accountId = acc.id;
});
afterEach(() => t.close());

describe("createFixedIncomeHolding", () => {
  it("creates the instrument with terms, an OPENING_BALANCE of one unit at cost, and the daily accrual series", async () => {
    const r = await createFixedIncomeHolding(t.db, { accountId, name: "SSFB FD 6M", terms: fd, booking: "opening_balance" });
    expect(r.instrument).toMatchObject({ kind: "fd", assetClass: "debt", subClass: "FD", liquidity: "locked", manualValued: true, priceSource: "accrual", symbol: "FD-SAMPLESMALLF-2024-01-15" });
    expect(r.instrument.identifiers).toMatchObject({ kind: "fd", principal: "100000", rate: "8", startDate: "2024-01-15", maturityDate: "2024-07-15", compounding: "quarterly", payout: "cumulative", issuer: "Sample Small Finance Bank" });
    expect(r.transaction).toMatchObject({ type: "OPENING_BALANCE", tradeDate: "2024-01-15", currency: "INR", accountId });
    expect(r.transaction.quantity!.toFixed()).toBe("1");
    expect(r.transaction.amount.toFixed()).toBe("100000");
    // 15 Jan → 15 Jul inclusive = 183 days
    expect(r.priceRows).toBe(183);
    const prices = await repo.pricesFor(t.db, r.instrument.id);
    expect(prices).toHaveLength(183);
    expect(prices[0]!.date).toBe("2024-07-15");
    expect(prices[0]!.price.toFixed()).toBe("104040");
    expect(prices[0]!.source).toBe("accrual");
  });

  it("is valued by the engine through PriceIndex at the accrued value", async () => {
    await createFixedIncomeHolding(t.db, { accountId, name: "SSFB FD 6M", terms: fd, booking: "opening_balance" });
    const [transactions, instruments, accounts, prices, fxRates, valuations] = await Promise.all([
      repo.allTransactions(t.db),
      repo.listInstruments(t.db),
      repo.listAccounts(t.db),
      repo.allPrices(t.db),
      repo.allFxRates(t.db),
      repo.allValuations(t.db),
    ]);
    const ctx = buildValuationContext({ transactions, instruments, accounts, prices, fxRates, valuations });
    const date = "2024-08-14";
    const valued = valuePositions(buildPositions(transactions, date), date, ctx);
    const pos = valued.find((v) => v.position.instrumentId !== null)!;
    // past maturity: the series ends on 2024-07-15, so the engine values at the capped maturity value and flags it stale
    expect(pos.valueInr!.toFixed()).toBe("104040");
    expect(pos.priceDate).toBe("2024-07-15");
    expect(pos.stale).toBe(true);
    expect(pos.assetClass).toBe("debt");
    const mid = valuePositions(buildPositions(transactions, "2024-04-20"), "2024-04-20", ctx).find((v) => v.position.instrumentId !== null)!;
    expect(mid.valueInr!.toFixed()).toBe(fdValueOn(fd, "2024-04-20").toDecimalPlaces(2).toFixed());
    expect(mid.stale).toBe(false);
  });

  // a valuation wins on its own day (a tie with the accrual price); a newer accrual day wins after it
  it("books a bond as units at face + accrued, BUY when asked, and a statement valuation wins over the accrual on its day", async () => {
    const r = await createFixedIncomeHolding(t.db, { accountId, name: "Sample NCD", terms: bond, isin: "INE0SAMPL018", units: D(20), booking: "buy" });
    expect(r.instrument).toMatchObject({ kind: "bond", symbol: "INE0SAMPL018", isin: "INE0SAMPL018", subClass: "Bonds", liquidity: "illiquid" });
    expect(r.transaction).toMatchObject({ type: "BUY" });
    expect(r.transaction.quantity!.toFixed()).toBe("20");
    expect(r.transaction.price!.toFixed()).toBe("1000");
    const prices = await repo.pricesFor(t.db, r.instrument.id);
    const onDate = prices.find((p) => p.date === "2025-03-10")!;
    expect(onDate.price.toFixed()).toBe("1019.73");

    await repo.addValuation(t.db, { accountId, instrumentId: r.instrument.id, date: "2025-03-01", value: D(20150), currency: "INR", note: "statement" });
    const [transactions, instruments, accounts, allPrices, fxRates, valuations] = await Promise.all([
      repo.allTransactions(t.db),
      repo.listInstruments(t.db),
      repo.listAccounts(t.db),
      repo.allPrices(t.db),
      repo.allFxRates(t.db),
      repo.allValuations(t.db),
    ]);
    const ctx = buildValuationContext({ transactions, instruments, accounts, prices: allPrices, fxRates, valuations });
    const date = "2025-03-01";
    const valued = valuePositions(buildPositions(transactions, date), date, ctx);
    const pos = valued.find((v) => v.position.instrumentId === r.instrument.id)!;
    expect(pos.valueInr!.toFixed()).toBe("20150");
    expect(pos.priceDate).toBe("2025-03-01");
    // four days on, the accrual price is the newer figure: 20 x (1,000 + 1,000 x 8% x 85/365) = 20 x 1,018.63
    const later = valuePositions(buildPositions(transactions, "2025-03-05"), "2025-03-05", ctx).find((v) => v.position.instrumentId === r.instrument.id)!;
    expect(later.valueInr!.toFixed()).toBe("20372.6");
    expect(later.priceDate).toBe("2025-03-05");
    // the BUY debited the platform's cash
    const cash = valued.find((v) => v.position.instrumentId === null)!;
    expect(cash.position.quantity.toFixed()).toBe("-20000");
  });

  it("updateFixedIncomeHolding replaces terms and rewrites the series", async () => {
    const r = await createFixedIncomeHolding(t.db, { accountId, name: "SSFB FD 6M", terms: fd, booking: "opening_balance" });
    const u = await updateFixedIncomeHolding(t.db, r.instrument.id, { name: "SSFB FD 6M @ 9%", terms: { ...fd, rate: D(9) } });
    expect(u.instrument.name).toBe("SSFB FD 6M @ 9%");
    expect(u.instrument.identifiers.rate).toBe("9");
    expect(u.priceRows).toBe(183);
    const prices = await repo.pricesFor(t.db, r.instrument.id);
    // 100000 × 1.0225² = 104550.625 → .62 under the project-wide ROUND_HALF_EVEN
    expect(prices[0]!.price.toFixed()).toBe("104550.62");
  });

  it("derives stable symbols", () => {
    expect(fixedIncomeSymbol(fd)).toBe("FD-SAMPLESMALLF-2024-01-15");
    expect(fixedIncomeSymbol(bond)).toBe("BOND-SAMPLENBFCLT-2025-06-10");
    expect(fixedIncomeSymbol(bond, " ine0sampl018 ")).toBe("INE0SAMPL018");
    expect(fixedIncomeSymbol({ ...fd, issuer: undefined })).toBe("FD-FD-2024-01-15");
  });
});

describe("anchorAccrualSeries", () => {
  it("scales the series to pass through a printed value and keeps accruing from there", async () => {
    const { anchorAccrualSeries } = await import("./book");
    const { accrualPriceSeriesFor } = await import("./accrual");
    const { D } = await import("@/core/model/decimal");
    const t = { kind: "fd" as const, principal: D(84000), rate: D("6.2"), startDate: "2019-02-25", maturityDate: "2023-02-25", compounding: "quarterly" as const, payout: "cumulative" as const, unit: "deposit" as const };
    const rows = accrualPriceSeriesFor(t, "i1", "INR", t.startDate, t.maturityDate);
    const model = rows.find((r) => r.date === "2021-06-30")!.price;
    const anchored = anchorAccrualSeries(t, rows, [{ date: "2021-06-30", value: D(97500) }]);
    expect(anchored.find((r) => r.date === "2021-06-30")!.price.toFixed(2)).toBe("97500.00");
    expect(anchored.find((r) => r.date === "2021-06-29")!.price.toFixed(2)).toBe(rows.find((r) => r.date === "2021-06-29")!.price.toFixed(2));
    const later = anchored.find((r) => r.date === "2021-07-31")!.price;
    expect(later.gt(D(97500))).toBe(true);
    expect(later.div(rows.find((r) => r.date === "2021-07-31")!.price).toFixed(4)).toBe(D(97500).div(model).toFixed(4));
  });
});

describe("anchorAccrualSeries with ledger units", () => {
  it("aims the per-unit price at value ÷ units when the ledger holds fewer units than the schedule", async () => {
    const { anchorAccrualSeries } = await import("./book");
    const { accrualPriceSeriesFor, unitValueOn } = await import("./accrual");
    const { D } = await import("@/core/model/decimal");
    const t = { kind: "rd" as const, principal: D(45000), rate: D("6.6"), startDate: "2020-08-21", maturityDate: "2022-02-21", compounding: "quarterly" as const, payout: "cumulative" as const, instalment: D(2500), months: 18, unit: "rupee" as const };
    const rows = accrualPriceSeriesFor(t, "i1", "INR", t.startDate, t.maturityDate);
    const anchored = anchorAccrualSeries(t, rows, [{ date: "2021-09-30", value: D(33700), units: D(35000) }]);
    const price = anchored.find((r) => r.date === "2021-09-30")!.price;
    expect(price.times(35000).toFixed(0)).toBe("33700");
    expect(unitValueOn(t, "2021-09-30").times(35000).toFixed(0)).not.toBe("33700");
  });
});
