// "Bought in the period": how the investments MADE in a window have done, each from its purchase to the as-of day.
// Pure TS: no DB, no Tauri, no DOM.
//
// The cohort is every lot acquired by purchase on a day in [first, last]: a BUY (a SIP instalment, a deposit, a bond, an RD
// instalment booked as bought) of a holding counted in the portfolio (a holding is an investment wherever it is kept;
// a projected one is not), and a reward received in the window, which costs nothing. Units that only moved are not
// new money: lots carried between own accounts keep their purchase and its date, so an old lot moved in is not in
// the cohort and a cohort lot moved out stays in it. Units a lot gives rise to without money follow it: a split rescales the
// lot itself; a bonus, a side pocket's or a merged scheme's units are in the cohort by the cohort's share of the units they came
// from; a demerged company's units by the purchase date they keep. An opening balance, an ESOP vest, units arriving in
// kind from outside, and purchases in an account valued as a whole (its value is not separable by purchase) are not.
//
// The cohort's money, investor perspective (XIRR sign convention, flows.ts):
//   each purchase                     out on its day: amount + fees + taxes
//   a sale or maturity of its units   in on its day: the proceeds less charges, for the cohort's units the position book took,
//                                     first in first out, exactly as it took them (same book, same order)
//   income of a holding it holds      in on its day: the amount less taxes (wherever it was paid), by the cohort's share
//                                     of the holding's units held before that day; a charge on the holding out, alike
//   units leaving in kind to outside  in: what the row says they were worth, else their worth that day
//   what it still holds               in on the as-of day: its share of each holding's value, by the app's own valuation
// Converted at the row's own rate, else the day's (flows.ts); a value as the valuation converts it.
//
// Order-independent: one sweep of the ledger in canonical order (positions.ts compareTransactions) with the position book;
// membership hangs on each lot's originating row, never on import order or row ids.

import type { Transaction } from "@/core/db/schema";
import { D, ONE, ZERO, type Dec } from "@/core/model/decimal";
import { daysBetween, type IsoDate } from "@/core/model/dates";
import { InKindMoves, PositionBook, acquiredOn, inKindReferenceKey, instrumentKey, lotCostIn, returnsCapital, type Lot, type Position } from "@/core/engine/positions";
import { holdingClass, unitsWorthOn, valuePositions, type ValuationContext, type ValuedPosition } from "@/core/engine/valuation";
import { carvedInKind, noteAccount, noteDay, noteInstrument, noteSubject, type NotPriced } from "./flows";
import type { AnalyticsContext } from "./context";
import { xirr, type CashFlow, type XirrResult } from "./xirr";
import { t } from "@/strings";

/** The notes the figures of what was bought carry, as a page says them. */
const NOTE = {
  purchaseNoRate: (ctx: ValuationContext, txn: Transaction): string => t("returns.notes.purchaseNoRate", { date: noteDay(txn.tradeDate), name: noteSubject(ctx, txn) }),
  receivedNoRate: (ctx: ValuationContext, txn: Transaction): string => t("returns.notes.receivedNoRate", { date: noteDay(txn.tradeDate), name: noteSubject(ctx, txn) }),
  movedNotFollowed: (ctx: ValuationContext, txn: Transaction): string => t("returns.notes.movedNotFollowed", { date: noteDay(txn.tradeDate), name: noteSubject(ctx, txn) }),
  leftNoWorth: (ctx: ValuationContext, txn: Transaction): string => t("returns.notes.leftNoWorth", { date: noteDay(txn.tradeDate), name: noteSubject(ctx, txn) }),
  heldInWholeAccount: (ctx: ValuationContext, instrumentId: string, accountId: string): string =>
    t("returns.notes.heldInWholeAccount", { name: noteInstrument(ctx, instrumentId), account: noteAccount(ctx, accountId) }),
  noRate: (count: number): string => t("returns.notes.noRate", { count }),
  purchasesInWholeAccounts: (count: number): string => t("returns.notes.purchasesInWholeAccounts", { count }),
};

export interface CohortRow {
  /** "total", `account:<id>` or `instrument:<id>`. */
  key: string;
  accountId: string | null;
  instrumentId: string | null;
  /** Money put in: every purchase's cost, a positive figure. */
  investedInr: Dec;
  /** Money taken out since: sales and income, less charges on the holding. */
  receivedInr: Dec;
  /** What the cohort's remaining units are worth on the as-of day. */
  valueInr: Dec;
  /** value + received − invested. */
  gainInr: Dec;
  /** Money-weighted, annualised, from each purchase to the as-of day. */
  xirr: XirrResult;
  purchases: number;
  /** The row's dated flows, investor perspective, the terminal value included. */
  flows: CashFlow[];
  /** Holdings of the row valued at cost (no price yet) or at an old price or exchange rate on the as-of day, and with no value. */
  atCost: number;
  oldPrice: number;
  unpriced: number;
}

export interface CohortReport {
  /** Purchases on days first..last, both included, measured to `asOf`. */
  first: IsoDate;
  last: IsoDate;
  asOf: IsoDate;
  total: CohortRow;
  accounts: CohortRow[];
  instruments: CohortRow[];
  /** What the as-of value rests on where it is not a price of the day (as the whole-portfolio view says it). */
  notPriced: NotPriced;
  /** Cohort holdings with no INR value on the as-of day: the value is understated by them. */
  unpriced: number;
  /** Flows left out for want of an exchange rate. */
  unconverted: number;
  /** Purchases in the window not measured: in an account valued as a whole. */
  notSeparable: number;
  warnings: string[];
}

interface LotInfo {
  /** The cohort's share of the lot's units: 1 for a purchase in the window, a share for units derived from mixed holdings. */
  frac: Dec;
  /** Where the row is reported: the account and holding the money went into. */
  accountId: string;
  instrumentId: string;
}

class Acc {
  invested = ZERO;
  received = ZERO;
  value = ZERO;
  purchases = 0;
  atCost = 0;
  oldPrice = 0;
  unpriced = 0;
  readonly flows: CashFlow[] = [];
  constructor(
    readonly key: string,
    readonly accountId: string | null,
    readonly instrumentId: string | null,
  ) {}
  row(asOf: IsoDate): CohortRow {
    const flows = this.value.isZero() ? [...this.flows] : [...this.flows, { date: asOf, amount: this.value }];
    return {
      key: this.key,
      accountId: this.accountId,
      instrumentId: this.instrumentId,
      investedInr: this.invested,
      receivedInr: this.received,
      valueInr: this.value,
      gainInr: this.value.plus(this.received).minus(this.invested),
      xirr: xirr(flows),
      purchases: this.purchases,
      flows,
      atCost: this.atCost,
      oldPrice: this.oldPrice,
      unpriced: this.unpriced,
    };
  }
}

function rowRate(ctx: ValuationContext, t: Transaction): Dec | null {
  if (t.currency === ctx.baseCurrency) return ONE;
  if (t.fxRateToInr !== null && !t.fxRateToInr.isZero()) return t.fxRateToInr;
  return ctx.fx.rate(t.currency, ctx.baseCurrency, t.tradeDate);
}

function dayRate(ctx: ValuationContext, currency: string, date: IsoDate): Dec | null {
  return currency === ctx.baseCurrency ? ONE : ctx.fx.rate(currency, ctx.baseCurrency, date);
}

interface Piece {
  units: Dec;
  cost: Dec;
  date: IsoDate;
}

/** Units and cost per originating row in a list of lots. */
function piecesByRow(lots: readonly Lot[]): Map<string, Piece> {
  const m = new Map<string, Piece>();
  for (const l of lots) {
    const p = m.get(l.txnId);
    m.set(l.txnId, p ? { units: p.units.plus(l.quantity), cost: p.cost.plus(l.costNative), date: p.date < l.date ? p.date : l.date } : { units: l.quantity, cost: l.costNative, date: l.date });
  }
  return m;
}

/**
 * A deposit's rupees are not alike: an instalment paid last month has earned less than one paid two years ago (a recurring
 * deposit's units are the rupees paid). What a deposit pays out or is worth is shared among its lots as if every rupee
 * earned one same yearly rate for its own time: the rate g with Σ cost × (1+g)^(years held) = the amount. Null when that does
 * not apply (nothing held for any time, or no positive amount), and the share goes by units instead.
 */
export function equalRateWeights(pieces: readonly { cost: Dec; date: IsoDate }[], amount: Dec, on: IsoDate): number[] | null {
  const c = pieces.map((p) => Math.max(0, p.cost.toNumber()));
  const t = pieces.map((p) => Math.max(0, daysBetween(p.date, on)) / 365);
  const A = amount.toNumber();
  const C = c.reduce((s, x) => s + x, 0);
  if (!(A > 0) || !(C > 0) || t.every((x) => x === 0)) return null;
  const f = (g: number): number => c.reduce((s, x, i) => s + x * Math.pow(1 + g, t[i]!), 0) - A;
  let lo = -0.999999;
  let hi = 1;
  while (f(hi) < 0 && hi < 1e9) hi *= 2;
  if (f(lo) > 0 || f(hi) < 0) return null;
  for (let i = 0; i < 200; i++) {
    const mid = (lo + hi) / 2;
    if (f(mid) < 0) lo = mid;
    else hi = mid;
  }
  const g = (lo + hi) / 2;
  const w = c.map((x, i) => x * Math.pow(1 + g, t[i]!));
  const W = w.reduce((s, x) => s + x, 0);
  return W > 0 ? w.map((x) => x / W) : null;
}

export function cohortReport(a: AnalyticsContext, first: IsoDate, last: IsoDate, asOf: IsoDate): CohortReport {
  const ctx = a.ctx;
  const end = last < asOf ? last : asOf;
  const info = new Map<string, LotInfo>();
  const book = new PositionBook(ctx.fx);
  const moves = new InKindMoves();
  /**
   * Withdrawals sent under a reference that no arrival met yet, by row id: an arrival dated later under the same reference carries
   * their lots, so they are counted as leaving the cohort only once none has, after the last row.
   */
  const unmet = new Map<string, () => void>();
  /** Position keys per instrument, every account. */
  const keysOf = new Map<string, Set<string>>();
  /** Per instrument, its lots just before the last row that took units away: who held it, for income paid after it is gone. */
  const lastHeld = new Map<string, Lot[]>();
  const warnings: string[] = [];
  let unconverted = 0;
  let notSeparable = 0;

  const total = new Acc("total", null, null);
  const rows = new Map<string, Acc>();
  const accOf = (key: string, accountId: string | null, instrumentId: string | null): Acc => {
    let r = rows.get(key);
    if (!r) {
      r = new Acc(key, accountId, instrumentId);
      rows.set(key, r);
    }
    return r;
  };
  const targets = (o: { accountId: string; instrumentId: string }): Acc[] => [total, accOf(`account:${o.accountId}`, o.accountId, null), accOf(`instrument:${o.instrumentId}`, null, o.instrumentId)];
  /** A dated flow, investor perspective, booked to the cohort and its account's and holding's rows. */
  const flow = (o: { accountId: string; instrumentId: string }, date: IsoDate, amountInr: Dec, purchase = false): void => {
    if (amountInr.isZero()) return;
    for (const r of targets(o)) {
      r.flows.push({ date, amount: amountInr });
      if (purchase) {
        r.invested = r.invested.minus(amountInr);
        r.purchases++;
      } else r.received = r.received.plus(amountInr);
    }
  };

  const eligible = (t: Transaction): boolean => {
    if (t.instrumentId === null) return false;
    if (ctx.valuations.hasAccountLevel(t.accountId)) return false;
    const inst = ctx.instruments.get(t.instrumentId);
    return !inst || holdingClass(inst, ctx) !== "projected";
  };
  const inWindow = (d: IsoDate): boolean => d >= first && d <= end;
  const fracOf = (txnId: string): Dec => info.get(txnId)?.frac ?? ZERO;
  /** A fixed or recurring deposit: its units are rupees paid, which earn by how long they have been in (`equalRateWeights`). */
  const isDeposit = (instrumentId: string | null): boolean => instrumentId !== null && ctx.instruments.get(instrumentId)?.kind === "fd";
  /** The cohort's share of a position's units. */
  const shareOf = (pos: Position | undefined): Dec => {
    if (!pos || !pos.quantity.gt(0)) return ZERO;
    let c = ZERO;
    for (const l of pos.lots) c = c.plus(l.quantity.times(fracOf(l.txnId)));
    return c.div(pos.quantity);
  };
  const lotsOf = (instrumentId: string): Lot[] => {
    const out: Lot[] = [];
    for (const k of keysOf.get(instrumentId) ?? []) {
      const p = book.get(k);
      if (p && p.quantity.gt(0)) out.push(...p.lots);
    }
    return out;
  };

  /** Income (or a charge, negative) of a holding: to the cohort's lots by their share of the units held before the day. */
  const income = (t: Transaction, instrumentId: string, signedNative: Dec): void => {
    let lots = lotsOf(instrumentId).filter((l) => l.date < t.tradeDate);
    if (lots.length === 0) lots = lotsOf(instrumentId);
    if (lots.length === 0) lots = lastHeld.get(instrumentId) ?? [];
    const held = lots.reduce((s, l) => s.plus(l.quantity), ZERO);
    if (!held.gt(0)) return;
    const cohortLots = lots.filter((l) => fracOf(l.txnId).gt(0));
    if (cohortLots.length === 0) return;
    const rate = rowRate(ctx, t);
    if (rate === null) {
      unconverted++;
      return;
    }
    for (const l of cohortLots) {
      const i = info.get(l.txnId)!;
      flow(i, t.tradeDate, signedNative.times(l.quantity).times(i.frac).div(held).times(rate));
    }
  };

  /**
   * Units that left a position (a sale, or in kind to outside), the money for all `qty` of them being `amountInr`: by units,
   * a deposit's by one same rate over each lot's time (`equalRateWeights`).
   */
  const leaving = (t: Transaction, removed: Map<string, Piece>, qty: Dec, amountInr: Dec): void => {
    if (!qty.gt(0)) return;
    const entries = [...removed];
    const took = entries.reduce((s, [, p]) => s.plus(p.units), ZERO);
    const weights = isDeposit(t.instrumentId) && took.gt(0) ? equalRateWeights(entries.map(([, p]) => p), amountInr.times(took).div(qty), t.tradeDate) : null;
    for (const [k, [txnId, p]] of entries.entries()) {
      const i = info.get(txnId);
      if (!i || !i.frac.gt(0) || !p.units.gt(0)) continue;
      const share = weights ? amountInr.times(took).div(qty).times(weights[k]!) : amountInr.times(p.units).div(qty);
      flow(i, t.tradeDate, share.times(i.frac));
    }
  };

  for (const t of a.txns) {
    if (t.tradeDate > asOf) break;
    const key = t.instrumentId === null ? null : instrumentKey(t.accountId, t.instrumentId);
    if (key !== null && t.instrumentId !== null) {
      let s = keysOf.get(t.instrumentId);
      if (!s) keysOf.set(t.instrumentId, (s = new Set()));
      s.add(key);
    }
    const pos = key === null ? undefined : book.get(key);
    const takesUnits = t.type === "SELL" || t.type === "MATURITY" || t.type === "WITHDRAWAL";
    const before = pos && takesUnits ? piecesByRow(pos.lots) : new Map<string, Piece>();
    const shareBefore = t.type === "SPLIT" || t.type === "BONUS" || t.type === "CORP_ACTION" ? shareOf(pos) : ZERO;
    if (t.instrumentId !== null && (takesUnits || t.type === "FEE" || t.type === "BONUS" || t.type === "CORP_ACTION")) {
      const held = lotsOf(t.instrumentId);
      if (held.length > 0) lastHeld.set(t.instrumentId, held.map((l) => ({ ...l })));
    }
    const inKind = t.instrumentId !== null && t.quantity !== null && !t.quantity.isZero();
    // a move between own accounts, the same day or under one reference, paired as the position book pairs it
    let arrival: ReturnType<InKindMoves["take"]> = null;
    let sentEarlier: ReturnType<InKindMoves["arrived"]> = null;
    if (t.type === "DEPOSIT" && inKind) sentEarlier = moves.arrived(t);
    // an arrival into a short position covers it first and books no lot of its own, so its lot's absence then says nothing
    const coversShort = sentEarlier !== null && (pos?.quantity.isNegative() ?? false);
    if (t.type === "WITHDRAWAL" && inKind) arrival = moves.take(t);
    // what a carved arrival came from (a side pocket's or a merger's scheme named on the row), before the row is applied
    const parentId = t.type === "DEPOSIT" && carvedInKind(t) ? (t.raw as Record<string, unknown> | null)?.from : undefined;
    const parentShare = typeof parentId === "string" && parentId !== "" ? shareOf(book.get(instrumentKey(t.accountId, parentId))) : null;

    book.apply(t);

    if (key === null || t.instrumentId === null) continue;
    const instrumentId = t.instrumentId;
    const after = book.get(key);
    const afterPieces = after ? piecesByRow(after.lots) : new Map<string, Piece>();
    const removed = new Map<string, Piece>();
    for (const [id, p] of before) {
      const left = afterPieces.get(id);
      const units = p.units.minus(left?.units ?? ZERO);
      if (units.gt(0)) removed.set(id, { units, cost: p.cost.minus(left?.cost ?? ZERO), date: p.date });
    }
    const ownLot = afterPieces.get(t.id)?.units ?? ZERO;
    const here = { accountId: t.accountId, instrumentId };

    switch (t.type) {
      case "BUY": {
        if (!inWindow(t.tradeDate) || !ownLot.gt(0)) break;
        if (!eligible(t)) {
          if (ctx.valuations.hasAccountLevel(t.accountId)) notSeparable++;
          break;
        }
        info.set(t.id, { frac: ONE, ...here });
        const rate = rowRate(ctx, t);
        if (rate === null) {
          unconverted++;
          warnings.push(NOTE.purchaseNoRate(ctx, t));
          break;
        }
        // a purchase that first covered units sold short earlier (missing history) is in the cohort for the units it added
        const units = t.quantity ? t.quantity.abs() : ONE;
        const cost = t.amount.plus(t.fees).plus(t.taxes).times(ownLot).div(units);
        flow(here, t.tradeDate, cost.times(rate).neg(), true);
        break;
      }
      case "REWARD":
        // received in the window at no cost: in the cohort, nothing invested
        if (inWindow(t.tradeDate) && ownLot.gt(0) && eligible(t)) info.set(t.id, { frac: ONE, ...here });
        break;
      case "SPLIT":
      case "BONUS":
      case "CORP_ACTION":
        // units a holding gives rise to without money: the cohort's by its share of the units before
        if (ownLot.gt(0) && shareBefore.gt(0)) info.set(t.id, { frac: shareBefore, ...here });
        break;
      case "DEPOSIT":
        // the other side of a withdrawal dated earlier: the book carried its lots here, so they never left the cohort
        if (sentEarlier && !coversShort && !afterPieces.has(t.id)) unmet.delete(sentEarlier.txnId);
        if (!inKind || !carvedInKind(t) || !ownLot.gt(0)) break;
        if (parentShare !== null) {
          if (parentShare.gt(0)) info.set(t.id, { frac: parentShare, accountId: t.accountId, instrumentId: parentId as string });
        } else if ((t.raw as Record<string, unknown> | null)?.inKind === "demerger") {
          // a demerged company's units keep the parent's purchase date: in the cohort when that purchase is
          const d = acquiredOn(t);
          if (d !== t.tradeDate && inWindow(d) && eligible(t)) info.set(t.id, { frac: ONE, ...here });
        }
        break;
      case "SELL":
      case "MATURITY": {
        const rate = rowRate(ctx, t);
        const net = t.amount.minus(t.fees).minus(t.taxes);
        if (returnsCapital(t)) {
          income(t, instrumentId, net);
          break;
        }
        const took = [...removed.values()].reduce((s, p) => s.plus(p.units), ZERO);
        const qty = t.quantity !== null && !t.quantity.isZero() ? t.quantity.abs() : took;
        if (![...removed.keys()].some((id) => fracOf(id).gt(0))) break;
        if (rate === null) {
          unconverted++;
          warnings.push(NOTE.receivedNoRate(ctx, t));
          break;
        }
        leaving(t, removed, qty, net.times(rate));
        break;
      }
      case "WITHDRAWAL": {
        if (!inKind || carvedInKind(t)) break;
        if (![...removed.keys()].some((id) => fracOf(id).gt(0))) break;
        if (arrival) {
          // carried to the other account with its lots, unless the book could not carry them (then the arrival keeps its own
          // amount as cost and is no part of the cohort: the cohort's units are counted as leaving it, at their worth)
          const into = book.get(instrumentKey(arrival.accountId, instrumentId));
          const stillOwn = into?.lots.some((l) => l.txnId === arrival!.txnId) ?? false;
          if (!stillOwn) break;
          warnings.push(NOTE.movedNotFollowed(ctx, t));
        }
        const leave = (): void => {
          const qty = t.quantity!.abs();
          let amountInr: Dec | null = null;
          if (!t.amount.isZero()) {
            const r = rowRate(ctx, t);
            amountInr = r === null ? null : t.amount.times(r);
          } else {
            const w = unitsWorthOn(ctx, t.accountId, instrumentId, qty, t.tradeDate);
            const r = w ? dayRate(ctx, w.currency, t.tradeDate) : null;
            amountInr = w && r ? w.amount.times(r) : null;
          }
          if (amountInr === null) {
            warnings.push(NOTE.leftNoWorth(ctx, t));
            return;
          }
          leaving(t, removed, qty, amountInr);
        };
        // sent under a reference with no arrival yet: one dated later may still carry its lots (the book keeps them for it)
        if (!arrival && inKindReferenceKey(t) !== null) unmet.set(t.id, leave);
        else leave();
        break;
      }
      case "DIVIDEND":
      case "INTEREST":
      case "COUPON":
        income(t, instrumentId, t.amount.minus(t.taxes));
        break;
      case "FEE":
      case "TAX":
        if (!inKind) income(t, instrumentId, t.amount.neg());
        break;
      default:
        break;
    }
  }

  // sent under an id that no arrival carried by the as-of day: they left the cohort on their own day
  if (unmet.size > 0) {
    for (const leave of unmet.values()) leave();
    for (const r of [total, ...rows.values()]) r.flows.sort((x, y) => (x.date < y.date ? -1 : x.date > y.date ? 1 : 0));
  }

  // what the cohort still holds, valued as the app values it on the as-of day
  const positions = book.positions();
  const valued = new Map<string, ValuedPosition>();
  for (const v of valuePositions(positions, asOf, ctx)) if (!v.accountLevel) valued.set(v.position.key, v);
  const notPriced: NotPriced = { atCost: 0, atCostInr: ZERO, oldPrice: 0, oldPriceInr: ZERO };
  let unpriced = 0;
  for (const pos of positions) {
    if (pos.instrumentId === null || !pos.quantity.gt(0)) continue;
    if (!pos.lots.some((l) => fracOf(l.txnId).gt(0))) continue;
    const v = valued.get(pos.key);
    if (!v || v.valueInr === null) {
      unpriced++;
      for (const l of pos.lots) {
        const i = info.get(l.txnId);
        if (i && i.frac.gt(0)) for (const r of targets(i)) r.unpriced++;
      }
      if (!v) warnings.push(NOTE.heldInWholeAccount(ctx, pos.instrumentId, pos.accountId));
      continue;
    }
    // each lot's share of the value: at cost (no price yet) what it paid; a deposit's by one same rate over each lot's time;
    // otherwise its units
    const atCost = v.atCost && pos.costNative.gt(0);
    const weights = !atCost && isDeposit(pos.instrumentId) ? equalRateWeights(pos.lots.map((l) => ({ cost: l.costNative, date: l.date })), v.valueInr, asOf) : null;
    let posShare = ZERO;
    const counted = new Set<Acc>();
    pos.lots.forEach((l, k) => {
      const i = info.get(l.txnId);
      if (!i || !i.frac.gt(0)) return;
      // a lot paid in another currency counts at its cost in the position's
      const share = atCost ? (lotCostIn(pos.currency, l, ctx.fx) ?? ZERO).div(pos.costNative) : weights ? D(weights[k]!) : l.quantity.div(pos.quantity);
      const value = v.valueInr!.times(share).times(i.frac);
      posShare = posShare.plus(value);
      for (const r of targets(i)) {
        r.value = r.value.plus(value);
        if (counted.has(r)) continue;
        counted.add(r);
        if (v.atCost) r.atCost++;
        else if (v.stale) r.oldPrice++;
      }
    });
    if (v.atCost) {
      notPriced.atCost++;
      notPriced.atCostInr = notPriced.atCostInr.plus(posShare);
    } else if (v.stale) {
      notPriced.oldPrice++;
      notPriced.oldPriceInr = notPriced.oldPriceInr.plus(posShare);
    }
  }
  if (unconverted > 0) warnings.push(NOTE.noRate(unconverted));
  if (notSeparable > 0) warnings.push(NOTE.purchasesInWholeAccounts(notSeparable));

  const all = [...rows.values()].filter((r) => r.purchases > 0 || !r.value.isZero() || r.flows.length > 0);
  return {
    first,
    last: end,
    asOf,
    total: total.row(asOf),
    accounts: all.filter((r) => r.accountId !== null).map((r) => r.row(asOf)),
    instruments: all.filter((r) => r.instrumentId !== null).map((r) => r.row(asOf)),
    notPriced,
    unpriced,
    unconverted,
    notSeparable,
    warnings,
  };
}
