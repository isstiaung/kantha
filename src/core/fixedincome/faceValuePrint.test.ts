// A depository's face-value line is not a bond's market value.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { D } from "@/core/model/decimal";
import { MAINTENANCE_TASKS, runMaintenance } from "@/core/maintenance";
import { reconcileAccounts } from "@/core/reconcile";
import * as repo from "@/core/repo";
import { createFixedIncomeHolding, printsFaceValue, rebuildAccrualPrices } from "./book";
import type { FixedIncomeTerms } from "./terms";

// a cumulative debenture: three units of face 10,000 bought at 10,450 each, everything paid at maturity
const terms: FixedIncomeTerms = {
  kind: "bond",
  principal: D(31350),
  rate: D(12),
  startDate: "2025-03-10",
  maturityDate: "2028-03-10",
  compounding: "quarterly",
  payout: "cumulative",
  faceValue: D(10000),
  couponRate: D(12),
  couponFrequency: "at_maturity",
  issuer: "Sample Finance Ltd",
};
const STATEMENT_DAY = "2025-06-30";

let t: Awaited<ReturnType<typeof testDb>>;
let accountId: string;

beforeEach(async () => {
  t = await testDb();
  accountId = (await repo.createAccount(t.db, { name: "Bonds", institution: "Sample Bond Platform", type: "bond_platform", currency: "INR", country: "IN", status: "active" })).id;
});
afterEach(() => t.close());

const series = async (instrumentId: string) => new Map((await repo.pricesFor(t.db, instrumentId)).map((p) => [p.date, p.price.toFixed()]));
const printed = (instrumentId: string, value: number, quantity: number | null = 3) =>
  repo.addCheckpoint(t.db, { accountId, date: STATEMENT_DAY, kind: "holding", instrumentId, quantity: quantity === null ? null : D(quantity), value: D(value), currency: "INR", source: "nsdl_cdsl_cas" });

describe("a bond's printed value", () => {
  it("that is its face value times the units is not a market figure: the bought-at-yield series carries on", async () => {
    const { instrument } = await createFixedIncomeHolding(t.db, { accountId, name: "Sample Finance 2028", terms, units: D(3), booking: "opening_balance" });
    const before = await series(instrument.id);
    expect(before.get(terms.startDate)).toBe("10450");
    await printed(instrument.id, 30000);
    await rebuildAccrualPrices(t.db, instrument);
    const after = await series(instrument.id);
    expect(after).toEqual(before);
    // worth more on the statement's day than what was paid 112 days earlier, not its face
    expect(D(after.get(STATEMENT_DAY)!).gt(10450)).toBe(true);
    expect(D(after.get("2028-03-09")!).gt(D(after.get(STATEMENT_DAY)!))).toBe(true);
  });

  it("that differs from the face value is the market's figure and is still taken as is, from its day on", async () => {
    const { instrument } = await createFixedIncomeHolding(t.db, { accountId, name: "Sample Finance 2028", terms, units: D(3), booking: "opening_balance" });
    const before = await series(instrument.id);
    await printed(instrument.id, 30360);
    await rebuildAccrualPrices(t.db, instrument);
    const after = await series(instrument.id);
    expect(after.get(STATEMENT_DAY)).toBe("10120");
    expect(after.get("2025-06-29")).toBe(before.get("2025-06-29"));
    expect(after.get("2025-07-15")).not.toBe(before.get("2025-07-15"));
  });

  it("of a market value beside a face-value line of another day: only the market value steers", async () => {
    const { instrument } = await createFixedIncomeHolding(t.db, { accountId, name: "Sample Finance 2028", terms, units: D(3), booking: "opening_balance" });
    const before = await series(instrument.id);
    await printed(instrument.id, 30000);
    await repo.addCheckpoint(t.db, { accountId, date: "2025-09-30", kind: "holding", instrumentId: instrument.id, quantity: D(3), value: D(31200), currency: "INR", source: "nsdl_cdsl_cas" });
    await rebuildAccrualPrices(t.db, instrument);
    const after = await series(instrument.id);
    expect(after.get(STATEMENT_DAY)).toBe(before.get(STATEMENT_DAY));
    expect(after.get("2025-09-29")).toBe(before.get("2025-09-29"));
    expect(after.get("2025-09-30")).toBe("10400");
  });

  it("is read as face value by the statement's units or the ledger's, to the paisa, and by the principal where the terms state no face", () => {
    expect(printsFaceValue(terms, D(30000), [D(3)])).toBe(true);
    expect(printsFaceValue(terms, D("30000.01"), [D(3)])).toBe(false);
    expect(printsFaceValue(terms, D(30360), [D(3)])).toBe(false);
    // a bond that repaid a third: the depository counts 3 units of a smaller face, the ledger 2 at the face it was issued at
    expect(printsFaceValue(terms, D(20000), [D(3), D(2)])).toBe(true);
    expect(printsFaceValue(terms, D(20000), [D(3), null])).toBe(false);
    expect(printsFaceValue(terms, D(30000), [null, undefined])).toBe(false);
    const { faceValue: _none, ...noFace } = terms;
    expect(printsFaceValue({ ...noFace, principal: D(10450) }, D(10450), [D(1)])).toBe(true);
    expect(printsFaceValue({ ...noFace, principal: D(10450) }, D(10000), [D(1)])).toBe(false);
    expect(printsFaceValue({ ...terms, kind: "fd" }, D(30000), [D(3)])).toBe(false);
  });

  it("stored by an earlier version as a market figure is put right once on the next open", async () => {
    const { instrument } = await createFixedIncomeHolding(t.db, { accountId, name: "Sample Finance 2028", terms, units: D(3), booking: "opening_balance" });
    const right = await series(instrument.id);
    await printed(instrument.id, 30000);
    // what the earlier version stored: the face on the statement's day and a series scaled down from it
    const wrong = (await repo.pricesFor(t.db, instrument.id)).filter((p) => p.date >= STATEMENT_DAY).map((p) => ({ ...p, price: p.date === STATEMENT_DAY ? D(10000) : p.price.times("0.96").toDecimalPlaces(2) }));
    await repo.upsertPrices(t.db, wrong);
    expect((await series(instrument.id)).get(STATEMENT_DAY)).toBe("10000");
    const task = MAINTENANCE_TASKS.filter((x) => x.key === "bond-face-value-prints");
    expect(await runMaintenance(t.db, task)).toEqual(["bond-face-value-prints"]);
    expect(await series(instrument.id)).toEqual(right);
    expect(await runMaintenance(t.db, task)).toEqual([]);
  });

  it("with its units is compared on Reconcile by the units alone: a face-value line is no wrong value", async () => {
    const { instrument } = await createFixedIncomeHolding(t.db, { accountId, name: "Sample Finance 2028", terms, units: D(3), booking: "opening_balance" });
    await printed(instrument.id, 30000);
    const account = (await reconcileAccounts(t.db, "2025-07-31")).find((a) => a.account.id === accountId)!;
    const line = account.lines.find((l) => l.instrumentId === instrument.id)!;
    expect(line).toMatchObject({ kind: "holding", measure: "quantity", status: "ok" });
    expect(line.statement.toFixed()).toBe("3");
    expect(line.diff!.toFixed()).toBe("0");
  });
});
