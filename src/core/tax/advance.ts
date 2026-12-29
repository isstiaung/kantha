// Advance tax on INVESTMENT INCOME ONLY, for the financial year a day falls in. Pure TS: no DB, no Tauri, no DOM.
//
// The app does not know pay, business income or anything else the owner earns, so this is never the year's whole liability:
// the result says so (`scope`), and the page must. It is an estimate of the tax on what the investments have paid and
// realised up to `day`, set against the instalment days the law gives, and against the income tax the ledger shows paid.
//
//   tax so far    capital gains realised up to the day (gains.ts `settleYears` over the lines sold by then: set-off, the
//                 yearly exemption, losses brought forward, surcharge, cess), plus interest and dividends received up to the
//                 day at the owner's marginal slab rate (with the surcharge setting and cess), less TDS recorded. Without a
//                 slab rate the amounts are given, their tax is left out, and the result is marked incomplete: a floor.
//   instalments   15% by 15 Jun, 45% by 15 Sep, 75% by 15 Dec, 100% by 15 Mar; one instalment by 15 Mar under the presumptive
//                 scheme; anything paid by 31 Mar counts for the year. Dates and shares are the dated table below.
//   threshold     none is due when the year's tax after TDS is under ₹10,000 (on what is counted here: other income may take
//                 the year over it).
//
// READINGS of the law, each the page's to say:
//   - The relief for income that cannot be foreseen (s.234C first proviso; 2025 Act s.425(4)): a capital gain, and from
//     FY 2020-21 a dividend, counts towards an instalment only when it arose on or before that instalment's day; one arising
//     later is due at the shares of the instalments that remain, and one arising after 15 Mar by 31 Mar. So a gain booked in
//     January is not short in June. Its TDS (a dividend's) follows it by date.
//   - Interest is not in the relief: the year's interest so far counts in full at every instalment, also those gone by, as
//     the law takes the year's interest to be foreseeable. TDS on it counts in full too.
//   - Every gains line is "capital gains" for the relief.
//   - Paid by an instalment's day: every income-tax payment the ledger dates in the year up to that day. The ledger cannot
//     tell advance tax from tax paid for an earlier year (self-assessment tax paid with a return); refunds are not taken off.
//   - Interest for paying an instalment late (s.234C; s.425): the simple figure, 3% of what was short on 15 Jun, 15 Sep and
//     15 Dec (none when 12% and 36% were paid by the first two) and 1% of what was short on 15 Mar. An estimate: no rounding,
//     nothing for other income. Interest for the year's shortfall as a whole (s.234B; s.424) is not attempted.
//   - Not checked: that the owner is under 60 (a senior citizen without business income owes no advance tax), a due day that
//     falls on a holiday, credit for tax withheld abroad.

import type { AnalyticsContext } from "@/core/analytics/context";
import { indianFy } from "@/core/analytics/periods";
import { D, Decimal, ZERO, type Dec } from "@/core/model/decimal";
import type { IsoDate } from "@/core/model/dates";
import { settleYears, taxLines, type CapitalGainsOptions, type TaxLinesReport, type YearSettlement } from "./gains";
import { investmentIncome, TDS_KINDS, type IncomeOptions, type IncomeReason, type InvestmentIncome, type TaxPayment, type TdsKind } from "./income";
import { ACT_2025_FROM, SURCHARGE_CAP_SURE_FROM_FY, cessFor } from "./rules";
import { gainsOptions, type TaxSettings } from "./settings";

// -- the law, as dated data ----------------------------------------------------------------------------------------------------

export interface AdvanceInstalmentRule {
  /** The due day, month and day; `nextYear`: in the calendar year after the financial year starts (15 Mar). */
  monthDay: string;
  nextYear: boolean;
  /** Cumulative share of the year's tax due by the day, percent. */
  percent: string;
  /** Interest for paying late, percent of the shortfall: 1% a month for the months to the next instalment. */
  latePercent: string;
  /** No interest when at least this share was paid by the day, percent; null: no such margin. */
  safePercent: string | null;
}

export interface AdvanceTaxRule {
  /** Financial years by starting year, inclusive. */
  fromFy: number;
  toFy?: number;
  /** Advance tax is payable when the year's tax after TDS is this much or more, INR. */
  threshold: string;
  instalments: readonly AdvanceInstalmentRule[];
  /** Under the presumptive scheme (1961: s.44AD, 44ADA; 2025: s.58(2) Table Sl. 1 or 3): the whole in one instalment. */
  presumptive: readonly AdvanceInstalmentRule[];
  /** Tax paid by this day counts as advance tax of the year; tax on income arising after the last instalment day is due by it. */
  yearEnd: { monthDay: string; nextYear: boolean };
}

/** These rules cover financial years from 2017-18; the Finance Act 2026 changed none of it. */
export const ADVANCE_TAX_RULES: readonly AdvanceTaxRule[] = [
  {
    fromFy: 2017,
    threshold: "10000",
    instalments: [
      { monthDay: "06-15", nextYear: false, percent: "15", latePercent: "3", safePercent: "12" },
      { monthDay: "09-15", nextYear: false, percent: "45", latePercent: "3", safePercent: "36" },
      { monthDay: "12-15", nextYear: false, percent: "75", latePercent: "3", safePercent: null },
      { monthDay: "03-15", nextYear: true, percent: "100", latePercent: "1", safePercent: null },
    ],
    presumptive: [{ monthDay: "03-15", nextYear: true, percent: "100", latePercent: "1", safePercent: null }],
    yearEnd: { monthDay: "03-31", nextYear: true },
  },
];

/** The relief for income that cannot be foreseen covers capital gains always, and dividends from this financial year (FY 2020-21). */
export const RELIEF_DIVIDENDS_FROM_FY = 2020;
/** The TDS that follows its income by date, since the relief covers it, and from which financial year: a dividend's. */
export const TDS_FOLLOWS_FROM_FY: ReadonlyMap<TdsKind, number> = new Map<TdsKind, number>([["dividend", RELIEF_DIVIDENDS_FROM_FY]]);
/** Surcharge on tax on dividend income cannot exceed this, percent; read in the Finance Acts from FY 2024-25, not sure before. */
export const DIVIDEND_SURCHARGE_CAP = "15";

/** Section numbers under the two Acts: the 1961 Act to FY 2025-26, the 2025 Act from FY 2026-27. */
export const ADVANCE_TAX_SECTIONS = {
  liability: { act1961: "208", act2025: "404" },
  instalments: { act1961: "211", act2025: "408(1)" },
  presumptive: { act1961: "211(1)(b)", act2025: "408(2)" },
  paidByYearEnd: { act1961: "211", act2025: "408(3)" },
  seniorCitizen: { act1961: "207(2)", act2025: "403(3)" },
  lateInstalments: { act1961: "234C", act2025: "425(1)" },
  safeMargin: { act1961: "234C", act2025: "425(2)" },
  presumptiveLate: { act1961: "234C(1)(b)", act2025: "425(3)" },
  relief: { act1961: "234C first proviso", act2025: "425(4)" },
  shortfall: { act1961: "234B", act2025: "424" },
} as const;
export type AdvanceTaxSection = keyof typeof ADVANCE_TAX_SECTIONS;

export function advanceTaxRuleFor(fy: number): AdvanceTaxRule | null {
  return ADVANCE_TAX_RULES.find((r) => fy >= r.fromFy && (r.toFy === undefined || fy <= r.toFy)) ?? null;
}

const dayOf = (fy: number, d: { monthDay: string; nextYear: boolean }): IsoDate => `${d.nextYear ? fy + 1 : fy}-${d.monthDay}`;

// -- codes --------------------------------------------------------------------------------------------------------------------

/** What every estimate takes for granted, for the page to say once. */
export const ADVANCE_TAX_CAVEATS = [
  "investment_income_only", // pay, business income and every other income are not in it: never the year's whole liability
  "gains_and_dividends_by_date", // a gain or dividend counts from the instalment after it arose (the relief)
  "interest_counts_in_full", // interest is not in the relief: the year's interest so far counts at every instalment
  "payments_taken_as_advance_tax", // every income-tax payment dated in the year is taken as advance tax of the year; refunds are not taken off
  "late_interest_is_estimate", // the simple s.234C / s.425 figure on these amounts alone
  "shortfall_interest_not_estimated", // s.234B / s.424 is not attempted
  "senior_citizen_not_checked", // a resident aged 60 or more without business income owes no advance tax
  "foreign_tax_not_credited", // tax withheld abroad is not set against the tax
  "holidays_not_checked", // a due day that falls on a holiday is shown as it is
] as const;
export type AdvanceTaxCaveat = (typeof ADVANCE_TAX_CAVEATS)[number];

/** What is so of this estimate in particular. */
export type AdvanceTaxCode =
  | "slab_rate_not_set" // no marginal rate: interest, dividends and slab-rate gains have amounts and no tax; the figures are a floor
  | "below_threshold" // the tax counted, after TDS, is under the threshold: none is due on it
  | "other_income_not_counted" // said with the threshold: other income may take the year over it
  | "outside_rules_sheet" // a year the rules have no instalments for, or no cess for
  | "surcharge_cap_start"; // a surcharge over 15% on dividends before FY 2024-25: the year the cap began is not sure

// -- shapes -------------------------------------------------------------------------------------------------------------------

export interface AdvanceInstalment {
  /** One of the year's instalments, or the year's last day (tax on income arising after the last instalment day). */
  kind: "instalment" | "year_end";
  due: IsoDate;
  /** Cumulative share due by the day, percent. */
  percent: Dec;
  /** `day` is after the due day. */
  passed: boolean;
  /**
   * The tax, after TDS, that counts by this day on what is known at `day`: interest so far in full; gains and dividends that
   * arose on or before the due day.
   */
  taxCounted: Dec;
  /** `percent` of `taxCounted`; zero when the year is below the threshold. */
  amountDue: Dec;
  /** Income tax the ledger shows paid in the year by the due day (by `day`, when that comes first). */
  paid: Dec;
  /** amountDue − paid, never negative. */
  shortfall: Dec;
  /** Short, but at least the safe share (12%, 36%) was paid by the day: no interest. */
  withinSafeMargin: boolean;
  /** An ESTIMATE of the interest for paying late (s.234C; s.425), once the day has passed; null before it, and for the year's end. */
  lateInterest: Dec | null;
}

export interface AdvanceTaxOptions {
  /** Transfer links (Cash flow needs them to find the tax payments). */
  links: IncomeOptions["links"];
  /** 31 Jan 2018 values per unit, by `taxKey`, as `capitalGains` takes them. */
  fmv2018?: CapitalGainsOptions["fmv2018"];
  /** The lines already worked out with the same settings (`taxLines` or `capitalGains`), to save doing it again. */
  report?: TaxLinesReport;
  /** The income already worked out (`investmentIncome`), to save doing it again. */
  income?: InvestmentIncome;
}

export interface AdvanceTaxEstimate {
  day: IsoDate;
  /** The financial year `day` falls in, by its starting year. */
  fy: number;
  /** What it is an estimate of: never the year's whole liability. */
  scope: "investment_income_only";
  /** The Act whose section numbers apply to the year. */
  act: "1961" | "2025";
  sections: Record<AdvanceTaxSection, string>;
  /** False: something taxed at slab rates has no rate; every tax figure is a floor. */
  complete: boolean;
  /** Advance tax in one instalment (the presumptive setting). */
  oneInstalment: boolean;
  /** Up to `day`: the year's settlement of the lines sold by then, and its tax with surcharge and cess. */
  gains: { settlement: YearSettlement | null; tax: Dec; slabTaxable: Dec };
  /** Interest received up to `day`, and its tax at the marginal rate with surcharge and cess (null: no rate). */
  interest: { amount: Dec; asReceived: Dec; tax: Dec | null };
  /** Dividends received up to `day`, in all and by the five periods, and their tax (null: no rate). */
  dividends: { amount: Dec; periods: Dec[]; tax: Dec | null };
  /** TDS recorded up to `day`. */
  tds: { total: Dec; byKind: Record<TdsKind, Dec> };
  /** Tax withheld abroad up to `day`: listed, not set against anything. */
  foreignTaxWithheld: Dec;
  /** Tax so far before TDS, and after it (never below zero). */
  taxBeforeTds: Dec;
  taxAfterTds: Dec;
  /** The limit under which none is due, and whether the tax counted here reaches it. Null: no rule for the year. */
  threshold: { amount: Dec; met: boolean } | null;
  /** The instalments in order, then the year's end. Empty when there is no rule for the year. */
  instalments: AdvanceInstalment[];
  /** Income tax the ledger shows paid in the year up to `day`, and the payments. */
  paid: { total: Dec; payments: TaxPayment[] };
  /** The sum of the instalments' late interest: an estimate. */
  lateInterest: Dec;
  /** The next due day on or after `day`, and what would bring the owner level by then on what is known. Null: none due, or none left. */
  next: { due: IsoDate; kind: AdvanceInstalment["kind"]; amount: Dec } | null;
  codes: AdvanceTaxCode[];
  /** The income's own reason codes for the year (income.ts), the settlement carrying the gains'. */
  incomeReasons: IncomeReason[];
  caveats: readonly AdvanceTaxCaveat[];
}

const HUNDRED = D(100);

/**
 * The advance-tax estimate for the financial year `day` falls in, on what the ledger knows up to `day`. Investment income
 * only: see the head.
 */
export function advanceTax(a: AnalyticsContext, day: IsoDate, settings: TaxSettings, options: AdvanceTaxOptions): AdvanceTaxEstimate {
  const fy = indianFy(day);
  const rule = advanceTaxRuleFor(fy);
  const act: AdvanceTaxEstimate["act"] = `${fy}-04-01` >= ACT_2025_FROM ? "2025" : "1961";
  const sections = Object.fromEntries(Object.entries(ADVANCE_TAX_SECTIONS).map(([k, s]) => [k, act === "2025" ? s.act2025 : s.act1961])) as Record<AdvanceTaxSection, string>;
  const codes = new Set<AdvanceTaxCode>();

  const gOptions: CapitalGainsOptions = { ...gainsOptions(settings), ...(options.fmv2018 ? { fmv2018: options.fmv2018 } : {}) };
  const report = options.report ?? taxLines(a, gOptions);
  const income = options.income ?? investmentIncome(a, report, { links: options.links });

  // -- gains: the year's settlement over the lines sold up to a day (earlier years settle too, so their losses carry in)
  const settledAt = (cutoff: IsoDate): YearSettlement | null => settleYears(report.lines.filter((l) => l.sold <= cutoff), { ...gOptions, throughFy: fy }).find((y) => y.fy === fy) ?? null;

  // -- interest and dividends at the marginal rate, with the surcharge setting and cess
  const slab = settings.slabRate;
  const cessPercent = cessFor(fy);
  const marginal = (amount: Dec, surchargeCap: string | null): Dec | null => {
    if (slab === null) return null;
    const tax = Decimal.max(amount, ZERO).times(slab).div(HUNDRED);
    const rate = surchargeCap !== null && settings.surchargeRate.gt(surchargeCap) ? D(surchargeCap) : settings.surchargeRate;
    const surcharge = tax.times(rate).div(HUNDRED);
    const cess = cessPercent === null ? ZERO : tax.plus(surcharge).times(cessPercent).div(HUNDRED);
    return tax.plus(surcharge).plus(cess);
  };
  const mine = income.entries.filter((e) => e.fy === fy && e.date <= day && e.counted);
  const interestRows = mine.filter((e) => e.kind === "interest");
  const dividendRows = mine.filter((e) => e.kind === "dividend");
  const total = (rows: readonly { amount: Dec }[]): Dec => rows.reduce((acc, r) => acc.plus(r.amount), ZERO);
  const interestAmount = total(interestRows);
  const dividendsByRelief = fy >= RELIEF_DIVIDENDS_FROM_FY;
  const tdsRows = income.tds.filter((e) => e.fy === fy && e.date <= day && e.amount !== null);
  const follows = (kind: TdsKind): boolean => fy >= (TDS_FOLLOWS_FROM_FY.get(kind) ?? Infinity);

  /** The tax that counts by `cutoff` on what is known at `day`: before TDS, the TDS that goes with it, and after. */
  const taxAt = (cutoff: IsoDate): { settlement: YearSettlement | null; gains: Dec; interest: Dec | null; dividends: Dec | null; before: Dec; tds: Dec; after: Dec } => {
    const upTo = cutoff < day ? cutoff : day;
    const settlement = settledAt(upTo);
    const gains = settlement?.estimate.total ?? ZERO;
    const interest = marginal(interestAmount, null);
    const dividends = marginal(total(dividendsByRelief ? dividendRows.filter((e) => e.date <= upTo) : dividendRows), DIVIDEND_SURCHARGE_CAP);
    const before = gains.plus(interest ?? ZERO).plus(dividends ?? ZERO);
    const tds = tdsRows.filter((e) => !follows(e.kind) || e.date <= upTo).reduce((acc, e) => acc.plus(e.amount!), ZERO);
    return { settlement, gains, interest, dividends, before, tds, after: Decimal.max(before.minus(tds), ZERO) };
  };

  const now = taxAt(day);
  const dividendAmount = total(dividendRows);
  const slabNeeded = !interestAmount.isZero() || !dividendAmount.isZero() || (now.settlement !== null && !now.settlement.estimate.complete);
  const complete = slab !== null || !slabNeeded;
  if (!complete) codes.add("slab_rate_not_set");
  if (cessPercent === null && now.before.gt(0)) codes.add("outside_rules_sheet");
  if (slab !== null && dividendAmount.gt(0) && settings.surchargeRate.gt(DIVIDEND_SURCHARGE_CAP) && fy < SURCHARGE_CAP_SURE_FROM_FY) codes.add("surcharge_cap_start");

  // -- what the ledger shows paid
  const payments = income.taxPaid.filter((p) => p.fy === fy && p.date <= day && p.what === "income_tax" && !p.refund);
  const paidBy = (cutoff: IsoDate): Dec => payments.filter((p) => p.date <= cutoff).reduce((acc, p) => acc.plus(p.amount), ZERO);

  // -- the instalments
  const threshold = rule ? { amount: D(rule.threshold), met: now.after.gte(rule.threshold) } : null;
  const instalments: AdvanceInstalment[] = [];
  if (!rule) codes.add("outside_rules_sheet");
  else {
    if (!threshold!.met) {
      codes.add("below_threshold");
      codes.add("other_income_not_counted");
    }
    const days: { kind: AdvanceInstalment["kind"]; due: IsoDate; r: AdvanceInstalmentRule | null }[] = [
      ...(settings.oneInstalment ? rule.presumptive : rule.instalments).map((r) => ({ kind: "instalment" as const, due: dayOf(fy, r), r })),
      { kind: "year_end", due: dayOf(fy, rule.yearEnd), r: null },
    ];
    for (const d of days) {
      const percent = D(d.r?.percent ?? 100);
      const taxCounted = taxAt(d.due).after;
      const amountDue = threshold!.met ? taxCounted.times(percent).div(HUNDRED) : ZERO;
      const paid = paidBy(d.due);
      const shortfall = Decimal.max(amountDue.minus(paid), ZERO);
      const passed = day > d.due;
      const withinSafeMargin = shortfall.gt(0) && d.r !== null && d.r.safePercent !== null && paid.gte(taxCounted.times(d.r.safePercent).div(HUNDRED));
      const lateInterest = !passed || d.r === null ? null : withinSafeMargin ? ZERO : shortfall.times(d.r.latePercent).div(HUNDRED);
      instalments.push({ kind: d.kind, due: d.due, percent, passed, taxCounted, amountDue, paid, shortfall, withinSafeMargin, lateInterest });
    }
  }
  const upcoming = threshold?.met ? instalments.find((i) => i.due >= day) : undefined;

  const byKind = Object.fromEntries(TDS_KINDS.map((k) => [k, ZERO])) as Record<TdsKind, Dec>;
  for (const e of tdsRows) byKind[e.kind] = byKind[e.kind].plus(e.amount!);
  const periods = [0, 1, 2, 3, 4].map((n) => total(dividendRows.filter((e) => e.period === n)));

  return {
    day,
    fy,
    scope: "investment_income_only",
    act,
    sections,
    complete,
    oneInstalment: settings.oneInstalment,
    gains: { settlement: now.settlement, tax: now.gains, slabTaxable: now.settlement?.estimate.slabTaxable ?? ZERO },
    interest: { amount: interestAmount, asReceived: total(interestRows.filter((e) => e.asReceived)), tax: now.interest },
    dividends: { amount: dividendAmount, periods, tax: now.dividends },
    tds: { total: tdsRows.reduce((acc, e) => acc.plus(e.amount!), ZERO), byKind },
    foreignTaxWithheld: dividendRows.reduce((acc, e) => acc.plus(e.foreignTax), ZERO),
    taxBeforeTds: now.before,
    taxAfterTds: now.after,
    threshold,
    instalments,
    paid: { total: paidBy(day), payments },
    lateInterest: instalments.reduce((acc, i) => acc.plus(i.lateInterest ?? ZERO), ZERO),
    next: upcoming ? { due: upcoming.due, kind: upcoming.kind, amount: upcoming.shortfall } : null,
    codes: [...codes],
    incomeReasons: income.years.find((y) => y.fy === fy)?.reasons ?? [],
    caveats: ADVANCE_TAX_CAVEATS,
  };
}
