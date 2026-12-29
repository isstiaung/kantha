// "What if I sell": what selling some units of one holding on a day would do to the year's tax. Pure TS: no DB, no Tauri, no DOM.
//
// The law decides WHICH units a sale takes: the oldest first, per demat account or fund folio. The app's lots are per account
// and instrument, first in first out, exactly what realisedPnl replays. So a person chooses only HOW MANY units, and the sale
// takes a FIFO prefix. Nothing here replays lots, makes lines or settles a year by itself:
//
//   - The ledger is taken as it stood at the end of `day`: rows dated later are left out (and counted). The sale is one more
//     SELL row put after the day's last row, at a price and nothing else: no brokerage, STT, stamp duty or exit load.
//   - The tax the sale adds is capitalGains of that ledger MINUS capitalGains of the ledger without it, for the sale's
//     financial year. This year's losses, losses brought forward and the unused yearly exemption show up by themselves.
//   - "Waiting helps" asks the same of the same units at the SAME PRICE on a later day (nobody knows the later price): the
//     day after a lot's months complete, and 1 April when the sale would then use the next year's untouched exemption.
//
// A holding that is not a capital asset (an FD, an NPS or PPF account) gets a code, never a number.
//
// The cheaper route harvest.ts and the waiting comparisons use (`saleLines`, `yearWith`): a holding's lots depend only on
// the rows of its own instrument (an in-kind move is paired by instrument, a demerger's units arrive as their own row), so
// taxLines over those rows alone gives the same lines as over the whole ledger; and a sale adds lines to one year only, so
// settleYears over that year's lines with the losses the year opened with gives the same year. whatIf.test.ts holds both to
// the full replay.

import type { Instrument, Transaction } from "@/core/db/schema";
import { Decimal, D, ONE, ZERO, type Dec } from "@/core/model/decimal";
import { addDays, daysBetween, type IsoDate } from "@/core/model/dates";
import { PositionBook, instrumentKey, type Position } from "@/core/engine/positions";
import { DEFAULT_STALE_DAYS, staleDaysFor } from "@/core/engine/market";
import { holdingClass, valuePositions, withoutValue } from "@/core/engine/valuation";
import type { AnalyticsContext } from "@/core/analytics/context";
import { addMonths, indianFy } from "@/core/analytics/periods";
import { realisedPnl } from "@/core/analytics/realised";
import { classify, type NotCapitalKind } from "./classify";
import { capitalGains, settleYears, taxLines, type CapitalGainsOptions, type CapitalGainsReport, type TaxEstimate, type TaxLine, type TaxNeed, type TaxYear, type Term, type YearSettlement } from "./gains";
import { ruleFor, type Charge, type RateSpec, type ReasonCode, type TaxClass } from "./rules";

// -- the ledger on a day, and a sale that was not made -------------------------------------------------------------------------

/** The ledger as it stood at the end of `day`: what both tools (this one and harvest.ts) put their sales on. */
export interface TaxLedger {
  /** The analytics context with the rows dated after `day` left out. */
  a: AnalyticsContext;
  day: IsoDate;
  /** Rows of the ledger dated after `day`: left out of every figure. */
  rowsAfterDay: number;
  /** The kept rows of one instrument, in ledger order. */
  rowsOf(instrumentId: string): readonly Transaction[];
  /** Every instrument with a kept row. */
  instrumentIds(): string[];
}

/** An analytics context over other rows (already in ledger order), sharing the prices, rates and indexes of `a`. */
function withRows(a: AnalyticsContext, txns: readonly Transaction[]): AnalyticsContext {
  return {
    input: { ...a.input, transactions: [...txns] },
    ctx: a.ctx,
    txns,
    earliest: a.earliest,
    valuedAt(date) {
      const book = new PositionBook(a.ctx.fx);
      for (const t of txns) {
        if (t.tradeDate > date) break;
        book.apply(t);
      }
      return valuePositions(book.positions(), date, a.ctx);
    },
  };
}

export function ledgerOn(a: AnalyticsContext, day: IsoDate): TaxLedger {
  const kept = a.txns.filter((t) => t.tradeDate <= day);
  let byInstrument: Map<string, Transaction[]> | null = null;
  const index = (): Map<string, Transaction[]> => {
    if (byInstrument) return byInstrument;
    byInstrument = new Map();
    for (const t of kept) {
      if (t.instrumentId === null) continue;
      const list = byInstrument.get(t.instrumentId);
      if (list) list.push(t);
      else byInstrument.set(t.instrumentId, [t]);
    }
    return byInstrument;
  };
  return { a: withRows(a, kept), day, rowsAfterDay: a.txns.length - kept.length, rowsOf: (id) => index().get(id) ?? [], instrumentIds: () => [...index().keys()] };
}

/** A sale that was not made: `units` of a holding on a day for an amount in a currency. Null units: everything held. */
export interface HypotheticalSale {
  id: string;
  accountId: string;
  instrumentId: string;
  day: IsoDate;
  units: Dec | null;
  amount: Dec;
  currency: string;
  /** The exchange rate the amount is converted at when the currency is not the base one: kept on the row, so a later day converts alike. */
  rateToInr: Dec | null;
}

function saleRow(s: HypotheticalSale, baseCurrency: string): Transaction {
  return {
    id: s.id,
    accountId: s.accountId,
    instrumentId: s.instrumentId,
    type: "SELL",
    tradeDate: s.day,
    tradeAt: null,
    quantity: s.units,
    price: s.units !== null && s.units.gt(0) ? s.amount.div(s.units) : null,
    amount: s.amount,
    fees: ZERO,
    taxes: ZERO,
    currency: s.currency,
    fxRateToInr: s.currency === baseCurrency ? null : s.rateToInr,
    narration: null,
    notes: null,
    groupId: null,
    flowClass: null,
    importBatchId: null,
    sourceRowHash: null,
    raw: null,
    createdAt: `${s.day}T00:00:00.000Z`,
  };
}

/** The ledger with the sales put after its last row: the whole ledger, or only the rows of the sales' instruments. */
function ledgerWith(ledger: TaxLedger, sales: readonly HypotheticalSale[], scope: "whole" | "instruments"): AnalyticsContext {
  const base = ledger.a.ctx.baseCurrency;
  const rows = [...sales].sort((x, y) => (x.day < y.day ? -1 : x.day > y.day ? 1 : 0)).map((s) => saleRow(s, base));
  if (scope === "whole") return withRows(ledger.a, [...ledger.a.txns, ...rows]);
  const ids = [...new Set(sales.map((s) => s.instrumentId))];
  // one instrument: its rows as they are; several: each one's rows are apart from the others', so their order among each other does not matter
  return withRows(ledger.a, [...ids.flatMap((id) => ledger.rowsOf(id)), ...rows]);
}

export interface OpenHolding {
  accountId: string;
  /** Units in the account's open lots at the end of the day, as realisedPnl's replay leaves them. */
  units: Dec;
  /** The most decimal places an open lot's units carry: a share's units are whole, a fund's go to three or four places. */
  decimals: number;
}

/** What each account holds of an instrument at the end of the ledger's day: by selling everything for nothing in a replay of its rows. */
export function openHoldings(ledger: TaxLedger, instrumentId: string): OpenHolding[] {
  const accounts = [...new Set(ledger.rowsOf(instrumentId).map((t) => t.accountId))];
  if (accounts.length === 0) return [];
  const probes = accounts.map((accountId): HypotheticalSale => ({ id: `hypothetical:probe:${accountId}:${instrumentId}`, accountId, instrumentId, day: ledger.day, units: null, amount: ZERO, currency: ledger.a.ctx.baseCurrency, rateToInr: null }));
  const { sales, deposits } = realisedPnl(ledgerWith(ledger, probes, "instruments"));
  const sold = new Map([...sales, ...deposits].map((s) => [s.txnId, s]));
  const out: OpenHolding[] = [];
  for (const p of probes) {
    const sale = sold.get(p.id);
    if (!sale || !sale.quantity.gt(0)) continue;
    out.push({ accountId: p.accountId, units: sale.quantity, decimals: sale.lots.reduce((dp, l) => Math.max(dp, l.quantity.decimalPlaces()), 0) });
  }
  return out;
}

/**
 * The lines of sales that were not made, each sale's lots in the order it takes them (first in first out), and what they
 * need. All of one instrument or of several: only those instruments' rows are replayed.
 */
export function saleLines(ledger: TaxLedger, sales: readonly HypotheticalSale[], options: CapitalGainsOptions = {}): { lines: Map<string, TaxLine[]>; needs: TaxNeed[] } {
  const ids = new Set(sales.map((s) => s.id));
  const report = taxLines(ledgerWith(ledger, sales, "instruments"), options);
  const lines = new Map<string, TaxLine[]>(sales.map((s) => [s.id, []]));
  for (const l of report.lines) lines.get(l.saleTxnId)?.push(l);
  return { lines, needs: report.needs.filter((n) => ids.has(n.saleTxnId)) };
}

/** The year's gains as the ledger has them, the figure every difference is taken from. */
export interface TaxBase {
  ledger: TaxLedger;
  options: CapitalGainsOptions;
  report: CapitalGainsReport;
}

/** capitalGains of the ledger on its day, with every year from the day's through `throughFy` listed whether or not it has sales. */
export function taxBase(ledger: TaxLedger, options: CapitalGainsOptions, throughFy: number): TaxBase {
  const fy = indianFy(ledger.day);
  const span = { fromFy: Math.min(options.fromFy ?? fy, fy), throughFy: Math.max(options.throughFy ?? throughFy, throughFy, fy) };
  return { ledger, options: { ...options, ...span }, report: capitalGains(ledger.a, { ...options, ...span }) };
}

export function baseYear(base: TaxBase, fy: number): TaxYear {
  const year = base.report.years.find((y) => y.fy === fy);
  if (!year) throw new Error(`no year ${fy} in the base`);
  return year;
}

/**
 * Financial year `fy` settled again with more lines in it (sales not made, dated in that year): the year's own lines, the
 * losses it opened with, settleYears. The same year capitalGains gives for the ledger with those sales in it.
 */
export function yearWith(base: TaxBase, fy: number, extra: readonly TaxLine[]): YearSettlement {
  const year = baseYear(base, fy);
  const [settled] = settleYears([...year.lines, ...extra.filter((l) => l.fy === fy)], { ...base.options, openingLosses: { [fy]: year.losses.carriedIn }, fromFy: fy, throughFy: fy });
  const reasons = new Set<ReasonCode>([...year.reasons.filter((r) => r === "fx_conversion_rule"), ...settled!.reasons]);
  if (extra.some((l) => l.foreignCurrency)) reasons.add("fx_conversion_rule");
  return { ...settled!, reasons: [...reasons], losses: { ...settled!.losses, asFiled: year.losses.asFiled } };
}

// -- the price ----------------------------------------------------------------------------------------------------------------

/** The price a sale that was not made is counted at. */
export interface WhatIfPrice {
  perUnit: Dec;
  currency: string;
  /** The day the price is of; null when it was given. */
  date: IsoDate | null;
  /** Given by the caller; the holding's latest price; or its latest valuation spread over its units. */
  source: "given" | "price" | "valuation";
  /** The price (or the exchange rate) is older than the app takes for a current value. */
  stale: boolean;
  /** One unit of `currency` in the base currency, and the day that rate is of (null in the base currency itself). */
  rateToInr: Dec;
  rateDate: IsoDate | null;
}

export type PriceOutcome = { ok: true; price: WhatIfPrice } | { ok: false; code: "no_price" | "no_exchange_rate" };

/**
 * What a unit of a holding sells for on the ledger's day: the given price, else what the valuation marks the holding at that
 * day (the newer of its latest price and its latest valuation, as engine/valuation.ts picks), in the mark's currency, with
 * the day's exchange rate. A holding counted at cost for want of any price has none.
 */
export function priceOn(ledger: TaxLedger, accountId: string, instrument: Instrument, units: Dec, given?: { perUnit: Decimal.Value; currency?: string | undefined }): PriceOutcome {
  const { ctx } = ledger.a;
  const { day } = ledger;
  let mark: Omit<WhatIfPrice, "rateToInr" | "rateDate"> | null = null;
  if (units.gt(0)) {
    // no memo: these units are not the book's own position object
    const { memo: _memo, ...plain } = ctx;
    const position: Position = { key: instrumentKey(accountId, instrument.id), accountId, instrumentId: instrument.id, currency: instrument.currency, quantity: units, lots: [], costNative: ZERO, costInr: null, realizedNative: ZERO };
    const valued = valuePositions([position], day, plain);
    const v = valued.find((x) => !x.accountLevel && x.position === position);
    if (v && v.valueNative !== null && v.valuedBy && !withoutValue(v.valuedBy)) {
      mark = { perUnit: v.priceNative ?? v.valueNative.div(units), currency: v.currency, date: v.priceDate, source: v.valuedBy.kind === "valuation" ? "valuation" : "price", stale: v.stale };
    } else if (!v) {
      // an account valued as a whole has no value per holding: the instrument's own latest price
      const p = ctx.prices.latest(instrument.id, day, staleDaysFor(instrument.kind, ctx.staleDays ?? DEFAULT_STALE_DAYS));
      if (p) mark = { perUnit: p.price, currency: p.currency, date: p.date, source: "price", stale: p.stale };
    }
  }
  if (given !== undefined) mark = { perUnit: D(given.perUnit), currency: given.currency ?? mark?.currency ?? instrument.currency, date: null, source: "given", stale: false };
  if (mark === null) return { ok: false, code: "no_price" };
  const fx = mark.currency === ctx.baseCurrency ? null : ctx.fx.latest(mark.currency, ctx.baseCurrency, day);
  if (mark.currency !== ctx.baseCurrency && fx === null) return { ok: false, code: "no_exchange_rate" };
  const fxStale = fx !== null && ctx.fx.stale(mark.currency, ctx.baseCurrency, day, ctx.staleDays ?? DEFAULT_STALE_DAYS);
  return { ok: true, price: { ...mark, stale: mark.stale || (mark.source === "given" && fxStale), rateToInr: fx?.rate ?? ONE, rateDate: fx?.date ?? null } };
}

// -- the result ---------------------------------------------------------------------------------------------------------------

export interface WhatIfInput {
  accountId: string;
  instrumentId: string;
  /** How many units to sell; or `amountInr`, the proceeds wanted, turned into units at the price (cut to the holding's own decimal places). */
  units?: Decimal.Value;
  amountInr?: Decimal.Value;
  day: IsoDate;
  /** Price per unit; absent: the holding's latest known price on or before `day`. */
  price?: Decimal.Value;
  /** The currency of `price`; absent: the currency the holding is priced in. */
  priceCurrency?: string;
}

export interface WhatIfOptions extends CapitalGainsOptions {
  /** How far ahead "waiting helps" looks, in days (default 90). */
  waitDays?: number;
}

export const WHAT_IF_WAIT_DAYS = 90;

/** A lot the sale would take: its tax line as taxLines gives it, and how long it has been held. */
export interface WhatIfLot extends TaxLine {
  /** Days from the purchase to the sale; null for units the ledger has no purchase for. */
  heldDays: number | null;
  /** A short-term lot: the first day a sale of it is long-term, when that is within the waiting window; else null. */
  longTermFrom: IsoDate | null;
}

export interface WhatIfBucket {
  /** `term|charge|rate`, as TaxLine.bucket. */
  key: string;
  term: Term;
  charge: Charge;
  rate: RateSpec;
  section: string | null;
  lots: number;
  units: Dec;
  proceeds: Dec;
  /** The cost the law takes (stepped up or indexed where it is). */
  cost: Dec;
  /** The lots' gain for tax, netted. */
  gain: Dec;
}

export interface WhatIfGains {
  /** proceeds − cost, as realisedPnl would report the sale. */
  plain: Dec;
  /** The gain as the law computes it; the parts below add up to it. */
  forTax: Dec;
  shortTerm: Dec;
  longTerm: Dec;
  /** A gain the law exempts: in no set-off and no tax. */
  exempt: Dec;
  buckets: WhatIfBucket[];
}

/** The 31 Jan 2018 step-up on the sale's long-term lots bought up to that day. */
export interface WhatIfStepUp {
  lots: number;
  units: Dec;
  /** How much the cost for tax is above the actual cost. */
  costRaisedBy: Dec;
  /** Lots whose 31 Jan 2018 value is not known: computed at the actual cost (`needs` lists them). */
  missing: number;
}

export interface WhatIfTax {
  /** The year's estimate without the sale and with it. */
  without: TaxEstimate;
  with: TaxEstimate;
  /** with.total − without.total: tax, surcharge and cess the sale adds. Negative: a loss that saves tax this year. */
  added: Dec;
  /** Gains at slab rates the sale adds after set-off (negative: takes away). Taxed in `added` only when a slab rate was given. */
  slabTaxableAdded: Dec;
  /** False: the sale changes the gains at slab rates and no slab rate was given; `added` leaves their tax out. */
  complete: boolean;
}

export interface LossTotals {
  shortTerm: Dec;
  longTerm: Dec;
}

/** The same units at the same price sold on a later day. */
export interface WhatIfWait {
  why: "long_term" | "next_year_exemption";
  /** long_term: the last day a sale of the lots is still short-term (the day their months complete); else null. */
  turnsOn: IsoDate | null;
  sellOn: IsoDate;
  daysToWait: number;
  fy: number;
  /** Lots (and their units) that are short-term on `day` and long-term on `sellOn`. */
  lots: number;
  units: Dec;
  taxAdded: Dec;
  slabTaxableAdded: Dec;
  /** False: gains at slab rates change, on `day` or on `sellOn`, and no slab rate was given: `saves` leaves their tax out. */
  complete: boolean;
  /** The yearly exemption the sale would use in that day's financial year. */
  exemptionUsed: Dec;
  /** Tax added by selling on `day` less tax added by selling on `sellOn`: what waiting saves at the same price. */
  saves: Dec;
  /** Always: the later sale is counted at the price and exchange rate of `day`. */
  assumes: "same_price";
}

export type WhatIfNote =
  | "capped_at_holding" // more was asked for than is held: everything held is sold
  | "cut_to_holding_units" // the amount gave a fraction of a unit finer than the holding's own units: cut down
  | "price_stale" // the price or the exchange rate is older than the app takes for a current value
  | "charges_not_estimated" // proceeds are units × price: no brokerage, STT, stamp duty or other charge is taken off
  | "exit_load_not_known" // a fund may charge an exit load: the app does not know it
  | "rows_after_day_left_out" // the ledger has rows dated after the day: the answer is as things stood that day
  | "slab_rate_needed" // gains at slab rates changed and no slab rate was given
  | "fmv_2018_missing" // a lot bought up to 31 Jan 2018 has no value for that day: its gain is at the actual cost
  | "wait_assumes_same_price"; // every waiting comparison is at the same price

export type WhatIfFailCode =
  | "unknown_instrument"
  | "not_capital" // an FD, a retirement account, an option grant: its gain is not a capital gain (`instead` says what it is)
  | "nothing_held" // the account holds none of it on the day
  | "nothing_to_sell" // no units, or an amount under one unit
  | "no_price" // no price given and none known on or before the day
  | "no_exchange_rate"; // the price is in a currency with no rate to the base currency

export interface WhatIfFailure {
  ok: false;
  code: WhatIfFailCode;
  /** not_capital: what the holding pays instead of a gain. */
  instead: NotCapitalKind | null;
  unitsHeld: Dec | null;
}

export interface WhatIfSale {
  ok: true;
  accountId: string;
  instrumentId: string;
  /** `taxKey` of the instrument. */
  instrumentKey: string;
  taxClass: TaxClass;
  listed: boolean;
  day: IsoDate;
  fy: number;
  unitsHeld: Dec;
  units: Dec;
  price: WhatIfPrice;
  /** units × price in INR. Nothing is taken off: see `charges_not_estimated`. */
  proceeds: Dec;
  /** The lots the sale takes, oldest first. */
  lots: WhatIfLot[];
  gains: WhatIfGains;
  stepUp: WhatIfStepUp | null;
  tax: WhatIfTax;
  /** The yearly exemption on long-term equity gains, before and after the sale. */
  exemption: { limit: Dec | null; usedWithout: Dec; usedWith: Dec };
  /** Losses carried to the next year, before and after the sale. */
  lossesCarried: { without: LossTotals; with: LossTotals };
  /** The whole year either way, for the page to show set-off steps and buckets. */
  settlement: { without: YearSettlement; with: YearSettlement };
  /** proceeds − tax.added: what the sale leaves. Overstated when `tax.complete` is false. */
  leaves: Dec;
  waiting: WhatIfWait[];
  /** What the sale's lines needed and did not have (a 31 Jan 2018 value). */
  needs: TaxNeed[];
  notes: WhatIfNote[];
  /** False when a line of the sale or the year's settlement is not sure; `reasons` says why. */
  sure: boolean;
  reasons: ReasonCode[];
  rowsAfterDay: number;
}

export type WhatIfResult = WhatIfSale | WhatIfFailure;

// -- shared with harvest.ts -----------------------------------------------------------------------------------------------------

const cutTo = (x: Dec, decimals: number): Dec => x.toDecimalPlaces(decimals, Decimal.ROUND_DOWN);

export function lossTotals(year: YearSettlement): LossTotals {
  return year.losses.carriedOut.reduce<LossTotals>((acc, l) => ({ shortTerm: acc.shortTerm.plus(l.shortTerm), longTerm: acc.longTerm.plus(l.longTerm) }), { shortTerm: ZERO, longTerm: ZERO });
}

/** The first day after `day`, up to `horizon`, on which a sale of the lot is long-term by the rule in force that day; null when none. */
function longTermFrom(l: TaxLine, day: IsoDate, horizon: IsoDate): IsoDate | null {
  if (l.term !== "short" || l.acquired === null) return null;
  const acquired = l.acquired;
  const longOn = (d: IsoDate): boolean => {
    const r = ruleFor({ taxClass: l.taxClass, listed: l.listed, sold: d, acquired, event: "sale" });
    return !!r && r.long !== null && r.longTermMonths !== null && addMonths(acquired, r.longTermMonths) < d;
  };
  // the usual case: the rule of the day still holds the day after the months complete
  const now = ruleFor({ taxClass: l.taxClass, listed: l.listed, sold: day, acquired, event: "sale" });
  if (now && now.long !== null && now.longTermMonths !== null) {
    const first = addDays(addMonths(acquired, now.longTermMonths), 1);
    if (first > day && ruleFor({ taxClass: l.taxClass, listed: l.listed, sold: first, acquired, event: "sale" }) === now) return first <= horizon ? first : null;
  }
  // a rule that changes inside the window: day by day
  for (let d = addDays(day, 1); d <= horizon; d = addDays(d, 1)) if (longOn(d)) return d;
  return null;
}

export function lotsOf(lines: readonly TaxLine[], day: IsoDate, horizon: IsoDate): WhatIfLot[] {
  return lines.map((l) => ({ ...l, heldDays: l.acquired === null ? null : daysBetween(l.acquired, day), longTermFrom: longTermFrom(l, day, horizon) }));
}

/** Why the lines and the year they are settled in are not sure. */
export function reasonsOf(lines: readonly TaxLine[], year: YearSettlement): ReasonCode[] {
  return [...new Set<ReasonCode>([...lines.flatMap((l) => l.reasons), ...year.reasons])];
}

/** The estimate's change between two settlements of one year, and whether it is whole without a slab rate. */
export function taxChange(without: YearSettlement, withIt: YearSettlement): WhatIfTax {
  const slabTaxableAdded = withIt.estimate.slabTaxable.minus(without.estimate.slabTaxable);
  return { without: without.estimate, with: withIt.estimate, added: withIt.estimate.total.minus(without.estimate.total), slabTaxableAdded, complete: withIt.estimate.slabRate !== null || slabTaxableAdded.isZero() };
}

function gainsOf(lines: readonly TaxLine[]): WhatIfGains {
  const buckets = new Map<string, WhatIfBucket>();
  const g: WhatIfGains = { plain: ZERO, forTax: ZERO, shortTerm: ZERO, longTerm: ZERO, exempt: ZERO, buckets: [] };
  for (const l of lines) {
    g.plain = g.plain.plus(l.gain);
    g.forTax = g.forTax.plus(l.gainForTax);
    if (l.charge === "exempt") g.exempt = g.exempt.plus(l.gainForTax);
    else if (l.term === "short") g.shortTerm = g.shortTerm.plus(l.gainForTax);
    else g.longTerm = g.longTerm.plus(l.gainForTax);
    const b = buckets.get(l.bucket) ?? { key: l.bucket, term: l.term, charge: l.charge, rate: l.rate, section: l.section, lots: 0, units: ZERO, proceeds: ZERO, cost: ZERO, gain: ZERO };
    b.lots++;
    b.units = b.units.plus(l.units);
    b.proceeds = b.proceeds.plus(l.proceeds);
    b.cost = b.cost.plus(l.costForTax ?? l.cost);
    b.gain = b.gain.plus(l.gainForTax);
    buckets.set(l.bucket, b);
  }
  g.buckets = [...buckets.values()].sort((x, y) => x.key.localeCompare(y.key));
  return g;
}

// -- what if I sell -----------------------------------------------------------------------------------------------------------

/**
 * What selling `units` (or units worth `amountInr`) of one holding on `day` would do: the lots it takes, the gain by term
 * and bucket, the tax it adds to the year, what it leaves, and whether waiting helps. See the top of the file.
 */
export function whatIfSell(analytics: AnalyticsContext, input: WhatIfInput, options: WhatIfOptions = {}): WhatIfResult {
  const fail = (code: WhatIfFailCode, extra: Partial<WhatIfFailure> = {}): WhatIfFailure => ({ ok: false, code, instead: null, unitsHeld: null, ...extra });
  const { accountId, instrumentId, day } = input;
  const { waitDays: waitOption, ...gainsOptions } = options;
  const waitDays = Math.max(0, Math.floor(waitOption ?? WHAT_IF_WAIT_DAYS));
  const ctx = analytics.ctx;
  const instrument = ctx.instruments.get(instrumentId);
  if (!instrument) return fail("unknown_instrument");
  const cls = classify(instrument, ctx.accounts.get(accountId)?.type ?? null, gainsOptions.fundKinds);
  if (!cls.capital) return fail("not_capital", { instead: cls.instead });

  const ledger = ledgerOn(analytics, day);
  const held = openHoldings(ledger, instrumentId).find((h) => h.accountId === accountId);
  if (!held) return fail("nothing_held");
  const priced = priceOn(ledger, accountId, instrument, held.units, input.price === undefined ? undefined : { perUnit: input.price, currency: input.priceCurrency });
  if (!priced.ok) return fail(priced.code, { unitsHeld: held.units });
  const price = priced.price;
  const unitInr = price.perUnit.times(price.rateToInr);

  const notes = new Set<WhatIfNote>(["charges_not_estimated"]);
  let units: Dec;
  if (input.units !== undefined) units = D(input.units);
  else if (input.amountInr !== undefined && unitInr.gt(0)) {
    const exact = D(input.amountInr).div(unitInr);
    units = cutTo(exact, held.decimals);
    if (!units.eq(exact)) notes.add("cut_to_holding_units");
  } else units = ZERO;
  if (units.gt(held.units)) {
    units = held.units;
    notes.add("capped_at_holding");
  }
  if (!units.gt(0)) return fail("nothing_to_sell", { unitsHeld: held.units });

  const fy = indianFy(day);
  const horizon = addDays(day, waitDays);
  const nextApril = `${fy + 1}-04-01`;
  const saleOn = (on: IsoDate, tag: string): HypotheticalSale => ({ id: `hypothetical:${tag}:${accountId}:${instrumentId}:${on}`, accountId, instrumentId, day: on, units, amount: units.times(price.perUnit), currency: price.currency, rateToInr: price.rateToInr });
  const sale = saleOn(day, "sale");

  // the answer: the year with the sale in the ledger, less the year without it
  const base = taxBase(ledger, gainsOptions, Math.max(fy + 1, indianFy(horizon)));
  const withSale = capitalGains(ledgerWith(ledger, [sale], "whole"), base.options);
  const lines = withSale.lines.filter((l) => l.saleTxnId === sale.id);
  const needs = withSale.needs.filter((n) => n.saleTxnId === sale.id);
  if (lines.length === 0) return fail(needs.some((n) => n.kind === "exchange_rate") ? "no_exchange_rate" : "nothing_held", { unitsHeld: held.units });
  const without = baseYear(base, fy);
  const withIt = withSale.years.find((y) => y.fy === fy)!;
  const tax = taxChange(without, withIt);
  const proceeds = lines.reduce((acc, l) => acc.plus(l.proceeds), ZERO);

  const lots = lotsOf(lines, day, horizon);
  const grandfathered = lines.filter((l) => l.grandfathered);
  const missing = needs.filter((n) => n.kind === "fmv_2018" || n.kind === "fmv_2018_restructured").length;
  const stepUp: WhatIfStepUp | null =
    grandfathered.length === 0
      ? null
      : { lots: grandfathered.length, units: grandfathered.reduce((acc, l) => acc.plus(l.units), ZERO), costRaisedBy: grandfathered.reduce((acc, l) => (l.costBasis === "fmv_2018" && l.costForTax !== null ? acc.plus(l.costForTax.minus(l.cost)) : acc), ZERO), missing };

  // waiting: the same sale on the day after a short-term lot's months complete, and on 1 April
  const waiting: WhatIfWait[] = [];
  const later = (on: IsoDate, why: WhatIfWait["why"]): WhatIfWait | null => {
    const alt = saleOn(on, why);
    const altLines = saleLines(ledger, [alt], gainsOptions).lines.get(alt.id) ?? [];
    if (altLines.length !== lines.length) return null;
    const altFy = indianFy(on);
    const before = baseYear(base, altFy);
    const after = yearWith(base, altFy, altLines);
    const change = taxChange(before, after);
    const turned = altLines.filter((l, i) => l.term === "long" && lines[i]!.term === "short");
    return {
      why,
      turnsOn: why === "long_term" ? addDays(on, -1) : null,
      sellOn: on,
      daysToWait: daysBetween(day, on),
      fy: altFy,
      lots: turned.length,
      units: turned.reduce((acc, l) => acc.plus(l.units), ZERO),
      taxAdded: change.added,
      slabTaxableAdded: change.slabTaxableAdded,
      complete: change.complete && tax.complete,
      exemptionUsed: after.exemption.used.minus(before.exemption.used),
      saves: tax.added.minus(change.added),
      assumes: "same_price",
    };
  };
  for (const on of [...new Set(lots.map((l) => l.longTermFrom).filter((d): d is IsoDate => d !== null))].sort()) {
    const w = later(on, "long_term");
    if (w && w.lots > 0) waiting.push(w);
  }
  if (nextApril > day && nextApril <= horizon) {
    const w = later(nextApril, "next_year_exemption");
    if (w && w.exemptionUsed.gt(0)) waiting.push(w);
  }
  waiting.sort((x, y) => (x.sellOn < y.sellOn ? -1 : x.sellOn > y.sellOn ? 1 : x.why.localeCompare(y.why)));

  if (price.stale) notes.add("price_stale");
  if (instrument.kind === "mf") notes.add("exit_load_not_known");
  if (ledger.rowsAfterDay > 0) notes.add("rows_after_day_left_out");
  if (!tax.complete) notes.add("slab_rate_needed");
  if (missing > 0) notes.add("fmv_2018_missing");
  if (waiting.length > 0) notes.add("wait_assumes_same_price");
  const reasons = reasonsOf(lines, withIt);

  return {
    ok: true,
    accountId,
    instrumentId,
    instrumentKey: cls.key,
    taxClass: cls.taxClass,
    listed: cls.listed,
    day,
    fy,
    unitsHeld: held.units,
    units,
    price,
    proceeds,
    lots,
    gains: gainsOf(lines),
    stepUp,
    tax,
    exemption: { limit: withIt.exemption.limit, usedWithout: without.exemption.used, usedWith: withIt.exemption.used },
    lossesCarried: { without: lossTotals(without), with: lossTotals(withIt) },
    settlement: { without, with: withIt },
    leaves: proceeds.minus(tax.added),
    waiting,
    needs,
    notes: [...notes],
    sure: reasons.length === 0 && lines.every((l) => l.sure),
    reasons,
    rowsAfterDay: ledger.rowsAfterDay,
  };
}

/** Whether a holding counts in the owner's portfolio: any holding does wherever it sits, except what is only projected. */
export function inPortfolio(a: AnalyticsContext, instrument: Instrument): boolean {
  return holdingClass(instrument, a.ctx) !== "projected";
}
