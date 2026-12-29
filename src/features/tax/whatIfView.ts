// What the "What if I sell" tab works out that is more than layout: which holdings can be asked about, what the shortcuts
// give, why a sale adds the tax it adds, and the words for the codes whatIf.ts gives. No DOM, so vitest runs it.
//
// The words for a term, a rate and how a purchase is taxed are here once; the Harvesting tab uses them too.

import type { AnalyticsContext } from "@/core/analytics";
import { addMonths } from "@/core/analytics/periods";
import { daysBetween, type IsoDate } from "@/core/model/dates";
import { D, Decimal, ZERO, type Dec } from "@/core/model/decimal";
import {
  ACT_2025_FROM,
  CHARGE_SECTIONS,
  WHAT_IF_WAIT_DAYS,
  classify,
  type CapitalGainsOptions,
  type Charge,
  type LossTotals,
  type NotCapitalKind,
  type RateSpec,
  type TaxClass,
  type TaxLine,
  type Term,
  type WhatIfFailCode,
  type WhatIfFailure,
  type WhatIfNote,
  type WhatIfPrice,
  type WhatIfSale,
  type WhatIfWait,
} from "@/core/tax";
import { inPortfolio, ledgerOn, openHoldings } from "@/core/tax/whatIf";
import { t, type StringKey } from "@/strings";
import { exactPercent, financialYear, list, money, price as unitPrice, quantity } from "@/strings/format";

// -- the holdings a sale can be asked of ------------------------------------------------------------------------------------

/** A holding open on a day that the tax module classes as a capital asset: what the list offers. */
export interface SellableHolding {
  accountId: string;
  instrumentId: string;
  name: string;
  /** The account as the other pages name it: institution and name. */
  account: string;
  /** Units in the account's open purchases, as a sale would take them. */
  units: Dec;
  /** The most decimal places those units carry: a share's are whole, a fund's go to three or four places. */
  decimals: number;
  taxClass: TaxClass;
  /** What a search is matched against, in lower case: name, symbol, ISIN and account. */
  haystack: string;
}

export const holdingKey = (h: Pick<SellableHolding, "accountId" | "instrumentId">): string => `${h.accountId}|${h.instrumentId}`;

/**
 * Every holding open at the end of `day` that a what-if can answer for: in the portfolio, and a capital asset by the tax
 * module's own classing (an FD or a retirement account is not), by name. The same holdings harvest.ts looks at.
 */
export function sellableHoldings(analytics: AnalyticsContext, day: IsoDate, fundKinds?: CapitalGainsOptions["fundKinds"]): SellableHolding[] {
  const ledger = ledgerOn(analytics, day);
  const { ctx } = analytics;
  const out: SellableHolding[] = [];
  for (const id of ledger.instrumentIds()) {
    const instrument = ctx.instruments.get(id);
    if (!instrument || !inPortfolio(analytics, instrument)) continue;
    for (const open of openHoldings(ledger, id)) {
      const account = ctx.accounts.get(open.accountId);
      const cls = classify(instrument, account?.type ?? null, fundKinds);
      if (!cls.capital) continue;
      const accountName = account ? `${account.institution} · ${account.name}` : open.accountId;
      out.push({
        accountId: open.accountId,
        instrumentId: id,
        name: instrument.name,
        account: accountName,
        units: open.units,
        decimals: open.decimals,
        taxClass: cls.taxClass,
        haystack: [instrument.name, instrument.symbol ?? "", instrument.isin ?? "", accountName].join(" ").toLowerCase(),
      });
    }
  }
  return out.sort((x, y) => x.name.localeCompare(y.name, undefined, { sensitivity: "base", numeric: true }) || x.account.localeCompare(y.account) || holdingKey(x).localeCompare(holdingKey(y)));
}

/** The holdings whose name, symbol, ISIN or account has every word typed, in any order; all of them for an empty search. */
export function matchHoldings(holdings: readonly SellableHolding[], query: string): SellableHolding[] {
  const words = query.toLowerCase().split(/\s+/).filter((w) => w !== "");
  return words.length === 0 ? [...holdings] : holdings.filter((h) => words.every((w) => h.haystack.includes(w)));
}

/** Everything held, or half of it cut down to the holding's own units; null when half comes to nothing (one share). */
export function shortcutUnits(h: Pick<SellableHolding, "units" | "decimals">, which: "all" | "half"): Dec | null {
  if (which === "all") return h.units;
  const half = h.units.div(2).toDecimalPlaces(h.decimals, Decimal.ROUND_DOWN);
  return half.gt(0) ? half : null;
}

/** The units typed, as a number above zero; null for anything else. Grouping commas and spaces are allowed. */
export function parseUnits(text: string): Dec | null {
  const plain = text.replace(/[,\s]/g, "");
  if (!/^(\d+\.?\d*|\.\d+)$/.test(plain)) return null;
  const units = D(plain);
  return units.gt(0) ? units : null;
}

// -- why the sale adds what it adds -----------------------------------------------------------------------------------------

/** A loss that is set against gains more (or less) with the sale in the year than without it. */
export interface WhatIfLossUse {
  /** A loss of this year, or one brought forward from `lossFy`. */
  from: "current" | "carried";
  lossFy: number;
  lossTerm: "short" | "long";
  /** With the sale less without it: positive when more of the loss is used. */
  amount: Dec;
}

/** What is taxed at one rate, with the sale less without it. */
export interface WhatIfRateRow {
  key: string;
  term: Term;
  charge: Charge;
  rate: RateSpec;
  taxable: Dec;
  /** Null: taxed at the slab rate and none is set. */
  tax: Dec | null;
}

/** The difference between the year with the sale and the year without it, part by part. */
export interface WhatIfBreakdown {
  /** More (negative: less) of the yearly tax-free limit used. */
  exemptionCovered: Dec;
  /** The year had used the whole limit before the sale, and the sale has a long-term gain the limit is for. */
  exemptionUsedUp: boolean;
  lossesUsed: WhatIfLossUse[];
  /** Only the rates at which the taxed amount changes. */
  rates: WhatIfRateRow[];
  surcharge: Dec;
  cess: Dec;
  cessPercent: Dec | null;
  /** Gains at the slab rate the sale adds, and the rate when one is set. */
  slab: { taxable: Dec; rate: Dec | null };
  /** Losses carried to the next year: with the sale less without it. */
  carried: LossTotals;
}

const lossKey = (s: { from: string; lossFy: number; lossTerm: string }): string => `${s.from}|${s.lossFy}|${s.lossTerm}`;

/**
 * Why the sale adds the tax it adds: every part of the year's settlement that differs with the sale in it. The rates' tax,
 * the surcharge and the cess add up to `sale.tax.added`.
 */
export function whatIfBreakdown(sale: WhatIfSale): WhatIfBreakdown {
  const { without, with: withIt } = sale.settlement;

  const uses = new Map<string, WhatIfLossUse>();
  for (const [year, sign] of [[withIt, 1], [without, -1]] as const) {
    for (const s of year.setOff) {
      const use = uses.get(lossKey(s)) ?? { from: s.from, lossFy: s.lossFy, lossTerm: s.lossTerm, amount: ZERO };
      use.amount = use.amount.plus(s.amount.times(sign));
      uses.set(lossKey(s), use);
    }
  }
  // this year's losses first, then those brought forward, oldest first; long-term before short-term, as they are set off
  const lossesUsed = [...uses.values()]
    .filter((u) => !u.amount.isZero())
    .sort((x, y) => Number(x.from === "carried") - Number(y.from === "carried") || x.lossFy - y.lossFy || x.lossTerm.localeCompare(y.lossTerm));

  const before = new Map(without.buckets.map((b) => [b.key, b]));
  const after = new Map(withIt.buckets.map((b) => [b.key, b]));
  const rates: WhatIfRateRow[] = [];
  for (const key of [...new Set([...after.keys(), ...before.keys()])].sort()) {
    const a = after.get(key);
    const b = before.get(key);
    const shape = (a ?? b)!;
    const taxable = (a?.taxable ?? ZERO).minus(b?.taxable ?? ZERO);
    if (taxable.isZero()) continue;
    const unknown = (a !== undefined && a.tax === null) || (b !== undefined && b.tax === null);
    rates.push({ key, term: shape.term, charge: shape.charge, rate: shape.rate, taxable, tax: unknown ? null : (a?.tax ?? ZERO).minus(b?.tax ?? ZERO) });
  }

  const limit = sale.exemption.limit;
  const hasPoolGain = sale.gains.buckets.some((b) => b.charge === "112A" && b.term === "long" && b.gain.gt(0));
  return {
    exemptionCovered: sale.exemption.usedWith.minus(sale.exemption.usedWithout),
    exemptionUsedUp: limit !== null && hasPoolGain && sale.exemption.usedWithout.gte(limit),
    lossesUsed,
    rates,
    surcharge: withIt.estimate.surcharge.minus(without.estimate.surcharge),
    cess: withIt.estimate.cess.minus(without.estimate.cess),
    cessPercent: withIt.estimate.cessPercent,
    slab: { taxable: sale.tax.slabTaxableAdded, rate: withIt.estimate.slabRate },
    carried: { shortTerm: sale.lossesCarried.with.shortTerm.minus(sale.lossesCarried.without.shortTerm), longTerm: sale.lossesCarried.with.longTerm.minus(sale.lossesCarried.without.longTerm) },
  };
}

/** A purchase's lines are shown at once up to this many; a sale that takes more shows them by how they are taxed, the purchases on demand. */
export const PURCHASES_SHOWN_AT_ONCE = 8;
/** The waiting comparisons shown before "Show all": the nearest days, and always the last, which saves the most at the same price. */
export const WAITS_SHOWN_AT_ONCE = 4;

/** The comparisons to show before "Show all": the first ones by day and the last one. */
export function firstWaits(waiting: readonly WhatIfWait[], shown = WAITS_SHOWN_AT_ONCE): WhatIfWait[] {
  if (waiting.length <= shown) return [...waiting];
  return [...waiting.slice(0, shown - 1), waiting[waiting.length - 1]!];
}

// -- words ------------------------------------------------------------------------------------------------------------------

/** "12.5 units", "1 unit": a number of units as a sentence has it. */
export function unitsText(units: Dec): string {
  return t("tax.whatIf.units", { count: units.toNumber(), units: quantity(units) });
}

/** Whole years, months and days from one day to another: the months are calendar months, as the law counts a holding period. */
export function heldParts(from: IsoDate, to: IsoDate): { years: number; months: number; days: number } {
  if (to <= from) return { years: 0, months: 0, days: 0 };
  let months = (+to.slice(0, 4) - +from.slice(0, 4)) * 12 + (+to.slice(5, 7) - +from.slice(5, 7));
  if (addMonths(from, months) > to) months--;
  return { years: Math.floor(months / 12), months: months % 12, days: daysBetween(addMonths(from, months), to) };
}

/** How long a purchase was held: "2 years and 3 months", "7 months and 12 days", "9 days". */
export function heldText(from: IsoDate | null, to: IsoDate): string {
  if (from === null) return t("tax.whatIf.purchases.noPurchase");
  const { years, months, days } = heldParts(from, to);
  const y = t("tax.whatIf.held.years", { count: years });
  const m = t("tax.whatIf.held.months", { count: months });
  const d = t("tax.whatIf.held.days", { count: days });
  if (years > 0) return months > 0 ? list([y, m]) : y;
  if (months > 0) return days > 0 ? list([m, d]) : m;
  return d;
}

export const termText = (term: Term): string => t(`tax.whatIf.term.${term}`);

/** A rate as a sentence has it: "12.5%", "your slab rate", "your slab rate (30%)", "no tax". */
export function rateText(rate: RateSpec, slabRate: Dec | null): string {
  if (rate.type === "flat") return exactPercent(D(rate.percent));
  if (rate.type === "exempt") return t("tax.whatIf.rate.exempt");
  return slabRate === null ? t("tax.whatIf.rate.slab") : t("tax.whatIf.rate.slabSet", { rate: exactPercent(slabRate) });
}

/** The gains and losses that are netted and taxed together, in words: "Long-term, taxed at 12.5%". */
export function bucketText(b: { term: Term; rate: RateSpec }, slabRate: Dec | null): string {
  return b.rate.type === "exempt" ? t("tax.whatIf.bucket.exempt") : t(`tax.whatIf.bucket.${b.term}`, { rate: rateText(b.rate, slabRate) });
}

/** The section that charges a gain in a financial year: the 1961 Act's up to FY 2025-26, the 2025 Act's after. Null: no special section. */
export function chargeSection(charge: Charge, fy: number): string | null {
  const s = CHARGE_SECTIONS[charge];
  return `${fy}-04-01` >= ACT_2025_FROM ? s.act2025 : s.act1961;
}

export const TAXED_AS_KEY: Readonly<Record<Exclude<Charge, "normal" | "exempt">, StringKey>> = {
  "111A": "tax.whatIf.taxedAs.s111A",
  "112": "tax.whatIf.taxedAs.s112",
  "112A": "tax.whatIf.taxedAs.s112A",
};

/** How a purchase's gain is taxed, in a few words, with the section the sale's day gives it. */
export function taxedAsText(l: Pick<TaxLine, "charge" | "section" | "rate">, slabRate: Dec | null): string {
  const rate = rateText(l.rate, slabRate);
  if (l.charge === "exempt") return l.section === null ? t("tax.whatIf.taxedAs.exempt") : t("tax.whatIf.taxedAs.exemptSection", { section: l.section });
  if (l.charge === "normal") return l.section === null ? t("tax.whatIf.taxedAs.normal", { rate }) : t("tax.whatIf.taxedAs.normalSection", { section: l.section, rate });
  // a charging section the day's Act has no number for: the rate alone
  if (l.section === null) return t("tax.whatIf.taxedAs.rateOnly", { rate });
  return t(TAXED_AS_KEY[l.charge], { section: l.section, rate });
}

/** The price a sale is counted at, and for another currency the exchange rate, each in a sentence. */
export function priceTexts(p: WhatIfPrice, baseCurrency = "INR"): string[] {
  const values = { price: unitPrice(p.perUnit, p.currency), date: p.date ?? "" };
  const out: string[] = [];
  if (p.source === "given" || p.date === null) out.push(t("tax.whatIf.price.given", { ...values }));
  else if (p.source === "valuation") out.push(p.stale ? t("tax.whatIf.price.valuationOld", { ...values }) : t("tax.whatIf.price.valuation", { ...values }));
  else out.push(p.stale ? t("tax.whatIf.price.priceOld", { ...values }) : t("tax.whatIf.price.price", { ...values }));
  if (p.currency !== baseCurrency && p.rateDate !== null) out.push(t("tax.whatIf.price.rate", { currency: p.currency, rate: unitPrice(p.rateToInr, baseCurrency), date: p.rateDate }));
  return out;
}

// The codes whatIf.ts gives only as types, listed so that leaving one out does not compile.
const NOTES: Record<WhatIfNote, true> = {
  charges_not_estimated: true,
  cut_to_holding_units: true,
  capped_at_holding: true,
  price_stale: true,
  exit_load_not_known: true,
  rows_after_day_left_out: true,
  slab_rate_needed: true,
  fmv_2018_missing: true,
  wait_assumes_same_price: true,
};
const FAIL_CODES: Record<WhatIfFailCode, true> = { unknown_instrument: true, not_capital: true, nothing_held: true, nothing_to_sell: true, no_price: true, no_exchange_rate: true };
const NOT_CAPITAL: Record<NotCapitalKind, true> = { interest: true, retirement: true, salary: true, cash: true, none: true };
export const WHAT_IF_NOTES = Object.keys(NOTES) as WhatIfNote[];
export const WHAT_IF_FAIL_CODES = Object.keys(FAIL_CODES) as WhatIfFailCode[];
export const NOT_CAPITAL_KINDS = Object.keys(NOT_CAPITAL) as NotCapitalKind[];

/** A note on a what-if in words. A note with no text in the English catalog does not compile. */
export function whatIfNoteText(note: WhatIfNote, sale: Pick<WhatIfSale, "unitsHeld" | "rowsAfterDay" | "day">): string {
  const key: StringKey = `tax.whatIf.notes.${note}`;
  return t(key, { units: unitsText(sale.unitsHeld), count: sale.rowsAfterDay, day: sale.day });
}

/** What is said under a what-if, in order, each when it holds for the sale. */
export const SALE_NOTES: readonly { id: string; text: (sale: WhatIfSale) => string | null }[] = WHAT_IF_NOTES.map((id) => ({ id, text: (sale: WhatIfSale) => (sale.notes.includes(id) ? whatIfNoteText(id, sale) : null) }));
export const saleNotes = (sale: WhatIfSale): string[] => SALE_NOTES.map((n) => n.text(sale)).filter((x) => x !== null);

/** Why a what-if has no answer, in words. */
export function whatIfFailText(f: Pick<WhatIfFailure, "code" | "instead">, day: IsoDate): string {
  if (f.code === "not_capital") {
    const key: StringKey = `tax.whatIf.notCapital.${f.instead ?? "none"}`;
    return t(key);
  }
  const key: StringKey = `tax.whatIf.fail.${f.code}`;
  return t(key, { day });
}

/** One waiting comparison in sentences: what changes by the later day, what the sale would add then, and the difference. */
export function waitTexts(w: WhatIfWait, sale: Pick<WhatIfSale, "day">): string[] {
  const away = t("tax.whatIf.held.days", { count: w.daysToWait });
  const out: string[] = [];
  if (w.why === "long_term") out.push(t("tax.whatIf.wait.longTerm", { count: w.lots, sellOn: w.sellOn, away, units: unitsText(w.units) }));
  else out.push(t("tax.whatIf.wait.nextYear", { sellOn: w.sellOn, away, year: financialYear(w.fy), amount: money(w.exemptionUsed) }));
  out.push(w.taxAdded.lt(0) ? t("tax.whatIf.wait.takesOff", { tax: money(w.taxAdded.neg()) }) : t("tax.whatIf.wait.adds", { tax: money(w.taxAdded) }));
  const values = { day: sale.day, difference: money(w.saves.abs()) };
  out.push(w.saves.gt(0) ? t("tax.whatIf.wait.less", { ...values }) : w.saves.lt(0) ? t("tax.whatIf.wait.more", { ...values }) : t("tax.whatIf.wait.same", { ...values }));
  if (!w.complete) out.push(t("tax.whatIf.wait.slabNotCounted"));
  return out;
}

const LOSS_MORE: Record<`${WhatIfLossUse["from"]}|${WhatIfLossUse["lossTerm"]}`, StringKey> = {
  "current|short": "tax.whatIf.why.lossMore.currentShort",
  "current|long": "tax.whatIf.why.lossMore.currentLong",
  "carried|short": "tax.whatIf.why.lossMore.carriedShort",
  "carried|long": "tax.whatIf.why.lossMore.carriedLong",
};
const LOSS_LESS: typeof LOSS_MORE = {
  "current|short": "tax.whatIf.why.lossLess.currentShort",
  "current|long": "tax.whatIf.why.lossLess.currentLong",
  "carried|short": "tax.whatIf.why.lossLess.carriedShort",
  "carried|long": "tax.whatIf.why.lossLess.carriedLong",
};

/**
 * Why the sale adds what it adds, a sentence a part: the gain it books, what the yearly limit covers, the losses it uses,
 * the 31 Jan 2018 step-up, and what it does to the losses carried forward. The rates are the table's.
 */
export const WHY_PARTS: readonly { id: string; texts: (sale: WhatIfSale, b: WhatIfBreakdown) => string[] }[] = [
  { id: "gain", texts: ({ gains }) => gainTexts(gains) },
  { id: "yearly_limit", texts: limitTexts },
  { id: "losses_used", texts: (_, b) => b.lossesUsed.map((u) => t((u.amount.gt(0) ? LOSS_MORE : LOSS_LESS)[`${u.from}|${u.lossTerm}`], { amount: money(u.amount.abs()), year: financialYear(u.lossFy) })) },
  { id: "step_up", texts: stepUpTexts },
  { id: "carried", texts: (_, b) => carriedTexts(b) },
];
export const whyTexts = (sale: WhatIfSale, b: WhatIfBreakdown): string[] => WHY_PARTS.flatMap((part) => part.texts(sale, b));

function gainTexts(g: WhatIfSale["gains"]): string[] {
  const out: string[] = [];
  out.push(g.forTax.gt(0) ? t("tax.whatIf.why.gain", { amount: money(g.forTax) }) : g.forTax.lt(0) ? t("tax.whatIf.why.loss", { amount: money(g.forTax.neg()) }) : t("tax.whatIf.why.noGain"));
  if (!g.shortTerm.isZero() && !g.longTerm.isZero()) {
    // both gains or both losses: the two parts of what the first sentence said; one of each: which is which
    const parts = { short: money(g.shortTerm.abs()), long: money(g.longTerm.abs()) };
    if (g.shortTerm.gt(0) === g.longTerm.gt(0)) out.push(t("tax.whatIf.why.split", { ...parts }));
    else out.push(g.shortTerm.gt(0) ? t("tax.whatIf.why.splitShortGain", { ...parts }) : t("tax.whatIf.why.splitLongGain", { ...parts }));
  }
  if (g.exempt.gt(0)) out.push(t("tax.whatIf.why.exempt", { amount: money(g.exempt) }));
  if (g.exempt.lt(0)) out.push(t("tax.whatIf.why.exemptLoss", { amount: money(g.exempt.neg()) }));
  return out;
}

function limitTexts({ exemption: { limit, usedWith } }: WhatIfSale, b: WhatIfBreakdown): string[] {
  if (limit === null) return [];
  const values = { amount: money(b.exemptionCovered.abs()), used: money(usedWith), limit: money(limit) };
  if (b.exemptionCovered.gt(0)) return [t("tax.whatIf.why.exemptionMore", { ...values })];
  if (b.exemptionCovered.lt(0)) return [t("tax.whatIf.why.exemptionLess", { ...values })];
  return b.exemptionUsedUp ? [t("tax.whatIf.why.exemptionUsedUp", { ...values })] : [];
}

function stepUpTexts({ lots, stepUp }: WhatIfSale): string[] {
  const raised = lots.filter((l) => l.costBasis === "fmv_2018");
  return stepUp && raised.length > 0 && stepUp.costRaisedBy.gt(0) ? [t("tax.whatIf.why.stepUp", { count: raised.length, amount: money(stepUp.costRaisedBy) })] : [];
}

function carriedTexts(b: WhatIfBreakdown): string[] {
  const out: string[] = [];
  if (b.carried.shortTerm.gt(0)) out.push(t("tax.whatIf.why.carriedShortMore", { amount: money(b.carried.shortTerm) }));
  if (b.carried.shortTerm.lt(0)) out.push(t("tax.whatIf.why.carriedShortLess", { amount: money(b.carried.shortTerm.neg()) }));
  if (b.carried.longTerm.gt(0)) out.push(t("tax.whatIf.why.carriedLongMore", { amount: money(b.carried.longTerm) }));
  if (b.carried.longTerm.lt(0)) out.push(t("tax.whatIf.why.carriedLongLess", { amount: money(b.carried.longTerm.neg()) }));
  return out;
}

/** How far ahead the waiting comparisons look, for the text that says so. */
export const WAIT_DAYS = WHAT_IF_WAIT_DAYS;
