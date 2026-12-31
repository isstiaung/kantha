// Where a Dashboard item that needs attention leads: the page Reconcile leads to for the same trouble. Invented data.
import { describe, expect, it } from "vitest";
import type { ValuedPosition } from "@/core/engine/valuation";
import { leadOf } from "./lead";

const valued = (o: Partial<ValuedPosition> & { instrumentId?: string | null; accountId?: string }): ValuedPosition =>
  ({ position: { accountId: o.accountId ?? "acc", instrumentId: o.instrumentId === undefined ? "inst" : o.instrumentId, currency: o.currency ?? "INR" }, currency: "INR", fxStale: false, fxDate: null, unpriced: false, atCost: false, accountLevel: false, ...o }) as unknown as ValuedPosition;
const TODAY = "2026-12-31";

describe("where a holding that needs attention is put right", () => {
  it("a share or a fund: its line on Market data", () => {
    expect(leadOf(valued({ unpriced: true }), { kind: "stock", identifiers: {}, priceSource: "yahoo" } as never, TODAY)).toEqual({ to: "/market", state: { focus: "inst" } });
  });

  it("an FD whose interest stopped being added: Fixed income once it has matured, Instruments before", () => {
    const fd = (maturityDate: string) => ({ kind: "fd", identifiers: { principal: "100000", rate: "7", startDate: "2025-01-01", maturityDate }, priceSource: "accrual" }) as never;
    expect(leadOf(valued({ stale: true }), fd("2026-06-30"), TODAY)).toEqual({ to: "/fixed-income", state: { focus: "inst" } });
    expect(leadOf(valued({ stale: true }), fd("2027-06-30"), TODAY)).toEqual({ to: "/instruments", state: { focus: "inst" } });
  });

  it("an account valued as a whole: its line on Accounts", () => {
    expect(leadOf(valued({ accountLevel: true, accountId: "epf" }), undefined, TODAY)).toEqual({ to: "/accounts", state: { focus: "epf" } });
  });

  it("a balance in a currency with an old rate: that rate's line; with no rate at all there is no line to land on", () => {
    expect(leadOf(valued({ instrumentId: null, currency: "USD", fxStale: true, fxDate: "2026-01-01" }), undefined, TODAY).state).toBeDefined();
    expect(leadOf(valued({ instrumentId: null, currency: "USD", unpriced: true, fxDate: null }), undefined, TODAY)).toEqual({ to: "/market" });
  });
});
