// Realised P&L per disposal, FIFO, grouped by Indian financial year and holding-period bucket.
// Pure TS: no DB, no Tauri, no DOM.
//
// TRACKING-GRADE, NOT TAX-GRADE. This answers "what did I actually book this year" from the ledger as it
// stands. It does not apply grandfathering, indexation, slab rules, set-off, exemptions, or the per-asset
// legal definitions of long-term; a phase-2 tax module would start from the same lots and add those.
//
// Lot consumption is replayed here with the same rules as engine/positions.ts (which does not expose
// per-sale consumption): same canonical ordering, same cost basis per type, same FIFO, same pro-rata
// shrink on reverse corporate actions, same "transfer out is not a disposal". realised.test.ts asserts
// the per-position totals agree with PositionBook.realizedNative, so a divergence would be caught.
//
// FDs and RDs are not sales. What one pays back over what was put in, at maturity or taken out early, is interest: income, not
// a gain. Their closings are replayed with the rest and listed apart, in `deposits`, for the tax module to count as interest,
// and are not in the totals. Bonds and T-bills stay sales.
//
// NPS units that leave (a charge paid by cancelling units, a switch between schemes, a withdrawal) are not sales of an
// investment either. What they had gained is a figure of its own per year, `npsInr`, beside the totals as fees paid in units are: a
// switch starts the new scheme's cost at the money switched, so the growth before it would otherwise show nowhere. Which
// holdings these are is the tax module's own class for a retirement account (tax/classify.ts).
//
// So the position book's realised figure is sales + deposits + NPS - fees paid in units.
//
// Holding-period buckets (a decision): equity-class assets long-term after 12 months, everything else
// (debt, gold, cash-like) after 36 months, measured in calendar months from lot date to sale.

import type { Transaction } from "@/core/db/schema";
import { ONE, ZERO, type Dec, Decimal } from "@/core/model/decimal";
import { daysBetween, type IsoDate } from "@/core/model/dates";
import type { AssetClass } from "@/core/model/enums";
import { defaultAssetClassForAccount, type ValuationContext } from "@/core/engine/valuation";
import { InKindMoves, acquiredOn, carryLots, costMovedOut, exchangeTradeDay, insertByDate, returnsCapital } from "@/core/engine/positions";
import { classify } from "@/core/tax/classify";
import type { AnalyticsContext } from "./context";
import { addMonths, fyLabel, indianFy } from "./periods";
import { noteInstrument } from "./flows";
import { t } from "@/strings";

/** The note a sale of more than was held carries, as the page says it. */
const soldMoreThanHeld = (ctx: ValuationContext, sale: Pick<RealisedSale, "date" | "instrumentId">): string =>
  t("returns.realised.soldMoreThanHeld", { date: sale.date, instrument: noteInstrument(ctx, sale.instrumentId) });

/**
 * Something that changed an open lot after it was bought, in the order it happened: its units multiplied by `factor` (a split,
 * a consolidation) or its cost multiplied by `factor` (a demerger's apportionment, a return of capital). The tax module needs
 * them to carry a per-unit value of an earlier day (31 Jan 2018) to the units as they are sold.
 */
export interface LotChange {
  date: IsoDate;
  kind: "units" | "cost";
  factor: Dec;
}

export interface ConsumedLot {
  acquiredTxnId: string;
  acquiredDate: IsoDate;
  quantity: Dec;
  costNative: Dec;
  /** Null when no FX could be found for a non-INR acquisition. */
  costInr: Dec | null;
  holdingDays: number;
  longTerm: boolean;
  /** What changed the lot's units or cost between its purchase and this sale, oldest first; empty when nothing did. */
  changes: readonly LotChange[];
}

export interface RealisedSale {
  txnId: string;
  date: IsoDate;
  /** Indian FY start year of the sale date. */
  fy: number;
  accountId: string;
  instrumentId: string;
  assetClass: AssetClass;
  currency: string;
  quantity: Dec;
  /** A sale, a maturity or redemption, or the cost of a purchase that covered units sold before they were held. */
  event: "sale" | "maturity" | "cover";
  /** The amount before fees and taxes (the full consideration); its INR is null when there is no rate. */
  grossNative: Dec;
  grossInr: Dec | null;
  /** amount - fees - taxes. */
  proceedsNative: Dec;
  costNative: Dec;
  gainNative: Dec;
  proceedsInr: Dec | null;
  costInr: Dec | null;
  gainInr: Dec | null;
  /** Gain split by holding period of the consumed lots (pro-rata proceeds); null when any INR leg is missing. */
  shortTermInr: Dec | null;
  longTermInr: Dec | null;
  lots: ConsumedLot[];
  /** More was sold than the lots held; the uncovered part has zero cost. */
  oversold: boolean;
}

/**
 * Units of a holding paid as a fee (a pension fund's charge taken by cancelling units, in the owner's own record). They leave first in,
 * first out with no money in return: their cost is a realised loss, as the position book books it. Kept apart from the sales, as a
 * separate yearly total (apart from sales): sales less these are the engine's realised figure.
 */
export interface UnitFee {
  txnId: string;
  date: IsoDate;
  /** Indian FY start year of the fee's date. */
  fy: number;
  accountId: string;
  instrumentId: string;
  currency: string;
  quantity: Dec;
  /** The cost of the units paid, a positive figure (the loss). */
  costNative: Dec;
  /** Null when a lot's INR cost is unknown (no FX at acquisition). */
  costInr: Dec | null;
}

export interface FyBucket {
  shortTermInr: Dec;
  longTermInr: Dec;
  totalInr: Dec;
}

export interface FyRealised extends FyBucket {
  fy: number;
  label: string;
  byAssetClass: Partial<Record<AssetClass, FyBucket>>;
  sales: RealisedSale[];
  /** Sales whose INR figures are missing (no FX); their native gain is in `sales` but not in the totals. */
  unconverted: number;
  /** Units paid as fees in the year: a loss of their cost, apart from the sales' totals above. */
  unitFees: UnitFee[];
  /** The cost of the units paid as fees in the year, a positive figure; fees with no INR cost are counted in `unitFeesUnconverted`. */
  unitFeesInr: Dec;
  unitFeesUnconverted: number;
  /** NPS units that left in the year, apart from the sales' totals above. */
  nps: RealisedSale[];
  /** What they had gained; those with no INR figure are counted in `npsUnconverted`. */
  npsInr: Dec;
  npsUnconverted: number;
}

export interface RealisedReport {
  /** What was sold or redeemed, FDs, RDs and NPS apart. */
  sales: RealisedSale[];
  /** FDs and RDs closed or drawn on: each one's "gain" is the interest it paid. In no total here. */
  deposits: RealisedSale[];
  /** NPS units that left: for a charge, for another scheme, or withdrawn. */
  nps: RealisedSale[];
  /** What they had gained, every year's. */
  npsInr: Dec;
  /** Ascending by FY. */
  byFy: FyRealised[];
  /** The sales' gain; NPS and the units paid as fees are apart, in `npsInr` and `unitFeesInr`. */
  totalInr: Dec;
  unitFees: UnitFee[];
  /** The cost of every year's units paid as fees, a positive figure: `totalInr + npsInr - unitFeesInr`, with the interest in `deposits`, is the engine's realised figure. */
  unitFeesInr: Dec;
  warnings: string[];
}

/** Every sale, maturity and redemption the ledger has, whichever figure it counts in: what the tax module sorts by its own rules. */
export const allDisposals = (r: Pick<RealisedReport, "sales" | "deposits" | "nps">): RealisedSale[] => [...r.sales, ...r.deposits, ...r.nps];

export interface RealisedOptions {
  /** Only portfolio accounts (default true). */
  portfolioOnly?: boolean;
  accountId?: string;
  instrumentId?: string;
  /** Sale-date window, inclusive. */
  from?: IsoDate;
  to?: IsoDate;
}

/** Sales from this day follow the Finance (No. 2) Act 2024: 12 months for what is listed, 24 for the rest. */
const TERMS_CHANGED: IsoDate = "2024-07-23";

/** Months after which a disposal is long-term, by asset class; 36 for one not here. */
export const LONG_TERM_MONTHS: ReadonlyMap<AssetClass, number> = new Map<AssetClass, number>([["equity", 12]]);
/** The months for a disposal; for a fund that does not hold shares, by the day it was sold too. */
export function longTermMonths(assetClass: AssetClass, fund?: { kind: string; sold: IsoDate }): number {
  if (fund && assetClass !== "equity" && (fund.kind === "etf" || fund.kind === "mf") && fund.sold >= TERMS_CHANGED) return fund.kind === "etf" ? 12 : 24;
  return LONG_TERM_MONTHS.get(assetClass) ?? 36;
}

// -- FIFO replay (mirrors engine/positions.ts) -----------------------------------

interface Lot {
  txnId: string;
  date: IsoDate;
  quantity: Dec;
  costNative: Dec;
  costInr: Dec | null;
  /** Bought on an Indian exchange that day (as engine/positions.ts). */
  exchangeDay?: IsoDate;
  /** Never changed in place: a part taken off a lot shares the list. */
  changes?: readonly LotChange[];
}

interface Pos {
  quantity: Dec;
  lots: Lot[];
}

function fxAt(ctx: ValuationContext, t: Transaction): Dec | null {
  if (t.currency === ctx.baseCurrency) return ONE;
  if (t.fxRateToInr !== null && !t.fxRateToInr.isZero()) return t.fxRateToInr;
  return ctx.fx.rate(t.currency, ctx.baseCurrency, t.tradeDate);
}

function unitQuantity(t: Transaction): Dec {
  return t.quantity ? t.quantity.abs() : ONE;
}

function hasInKindLeg(t: Transaction): t is Transaction & { instrumentId: string; quantity: Dec } {
  return t.instrumentId !== null && t.quantity !== null && !t.quantity.isZero();
}

/** As engine/positions.ts removeFifo: a sale on an Indian exchange takes that day's exchange purchases first, then FIFO. */
function removeFifo(pos: Pos, qty: Dec, intradayDay: IsoDate | null = null): { consumed: Lot[]; oversold: boolean } {
  let remaining = qty;
  const consumed: Lot[] = [];
  const take = (i: number): void => {
    const lot = pos.lots[i]!;
    if (lot.quantity.lte(remaining)) {
      consumed.push(lot);
      remaining = remaining.minus(lot.quantity);
      pos.lots.splice(i, 1);
    } else {
      const partCost = lot.costNative.times(remaining).div(lot.quantity);
      const partInr = lot.costInr === null ? null : lot.costInr.times(remaining).div(lot.quantity);
      consumed.push({ txnId: lot.txnId, date: lot.date, quantity: remaining, costNative: partCost, costInr: partInr, ...(lot.changes ? { changes: lot.changes } : {}) });
      lot.quantity = lot.quantity.minus(remaining);
      lot.costNative = lot.costNative.minus(partCost);
      if (lot.costInr !== null && partInr !== null) lot.costInr = lot.costInr.minus(partInr);
      remaining = ZERO;
    }
  };
  if (intradayDay !== null) {
    for (let i = 0; i < pos.lots.length && remaining.gt(0); ) {
      if (pos.lots[i]!.exchangeDay === intradayDay) {
        const before = pos.lots.length;
        take(i);
        if (pos.lots.length < before) continue;
      }
      i++;
    }
  }
  while (remaining.gt(0) && pos.lots.length > 0) take(0);
  pos.quantity = pos.quantity.minus(qty);
  return { consumed, oversold: remaining.gt(0) };
}

function scaleDown(pos: Pos, remove: Dec, date: IsoDate): void {
  const held = pos.quantity;
  const newHeld = held.minus(remove);
  if (held.lte(0) || newHeld.lte(0)) {
    pos.lots.length = 0;
    pos.quantity = newHeld;
    return;
  }
  rescale(pos, newHeld, date);
}

/** Every lot's units scaled so they sum to `newHeld`; cost and acquisition dates unchanged (a split). */
function rescale(pos: Pos, newHeld: Dec, date: IsoDate): void {
  const factor = newHeld.div(pos.quantity);
  let acc = ZERO;
  for (const lot of pos.lots) {
    lot.quantity = lot.quantity.times(factor);
    lot.changes = [...(lot.changes ?? []), { date, kind: "units", factor }];
    acc = acc.plus(lot.quantity);
  }
  const last = pos.lots[pos.lots.length - 1];
  if (last && !acc.eq(newHeld)) last.quantity = last.quantity.plus(newHeld.minus(acc));
  pos.quantity = newHeld;
}

function emptyBucket(): FyBucket {
  return { shortTermInr: ZERO, longTermInr: ZERO, totalInr: ZERO };
}

export function realisedPnl(a: AnalyticsContext, opts: RealisedOptions = {}): RealisedReport {
  const ctx = a.ctx;
  const portfolioOnly = opts.portfolioOnly ?? true;
  const book = new Map<string, Pos>();
  const posOf = (t: Transaction, instrumentId: string): Pos => {
    const key = `${t.accountId}|${instrumentId}`;
    let p = book.get(key);
    if (!p) {
      p = { quantity: ZERO, lots: [] };
      book.set(key, p);
    }
    return p;
  };
  const sales: RealisedSale[] = [];
  const unitFees: UnitFee[] = [];
  const addLot = (t: Transaction, instrumentId: string, quantity: Dec, costNative: Dec) => {
    const pos = posOf(t, instrumentId);
    const rate = fxAt(ctx, t);
    let lotQty = quantity;
    let lotCost = costNative;
    if (pos.quantity.isNegative() && quantity.gt(0)) {
      // an earlier oversell (missing history) left a short; this buy covers it first, as the position book does,
      // and the cover's cost is a realised line against the proceeds that were booked with no cost
      const cover = Decimal.min(quantity, pos.quantity.abs());
      const coverCost = costNative.times(cover).div(quantity);
      const coverLot: Lot = { txnId: t.id, date: t.tradeDate, quantity: cover, costNative: coverCost, costInr: rate === null ? null : coverCost.times(rate) };
      sales.push(buildSale(ctx, { ...t, amount: ZERO, fees: ZERO, taxes: ZERO, quantity: cover }, instrumentId, cover, [coverLot], false));
      pos.quantity = pos.quantity.plus(cover);
      lotQty = quantity.minus(cover);
      lotCost = costNative.minus(coverCost);
      if (lotQty.isZero()) return;
    }
    const day = exchangeTradeDay(t);
    insertByDate(pos.lots, { txnId: t.id, date: acquiredOn(t), quantity: lotQty, costNative: lotCost, costInr: rate === null ? null : lotCost.times(rate), ...(day ? { exchangeDay: day } : {}) });
    pos.quantity = pos.quantity.plus(lotQty);
  };
  const warnings: string[] = [];
  // units moved in kind between own accounts the same day, or under one reference, keep their lots, exactly as the
  // position book carries them
  const moves = new InKindMoves<Lot>();

  for (const t of a.txns) {
    switch (t.type) {
      case "BUY":
        if (t.instrumentId !== null) addLot(t, t.instrumentId, unitQuantity(t), t.amount.plus(t.fees).plus(t.taxes));
        break;
      case "REWARD":
        if (t.instrumentId !== null) addLot(t, t.instrumentId, unitQuantity(t), t.amount);
        break;
      case "OPENING_BALANCE":
        if (t.instrumentId !== null) addLot(t, t.instrumentId, unitQuantity(t), t.amount);
        break;
      case "DEPOSIT":
        if (hasInKindLeg(t)) {
          addLot(t, t.instrumentId, t.quantity.abs(), t.amount);
          const from = moves.arrived(t);
          if (from) carryLots(posOf(t, t.instrumentId).lots, { accountId: t.accountId, txnId: t.id, quantity: t.quantity.abs() }, from.lots);
        }
        break;
      case "WITHDRAWAL":
        if (hasInKindLeg(t)) {
          const { consumed } = removeFifo(posOf(t, t.instrumentId), t.quantity.abs()); // transfer out: no P&L
          const taken = consumed.map(({ exchangeDay: _, ...l }) => l);
          const arrival = moves.take(t, taken);
          const into = arrival ? book.get(`${arrival.accountId}|${t.instrumentId}`) : undefined;
          if (arrival && into) carryLots(into.lots, arrival, taken);
        }
        break;
      case "FEE":
        // fee paid in units: they leave FIFO, no sale line; their cost is a loss, as the engine books it, kept apart
        if (hasInKindLeg(t)) {
          const { consumed } = removeFifo(posOf(t, t.instrumentId), t.quantity.abs());
          let costNative = ZERO;
          let costInr: Dec | null = ZERO;
          for (const l of consumed) {
            costNative = costNative.plus(l.costNative);
            costInr = costInr !== null && l.costInr !== null ? costInr.plus(l.costInr) : null;
          }
          unitFees.push({ txnId: t.id, date: t.tradeDate, fy: indianFy(t.tradeDate), accountId: t.accountId, instrumentId: t.instrumentId, currency: t.currency, quantity: t.quantity.abs(), costNative, costInr });
        }
        break;
      case "SPLIT":
      case "BONUS":
      case "CORP_ACTION": {
        const moved = t.instrumentId === null ? null : costMovedOut(t);
        if (moved !== null) {
          // a demerger moves part of every open lot's cost to the new company
          const pos = posOf(t, t.instrumentId!);
          for (const lot of pos.lots) {
            lot.costNative = lot.costNative.times(ONE.minus(moved));
            if (lot.costInr !== null) lot.costInr = lot.costInr.times(ONE.minus(moved));
            lot.changes = [...(lot.changes ?? []), { date: t.tradeDate, kind: "cost", factor: ONE.minus(moved) }];
          }
          break;
        }
        if (t.instrumentId === null || t.quantity === null || t.quantity.isZero()) break;
        const pos = posOf(t, t.instrumentId);
        // a split keeps every lot's cost and acquisition date (long-term stays long-term); a bonus is a new lot at no cost
        if (t.type === "SPLIT" && t.quantity.gt(0) && pos.quantity.gt(0) && pos.lots.length > 0) rescale(pos, pos.quantity.plus(t.quantity), t.tradeDate);
        else if (t.quantity.gt(0)) addLot(t, t.instrumentId, t.quantity, ZERO);
        else scaleDown(pos, t.quantity.abs(), t.tradeDate);
        break;
      }
      case "SELL":
      case "MATURITY": {
        // a return of capital realises nothing: its CORP_ACTION row took the cost it returns off the lots
        if (t.instrumentId === null || returnsCapital(t)) break;
        // a deposit's closing row the app wrote says no units (it takes what there is): with nothing before it, what was put in is missing
        const nothingBefore = t.quantity === null && !t.amount.isZero() && !book.has(`${t.accountId}|${t.instrumentId}`);
        const pos = posOf(t, t.instrumentId);
        let qty: Dec;
        if (t.quantity !== null) qty = t.quantity.abs();
        else if (pos.quantity.gt(0)) qty = pos.quantity;
        else qty = ZERO;
        const { consumed, oversold } = removeFifo(pos, qty, exchangeTradeDay(t));
        sales.push(buildSale(ctx, t, t.instrumentId, qty, consumed, oversold || nothingBefore));
        break;
      }
      default:
        break;
    }
  }

  const kept = (s: { instrumentId: string; accountId: string; date: IsoDate }): boolean => {
    // every sale is of an instrument, and holdings are investments wherever held; the flag is kept for callers
    if (portfolioOnly && s.instrumentId === "") return false;
    if (opts.accountId && s.accountId !== opts.accountId) return false;
    if (opts.instrumentId && s.instrumentId !== opts.instrumentId) return false;
    if (opts.from && s.date < opts.from) return false;
    if (opts.to && s.date > opts.to) return false;
    return true;
  };
  const filtered: RealisedSale[] = [];
  const deposits: RealisedSale[] = [];
  const nps: RealisedSale[] = [];
  for (const s of sales.filter(kept)) {
    const instrument = ctx.instruments.get(s.instrumentId);
    const cls = instrument ? classify(instrument, ctx.accounts.get(s.accountId)?.type ?? null) : null;
    const instead = cls && !cls.capital ? cls.instead : null;
    (instead === "interest" ? deposits : instead === "retirement" ? nps : filtered).push(s);
  }
  const feesKept = unitFees.filter(kept);

  const byFyMap = new Map<number, FyRealised>();
  const yearOf = (n: number): FyRealised => {
    let fy = byFyMap.get(n);
    if (!fy) {
      fy = { fy: n, label: fyLabel(n), ...emptyBucket(), byAssetClass: {}, sales: [], unconverted: 0, unitFees: [], unitFeesInr: ZERO, unitFeesUnconverted: 0, nps: [], npsInr: ZERO, npsUnconverted: 0 };
      byFyMap.set(n, fy);
    }
    return fy;
  };
  let totalInr = ZERO;
  let unitFeesInr = ZERO;
  for (const f of feesKept) {
    const fy = yearOf(f.fy);
    fy.unitFees.push(f);
    if (f.costInr === null) fy.unitFeesUnconverted++;
    else {
      fy.unitFeesInr = fy.unitFeesInr.plus(f.costInr);
      unitFeesInr = unitFeesInr.plus(f.costInr);
    }
  }
  let npsInr = ZERO;
  for (const s of nps) {
    const fy = yearOf(s.fy);
    fy.nps.push(s);
    if (s.gainInr === null) fy.npsUnconverted++;
    else {
      fy.npsInr = fy.npsInr.plus(s.gainInr);
      npsInr = npsInr.plus(s.gainInr);
    }
  }
  for (const s of filtered) {
    const fy = yearOf(s.fy);
    fy.sales.push(s);
    if (s.shortTermInr === null || s.longTermInr === null || s.gainInr === null) {
      fy.unconverted++;
      continue;
    }
    const cls = (fy.byAssetClass[s.assetClass] ??= emptyBucket());
    for (const b of [fy, cls]) {
      b.shortTermInr = b.shortTermInr.plus(s.shortTermInr);
      b.longTermInr = b.longTermInr.plus(s.longTermInr);
      b.totalInr = b.totalInr.plus(s.gainInr);
    }
    totalInr = totalInr.plus(s.gainInr);
  }
  for (const s of [...filtered, ...nps]) if (s.oversold) warnings.push(soldMoreThanHeld(a.ctx, s));
  // an FD or RD whose opening is not in the app: what was put in is counted as interest with the rest
  for (const s of deposits) if (s.oversold) warnings.push(t("returns.realised.paidMoreThanPutIn", { date: s.date, instrument: noteInstrument(a.ctx, s.instrumentId) }));

  return { sales: filtered, deposits, nps, npsInr, byFy: [...byFyMap.values()].sort((x, y) => x.fy - y.fy), totalInr, unitFees: feesKept, unitFeesInr, warnings };
}

function buildSale(ctx: ValuationContext, t: Transaction, instrumentId: string, qty: Dec, consumed: Lot[], oversold: boolean): RealisedSale {
  const instrument = ctx.instruments.get(instrumentId);
  const assetClass: AssetClass = instrument?.assetClass ?? defaultAssetClassForAccount(ctx.accounts.get(t.accountId)?.type ?? "broker");
  const months = longTermMonths(assetClass, instrument ? { kind: instrument.kind, sold: t.tradeDate } : undefined);
  const proceedsNative = t.amount.minus(t.fees).minus(t.taxes);
  const rate = fxAt(ctx, t);
  const proceedsInr = rate === null ? null : proceedsNative.times(rate);

  let costNative = ZERO;
  let costInr: Dec | null = ZERO;
  let longInr: Dec | null = ZERO;
  const lots: ConsumedLot[] = consumed.map((l) => {
    const longTerm = addMonths(l.date, months) < t.tradeDate;
    costNative = costNative.plus(l.costNative);
    costInr = costInr !== null && l.costInr !== null ? costInr.plus(l.costInr) : null;
    // Long-term gain is accumulated lot by lot (pro-rata proceeds); the short-term bucket is the remainder,
    // so the two always sum exactly to the sale's gain and an oversold remainder (no cost) lands in short.
    if (proceedsInr !== null && l.costInr !== null && longInr !== null && qty.gt(0)) {
      if (longTerm) longInr = longInr.plus(proceedsInr.times(l.quantity).div(qty).minus(l.costInr));
    } else {
      longInr = null;
    }
    return { acquiredTxnId: l.txnId, acquiredDate: l.date, quantity: l.quantity, costNative: l.costNative, costInr: l.costInr, holdingDays: daysBetween(l.date, t.tradeDate), longTerm, changes: l.changes ?? [] };
  });

  const gainInr = proceedsInr !== null && costInr !== null ? proceedsInr.minus(costInr) : null;
  const longTermInr = gainInr === null ? null : longInr;
  const shortTermInr = gainInr === null || longTermInr === null ? null : gainInr.minus(longTermInr);
  return {
    txnId: t.id,
    date: t.tradeDate,
    fy: indianFy(t.tradeDate),
    accountId: t.accountId,
    instrumentId,
    assetClass,
    currency: t.currency,
    quantity: qty,
    event: t.type === "MATURITY" ? "maturity" : t.type === "SELL" ? "sale" : "cover",
    grossNative: t.amount,
    grossInr: rate === null ? null : t.amount.times(rate),
    proceedsNative,
    costNative,
    gainNative: proceedsNative.minus(costNative),
    proceedsInr,
    costInr,
    gainInr,
    shortTermInr,
    longTermInr,
    lots,
    oversold,
  };
}
