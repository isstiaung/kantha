// A provident fund's balance is debt; what is put in is the only money from outside, its interest is what it earned.
import { expect, it } from "vitest";
import { buildAnalytics, extractFlows, valuedInScope, type Scope } from "@/core/analytics";
import { deposit, mkAccount, mkTxn } from "@/core/engine/testutil";

it("the debt class holds a PPF's deposit as money in and its interest as return; the cash class has neither", () => {
  const a = buildAnalytics({
    accounts: [mkAccount({ id: "ppf", type: "ppf" })],
    instruments: [], prices: [], fxRates: [], valuations: [],
    transactions: [deposit("ppf", "2024-04-01", 10000), mkTxn({ accountId: "ppf", type: "INTEREST", tradeDate: "2025-03-31", amount: "710" })],
  });
  const of = (scope: Scope) => ({
    value: a.valuedAt("2025-04-01").filter((v) => valuedInScope(v, scope)).map((v) => v.valueInr!.toFixed()),
    flows: extractFlows(a, scope, "2024-01-01", "2025-04-01").flows.map((f) => f.date),
  });
  expect(of({ kind: "assetClass", assetClass: "debt" })).toEqual({ value: ["10710"], flows: ["2024-04-01"] });
  expect(of({ kind: "assetClass", assetClass: "cash" })).toEqual({ value: [], flows: [] });
});
