import { describe, expect, it } from "vitest";
import { D } from "@/core/model/decimal";
import { checkedTaxSetting, DEFAULT_TAX_SETTINGS, type TaxSettings } from "@/core/tax/settings";
import { latestReturn, suggestFromReturn, SUGGEST_CODES, type SuggestDoc } from "./suggest";
import type { TaxDoc, TaxDocEntry, TaxTopic } from "./types";

const entry = (code: string, amount: number, topic: TaxTopic = "other"): TaxDocEntry => ({ topic, code, label: code.split(".").pop()!, amount: D(amount), basis: "filed", level: "total" });

interface Figures {
  /** Income taxed at slab rates; null: the return states none (the flat layout). */
  slab?: number | null;
  total?: number;
  special?: number;
  surcharge?: number;
  rebate?: number;
  /** Capital losses carried forward in all, and the year's own among them: [short-term, long-term]. */
  carried?: [number, number];
  own?: [number, number];
}

/** A return of the schedule layout as the reader gives it: nil cells of Schedule CFL are not kept. */
function itr(fy: number, regime: TaxDoc["regime"], f: Figures, more: Partial<SuggestDoc> = {}): SuggestDoc {
  const slab = f.slab === undefined ? 1800000 : f.slab;
  const entries: TaxDocEntry[] = [entry(SUGGEST_CODES.totalIncome, f.total ?? (slab ?? 0) + (f.special ?? 0), "income.total")];
  if (slab !== null) entries.push(entry(SUGGEST_CODES.slabIncome, slab, "income.slab"), entry(SUGGEST_CODES.lossesCarried, 0, "losses.carried"));
  if (f.special) entries.push(entry("PartB-TI.IncChargeableTaxSplRates", f.special, "income.special"));
  if (f.surcharge) entries.push(entry(SUGGEST_CODES.surcharge, f.surcharge, "tax.surcharge"));
  if (f.rebate) entries.push(entry(SUGGEST_CODES.rebate, f.rebate, "tax.rebate"));
  const cells: [string, number | undefined][] = [
    [SUGGEST_CODES.carriedShortTerm, f.carried?.[0]],
    [SUGGEST_CODES.carriedLongTerm, f.carried?.[1]],
    [SUGGEST_CODES.ownShortTerm, f.own?.[0]],
    [SUGGEST_CODES.ownLongTerm, f.own?.[1]],
  ];
  for (const [code, amount] of cells) if (amount) entries.push(entry(code, amount, "losses.carried"));
  return { kind: "itr", fy, asOf: `${fy + 1}-07-20`, form: "ITR-3", filing: "original", ...(regime ? { regime } : {}), entries, warnings: [], ...more } as SuggestDoc;
}

const NONE = DEFAULT_TAX_SETTINGS;
const set = (over: Partial<TaxSettings>): TaxSettings => ({ ...DEFAULT_TAX_SETTINGS, ...over });

describe("which return the proposals are read from", () => {
  it("the latest financial year's return, and of that year the one that stands", () => {
    const original = itr(2024, "new", { slab: 900000 }, { asOf: "2025-07-20", id: "a" });
    const revised = itr(2024, "new", { slab: 1100000 }, { asOf: "2025-11-02", id: "b" });
    const older = itr(2023, "old", { slab: 2500000 }, { id: "c" });
    const notReturn = { ...itr(2025, "new", { slab: 5000000 }), kind: "intimation" as const };
    expect(latestReturn([revised, older, original, notReturn])).toBe(revised);
    const s = suggestFromReturn([original, older, notReturn, revised], NONE);
    expect([s.fy, s.regime, s.form]).toEqual([2024, "new", "ITR-3"]);
    // ₹11 lakh in FY 2024-25's new-regime bands: 15%, over ₹10 lakh up to ₹12 lakh
    expect(s.slab).toMatchObject({ ok: true, percent: "15", over: "1000000", upTo: "1200000" });
  });

  it("says there is no return, or that the latest one was held, for all three", () => {
    const none = suggestFromReturn([{ ...itr(2024, "new", {}), kind: "ais" }], NONE);
    expect([none.fy, none.slab, none.surcharge, none.losses]).toEqual([null, { ok: false, why: "no_return" }, { ok: false, why: "no_return" }, { ok: false, why: "no_return" }]);
    const held = suggestFromReturn([itr(2023, "new", {}), itr(2024, "new", {}, { warnings: ["Could not read the return whole"] })], NONE);
    expect([held.fy, held.slab, held.surcharge, held.losses]).toEqual([2024, { ok: false, why: "return_held" }, { ok: false, why: "return_held" }, { ok: false, why: "return_held" }]);
  });
});

describe("the slab rate proposed", () => {
  it("is the band the return's slab-rate income falls in, by its own year's table and regime, with the income itself", () => {
    const s = suggestFromReturn([itr(2025, "new", { slab: 2600000, special: 400000 })], NONE).slab;
    expect(s).toEqual({ ok: true, percent: "30", over: "2400000", upTo: null, income: D(2600000), sure: true, rebate: false, matches: false });
    // the same income under the old regime, and a year before the bands moved
    expect(suggestFromReturn([itr(2025, "old", { slab: 900000 })], NONE).slab).toMatchObject({ percent: "20", over: "500000", upTo: "1000000" });
    expect(suggestFromReturn([itr(2022, "new", { slab: 900000 })], NONE).slab).toMatchObject({ percent: "15", over: "750000", upTo: "1000000" });
    // exactly on a limit: the band below
    expect(suggestFromReturn([itr(2025, "new", { slab: 2400000 })], NONE).slab).toMatchObject({ percent: "25" });
  });

  it("says whether the rate set is that rate already; a rate the owner typed is never changed by a proposal", () => {
    const docs = [itr(2025, "new", { slab: 2600000 })];
    const typed = set({ slabRate: D(20) });
    expect(suggestFromReturn(docs, typed).slab).toMatchObject({ ok: true, percent: "30", matches: false });
    expect(typed.slabRate!.toFixed()).toBe("20");
    expect(suggestFromReturn(docs, set({ slabRate: D("30.0") })).slab).toMatchObject({ matches: true });
    // income within the nil band: the proposal is 0%, which is a rate, not "not set"
    const nil = suggestFromReturn([itr(2025, "new", { slab: 300000 })], NONE).slab;
    expect(nil).toMatchObject({ ok: true, percent: "0", matches: false });
    expect(suggestFromReturn([itr(2025, "new", { slab: 300000 })], set({ slabRate: D(0) })).slab).toMatchObject({ matches: true });
  });

  it("is what the journalled change takes", () => {
    const s = suggestFromReturn([itr(2025, "new", { slab: 2600000 })], NONE).slab;
    if (!s.ok) throw new Error("no proposal");
    expect(checkedTaxSetting({ what: "slabRate", percent: s.percent })).toEqual({ what: "slabRate", percent: "30" });
  });

  it("notes a rebate the return took, and the band the same income falls in this year when that differs", () => {
    expect(suggestFromReturn([itr(2025, "new", { slab: 1100000, rebate: 50000 })], NONE).slab).toMatchObject({ ok: true, percent: "10", rebate: true });
    // ₹18 lakh: 30% in FY 2024-25's bands, 20% in FY 2025-26's
    const docs = [itr(2024, "new", { slab: 1800000 })];
    expect(suggestFromReturn(docs, NONE, "2025-08-01").slab).toMatchObject({ ok: true, percent: "30", now: { fy: 2025, percent: "20" } });
    // the same year, no day given, the same band now, or a year the table does not hold: no note
    for (const today of ["2025-03-31", undefined, "2027-08-01"]) expect(suggestFromReturn(docs, NONE, today).slab).not.toHaveProperty("now");
    expect(suggestFromReturn([itr(2024, "new", { slab: 5000000 })], NONE, "2025-08-01").slab).not.toHaveProperty("now");
  });

  it("carries the table's doubt for a year read from a Bill only", () => {
    expect(suggestFromReturn([itr(2026, "new", { slab: 2600000 })], NONE).slab).toMatchObject({ ok: true, percent: "30", sure: false, reason: "bill_not_act" });
  });

  it("is not made, with the reason, where the return or the table does not give it", () => {
    const why = (doc: SuggestDoc) => {
      const s = suggestFromReturn([doc], NONE).slab;
      return s.ok ? `${s.percent}%` : s.why;
    };
    expect(why(itr(2025, undefined, { slab: 2600000 }))).toBe("regime_not_stated");
    // the old regime up to ₹5 lakh: by age; above it, and within what is free at every age, a rate
    expect([why(itr(2022, "old", { slab: 420000 })), why(itr(2022, "old", { slab: 500001 })), why(itr(2022, "old", { slab: 200000 }))]).toEqual(["depends_on_age", "20%", "0%"]);
    expect(why(itr(2027, "new", { slab: 2600000 }))).toBe("year_not_in_table");
    expect(why(itr(2019, "new", { slab: 2600000 }))).toBe("year_not_in_table");
    // no slab-rate income stated: the total income stands for it only when nothing is taxed at special rates
    expect(why(itr(2017, "old", { slab: null, total: 1200000 }))).toBe("30%");
    expect(why(itr(2017, "old", { slab: null, total: 1200000, special: 100000 }))).toBe("income_not_stated");
    expect(why({ ...itr(2017, "old", {}), entries: [] })).toBe("income_not_stated");
  });
});

describe("the surcharge proposed", () => {
  it("is the band of the return's total income, when the return itself agrees that there is, or is not, a surcharge", () => {
    const with10 = suggestFromReturn([itr(2025, "new", { slab: 6000000, special: 1000000, surcharge: 150000 })], NONE).surcharge;
    expect(with10).toEqual({ ok: true, percent: "10", over: "5000000", upTo: "10000000", income: D(7000000), sure: true, matches: false });
    const none = suggestFromReturn([itr(2025, "new", { slab: 3000000 })], NONE).surcharge;
    expect(none).toEqual({ ok: true, percent: "0", over: "0", upTo: "5000000", income: D(3000000), sure: true, matches: true });
    // a surcharge set that the return does not bear out is offered back to none
    expect(suggestFromReturn([itr(2025, "new", { slab: 3000000 })], set({ surchargeRate: D(10) })).surcharge).toMatchObject({ ok: true, percent: "0", matches: false });
    expect(suggestFromReturn([itr(2025, "new", { slab: 7000000, surcharge: 1 })], set({ surchargeRate: D(10) })).surcharge).toMatchObject({ ok: true, percent: "10", matches: true });
  });

  it("is not made when the band and the return disagree, and says which way", () => {
    expect(suggestFromReturn([itr(2025, "new", { slab: 7000000 })], NONE).surcharge).toEqual({ ok: false, why: "return_differs", percent: "10", stated: false });
    expect(suggestFromReturn([itr(2025, "new", { slab: 3000000, surcharge: 5000 })], NONE).surcharge).toEqual({ ok: false, why: "return_differs", percent: "0", stated: true });
  });

  it("is not made over ₹2 crore, where the rate depends on the kinds of income, or for a year the table lacks", () => {
    expect(suggestFromReturn([itr(2025, "new", { slab: 9000000, special: 20000000, surcharge: 900000 })], NONE).surcharge).toEqual({ ok: false, why: "depends_on_kinds_of_income" });
    expect(suggestFromReturn([itr(2027, "new", { slab: 9000000 })], NONE).surcharge).toEqual({ ok: false, why: "year_not_in_table" });
    expect(suggestFromReturn([{ ...itr(2025, "new", {}), entries: [] }], NONE).surcharge).toEqual({ ok: false, why: "income_not_stated" });
  });

  it("needs the regime only where the two regimes' bands differ", () => {
    // FY 2022-23: one set of bands for both
    expect(suggestFromReturn([itr(2022, undefined, { slab: 7000000, surcharge: 100 })], NONE).surcharge).toMatchObject({ ok: true, percent: "10" });
    // FY 2024-25 at ₹60 lakh: the same band under both; a year before the new regime: the old regime's alone is not both
    expect(suggestFromReturn([itr(2024, undefined, { slab: 6000000, surcharge: 100 })], NONE).surcharge).toMatchObject({ ok: true, percent: "10" });
    expect(suggestFromReturn([itr(2018, undefined, { slab: 6000000, surcharge: 100 })], NONE).surcharge).toEqual({ ok: false, why: "regime_not_stated" });
    // what stops both regimes alike is the reason given, not the regime
    expect(suggestFromReturn([itr(2024, undefined, { slab: 60000000, surcharge: 100 })], NONE).surcharge).toEqual({ ok: false, why: "depends_on_kinds_of_income" });
    expect(suggestFromReturn([itr(2027, undefined, { slab: 6000000 })], NONE).surcharge).toEqual({ ok: false, why: "year_not_in_table" });
    expect(suggestFromReturn([itr(2026, "old", { slab: 6000000, surcharge: 100 })], NONE).surcharge).toMatchObject({ ok: true, sure: false, reason: "bill_not_act" });
  });
});

describe("the losses proposed", () => {
  it("none into the next year when the return carries no capital loss forward", () => {
    const s = suggestFromReturn([itr(2025, "new", {})], NONE).losses;
    expect(s).toEqual({ ok: true, openFy: 2026, losses: [], matches: false });
    expect(suggestFromReturn([itr(2025, "new", {})], set({ openingLosses: { 2026: [] } })).losses).toMatchObject({ matches: true });
    expect(suggestFromReturn([itr(2025, "new", {})], set({ openingLosses: { 2026: [{ fy: 2024, shortTerm: D(5), longTerm: D(0) }], 2025: [] } })).losses).toMatchObject({ matches: false });
  });

  it("one line of the return's own year when all it carries forward is that year's loss", () => {
    const docs = [itr(2025, "new", { carried: [40000, 12500.5], own: [40000, 12500.5] })];
    const s = suggestFromReturn(docs, NONE).losses;
    expect(s).toEqual({ ok: true, openFy: 2026, losses: [{ fy: 2025, shortTerm: "40000", longTerm: "12500.5" }], matches: false });
    if (!s.ok) throw new Error("no proposal");
    // what the journalled change takes, as it is
    expect(checkedTaxSetting({ what: "openingLosses", fy: s.openFy, losses: s.losses })).toEqual({ what: "openingLosses", fy: 2026, losses: s.losses });
    expect(suggestFromReturn(docs, set({ openingLosses: { 2026: [{ fy: 2025, shortTerm: D(40000), longTerm: D("12500.50") }] } })).losses).toMatchObject({ matches: true });
    expect(suggestFromReturn(docs, set({ openingLosses: { 2026: [{ fy: 2025, shortTerm: D(40000), longTerm: D(0) }] } })).losses).toMatchObject({ matches: false });
    // only a short-term loss
    expect(suggestFromReturn([itr(2024, "old", { carried: [900, 0], own: [900, 0] })], NONE).losses).toMatchObject({ openFy: 2025, losses: [{ fy: 2024, shortTerm: "900", longTerm: "0" }] });
  });

  it("no proposal, with the totals, when a loss of an earlier year is carried: the return's rows do not say which year", () => {
    expect(suggestFromReturn([itr(2025, "new", { carried: [70000, 0], own: [40000, 0] })], NONE).losses).toEqual({ ok: false, why: "earlier_years_carried", openFy: 2026, shortTerm: D(70000), longTerm: D(0) });
    expect(suggestFromReturn([itr(2025, "new", { carried: [0, 3000] })], NONE).losses).toMatchObject({ ok: false, why: "earlier_years_carried", longTerm: D(3000) });
  });

  it("no proposal from a return with no schedule of losses", () => {
    expect(suggestFromReturn([itr(2017, "old", { slab: null, total: 900000 })], NONE).losses).toEqual({ ok: false, why: "losses_not_stated" });
  });
});
