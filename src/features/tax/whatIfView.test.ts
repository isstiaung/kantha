import { describe, expect, it } from "vitest";
import type { Account, Instrument, Price, Transaction } from "@/core/db/schema";
import { buildAnalytics } from "@/core/analytics/context";
import { buy, mkAccount, mkInstrument, mkPrice, sell } from "@/core/engine/testutil";
import { D } from "@/core/model/decimal";
import { whatIfSell, type CapitalGainsOptions, type WhatIfFailure, type WhatIfSale, type WhatIfWait } from "@/core/tax";
import { en, placeholders } from "@/strings";
import {
  NOT_CAPITAL_KINDS,
  WHAT_IF_FAIL_CODES,
  WHAT_IF_NOTES,
  bucketText,
  chargeSection,
  firstWaits,
  heldParts,
  heldText,
  holdingKey,
  matchHoldings,
  parseUnits,
  priceTexts,
  rateText,
  sellableHoldings,
  shortcutUnits,
  taxedAsText,
  unitsText,
  waitTexts,
  whatIfBreakdown,
  whatIfFailText,
  whatIfNoteText,
  whyTexts,
} from "./whatIfView";

const broker = mkAccount({ id: "broker", type: "broker", institution: "Sample Broking", name: "Demat" });
const second = mkAccount({ id: "second", type: "broker", institution: "Other Broking", name: "Demat" });
const folio = mkAccount({ id: "folio", type: "mf_folio_set", institution: "Sample AMC", name: "Folios" });
const bank = mkAccount({ id: "bank", type: "bank", institution: "Sample Bank", name: "Savings" });
const pension = mkAccount({ id: "pension", type: "nps", institution: "Sample Pension", name: "Tier 1" });
const ACCOUNTS: Account[] = [broker, second, folio, bank, pension];

const SHARE = mkInstrument({ id: "SHARE", kind: "equity", exchange: "NSE", isin: "INE000A01011", symbol: "SAMPLE", name: "Sample Limited" });
const SHARE2 = mkInstrument({ id: "SHARE2", kind: "equity", exchange: "NSE", isin: "INE000B01019", symbol: "SECOND", name: "Second Sample Limited" });
const EQMF = mkInstrument({ id: "EQMF", kind: "mf", isin: "INF000A01AA1", name: "Sample Flexi Cap Fund" });
const DEBTMF = mkInstrument({ id: "DEBTMF", kind: "mf", assetClass: "debt", isin: "INF000B01AA9", name: "Sample Liquid Fund" });
const FD = mkInstrument({ id: "FD", kind: "fd", assetClass: "debt", subClass: "FD", name: "Sample Bank FD" });
const NPS = mkInstrument({ id: "NPS", kind: "nps_scheme", assetClass: "equity", symbol: "NPS-SMP-E-T1", name: "Sample Pension Scheme E" });
const INSTRUMENTS: Instrument[] = [SHARE, SHARE2, EQMF, DEBTMF, FD, NPS];

const DAY = "2026-12-20";
const analytics = (transactions: Transaction[], prices: Price[] = []) => buildAnalytics({ transactions, instruments: INSTRUMENTS, accounts: ACCOUNTS, prices, fxRates: [], valuations: [] });
function sold(rows: Transaction[], prices: Price[], input: { accountId?: string; instrumentId: string; units: number | string; day?: string }, options: CapitalGainsOptions = {}): WhatIfSale {
  const r = whatIfSell(analytics(rows, prices), { accountId: "broker", day: DAY, ...input }, options);
  if (!r.ok) throw new Error(`no answer: ${r.code}`);
  return r;
}
/** A sentence with nothing left to fill in, and not the key itself. */
const worded = (text: string): boolean => /\s/.test(text) && text.endsWith(".") && !text.startsWith("tax.") && placeholders(text).length === 0;

describe("the holdings a what-if can be asked of", () => {
  const rows = [
    buy("broker", "SHARE2", "2024-01-10", 10, 100),
    buy("broker", "SHARE", "2024-01-10", 10, 100),
    buy("second", "SHARE", "2025-01-10", 4, 100),
    buy("folio", "EQMF", "2024-01-10", "100.125", 10),
    buy("folio", "EQMF", "2025-01-10", "50.5", 10),
    buy("bank", "FD", "2025-01-10", 1, 100000),
    buy("pension", "NPS", "2025-01-10", 100, 10),
    // sold out: not a holding any more
    buy("broker", "DEBTMF", "2025-01-10", 2, 1000),
    sell("broker", "DEBTMF", "2025-06-10", 2, 1500),
  ];
  const list = sellableHoldings(analytics(rows), DAY);

  it("lists what is held on the day and is a capital asset, by name, an account at a time, with the units a sale could take", () => {
    expect(list.map((h) => [h.name, h.account, h.units.toFixed(), h.decimals, h.taxClass])).toEqual([
      ["Sample Flexi Cap Fund", "Sample AMC · Folios", "150.625", 3, "equity_fund"],
      ["Sample Limited", "Other Broking · Demat", "4", 0, "listed_equity"],
      ["Sample Limited", "Sample Broking · Demat", "10", 0, "listed_equity"],
      ["Second Sample Limited", "Sample Broking · Demat", "10", 0, "listed_equity"],
    ]);
    expect(new Set(list.map(holdingKey)).size).toBe(list.length);
  });

  it("is as things stood on the day asked for", () => {
    expect(sellableHoldings(analytics(rows), "2024-06-01").map((h) => `${h.name} ${h.units.toFixed()}`)).toEqual(["Sample Flexi Cap Fund 100.125", "Sample Limited 10", "Second Sample Limited 10"]);
    expect(sellableHoldings(analytics(rows), "2023-12-31")).toEqual([]);
  });

  it("finds a holding by any words of its name, symbol, ISIN or account, in any order", () => {
    const names = (q: string) => matchHoldings(list, q).map((h) => `${h.name} @ ${h.accountId}`);
    expect(names("")).toHaveLength(4);
    expect(names("  flexi SAMPLE ")).toEqual(["Sample Flexi Cap Fund @ folio"]);
    expect(names("second")).toEqual(["Second Sample Limited @ broker"]);
    expect(names("limited other")).toEqual(["Sample Limited @ second"]);
    expect(names("ine000b01019")).toEqual(["Second Sample Limited @ broker"]);
    expect(names("nothing like it")).toEqual([]);
  });

  it("gives all and half in the holding's own units, and no half of a single share", () => {
    const fund = list[0]!;
    expect([shortcutUnits(fund, "all")!.toFixed(), shortcutUnits(fund, "half")!.toFixed()]).toEqual(["150.625", "75.312"]);
    expect(shortcutUnits({ units: D(5), decimals: 0 }, "half")!.toFixed()).toBe("2");
    expect(shortcutUnits({ units: D(1), decimals: 0 }, "half")).toBeNull();
    expect(shortcutUnits({ units: D(1), decimals: 0 }, "all")!.toFixed()).toBe("1");
  });

  it("reads typed units: a number above zero, grouping allowed, nothing else", () => {
    expect(["12", " 1,234.5 ", ".5", "7."].map((x) => parseUnits(x)?.toFixed())).toEqual(["12", "1234.5", "0.5", "7"]);
    expect(["", "0", "0.00", "-3", "abc", "1e3", "1.2.3", "."].map((x) => parseUnits(x))).toEqual([null, null, null, null, null, null, null, null]);
  });
});

describe("why a sale adds the tax it adds", () => {
  it("splits the change into what the yearly limit covers and what is taxed at each rate, and the parts add up to the tax added", () => {
    const rows = [buy("broker", "SHARE", "2024-01-10", 1000, 100), buy("broker", "SHARE", "2026-06-01", 10, 150)];
    const r = sold(rows, [mkPrice("SHARE", DAY, 300)], { instrumentId: "SHARE", units: 1010 });
    const b = whatIfBreakdown(r);
    // 200000 long-term: 125000 inside the limit, 75000 at 12.5%; 1500 short-term at 20%; 4% cess on both
    expect([b.exemptionCovered.toFixed(), b.exemptionUsedUp, b.lossesUsed]).toEqual(["125000", false, []]);
    expect(b.rates.map((x) => [x.key, x.taxable.toFixed(), x.tax?.toFixed()])).toEqual([
      ["long|112A|12.5", "75000", "9375"],
      ["short|111A|20", "1500", "300"],
    ]);
    expect([b.surcharge.toFixed(), b.cess.toFixed(), b.cessPercent?.toFixed()]).toEqual(["0", "387", "4"]);
    const parts = b.rates.reduce((acc, x) => acc.plus(x.tax ?? 0), b.surcharge.plus(b.cess));
    expect(parts.toFixed()).toBe(r.tax.added.toFixed());
    expect(whyTexts(r, b)).toEqual([
      "This sale books a gain of ₹2,01,500 for tax.",
      "Of that, ₹1,500 is short-term and ₹2,00,000 is long-term.",
      "The yearly tax-free limit on long-term gains from listed shares and equity funds covers ₹1,25,000 of it. With this sale, ₹1,25,000 of the ₹1,25,000 limit is used.",
    ]);
  });

  it("says when the year's limit was used up before the sale", () => {
    const rows = [buy("broker", "SHARE", "2024-01-10", 100, 100), buy("broker", "SHARE2", "2024-01-10", 1000, 100), sell("broker", "SHARE2", "2026-06-01", 1000, 300)];
    const r = sold(rows, [mkPrice("SHARE", DAY, 200)], { instrumentId: "SHARE", units: 100 });
    const b = whatIfBreakdown(r);
    expect([b.exemptionCovered.toFixed(), b.exemptionUsedUp]).toEqual(["0", true]);
    expect(whyTexts(r, b)[1]).toBe("This year's tax-free limit of ₹1,25,000 on long-term gains from listed shares and equity funds is already used up, so it covers none of this gain.");
  });

  it("names the losses a gain uses up, this year's and those brought forward, and what is then carried forward", () => {
    const rows = [
      // FY 2025-26: a short-term loss of 3000, carried forward
      buy("broker", "SHARE2", "2025-04-10", 10, 1000),
      sell("broker", "SHARE2", "2025-09-10", 10, 700),
      // this year: a short-term loss of 1000 on a debt fund (another bucket than the share's)
      buy("folio", "DEBTMF", "2026-05-01", 100, 50),
      sell("folio", "DEBTMF", "2026-08-01", 100, 40),
      buy("broker", "SHARE", "2026-04-10", 10, 100),
    ];
    const r = sold(rows, [mkPrice("SHARE", DAY, 600)], { instrumentId: "SHARE", units: 10 });
    const b = whatIfBreakdown(r);
    expect(b.lossesUsed.map((u) => `${u.from} ${u.lossFy} ${u.lossTerm} ${u.amount.toFixed()}`)).toEqual(["current 2026 short 1000", "carried 2025 short 3000"]);
    expect([b.carried.shortTerm.toFixed(), b.carried.longTerm.toFixed()]).toEqual(["-4000", "0"]);
    expect(b.rates.map((x) => [x.key, x.taxable.toFixed(), x.tax?.toFixed()])).toEqual([["short|111A|20", "1000", "200"]]);
    expect(whyTexts(r, b)).toEqual([
      "This sale books a gain of ₹5,000 for tax.",
      "₹1,000 more of this year's short-term losses is set against gains.",
      "₹3,000 more of the short-term losses brought forward from FY 2025-26 is set against gains.",
      "Short-term losses carried forward to next year go down by ₹4,000.",
    ]);
  });

  it("a loss: what it takes off the gains already booked, with a tax that goes down", () => {
    const rows = [buy("broker", "SHARE2", "2026-04-10", 10, 100), sell("broker", "SHARE2", "2026-09-10", 10, 600), buy("broker", "SHARE", "2026-04-10", 10, 1000)];
    const r = sold(rows, [mkPrice("SHARE", DAY, 800)], { instrumentId: "SHARE", units: 10 });
    const b = whatIfBreakdown(r);
    // the loss of 2000 nets in the gain's own bucket: 5000 taxed becomes 3000
    expect(b.rates.map((x) => [x.key, x.taxable.toFixed(), x.tax?.toFixed()])).toEqual([["short|111A|20", "-2000", "-400"]]);
    expect([r.tax.added.toFixed(), b.cess.toFixed(), b.lossesUsed.length]).toEqual(["-416", "-16", 0]);
    expect(whyTexts(r, b)).toEqual(["This sale books a loss of ₹2,000 for tax."]);
  });

  it("a sale that is part gain and part loss says which is which, with no minus signs", () => {
    // first bought: long-term, 10 units at a loss of 300 each; then short-term, 10 units at a gain of 100 each
    const rows = [buy("broker", "SHARE", "2024-01-10", 10, 500), buy("broker", "SHARE", "2026-06-01", 10, 100)];
    const r = sold(rows, [mkPrice("SHARE", DAY, 200)], { instrumentId: "SHARE", units: 20 });
    expect(whyTexts(r, whatIfBreakdown(r)).slice(0, 2)).toEqual(["This sale books a loss of ₹2,000 for tax.", "It is a short-term gain of ₹1,000 less a long-term loss of ₹3,000."]);
    const bothLosses = sold([buy("broker", "SHARE", "2024-01-10", 10, 500), buy("broker", "SHARE", "2026-06-01", 10, 300)], [mkPrice("SHARE", DAY, 200)], { instrumentId: "SHARE", units: 20 });
    expect(whyTexts(bothLosses, whatIfBreakdown(bothLosses)).slice(0, 2)).toEqual(["This sale books a loss of ₹4,000 for tax.", "Of that, ₹1,000 is short-term and ₹3,000 is long-term."]);
  });

  it("a gain at the slab rate has an amount and no tax until the rate is set", () => {
    const rows = [buy("folio", "DEBTMF", "2026-04-10", 100, 100)];
    const prices = [mkPrice("DEBTMF", DAY, 150)];
    const none = sold(rows, prices, { accountId: "folio", instrumentId: "DEBTMF", units: 100 });
    const b = whatIfBreakdown(none);
    expect([none.tax.complete, b.slab.taxable.toFixed(), b.slab.rate, b.rates.map((x) => [x.taxable.toFixed(), x.tax])]).toEqual([false, "5000", null, [["5000", null]]]);
    const set = sold(rows, prices, { accountId: "folio", instrumentId: "DEBTMF", units: 100 }, { slabRate: "30" });
    const withRate = whatIfBreakdown(set);
    expect([set.tax.complete, withRate.slab.rate?.toFixed(), withRate.rates.map((x) => x.tax?.toFixed())]).toEqual([true, "30", ["1500"]]);
    expect(bucketText(withRate.rates[0]!, withRate.slab.rate)).toBe("Short-term, taxed at your slab rate (30%)");
    expect(bucketText(b.rates[0]!, b.slab.rate)).toBe("Short-term, taxed at your slab rate");
  });
});

describe("the words of a what-if", () => {
  it("counts a holding period in calendar months, as the law does", () => {
    expect(heldParts("2024-01-10", "2026-04-15")).toEqual({ years: 2, months: 3, days: 5 });
    expect(heldParts("2025-12-20", "2026-12-20")).toEqual({ years: 1, months: 0, days: 0 });
    expect(heldParts("2025-12-21", "2026-12-20")).toEqual({ years: 0, months: 11, days: 29 });
    expect(heldParts("2026-01-31", "2026-02-28")).toEqual({ years: 0, months: 1, days: 0 });
    expect(heldParts("2026-05-01", "2026-05-01")).toEqual({ years: 0, months: 0, days: 0 });
    expect(["2024-01-10", "2025-12-20", "2026-05-08", "2026-12-11", "2026-12-19", null].map((from) => heldText(from, "2026-12-20"))).toEqual([
      "2 years and 11 months",
      "1 year",
      "7 months and 12 days",
      "9 days",
      "1 day",
      "No purchase on record",
    ]);
  });

  it("writes units, rates and how a purchase is taxed, with the section of the Act in force on the day", () => {
    expect([unitsText(D(1)), unitsText(D("33.333")), unitsText(D(1200))]).toEqual(["1 unit", "33.333 units", "1,200 units"]);
    expect([rateText({ type: "flat", percent: "12.5" }, null), rateText({ type: "slab" }, null), rateText({ type: "slab" }, D(30)), rateText({ type: "exempt" }, null)]).toEqual(["12.5%", "your slab rate", "your slab rate (30%)", "no tax"]);
    expect([chargeSection("112A", 2025), chargeSection("112A", 2026), chargeSection("111A", 2026), chargeSection("normal", 2026)]).toEqual(["112A", "198", "196", null]);
    const rows = [buy("broker", "SHARE", "2024-01-10", 10, 100), buy("broker", "SHARE", "2026-06-01", 10, 150)];
    const r = sold(rows, [mkPrice("SHARE", DAY, 200)], { instrumentId: "SHARE", units: 15 });
    expect(r.lots.map((l) => taxedAsText(l, null))).toEqual([
      "Long-term, listed shares and equity funds (section 198), 12.5%",
      "Short-term, listed shares and equity funds (section 196), 20%",
    ]);
    expect(r.gains.buckets.map((k) => bucketText(k, null))).toEqual(["Long-term, taxed at 12.5%", "Short-term, taxed at 20%"]);
    expect(taxedAsText({ charge: "normal", section: null, rate: { type: "slab" } }, D(20))).toBe("Taxed at your slab rate (20%)");
    expect(taxedAsText({ charge: "exempt", section: null, rate: { type: "exempt" } }, null)).toBe("Not taxed");
    expect(priceTexts(r.price)).toEqual(["Counted at ₹200 a unit, the price of 20 Dec 2026."]);
    expect(priceTexts({ ...r.price, currency: "USD", rateToInr: D("84.5"), rateDate: "2026-12-18", stale: true })).toEqual([
      "Counted at $200 a unit, the price of 20 Dec 2026. That is an old price, so the sale value today may differ.",
      "One USD is taken as ₹84.50, the exchange rate of 18 Dec 2026.",
    ]);
  });

  it("has a sentence for every note, every failure and every kind of holding that makes no capital gain", () => {
    const sale = { unitsHeld: D(10), rowsAfterDay: 3, day: DAY };
    expect(WHAT_IF_NOTES.filter((note) => !worded(whatIfNoteText(note, sale)))).toEqual([]);
    expect(Object.keys(en.tax.whatIf.notes).sort()).toEqual([...WHAT_IF_NOTES].sort());
    expect(whatIfNoteText("rows_after_day_left_out", { ...sale, rowsAfterDay: 1 })).toBe("You have 1 transaction dated after 20 Dec 2026. It is left out: the figures are as things stood at the end of that day.");
    expect(whatIfNoteText("capped_at_holding", sale)).toBe("You asked for more than you hold, so the figures are for selling all 10 units.");

    const failures = WHAT_IF_FAIL_CODES.flatMap((code): Pick<WhatIfFailure, "code" | "instead">[] => (code === "not_capital" ? [null, ...NOT_CAPITAL_KINDS].map((instead) => ({ code, instead })) : [{ code, instead: null }]));
    expect(failures.filter((f) => !worded(whatIfFailText(f, DAY))).map((f) => `${f.code} ${f.instead}`)).toEqual([]);
    expect(Object.keys(en.tax.whatIf.fail).sort()).toEqual(WHAT_IF_FAIL_CODES.filter((c) => c !== "not_capital").sort());
    expect(Object.keys(en.tax.whatIf.notCapital).sort()).toEqual([...NOT_CAPITAL_KINDS].sort());
    // the failures the module really gives come out in words
    const a = analytics([buy("broker", "SHARE", "2024-01-10", 10, 100), buy("bank", "FD", "2025-01-10", 1, 100000)]);
    const fail = (input: { accountId: string; instrumentId: string; units: number }) => {
      const r = whatIfSell(a, { day: DAY, ...input });
      return r.ok ? "an answer" : whatIfFailText(r, DAY);
    };
    expect(fail({ accountId: "broker", instrumentId: "SHARE", units: 5 })).toBe("The app has no price for this holding on or before 20 Dec 2026, so it cannot say what a sale would bring. Refresh prices or enter a price for it, then come back.");
    expect(fail({ accountId: "bank", instrumentId: "FD", units: 1 })).toBe("This holding does not make a capital gain: what it pays over what you put in is interest, which is taxed at your slab rate.");
    expect(fail({ accountId: "second", instrumentId: "SHARE", units: 5 })).toBe("You held none of this in that account on 20 Dec 2026.");
  });

  it("says each waiting comparison in sentences, and shows the nearest ones and the last before all of them", () => {
    const wait = (o: Partial<WhatIfWait>): WhatIfWait => ({ why: "long_term", turnsOn: "2026-12-24", sellOn: "2026-12-25", daysToWait: 5, fy: 2026, lots: 1, units: D("12.5"), taxAdded: D(2051), slabTaxableAdded: D(0), complete: true, exemptionUsed: D(0), saves: D(16), assumes: "same_price", ...o });
    expect(waitTexts(wait({}), { day: DAY })).toEqual([
      "From 25 Dec 2026, 5 days after the day of the sale, 1 more lot in this sale (12.5 units) is long-term.",
      "Sold then at the same price, the sale would add ₹2,051 of tax.",
      "That is ₹16 less tax than selling on 20 Dec 2026.",
    ]);
    expect(waitTexts(wait({ why: "next_year_exemption", turnsOn: null, sellOn: "2027-04-01", daysToWait: 102, fy: 2027, lots: 0, exemptionUsed: D(125000), taxAdded: D(0), saves: D(-40), complete: false }), { day: DAY })).toEqual([
      "From 1 Apr 2027, 102 days after the day of the sale, the sale falls in FY 2027-28 and ₹1,25,000 of its gain comes under that year's tax-free limit.",
      "Sold then at the same price, the sale would add ₹0 of tax.",
      "That is ₹40 more tax than selling on 20 Dec 2026.",
      "Tax at your slab rate is in neither figure, because your slab rate is not set.",
    ]);
    // a sale at a loss takes tax off, and waiting that changes nothing says so
    expect(waitTexts(wait({ lots: 3, taxAdded: D(-416), saves: D(0) }), { day: DAY }).slice(1)).toEqual(["Sold then at the same price, the sale would take ₹416 off the year's tax.", "That is the same tax as selling on 20 Dec 2026."]);
    const many = Array.from({ length: 14 }, (_, n) => wait({ sellOn: `2027-01-${String(n + 1).padStart(2, "0")}` }));
    expect(firstWaits(many).map((w) => w.sellOn)).toEqual(["2027-01-01", "2027-01-02", "2027-01-03", "2027-01-14"]);
    expect(firstWaits(many.slice(0, 4))).toHaveLength(4);
  });

  it("a real sale near the long-term line: the lot says when it turns, and the comparison says what waiting saves", () => {
    // bought 12 months less 5 days before the day: long-term from the day after the months complete
    const rows = [buy("broker", "SHARE", "2025-12-25", 100, 100)];
    const r = sold(rows, [mkPrice("SHARE", DAY, 200)], { instrumentId: "SHARE", units: 100 });
    expect(r.lots.map((l) => [l.term, l.longTermFrom, heldText(l.acquired, l.sold)])).toEqual([["short", "2026-12-26", "11 months and 25 days"]]);
    expect(r.waiting.map((w) => waitTexts(w, r))).toEqual([
      [
        "From 26 Dec 2026, 6 days after the day of the sale, 1 more lot in this sale (100 units) is long-term.",
        "Sold then at the same price, the sale would add ₹0 of tax.",
        "That is ₹2,080 less tax than selling on 20 Dec 2026.",
      ],
    ]);
    expect(r.notes.map((n) => whatIfNoteText(n, r)).every(worded)).toBe(true);
  });
});
