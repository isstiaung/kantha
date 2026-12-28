import { describe, it, expect } from "vitest";
import { D } from "@/core/model/decimal";
import { buildPositions } from "./positions";
import { AccountCashFlowIndex, buildValuationContext, valuePositions, type EngineInput } from "./valuation";
import { buy, deposit, mkAccount, mkFx, mkInstrument, mkPrice, mkTxn, mkValuation, withdrawal } from "./testutil";

const zerodha = mkAccount({ id: "zerodha", type: "broker", country: "IN" });
const indmoney = mkAccount({ id: "indmoney", type: "broker", currency: "USD", country: "US" });
const amex = mkAccount({ id: "amex", type: "credit_card", country: "IN" });
const hdfc = mkAccount({ id: "hdfc", type: "bank", country: "IN" });
const epf = mkAccount({ id: "epf", type: "epf", country: "IN" });
const fdp = mkAccount({ id: "fdp", type: "fd_platform", country: "IN" });

const INFY = mkInstrument({ id: "INFY", assetClass: "equity", subClass: "india_direct", geography: "india" });
const AAPL = mkInstrument({ id: "AAPL", currency: "USD", assetClass: "equity", subClass: "us_direct", geography: "us" });
const FD1 = mkInstrument({ id: "FD1", kind: "fd", assetClass: "debt", manualValued: true, liquidity: "locked" });

function input(partial: Partial<EngineInput>): EngineInput {
  return {
    transactions: [],
    instruments: [INFY, AAPL, FD1],
    accounts: [zerodha, indmoney, amex, hdfc, epf, fdp],
    prices: [],
    fxRates: [],
    valuations: [],
    ...partial,
  };
}

function value(partial: Partial<EngineInput>, date: string) {
  const inp = input(partial);
  return valuePositions(buildPositions(inp.transactions, date), date, buildValuationContext(inp));
}

describe("valuePositions", () => {
  it("prices an INR position and classifies it from the instrument", () => {
    const [v] = value({ transactions: [buy("zerodha", "INFY", "2024-01-01", 10, 1400)], prices: [mkPrice("INFY", "2024-01-05", 1500)] }, "2024-01-05")
      .filter((x) => x.position.instrumentId === "INFY");
    expect(v!.valueNative!.toFixed()).toBe("15000");
    expect(v!.valueInr!.toFixed()).toBe("15000");
    expect(v!.priceNative!.toFixed()).toBe("1500");
    expect(v!.priceDate).toBe("2024-01-05");
    expect(v!).toMatchObject({ assetClass: "equity", subClass: "india_direct", geography: "india", liquidity: "liquid", accountType: "broker", isPortfolio: true, stale: false, unpriced: false, currency: "INR" });
  });

  it("USD position priced in USD is converted to INR via FX; inverse FX works; missing FX → unpriced", () => {
    const txns = [buy("indmoney", "AAPL", "2024-01-01", 2, 180, { currency: "USD", fxRateToInr: 83 })];
    const prices = [mkPrice("AAPL", "2024-01-05", 190, "USD")];

    const direct = value({ transactions: txns, prices, fxRates: [mkFx("USD", "INR", "2024-01-04", "83.5")] }, "2024-01-05").find((x) => x.position.instrumentId === "AAPL")!;
    expect(direct.valueNative!.toFixed()).toBe("380");
    expect(direct.valueInr!.toFixed()).toBe("31730");
    expect(direct.currency).toBe("USD");
    expect(direct.geography).toBe("us");
    expect(direct.position.costInr!.toFixed()).toBe("29880");

    const inverse = value({ transactions: txns, prices, fxRates: [mkFx("INR", "USD", "2024-01-04", "0.0125")] }, "2024-01-05").find((x) => x.position.instrumentId === "AAPL")!;
    expect(inverse.valueInr!.toFixed()).toBe("30400"); // 380 / 0.0125

    const missing = value({ transactions: txns, prices }, "2024-01-05").find((x) => x.position.instrumentId === "AAPL")!;
    expect(missing.valueNative!.toFixed()).toBe("380");
    expect(missing.valueInr).toBeNull();
    expect(missing.unpriced).toBe(true);

    // the USD cash leg is also unpriced without FX
    const cash = value({ transactions: txns, prices }, "2024-01-05").find((x) => x.position.key === "indmoney|cash:USD")!;
    expect(cash.valueNative!.toFixed()).toBe("-360");
    expect(cash.unpriced).toBe(true);
    expect(cash.subClass).toBe("USD");
  });

  it("no price at all → unpriced, carried at cost", () => {
    const [v] = value({ transactions: [buy("zerodha", "INFY", "2024-01-01", 10, 1400)] }, "2024-01-05").filter((x) => x.position.instrumentId === "INFY");
    expect(v!.valueNative!.toFixed()).toBe("14000");
    expect(v!.atCost).toBe(true);
    expect(v!.unpriced).toBe(true);
    expect(v!.priceNative).toBeNull();
  });

  it("stale flag when the latest price is older than 7 days", () => {
    const txns = [buy("zerodha", "INFY", "2024-01-01", 10, 1400)];
    const prices = [mkPrice("INFY", "2024-01-05", 1500)];
    expect(value({ transactions: txns, prices }, "2024-01-12").find((x) => x.position.instrumentId === "INFY")!.stale).toBe(false);
    expect(value({ transactions: txns, prices }, "2024-01-13").find((x) => x.position.instrumentId === "INFY")!.stale).toBe(true);
  });

  it("credit-card cash reports under liability with a negative value; bank cash is cash", () => {
    const rows = value(
      { transactions: [mkTxn({ accountId: "amex", type: "CARD_SPEND", tradeDate: "2024-01-02", amount: 5000 }), deposit("hdfc", "2024-01-01", 20000)] },
      "2024-01-05",
    );
    const card = rows.find((x) => x.position.accountId === "amex")!;
    expect(card.valueInr!.toFixed()).toBe("-5000");
    expect(card).toMatchObject({ assetClass: "liability", subClass: "credit_card", isPortfolio: false, geography: "india" });
    const bank = rows.find((x) => x.position.accountId === "hdfc")!;
    expect(bank.valueInr!.toFixed()).toBe("20000");
    expect(bank).toMatchObject({ assetClass: "cash", subClass: "INR", isPortfolio: false });
  });

  it("skips zero-quantity positions", () => {
    const rows = value({ transactions: [deposit("hdfc", "2024-01-01", 100), withdrawal("hdfc", "2024-01-02", 100)] }, "2024-01-05");
    expect(rows).toEqual([]);
  });

  it("manual-valued instrument uses the ValuationIndex directly (not price × quantity)", () => {
    const rows = value(
      {
        transactions: [mkTxn({ accountId: "fdp", instrumentId: "FD1", type: "BUY", tradeDate: "2023-06-01", amount: 100000 })],
        valuations: [mkValuation({ accountId: "fdp", instrumentId: "FD1", date: "2024-01-01", value: 103500 })],
      },
      "2024-01-05",
    );
    const fd = rows.find((x) => x.position.instrumentId === "FD1")!;
    expect(fd.valueInr!.toFixed()).toBe("103500");
    expect(fd.priceNative).toBeNull();
    expect(fd.priceDate).toBe("2024-01-01");
    expect(fd.position.quantity.toFixed()).toBe("1"); // quantity-less BUY held as 1 unit
    expect(fd.position.costNative.toFixed()).toBe("100000");
    expect(fd).toMatchObject({ assetClass: "debt", subClass: "fd", liquidity: "locked", accountLevel: false });
    // the cash leg of the FD purchase is a separate position
    expect(rows.find((x) => x.position.key === "fdp|cash:INR")!.valueInr!.toFixed()).toBe("-100000");
  });

  it("account-level valuation replaces the account's positions and rolls forward later deposits only", () => {
    const partial: Partial<EngineInput> = {
      transactions: [
        deposit("epf", "2024-01-15", 10000), // before valuation: already in the passbook balance
        deposit("epf", "2024-03-31", 10000), // on the valuation date: included in the balance
        deposit("epf", "2024-04-15", 12000), // after: added
        deposit("epf", "2024-05-15", 12000), // after: added
        deposit("epf", "2024-07-15", 12000), // after the as-of date: not yet
      ],
      valuations: [mkValuation({ accountId: "epf", date: "2024-03-31", value: 500000 })],
    };
    const rows = value(partial, "2024-06-30");
    expect(rows).toHaveLength(1);
    const row = rows[0]!;
    expect(row.accountLevel).toBe(true);
    expect(row.valueInr!.toFixed()).toBe("524000");
    expect(row.priceDate).toBe("2024-03-31");
    expect(row.stale).toBe(true);
    expect(row).toMatchObject({ assetClass: "debt", subClass: "epf", liquidity: "locked", isPortfolio: true, geography: "india" });
    expect(row.position.key).toBe("epf|valuation");
    expect(row.position.costNative.toFixed()).toBe("44000"); // sum of the cash deposits through 2024-06-30

    // before any valuation exists, the plain cash position is used
    const early = value(partial, "2024-02-01");
    expect(early).toHaveLength(1);
    expect(early[0]!.accountLevel).toBe(false);
    expect(early[0]!.valueInr!.toFixed()).toBe("10000");
  });

  it("account-level valuation with no transactions at all still produces a row", () => {
    const rows = value({ valuations: [mkValuation({ accountId: "epf", date: "2024-03-31", value: 500000 })] }, "2024-04-30");
    expect(rows).toHaveLength(1);
    expect(rows[0]!.valueInr!.toFixed()).toBe("500000");
    expect(rows[0]!.position.costInr).toBeNull();
  });

  it("account-level valuation on a credit card rolls forward spends and payments", () => {
    const rows = value(
      {
        transactions: [
          mkTxn({ accountId: "amex", type: "CARD_SPEND", tradeDate: "2024-01-20", amount: 3000 }),
          mkTxn({ accountId: "amex", type: "CARD_PAYMENT", tradeDate: "2024-01-25", amount: 1000 }),
        ],
        valuations: [mkValuation({ accountId: "amex", date: "2024-01-15", value: -10000 })],
      },
      "2024-01-31",
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.valueInr!.toFixed()).toBe("-12000");
    expect(rows[0]!.assetClass).toBe("liability");
  });
});

describe("AccountCashFlowIndex", () => {
  it("nets external cash flows over (after, through]", () => {
    const idx = new AccountCashFlowIndex([
      deposit("a", "2024-01-01", 100),
      withdrawal("a", "2024-01-10", 30, { fees: 2 }),
      deposit("a", "2024-01-10", 5),
      buy("a", "X", "2024-01-11", 1, 50), // internal: ignored
      mkTxn({ accountId: "a", instrumentId: "X", type: "DEPOSIT", tradeDate: "2024-01-12", quantity: 1, amount: 50 }), // in-kind: ignored
      deposit("a", "2024-01-20", 7, { currency: "USD" }), // other currency series
    ]);
    expect(idx.netBetween("a", "INR", "2023-12-31", "2024-01-31").toFixed()).toBe("73");
    expect(idx.netBetween("a", "INR", "2024-01-01", "2024-01-31").toFixed()).toBe("-27");
    expect(idx.netBetween("a", "INR", "2024-01-10", "2024-01-31").toFixed()).toBe("0");
    expect(idx.netBetween("a", "USD", "2024-01-01", "2024-01-31").toFixed()).toBe("7");
    expect(idx.netBetween("b", "INR", "2024-01-01", "2024-01-31").eq(D(0))).toBe(true);
  });
});
