import { describe, expect, it } from "vitest";
import { buildAnalytics } from "@/core/analytics/context";
import { buy, mkAccount, mkInstrument, sell } from "@/core/engine/testutil";
import { D, ZERO } from "@/core/model/decimal";
import { testDb } from "@/core/db/testing";
import { perform } from "@/core/decisions";
import { capitalGains, checkedTaxSetting, DEFAULT_TAX_SETTINGS, loadTaxSettings, type TaxSettings } from "@/core/tax";
import { suggestFromReturn, SUGGEST_CODES, type SuggestDoc } from "@/core/taxdocs/suggest";
import type { TaxDocEntry, TaxTopic } from "@/core/taxdocs/types";
import { filedLosses, fundChoices, lossChange, lossDraft, lossesProposalView, lossYearOptions, noReturnNote, openingYearOptions, slabProposalView, surchargeProposalView, typedNumber } from "./settings";

const folio = mkAccount({ id: "folio", type: "mf_folio_set" });
const pension = mkAccount({ id: "pension", type: "nps" });
const broker = mkAccount({ id: "broker", type: "broker" });
const PLAIN = mkInstrument({ id: "PLAIN", kind: "mf", isin: "INF000A01AA1", name: "Sample Flexi Cap Fund" });
const MIXED = mkInstrument({ id: "MIXED", kind: "mf", isin: "INF000A01AC7", name: "Sample Balanced Advantage Fund" });
const FOF = mkInstrument({ id: "FOF", kind: "mf", isin: "INF000A01AD5", name: "Sample Equity Fund of Funds" });
const UNUSED = mkInstrument({ id: "UNUSED", kind: "mf", isin: "INF000A01AE3", name: "Sample Multi Asset Fund" });
const RETIRED = mkInstrument({ id: "RETIRED", kind: "mf", isin: "INF000A01AF0", name: "Sample Retirement Hybrid Fund" });
const SHARE = mkInstrument({ id: "SHARE", kind: "equity", exchange: "NSE", isin: "INE000A01011", name: "Sample Balanced Limited" });

const analytics = buildAnalytics({
  transactions: [
    buy("folio", "PLAIN", "2023-01-01", 10, 10),
    buy("folio", "MIXED", "2023-01-01", 10, 10),
    buy("folio", "FOF", "2023-01-01", 10, 10),
    buy("pension", "RETIRED", "2023-01-01", 10, 10),
    buy("broker", "SHARE", "2023-05-01", 10, 100),
    sell("broker", "SHARE", "2023-09-01", 10, 60),
  ],
  instruments: [PLAIN, MIXED, FOF, UNUSED, RETIRED, SHARE],
  accounts: [folio, pension, broker],
  prices: [],
  fxRates: [],
  valuations: [],
});

describe("which funds the tab asks about", () => {
  it("lists the funds in the ledger the app cannot class for sure, held or sold, and no others", () => {
    expect(fundChoices(analytics, {}).map((f) => [f.name, f.key, f.chosen, f.appKind, f.reason])).toEqual([
      ["Sample Balanced Advantage Fund", "INF000A01AC7", null, "equity", "fund_mix_not_known"],
      ["Sample Equity Fund of Funds", "INF000A01AD5", null, "other", "fund_of_funds"],
    ]);
  });

  it("keeps a fund listed once the owner has chosen for it, and lists a choice whose fund is gone by its key", () => {
    const rows = fundChoices(analytics, { INF000A01AC7: "hybrid", INF000A01AA1: "debt", INF000Z01ZZ9: "other" });
    expect(rows.map((f) => [f.name, f.chosen, f.appKind, f.reason])).toEqual([
      ["INF000Z01ZZ9", "other", null, null],
      ["Sample Balanced Advantage Fund", "hybrid", "equity", "fund_mix_not_known"],
      ["Sample Equity Fund of Funds", null, "other", "fund_of_funds"],
      // the app was sure of this one: the choice is listed so that it can be taken back
      ["Sample Flexi Cap Fund", "debt", "equity", null],
    ]);
  });
});

describe("losses brought forward as filed: the form", () => {
  const report = capitalGains(analytics);

  it("starts from what was entered, else from the app's own working of a rupee or more, else from one empty line", () => {
    // the ledger's short-term loss of ₹400 in FY 2023-24 is what the app carries into FY 2024-25
    expect(report.years.map((y) => y.fy)).toEqual([2023]);
    const next = capitalGains(analytics, { throughFy: 2024 });
    expect(lossDraft(2024, {}, next)).toEqual({ openFy: 2024, rows: [{ fy: 2023, shortTerm: "400", longTerm: "0" }] });
    expect(lossDraft(2024, { 2024: [{ fy: 2022, shortTerm: D("12500.5"), longTerm: ZERO }, { fy: 2020, shortTerm: ZERO, longTerm: D(7) }] }, next)).toEqual({
      openFy: 2024,
      rows: [
        { fy: 2020, shortTerm: "0", longTerm: "7" },
        { fy: 2022, shortTerm: "12500.5", longTerm: "0" },
      ],
    });
    expect(lossDraft(2023, {}, next).rows).toEqual([{ fy: null, shortTerm: "", longTerm: "" }]);
    expect(lossDraft(2024, { 2024: [] }, next).rows).toEqual([{ fy: null, shortTerm: "", longTerm: "" }]);
    // paise left over by rounding are not offered as a loss to file
    const paise = { years: [{ ...next.years[1]!, losses: { ...next.years[1]!.losses, carriedIn: [{ fy: 2023, shortTerm: D("0.49"), longTerm: ZERO }] } }] };
    expect(lossDraft(2024, {}, paise).rows).toEqual([{ fy: null, shortTerm: "", longTerm: "" }]);
  });

  it("sends amounts as typed in rupees, an empty amount as zero, and leaves an empty line out", () => {
    const change = lossChange({
      openFy: 2025,
      rows: [
        { fy: 2023, shortTerm: "₹1,25,000.50", longTerm: "" },
        { fy: null, shortTerm: " ", longTerm: "" },
        { fy: 2021, shortTerm: "", longTerm: "40 000" },
      ],
    });
    expect(change).toEqual({ what: "openingLosses", fy: 2025, losses: [{ fy: 2023, shortTerm: "125000.50", longTerm: "0" }, { fy: 2021, shortTerm: "0", longTerm: "40000" }] });
    // the core takes it as it is sent
    expect(checkedTaxSetting(change)).toEqual({ what: "openingLosses", fy: 2025, losses: [{ fy: 2021, shortTerm: "0", longTerm: "40000" }, { fy: 2023, shortTerm: "125000.5", longTerm: "0" }] });
    // no line at all: "no loss brought forward", which is a figure too
    expect(lossChange({ openFy: 2025, rows: [{ fy: null, shortTerm: "", longTerm: "" }] })).toEqual({ what: "openingLosses", fy: 2025, losses: [] });
  });

  it("leaves what is wrong to the core's check, which says it in words", () => {
    expect(() => checkedTaxSetting(lossChange({ openFy: 2025, rows: [{ fy: null, shortTerm: "100", longTerm: "" }] }))).toThrow("earlier financial year");
    expect(() => checkedTaxSetting(lossChange({ openFy: 2025, rows: [{ fy: 2023, shortTerm: "a lot", longTerm: "" }] }))).toThrow("zero or more");
    expect(() => checkedTaxSetting(lossChange({ openFy: 2025, rows: [{ fy: 2023, shortTerm: "1", longTerm: "" }, { fy: 2023, shortTerm: "2", longTerm: "" }] }))).toThrow("different");
  });

  it("offers the eight years before the opening year for a loss, and opening years from the first sale to the current year", () => {
    expect(lossYearOptions(2025)).toEqual([2024, 2023, 2022, 2021, 2020, 2019, 2018, 2017]);
    expect(openingYearOptions(report, "2026-12-25")).toEqual([2026, 2025, 2024, 2023]);
    expect(openingYearOptions({ years: [] }, "2026-12-25")).toEqual([2026, 2025, 2024, 2023, 2022, 2021, 2020, 2019, 2018]);
    // a ledger that runs past today (a sale dated ahead) still offers today's year and no later one
    expect(openingYearOptions({ years: [{ ...report.years[0]!, fy: 2030 }] }, "2026-12-25")).toEqual([2026]);
  });

  it("lists what was entered by the year it opens, newest first", () => {
    const filed = filedLosses({ 2022: [{ fy: 2021, shortTerm: D(1), longTerm: ZERO }], 2025: [{ fy: 2024, shortTerm: ZERO, longTerm: D(2) }, { fy: 2020, shortTerm: D(3), longTerm: ZERO }] });
    expect(filed.map((f) => [f.openFy, f.losses.map((l) => l.fy)])).toEqual([
      [2025, [2020, 2024]],
      [2022, [2021]],
    ]);
  });
});

describe("a number as typed", () => {
  it("drops commas, spaces, a rupee sign and a percent sign, and nothing else", () => {
    expect(["30%", " 12.5 ", "₹1,25,000", "abc", ""].map(typedNumber)).toEqual(["30", "12.5", "125000", "abc", ""]);
  });
});

describe("what the latest filed return proposes, in words", () => {
  const entry = (code: string, amount: number, topic: TaxTopic = "other"): TaxDocEntry => ({ topic, code, label: code, amount: D(amount), basis: "filed", level: "total" });
  /** A return of the schedule layout: slab-rate income, total income, and whatever else is given by its code. */
  const itr = (fy: number, regime: "new" | "old" | undefined, slab: number, total: number, more: [string, number][] = [], over: Partial<SuggestDoc> = {}): SuggestDoc => ({
    kind: "itr",
    fy,
    asOf: `${fy + 1}-07-20`,
    ...(regime ? { regime } : {}),
    entries: [entry(SUGGEST_CODES.slabIncome, slab, "income.slab"), entry(SUGGEST_CODES.totalIncome, total, "income.total"), entry(SUGGEST_CODES.lossesCarried, 0, "losses.carried"), ...more.map(([code, amount]) => entry(code, amount))],
    warnings: [],
    ...over,
  });
  const set = (over: Partial<TaxSettings>): TaxSettings => ({ ...DEFAULT_TAX_SETTINGS, ...over });
  const views = (docs: SuggestDoc[], settings: TaxSettings = DEFAULT_TAX_SETTINGS, today?: string) => {
    const s = suggestFromReturn(docs, settings, today);
    return { note: noReturnNote(s), slab: slabProposalView(s), surcharge: surchargeProposalView(s), losses: lossesProposalView(s) };
  };

  it("a slab rate that differs from what is set: the year, the regime, the income and its band, the caution, and the button", () => {
    const v = views([itr(2025, "new", 2600000, 3000000)]);
    expect(v.note).toBeNull();
    expect(v.slab).toEqual({
      lines: [
        "From your FY 2025-26 return, filed under the new regime.",
        "Its income taxed at slab rates, ₹26,00,000, falls in the 30% band: over ₹24 lakh.",
        "That was the position for FY 2025-26: your income this year may differ, and a Budget can change the bands.",
      ],
      action: { label: "Use 30%", change: { what: "slabRate", percent: "30" } },
    });
    // a band with both ends, the rebate, the band the same income falls in this year, and a year the table is not sure of
    expect(views([itr(2024, "new", 1100000, 1100000, [[SUGGEST_CODES.rebate, 25000]])], DEFAULT_TAX_SETTINGS, "2025-06-01").slab!.lines).toEqual([
      "From your FY 2024-25 return, filed under the new regime.",
      "Its income taxed at slab rates, ₹11,00,000, falls in the 15% band: over ₹10 lakh, up to ₹12 lakh.",
      "The return took the rebate under section 87A, so this income bore less tax than the band's rate.",
      "That was the position for FY 2024-25: your income this year may differ, and a Budget can change the bands.",
      "By the bands of FY 2025-26 the same income falls in the 10% band.",
    ]);
    const unsure = views([itr(2026, "old", 750000, 750000)]).slab!;
    expect(unsure.lines[0]).toBe("From your FY 2026-27 return, filed under the old regime.");
    expect(unsure.lines[unsure.lines.length - 1]).toBe("The bands for FY 2026-27 are taken from the Finance Bill as it was presented. The Act as passed has not been checked.");
    expect(views([itr(2025, "new", 350000, 350000)]).slab).toMatchObject({ lines: expect.arrayContaining(["Its income taxed at slab rates, ₹3,50,000, is within the first ₹4 lakh, on which no tax is charged."]), action: { label: "Use 0%", change: { what: "slabRate", percent: "0" } } });
  });

  it("one quiet line and no button when what is set matches", () => {
    const v = views([itr(2025, "new", 2600000, 3000000)], set({ slabRate: D(30) }));
    expect(v.slab).toEqual({ lines: ["The slab rate set matches your FY 2025-26 return, where income taxed at slab rates falls in the 30% band."] });
    expect(v.surcharge).toEqual({ lines: ["Your FY 2025-26 return bears no surcharge either."] });
    expect(views([itr(2025, "new", 7000000, 7000000, [[SUGGEST_CODES.surcharge, 180000]])], set({ surchargeRate: D(10) })).surcharge).toEqual({ lines: ["The surcharge set matches your FY 2025-26 return."] });
    expect(views([itr(2025, "new", 2600000, 3000000)], set({ openingLosses: { 2026: [] } })).losses).toEqual({ lines: ["What is entered for FY 2026-27 matches your FY 2025-26 return."] });
  });

  it("the surcharge: the band of the total income, none offered back when one is set, and the reason when band and return disagree", () => {
    expect(views([itr(2025, "new", 6500000, 7000000, [[SUGGEST_CODES.surcharge, 180000]])]).surcharge).toEqual({
      lines: [
        "From your FY 2025-26 return.",
        "Its total income, ₹70,00,000, is over ₹50 lakh and not over ₹1 crore, where the surcharge is 10%. The return states a surcharge too.",
        "That was the position for FY 2025-26: your income this year may differ, and a Budget can change the bands.",
      ],
      action: { label: "Use 10%", change: { what: "surchargeRate", percent: "10" } },
    });
    expect(views([itr(2016, "old", 15000000, 15000000, [[SUGGEST_CODES.surcharge, 600000]])]).surcharge!.lines[1]).toBe("Its total income, ₹1,50,00,000, is over ₹1 crore, where the surcharge is 15%. The return states a surcharge too.");
    expect(views([itr(2025, "new", 2600000, 3000000)], set({ surchargeRate: D(10) })).surcharge).toMatchObject({
      lines: expect.arrayContaining(["Its total income, ₹30,00,000, is not over ₹50 lakh, and the return states no surcharge."]),
      action: { label: "Use none", change: { what: "surchargeRate", percent: null } },
    });
    expect(views([itr(2025, "new", 7000000, 7000000)]).surcharge).toEqual({ lines: ["By the bands of FY 2025-26 the total income in your return bears a surcharge of 10%, but the return states none. No surcharge is proposed."] });
    expect(views([itr(2025, "new", 2600000, 3000000, [[SUGGEST_CODES.surcharge, 900]])]).surcharge).toEqual({ lines: ["Your FY 2025-26 return states a surcharge, but by the bands of that year its total income bears none. No surcharge is proposed."] });
  });

  it("the reason in words, and no button, wherever there is no proposal", () => {
    const none = views([]);
    expect(none).toEqual({ note: "No filed return is on record, so there is nothing to propose a rate from. Once a filed return (its JSON or XML file) is imported, a rate is proposed here for you to accept.", slab: null, surcharge: null, losses: null });
    const held = views([itr(2025, "new", 2600000, 3000000, [], { warnings: ["Could not read the return whole"] })]);
    expect(held).toEqual({ note: "Your FY 2025-26 return could not be read whole, so nothing is proposed from it.", slab: null, surcharge: null, losses: null });
    const lines = (docs: SuggestDoc[]) => {
      const v = views(docs);
      expect([v.note, v.slab?.action, v.surcharge?.action]).toEqual([null, undefined, undefined]);
      return [v.slab!.lines, v.surcharge!.lines];
    };
    expect(lines([itr(2025, undefined, 2600000, 30000000, [[SUGGEST_CODES.surcharge, 5]])])).toEqual([
      ["Your FY 2025-26 return does not say which regime it was filed under, so no slab rate is proposed."],
      ["The total income in your FY 2025-26 return is in the range where the surcharge depends on how much of it is capital gains and dividends, so no surcharge is proposed."],
    ]);
    expect(lines([itr(2022, "old", 420000, 420000, [[SUGGEST_CODES.surcharge, 5]])])[0]).toEqual([
      "Your FY 2022-23 return was filed under the old regime, and its income taxed at slab rates falls where the rate depends on your age. The app does not keep your age, so no slab rate is proposed.",
    ]);
    expect(lines([itr(2027, "new", 2600000, 3000000)])).toEqual([
      ["The app does not have the slab bands for FY 2027-28 under your return's regime, so no slab rate is proposed."],
      ["The app does not have the surcharge bands for FY 2027-28, so no surcharge is proposed."],
    ]);
    const bare = views([{ ...itr(2025, "new", 0, 0), entries: [] }]);
    expect([bare.slab, bare.surcharge, bare.losses]).toEqual([
      { lines: ["Your FY 2025-26 return does not state the income taxed at slab rates, so no slab rate is proposed."] },
      { lines: ["Your FY 2025-26 return does not state a total income, so no surcharge is proposed."] },
      { lines: ["Your FY 2025-26 return has no schedule of losses carried forward, so no losses are proposed from it."] },
    ]);
    expect(views([itr(2024, undefined, 6000000, 6000000, [[SUGGEST_CODES.surcharge, 5]])]).surcharge!.action).toBeDefined();
    // a year only one regime has bands for
    expect(views([itr(2019, undefined, 6000000, 6000000, [[SUGGEST_CODES.surcharge, 5]])]).surcharge).toEqual({
      lines: ["Your FY 2019-20 return does not say which regime it was filed under, so no surcharge is proposed."],
    });
  });

  it("the losses the return carries forward: none, the year's own, or the totals when a year cannot be told", () => {
    expect(views([itr(2025, "new", 2600000, 3000000)]).losses).toEqual({
      lines: ["Your FY 2025-26 return carries no capital loss forward into FY 2026-27."],
      action: { label: "Enter as filed", change: { what: "openingLosses", fy: 2026, losses: [] } },
    });
    const own: [string, number][] = [
      [SUGGEST_CODES.carriedShortTerm, 40000],
      [SUGGEST_CODES.ownShortTerm, 40000],
      [SUGGEST_CODES.carriedLongTerm, 12500.5],
      [SUGGEST_CODES.ownLongTerm, 12500.5],
    ];
    expect(views([itr(2025, "new", 2600000, 3000000, own)]).losses).toEqual({
      lines: ["Your FY 2025-26 return carries forward only that year's own capital loss into FY 2026-27: ₹40,000 short-term and ₹12,500.50 long-term."],
      action: { label: "Enter as filed", change: { what: "openingLosses", fy: 2026, losses: [{ fy: 2025, shortTerm: "40000", longTerm: "12500.5" }] } },
    });
    expect(views([itr(2025, "new", 2600000, 3000000, [[SUGGEST_CODES.carriedShortTerm, 70000], [SUGGEST_CODES.ownShortTerm, 40000]])]).losses).toEqual({
      lines: ["Your FY 2025-26 return carries forward capital losses of ₹70,000 short-term and ₹0 long-term into FY 2026-27, some of them from earlier years. The return does not tell the app which year each is from: enter them by year here."],
    });
  });

  it("nothing is set until the button's change is performed, and that change is the journalled one the field sends", async () => {
    const { db } = await testDb();
    await perform(db, "tax.setting", { what: "slabRate", percent: "20" });
    const docs = [itr(2025, "new", 6500000, 7000000, [[SUGGEST_CODES.surcharge, 180000]])];
    const before = await loadTaxSettings(db);
    const v = views(docs, before);
    // working the proposal out changed nothing: the rate typed still stands
    expect((await loadTaxSettings(db)).slabRate!.toFixed()).toBe("20");
    for (const view of [v.slab!, v.surcharge!, v.losses!]) await perform(db, "tax.setting", view.action!.change);
    const after = await loadTaxSettings(db);
    expect([after.slabRate!.toFixed(), after.surchargeRate.toFixed(), after.openingLosses[2026]]).toEqual(["30", "10", []]);
    // and with them taken, each is a match with no button
    const again = views(docs, after);
    expect([again.slab!.action, again.surcharge!.action, again.losses!.action]).toEqual([undefined, undefined, undefined]);
  });
});
