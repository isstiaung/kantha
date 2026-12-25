// Position & lot bookkeeping. Pure TS: no DB, no Tauri, no DOM.
//
// Applies ledger transactions to a set of positions keyed per account:
//   instrument positions  `${accountId}|${instrumentId}`
//   cash positions        `${accountId}|cash:${currency}`   (currency = txn.currency)
// Sign conventions follow TRANSACTION_TYPES in src/core/model/enums.ts.
// Lots are FIFO per (account, instrument).

import type { Transaction } from "@/core/db/schema";
import { Decimal, ONE, ZERO, type Dec } from "@/core/model/decimal";
import type { IsoDate } from "@/core/model/dates";
import type { TransactionType } from "@/core/model/enums";

/**
 * What the book noticed in one transaction (an oversell, units with no instrument): what kind of thing (`code`) and the
 * values it is about, as data. Never a sentence: a reader asks for the code, and the words are the catalog's, put together
 * where the warning is shown with the names of the account and the holding (`describeLedgerWarning`,
 * src/core/reconcile/index.ts).
 */
export type LedgerWarning = LedgerWarningOf & LedgerWarningWhat;
/** The transaction a warning was noticed in: its id, account, day and type. */
interface LedgerWarningOf {
  txnId: string;
  accountId: string;
  date: IsoDate;
  type: TransactionType;
}
/** What was noticed, by its code, with the values that kind is about. */
export type LedgerWarningWhat =
  | {
      /** More units left than the holding had: `units` is how many more; the quantity goes negative. */
      code: "oversold";
      instrumentId: string | null;
      units: Dec;
    }
  | {
      /** A purchase first covered `units` sold short earlier; their `cost`, in `currency`, is booked as realised. */
      code: "coveredShort";
      instrumentId: string;
      units: Dec;
      cost: Dec;
      currency: string;
    }
  | {
      /** A cancellation of `units` where only `held` are held. */
      code: "removesMoreThanHeld";
      instrumentId: string | null;
      units: Dec;
      held: Dec;
    }
  | {
      /** Units moved between two accounts whose cost could not go with them: `otherAccountId` is the other side's account. */
      code: "lotsNotCarriedHere" | "lotsNotCarriedThere";
      otherAccountId: string;
    }
  | {
      /** A row paid in `currency` in a holding kept in `holdingCurrency`. */
      code: "currencyDiffers" | "costNotConverted";
      currency: string;
      holdingCurrency: string;
    }
  | { code: "notHandled" | "vestIgnored" | "vestNoStrike" | "noInstrumentMoneyOnly" | "noQuantityNothingHeld" | "noInstrumentAsCash" | "noInstrumentIgnored" };

export interface Lot {
  txnId: string;
  date: IsoDate;
  quantity: Dec;
  /** The currency the lot was paid in (its row's): a share bought in SGD is an SGD lot in a position kept in USD. */
  currency: string;
  /** Total cost of the remaining quantity, incl. fees and taxes, in the lot's own `currency`. */
  costNative: Dec;
  /**
   * Same cost in INR: at the row's own rate, else the day's rate of the book's FX; a cost of nothing is nothing in any
   * currency; null when neither is known.
   */
  costInr: Dec | null;
  /** Bought on an Indian exchange (NSE, BSE) that day: a sale there the same day takes it first, as an intraday trade. */
  exchangeDay?: IsoDate;
  /**
   * Vested options (a VEST row): the strike a unit is exercised at, in the position currency; null when neither the row nor its
   * grant says. Such a lot cost nothing: vesting brings value, it is not bought.
   */
  strike?: Dec | null;
}

/**
 * The day of a trade on an Indian exchange's equity segment (a tradebook's NSE or BSE row, segment EQ), or null. A fund
 * bought or redeemed through the exchange's fund platform (segment MF) is allotted and redeemed by the fund house, FIFO.
 */
export function exchangeTradeDay(t: Transaction): IsoDate | null {
  if (t.type !== "BUY" && t.type !== "SELL") return null;
  const raw = (t.raw as Record<string, unknown> | null) ?? {};
  const ex = String(raw.exchange ?? "").toUpperCase();
  const segment = String(raw.segment ?? "").toUpperCase();
  return (ex === "NSE" || ex === "BSE") && segment === "EQ" ? t.tradeDate : null;
}

export interface Position {
  key: string;
  accountId: string;
  /** null for cash positions. */
  instrumentId: string | null;
  /** Cash: the cash currency. Instrument: currency the cost basis is denominated in (txn.currency). */
  currency: string;
  /** Units held; for cash, the balance (negative = owed / overdrawn). */
  quantity: Dec;
  /** Open FIFO lots (empty for cash). */
  lots: Lot[];
  /**
   * Sum of open-lot cost in the position `currency` (instrument), or the balance itself (cash). A lot paid in another currency is
   * counted at its rupee cost in the position currency's rate on its date; one that cannot be converted is left out and
   * `costMixed` is set.
   */
  costNative: Dec;
  /** Set when a lot paid in another currency could not be converted into the position currency: `costNative` lacks it. */
  costMixed?: true;
  /** Sum of open-lot INR cost; null when any open lot lacks an FX rate (or cash in a non-INR currency). */
  costInr: Dec | null;
  /** Realised P&L from SELL/MATURITY, net of fees and taxes, in the position currency. */
  realizedNative: Dec;
}

const INR = "INR";

export function instrumentKey(accountId: string, instrumentId: string): string {
  return `${accountId}|${instrumentId}`;
}

export function cashKey(accountId: string, currency: string): string {
  return `${accountId}|cash:${currency}`;
}

/** Same-day order by type: inflows before outflows so FIFO sees lots before they are sold, whatever time each source gives. */
const TYPE_RANK: Record<TransactionType, number> = {
  OPENING_BALANCE: 0,
  DEPOSIT: 1,
  BUY: 2,
  REWARD: 2,
  SPLIT: 2,
  BONUS: 2,
  CORP_ACTION: 2,
  // a grant before its own day's vesting, so a vest that names no strike finds its grant's
  GRANT: 1.75,
  VEST: 2,
  EXERCISE: 2,
  DIVIDEND: 3,
  INTEREST: 3,
  COUPON: 3,
  CARD_PAYMENT: 3,
  SELL: 4,
  MATURITY: 4,
  EXPIRE: 4,
  WITHDRAWAL: 5,
  FEE: 5,
  TAX: 5,
  CARD_SPEND: 5,
};

/**
 * A CORP_ACTION that moves cost out (raw.costFraction) has a fixed place in its day, so the lots it trims never depend on
 * which row was stored first. A carve-out (a side pocket, a demerger) is measured on the units held settled, so it comes
 * before the day's purchases, which keep their whole cost. A return of capital is measured on what the day's purchases brought
 * (a payout takes what the ledger holds that day), so it comes after them and before the day's income and sales.
 */
function rankOf(t: Transaction): number {
  // a split or a reverse bonus is dated on its ex-date, where the day's purchases are already in the new units: it rescales only
  // what was held before them
  if (t.type === "SPLIT" || ((t.type === "BONUS" || t.type === "CORP_ACTION") && t.quantity !== null && t.quantity.isNegative())) return 0.5;
  if (t.type === "CORP_ACTION" && (t.quantity === null || t.quantity.isZero())) {
    const r = t.raw as Record<string, unknown> | null;
    if (typeof r?.costFraction === "string") return r.returnOfCapital === true ? 2.5 : 1.5;
  }
  return TYPE_RANK[t.type];
}

const contentKeys = new WeakMap<Transaction, string>();

const ID_LIKE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * A row's raw without the ids it carries (mirrorOf, standsOn, settles, fundEvent, paidTo, holding, from, to, child, redeems,
 * cashless, sharedDemat…: any string that is an id). They are new on every import and every creation, so they must not order
 * rows: two created counterparts would otherwise swap places on a rebuild.
 */
export function rawWithoutIds(v: unknown): unknown {
  if (typeof v === "string") return ID_LIKE.test(v.trim()) ? undefined : v;
  if (Array.isArray(v)) return v.map(rawWithoutIds).filter((x) => x !== undefined);
  if (v !== null && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, x] of Object.entries(v as Record<string, unknown>)) {
      const kept = rawWithoutIds(x);
      if (kept !== undefined) out[key] = kept;
    }
    return out;
  }
  return v;
}

/** What a row says, for ordering rows nothing else tells apart: never its id, which is new on every import, nor ids in its raw. */
function contentKey(t: Transaction): string {
  let k = contentKeys.get(t);
  if (k === undefined) {
    k = JSON.stringify([t.quantity?.toFixed() ?? "", t.price?.toFixed() ?? "", t.amount.toFixed(), t.fees.toFixed(), t.taxes.toFixed(), t.currency, t.narration ?? "", t.notes ?? "", t.flowClass ?? "", rawWithoutIds(t.raw ?? null) ?? null]);
    contentKeys.set(t, k);
  }
  return k;
}

/**
 * Canonical ledger order: tradeDate, type rank (inflows first; see rankOf), tradeAt (untimed first), then the row's own content,
 * and the id last. Rank comes before time so a source that gives times and one that does not still meet the day's rules;
 * within a rank, the time orders a day's fills as they happened. Neither the order files were imported in nor anything new
 * on every import decides it unless two rows say exactly the same thing, so a rebuild matches lots the same way.
 */
export function compareTransactions(a: Transaction, b: Transaction): number {
  if (a.tradeDate !== b.tradeDate) return a.tradeDate < b.tradeDate ? -1 : 1;
  const ra = rankOf(a);
  const rb = rankOf(b);
  if (ra !== rb) return ra - rb;
  const ta = a.tradeAt ?? "";
  const tb = b.tradeAt ?? "";
  if (ta !== tb) return ta < tb ? -1 : 1;
  const ka = contentKey(a);
  const kb = contentKey(b);
  if (ka !== kb) return ka < kb ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

export function sortTransactions(txns: readonly Transaction[]): Transaction[] {
  return [...txns].sort(compareTransactions);
}

/** Rates to INR on a day: an `FxIndex` (`engine/market`), or anything else that knows them. */
export interface FxToInr {
  rate(base: string, quote: string, date: IsoDate): Dec | null;
}

/** A lot's rupee cost: the row's own rate, else the day's (as realised, flows and cohort convert); nothing costs nothing. */
function costToInr(cost: Dec, txn: Transaction, fx: FxToInr | undefined): Dec | null {
  if (txn.currency === INR || cost.isZero()) return cost;
  if (txn.fxRateToInr && !txn.fxRateToInr.isZero()) return cost.times(txn.fxRateToInr);
  const day = fx?.rate(txn.currency, INR, txn.tradeDate) ?? null;
  return day === null ? null : cost.times(day);
}

/** A lot's cost in `currency`: its own when paid in it (or nothing); else its rupee cost at `currency`'s rate on its date; null when unknown. */
export function lotCostIn(currency: string, lot: Pick<Lot, "currency" | "costNative" | "costInr" | "date">, fx?: FxToInr): Dec | null {
  if (lot.currency === currency || lot.costNative.isZero()) return lot.costNative;
  if (lot.costInr === null) return null;
  if (currency === INR) return lot.costInr;
  const r = fx?.rate(currency, INR, lot.date) ?? null;
  return r === null || r.isZero() ? null : lot.costInr.div(r);
}

/** Quantity for an in-kind inflow; instruments recorded without a quantity (FDs, bonds) are held as 1 unit. */
function unitQuantity(txn: Transaction): Dec {
  return txn.quantity ? txn.quantity.abs() : ONE;
}

function hasInKindLeg(txn: Transaction): txn is Transaction & { instrumentId: string; quantity: Dec } {
  return txn.instrumentId !== null && txn.quantity !== null && !txn.quantity.isZero();
}

/**
 * Incremental position book. Feed transactions in ledger order via `apply`; read `positions()` at any time.
 * Anomalies (oversells, missing instrument on a BUY, …) never throw — they are recorded in `warnings`.
 */
/** A lot's acquisition date: a demerged company's units keep the parent's purchase date for the holding period. */
export function acquiredOn(t: Transaction): string {
  const d = (t.raw as Record<string, unknown> | null)?.acquiredDate;
  return typeof d === "string" && /^\d{4}-\d{2}-\d{2}$/.test(d) ? d : t.tradeDate;
}

/** Insert a lot after every lot acquired on or before its date (rows arrive in date order, so this is usually a push). */
export function insertByDate<L extends { date: string }>(lots: L[], lot: L): void {
  const i = lots.findIndex((l) => l.date > lot.date);
  if (i < 0) lots.push(lot);
  else lots.splice(i, 0, lot);
}

/**
 * The share of every open lot's cost a CORP_ACTION row moves out (a demerger's apportionment; a side pocket's or a return
 * of capital's), or null. Only a return of capital (raw.returnOfCapital) may move all of it: one at or above the cost
 * takes the cost to nil.
 */
export function costMovedOut(t: Transaction): Dec | null {
  if (t.type !== "CORP_ACTION" || (t.quantity !== null && !t.quantity.isZero())) return null;
  const r = t.raw as Record<string, unknown> | null;
  const f = r?.costFraction;
  if (typeof f !== "string") return null;
  const d = new Decimal(f);
  return d.gt(0) && (d.lt(1) || (d.eq(1) && r?.returnOfCapital === true)) ? d : null;
}

/**
 * A SELL of no units that returns capital: the cash leaves the holding and nothing is realised, because the cost it
 * returns already left the lots with the CORP_ACTION costFraction row beside it.
 */
export function returnsCapital(t: Transaction): boolean {
  return (t.type === "SELL" || t.type === "MATURITY") && (t.quantity === null || t.quantity.isZero()) && (t.raw as Record<string, unknown> | null)?.returnOfCapital === true;
}

/**
 * Units moved in kind between two of the user's accounts keep their lots: an in-kind WITHDRAWAL from one account and an
 * in-kind DEPOSIT into another of the same instrument, the same units, the same currency and the same day are one move. The
 * deposit is booked first (a day's inflows come first) as a lot at its own amount; when the withdrawal takes its units
 * out, FIFO, that lot is replaced by what was taken: each piece's cost and acquisition date. Several alike on one day pair in
 * ledger order, which is by content, so no import order or row id decides. A deposit whose lot was already sold from
 * that day, or a withdrawal the account could not cover, keeps the deposit's own amount (as before), with a warning.
 * Moves on different days pair only by a shared reference (`raw.reference`, a demat transfer's number: case aside, at least 8
 * characters): shares sent on a Friday may arrive on the Monday, and a broker may date a transfer by its request.
 * An arrival dated first waits for its withdrawal as a same-day one does; a withdrawal dated first leaves its lots with its reference,
 * and the arrival that later carries the same reference is booked with them (`InKindMoves.arrived`). Without a shared reference, different
 * days are not paired. Carved rows (a demerger, a side pocket, a merger: raw.inKind) are moves inside one account with their
 * own cost rule.
 */
export interface InKindArrival {
  accountId: string;
  txnId: string;
  quantity: Dec;
  /** The reference its source gives it (`raw.reference`: a demat transfer's number, the owner's reference), when it has one. */
  reference?: string;
}

/** A withdrawal with a reference that no arrival met: the lots it took, for the arrival dated later under the same reference. */
export interface InKindDeparture<L> {
  accountId: string;
  txnId: string;
  lots: readonly L[];
}

/** A row's own reference (`raw.reference`), as the readers keep it: case does not count. */
function referenceOf(t: Transaction): string | undefined {
  const v = (t.raw as Record<string, unknown> | null)?.reference;
  if (typeof v !== "string") return undefined;
  const id = v.trim().toLowerCase();
  return id !== "" ? id : undefined;
}

const CARVED_KINDS: ReadonlySet<unknown> = new Set(["demerger", "side_pocket", "merger"]);

/** The key a same-day in-kind move is paired on, or null for a row that is not one. */
export function inKindMoveKey(t: Transaction): string | null {
  if ((t.type !== "DEPOSIT" && t.type !== "WITHDRAWAL") || !hasInKindLeg(t)) return null;
  if (CARVED_KINDS.has((t.raw as Record<string, unknown> | null)?.inKind)) return null;
  return `${t.tradeDate}|${t.instrumentId}|${t.currency}|${t.quantity.abs().toFixed()}`;
}

/** The key a move across days is paired on: its reference and the units, any day; null without one long enough. */
export function inKindReferenceKey(t: Transaction): string | null {
  const reference = referenceOf(t);
  if (reference === undefined || reference.length < 8 || inKindMoveKey(t) === null) return null;
  return `${reference}|${t.instrumentId}|${t.currency}|${t.quantity!.abs().toFixed()}`;
}

/**
 * In-kind arrivals waiting for the withdrawal they came from: the day's, and any day's carrying a reference; and
 * withdrawals with a reference that no arrival met yet, with the lots they took (`L`, the caller's lot). Rows must be fed in ledger order.
 */
export class InKindMoves<L = unknown> {
  private day = "";
  private readonly waiting = new Map<string, InKindArrival[]>();
  private readonly referenced = new Map<string, InKindArrival[]>();
  private readonly departed = new Map<string, InKindDeparture<L>[]>();

  clone(): InKindMoves<L> {
    const copy = new InKindMoves<L>();
    copy.day = this.day;
    for (const [k, list] of this.waiting) copy.waiting.set(k, [...list]);
    for (const [k, list] of this.referenced) copy.referenced.set(k, [...list]);
    for (const [k, list] of this.departed) copy.departed.set(k, [...list]);
    return copy;
  }

  private roll(date: IsoDate): void {
    if (date !== this.day) {
      this.waiting.clear();
      this.day = date;
    }
  }

  /**
   * An in-kind deposit booked. When a withdrawal dated before it carried the same reference from another account, that
   * withdrawal is returned (taken off its list) and the caller books the arrival with its lots; else the arrival waits for a
   * withdrawal later the same day, or, with a reference, any later day.
   */
  arrived(t: Transaction): InKindDeparture<L> | null {
    const key = inKindMoveKey(t);
    if (key === null || t.type !== "DEPOSIT") return null;
    this.roll(t.tradeDate);
    const byReference = inKindReferenceKey(t);
    if (byReference !== null) {
      const gone = this.departed.get(byReference);
      const i = gone ? gone.findIndex((d) => d.accountId !== t.accountId) : -1;
      if (gone && i >= 0) return gone.splice(i, 1)[0]!;
    }
    const reference = referenceOf(t);
    const arrival: InKindArrival = { accountId: t.accountId, txnId: t.id, quantity: t.quantity!.abs(), ...(reference ? { reference } : {}) };
    this.waiting.set(key, [...(this.waiting.get(key) ?? []), arrival]);
    if (byReference !== null) this.referenced.set(byReference, [...(this.referenced.get(byReference) ?? []), arrival]);
    return null;
  }

  /**
   * The arrival in another account this withdrawal pairs with, taken off the list; null when none. The day's arrival carrying
   * the same reference as the withdrawal (`raw.reference`) first, then one of an earlier day carrying it, else the day's first
   * in ledger order. A withdrawal with a reference that none met is kept with `lots`, the lots it took, for a later arrival.
   */
  take(t: Transaction, lots: readonly L[] = []): InKindArrival | null {
    const key = inKindMoveKey(t);
    if (key === null || t.type !== "WITHDRAWAL") return null;
    this.roll(t.tradeDate);
    const list = this.waiting.get(key) ?? [];
    const reference = referenceOf(t);
    const byReference = inKindReferenceKey(t);
    const earlier = byReference !== null ? (this.referenced.get(byReference) ?? []) : [];
    const other = (a: InKindArrival) => a.accountId !== t.accountId;
    const found =
      list.find((a) => other(a) && reference !== undefined && a.reference === reference) ?? earlier.find(other) ?? list.find(other) ?? null;
    if (found === null) {
      if (byReference !== null) this.departed.set(byReference, [...(this.departed.get(byReference) ?? []), { accountId: t.accountId, txnId: t.id, lots: [...lots] }]);
      return null;
    }
    // off both lists it may be on: the day's (an earlier day's are gone) and, with a reference, its id's (the same units as this row's)
    const rest = `${t.instrumentId}|${t.currency}|${t.quantity!.abs().toFixed()}`;
    const foundKey = found.reference !== undefined && found.reference.length >= 8 ? `${found.reference}|${rest}` : null;
    for (const [m, k] of [[this.waiting, key], [this.referenced, foundKey]] as const) {
      const l = k === null ? undefined : m.get(k);
      const i = l ? l.indexOf(found) : -1;
      if (l && i >= 0) l.splice(i, 1);
    }
    return found;
  }
}

/**
 * Replace the lot `arrival` booked at its own amount by the pieces the withdrawal took (cost and acquisition date kept).
 * False, and nothing changed, when that lot is no longer whole (sold from the same day) or the pieces do not cover it.
 */
export function carryLots<L extends { txnId: string; date: string; quantity: Dec }>(lots: L[], arrival: InKindArrival, taken: readonly L[]): boolean {
  const i = lots.findIndex((l) => l.txnId === arrival.txnId);
  if (i < 0 || !lots[i]!.quantity.eq(arrival.quantity)) return false;
  if (!taken.reduce((acc, l) => acc.plus(l.quantity), ZERO).eq(arrival.quantity)) return false;
  lots.splice(i, 1);
  for (const piece of taken) insertByDate(lots, { ...piece });
  return true;
}

export class PositionBook {
  private readonly book = new Map<string, Position>();
  /** Rates for a lot's rupee cost when its row has none; without them such a lot's rupee cost is unknown. */
  constructor(private readonly fx?: FxToInr) {}
  private moves = new InKindMoves<Lot>();
  /** Each grant's strike, by grant (`grantKeys`). */
  private grants = new Map<string, Dec>();
  readonly warnings: LedgerWarning[] = [];

  get size(): number {
    return this.book.size;
  }

  /** An independent copy: positions and their lots copied, so applying rows to it leaves this book as it was. */
  clone(): PositionBook {
    const copy = new PositionBook(this.fx);
    for (const [key, pos] of this.book) copy.book.set(key, { ...pos, lots: pos.lots.map((l) => ({ ...l })) });
    copy.moves = this.moves.clone();
    copy.grants = new Map(this.grants);
    return copy;
  }

  get(key: string): Position | undefined {
    return this.book.get(key);
  }

  /** Live position objects (mutated by later `apply` calls). */
  positions(): Position[] {
    return Array.from(this.book.values());
  }

  apply(txn: Transaction): void {
    switch (txn.type) {
      case "BUY":
        return this.applyBuy(txn);
      case "SELL":
      case "MATURITY":
        return this.applyDisposal(txn);
      case "DIVIDEND":
      case "INTEREST":
      case "COUPON":
        return this.cash(txn, txn.amount.minus(txn.taxes));
      case "REWARD":
        return this.applyReward(txn);
      case "DEPOSIT":
        return this.applyDeposit(txn);
      case "WITHDRAWAL":
        return this.applyWithdrawal(txn);
      case "FEE":
        // A fee paid in units of a holding removes units, never cash.
        if (hasInKindLeg(txn)) return this.applyInKindFee(txn);
        return this.cash(txn, txn.amount.neg());
      case "TAX":
      case "CARD_SPEND":
        return this.cash(txn, txn.amount.neg());
      case "CARD_PAYMENT":
        return this.cash(txn, txn.amount);
      case "SPLIT":
      case "BONUS":
      case "CORP_ACTION":
        return this.applyCorporateAction(txn);
      case "OPENING_BALANCE":
        return this.applyOpeningBalance(txn);
      case "GRANT":
        return this.applyGrant(txn);
      case "VEST":
        return this.applyVest(txn);
      case "EXERCISE":
      case "EXPIRE":
        // not built: the options would leave the book, the shares and the money paid arrive (the transaction form does not offer these types)
        if (txn.instrumentId !== null) this.warn(txn, { code: "notHandled" });
        return;
    }
  }

  // -- ESOP -------------------------------------------------------------------------------

  /** A grant books nothing: it is a promise. Its strike is kept for the vests that name none. */
  private applyGrant(txn: Transaction): void {
    if (txn.instrumentId === null || txn.price === null) return;
    for (const key of grantKeys(txn)) this.grants.set(key, txn.price);
  }

  /** Vested options arrive as units at no cost, each lot with its strike (the row's price, else its grant's). */
  private applyVest(txn: Transaction): void {
    if (txn.instrumentId === null || txn.quantity === null || !txn.quantity.gt(0)) {
      this.warn(txn, { code: "vestIgnored" });
      return;
    }
    const strike = txn.price ?? this.grants.get(grantKeys(txn)[0]!) ?? this.grants.get(grantKeys(txn)[1]!) ?? null;
    if (strike === null) this.warn(txn, { code: "vestNoStrike" });
    this.addLot(txn, txn.instrumentId, txn.quantity, ZERO, { strike });
  }

  // -- handlers --------------------------------------------------------------

  private applyBuy(txn: Transaction): void {
    const cost = txn.amount.plus(txn.fees).plus(txn.taxes);
    this.cash(txn, cost.neg());
    if (txn.instrumentId === null) {
      this.warn(txn, { code: "noInstrumentMoneyOnly" });
      return;
    }
    this.addLot(txn, txn.instrumentId, unitQuantity(txn), cost);
  }

  /** SELL and MATURITY: FIFO-remove quantity (whole position when quantity is null), realise P&L, credit net cash. */
  private applyDisposal(txn: Transaction): void {
    const net = txn.amount.minus(txn.fees).minus(txn.taxes);
    this.cash(txn, net);
    if (returnsCapital(txn)) return; // a return of capital: its cost already left the lots
    if (txn.instrumentId === null) {
      this.warn(txn, { code: "noInstrumentMoneyOnly" });
      return;
    }
    const pos = this.instrumentPosition(txn.accountId, txn.instrumentId, txn.currency);
    let qty: Dec;
    if (txn.quantity !== null) qty = txn.quantity.abs();
    else if (pos.quantity.gt(0)) qty = pos.quantity;
    else {
      this.warn(txn, { code: "noQuantityNothingHeld" });
      qty = ZERO;
    }
    const removed = this.removeFifo(txn, pos, qty, exchangeTradeDay(txn));
    pos.realizedNative = pos.realizedNative.plus(net.minus(removed.costNative));
  }

  private applyReward(txn: Transaction): void {
    if (txn.instrumentId === null) {
      this.warn(txn, { code: "noInstrumentAsCash" });
      this.cash(txn, txn.amount);
      return;
    }
    this.addLot(txn, txn.instrumentId, unitQuantity(txn), txn.amount);
  }

  private applyDeposit(txn: Transaction): void {
    if (hasInKindLeg(txn)) {
      // booked at its own amount; a withdrawal of the same units from another account the same day replaces it with its lots,
      // as does one dated earlier under the same reference
      this.addLot(txn, txn.instrumentId, txn.quantity.abs(), txn.amount);
      const from = this.moves.arrived(txn);
      if (from) {
        const into = this.book.get(instrumentKey(txn.accountId, txn.instrumentId))!;
        if (carryLots(into.lots, { accountId: txn.accountId, txnId: txn.id, quantity: txn.quantity.abs() }, from.lots)) this.recomputeCost(into);
        else this.warn(txn, { code: "lotsNotCarriedHere", otherAccountId: from.accountId });
      }
    } else this.cash(txn, txn.amount);
  }

  private applyWithdrawal(txn: Transaction): void {
    if (hasInKindLeg(txn)) {
      const pos = this.instrumentPosition(txn.accountId, txn.instrumentId, txn.currency);
      const taken: Lot[] = [];
      this.removeFifo(txn, pos, txn.quantity.abs(), null, taken); // transfer out: no P&L
      const arrival = this.moves.take(txn, taken);
      if (arrival) {
        const into = this.book.get(instrumentKey(arrival.accountId, txn.instrumentId));
        if (into && carryLots(into.lots, arrival, taken)) this.recomputeCost(into);
        else this.warn(txn, { code: "lotsNotCarriedThere", otherAccountId: arrival.accountId });
      }
    } else {
      this.cash(txn, txn.amount.plus(txn.fees).neg());
    }
  }

  private applyCorporateAction(txn: Transaction): void {
    if (txn.instrumentId === null) {
      this.warn(txn, { code: "noInstrumentIgnored" });
      return;
    }
    const fraction = costMovedOut(txn);
    if (fraction !== null) {
      // part of the cost of every open lot moves to a demerged company: units and dates stay
      const pos = this.instrumentPosition(txn.accountId, txn.instrumentId, txn.currency);
      for (const lot of pos.lots) {
        lot.costNative = lot.costNative.times(ONE.minus(fraction));
        if (lot.costInr !== null) lot.costInr = lot.costInr.times(ONE.minus(fraction));
      }
      this.recomputeCost(pos);
      return;
    }
    if (txn.quantity === null || txn.quantity.isZero()) return;
    const pos = this.instrumentPosition(txn.accountId, txn.instrumentId, txn.currency);
    // a split cuts the same shares finer: every lot keeps its cost and date; a bonus is a new lot at no cost
    if (txn.type === "SPLIT" && txn.quantity.gt(0) && pos.quantity.gt(0) && pos.lots.length > 0) this.rescale(pos, pos.quantity.plus(txn.quantity));
    else if (txn.quantity.gt(0)) this.addLot(txn, txn.instrumentId, txn.quantity, ZERO);
    else this.scaleDown(txn, pos, txn.quantity.abs());
  }

  private applyOpeningBalance(txn: Transaction): void {
    if (txn.instrumentId !== null) this.addLot(txn, txn.instrumentId, unitQuantity(txn), txn.amount);
    else this.cash(txn, txn.amount);
  }

  // -- primitives ------------------------------------------------------------

  private cash(txn: Transaction, delta: Dec): void {
    if (delta.isZero()) return;
    const key = cashKey(txn.accountId, txn.currency);
    let pos = this.book.get(key);
    if (!pos) {
      pos = {
        key,
        accountId: txn.accountId,
        instrumentId: null,
        currency: txn.currency,
        quantity: ZERO,
        lots: [],
        costNative: ZERO,
        costInr: txn.currency === INR ? ZERO : null,
        realizedNative: ZERO,
      };
      this.book.set(key, pos);
    }
    pos.quantity = pos.quantity.plus(delta);
    pos.costNative = pos.quantity;
    pos.costInr = txn.currency === INR ? pos.quantity : null;
  }

  private instrumentPosition(accountId: string, instrumentId: string, currency: string): Position {
    const key = instrumentKey(accountId, instrumentId);
    let pos = this.book.get(key);
    if (!pos) {
      pos = {
        key,
        accountId,
        instrumentId,
        currency,
        quantity: ZERO,
        lots: [],
        costNative: ZERO,
        costInr: ZERO,
        realizedNative: ZERO,
      };
      this.book.set(key, pos);
    }
    return pos;
  }

  private addLot(txn: Transaction, instrumentId: string, quantity: Dec, costNative: Dec, extra: Pick<Lot, "strike"> = {}): void {
    const pos = this.instrumentPosition(txn.accountId, instrumentId, txn.currency);
    if (pos.currency !== txn.currency && !costNative.isZero()) {
      // the position's money is that of what it cost: units that came at no cost (a reward, a bonus) set none
      if (pos.lots.every((l) => l.costNative.isZero()) && pos.realizedNative.isZero()) pos.currency = txn.currency;
      else this.warn(txn, { code: "currencyDiffers", currency: txn.currency, holdingCurrency: pos.currency });
    }
    let lotQty = quantity;
    let lotCost = costNative;
    if (pos.quantity.isNegative() && quantity.gt(0)) {
      // An earlier oversell (missing history) left a short quantity; this buy covers it first so lots
      // never describe units the position does not hold. The cover's cost is the realised cost of that sale.
      const cover = Decimal.min(quantity, pos.quantity.abs());
      const coverCost = costNative.times(cover).div(quantity);
      pos.realizedNative = pos.realizedNative.minus(coverCost);
      pos.quantity = pos.quantity.plus(cover);
      lotQty = quantity.minus(cover);
      lotCost = costNative.minus(coverCost);
      this.warn(txn, { code: "coveredShort", instrumentId, units: cover, cost: coverCost, currency: txn.currency });
      if (lotQty.isZero()) {
        this.recomputeCost(pos);
        return;
      }
    }
    // first in, first out by acquisition date: a demerged company's units keep the parent's older date
    const day = exchangeTradeDay(txn);
    insertByDate(pos.lots, {
      txnId: txn.id,
      date: acquiredOn(txn),
      quantity: lotQty,
      currency: txn.currency,
      costNative: lotCost,
      costInr: costToInr(lotCost, txn, this.fx),
      ...(day ? { exchangeDay: day } : {}),
      ...extra,
    });
    pos.quantity = pos.quantity.plus(lotQty);
    this.recomputeCost(pos);
  }

  /** Fee paid in kind: FIFO-remove the quantity with no cash leg; the removed cost is a realised loss. */
  private applyInKindFee(txn: Transaction & { instrumentId: string; quantity: Dec }): void {
    const pos = this.instrumentPosition(txn.accountId, txn.instrumentId, txn.currency);
    const removed = this.removeFifo(txn, pos, txn.quantity.abs());
    pos.realizedNative = pos.realizedNative.minus(removed.costNative);
  }

  /**
   * Remove `qty` FIFO. Returns the cost of what was removed. Oversells go negative and are recorded as warnings. A sale on an
   * Indian exchange (`intradayDay`) first takes the units bought on that exchange the same day: they are an intraday trade, not a
   * sale of the oldest holding.
   */
  private removeFifo(txn: Transaction, pos: Position, qty: Dec, intradayDay: IsoDate | null = null, taken?: Lot[]): { costNative: Dec; costInr: Dec | null } {
    let remaining = qty;
    let cost = ZERO;
    let costInr: Dec | null = ZERO;
    const lots = pos.lots;
    // what leaves, in the position's currency (a lot paid in another at its day's rate)
    const inPosition = (piece: Lot): Dec => {
      const c = lotCostIn(pos.currency, piece, this.fx);
      if (c === null) this.warn(txn, { code: "costNotConverted", currency: piece.currency, holdingCurrency: pos.currency });
      return c ?? ZERO;
    };
    const take = (i: number): void => {
      const lot = lots[i]!;
      if (lot.quantity.lte(remaining)) {
        remaining = remaining.minus(lot.quantity);
        cost = cost.plus(inPosition(lot));
        costInr = costInr !== null && lot.costInr !== null ? costInr.plus(lot.costInr) : null;
        lots.splice(i, 1);
        taken?.push({ txnId: lot.txnId, date: lot.date, quantity: lot.quantity, currency: lot.currency, costNative: lot.costNative, costInr: lot.costInr });
      } else {
        const partCost = lot.costNative.times(remaining).div(lot.quantity);
        const partInr = lot.costInr === null ? null : lot.costInr.times(remaining).div(lot.quantity);
        const piece: Lot = { txnId: lot.txnId, date: lot.date, quantity: remaining, currency: lot.currency, costNative: partCost, costInr: partInr };
        taken?.push(piece);
        lot.quantity = lot.quantity.minus(remaining);
        lot.costNative = lot.costNative.minus(partCost);
        if (lot.costInr !== null && partInr !== null) lot.costInr = lot.costInr.minus(partInr);
        cost = cost.plus(inPosition(piece));
        costInr = costInr !== null && partInr !== null ? costInr.plus(partInr) : null;
        remaining = ZERO;
      }
    };
    if (intradayDay !== null) {
      for (let i = 0; i < lots.length && remaining.gt(0); ) {
        if (lots[i]!.exchangeDay === intradayDay) {
          const before = lots.length;
          take(i);
          if (lots.length < before) continue; // the lot is gone: the next one moved into its place
        }
        i++;
      }
    }
    while (remaining.gt(0) && lots.length > 0) take(0);
    if (remaining.gt(0)) {
      this.warn(txn, { code: "oversold", instrumentId: pos.instrumentId, units: remaining });
    }
    pos.quantity = pos.quantity.minus(qty);
    this.recomputeCost(pos);
    return { costNative: cost, costInr };
  }

  /** Reverse split / cancellation: shrink lot quantities pro-rata, preserving total cost (no P&L). */
  private scaleDown(txn: Transaction, pos: Position, remove: Dec): void {
    const held = pos.quantity;
    const newHeld = held.minus(remove);
    if (held.lte(0) || newHeld.lte(0)) {
      if (newHeld.lt(0)) this.warn(txn, { code: "removesMoreThanHeld", instrumentId: pos.instrumentId, units: remove, held });
      pos.lots.length = 0;
      pos.quantity = newHeld;
      this.recomputeCost(pos);
      return;
    }
    this.rescale(pos, newHeld);
  }

  /** Every lot's units scaled so they sum to `newHeld`; cost and dates unchanged (a split, either way). */
  private rescale(pos: Position, newHeld: Dec): void {
    const factor = newHeld.div(pos.quantity);
    let acc = ZERO;
    for (const lot of pos.lots) {
      lot.quantity = lot.quantity.times(factor);
      acc = acc.plus(lot.quantity);
    }
    const last = pos.lots[pos.lots.length - 1];
    if (last && !acc.eq(newHeld)) last.quantity = last.quantity.plus(newHeld.minus(acc)); // absorb rounding
    pos.quantity = newHeld;
    // cost unchanged by construction
  }

  private recomputeCost(pos: Position): void {
    let cost = ZERO;
    let costInr: Dec | null = ZERO;
    let mixed = false;
    for (const lot of pos.lots) {
      const c = lotCostIn(pos.currency, lot, this.fx);
      if (c === null) mixed = true;
      else cost = cost.plus(c);
      costInr = costInr !== null && lot.costInr !== null ? costInr.plus(lot.costInr) : null;
    }
    pos.costNative = cost;
    pos.costInr = costInr;
    if (mixed) pos.costMixed = true;
    else delete pos.costMixed;
  }

  /** Keeps what was noticed with the transaction it was noticed in; the page that shows it words it (describeLedgerWarning). */
  private warn(txn: Transaction, noticed: LedgerWarningWhat): void {
    this.warnings.push({ txnId: txn.id, accountId: txn.accountId, date: txn.tradeDate, type: txn.type, ...noticed });
  }
}

/**
 * The keys a grant's strike is found by: the grant's own id in the row (`raw.grantId`, as the grants import writes it on both
 * the GRANT and its VEST rows), then the holding's latest grant (a hand-entered vest that names none).
 */
export function grantKeys(t: Transaction): [string, string] {
  const id = (t.raw as Record<string, unknown> | null)?.grantId;
  const holding = `${t.accountId}|${t.instrumentId}`;
  return [`${holding}|${typeof id === "string" ? id : ""}`, `${holding}|*`];
}

/** Sort and apply all transactions with tradeDate ≤ asOf (all when omitted); `fx` gives a lot without a rate of its own its rupee cost. */
export function buildPositionBook(txns: readonly Transaction[], asOf?: IsoDate, fx?: FxToInr): PositionBook {
  const book = new PositionBook(fx);
  for (const t of sortTransactions(txns)) {
    if (asOf !== undefined && t.tradeDate > asOf) break;
    book.apply(t);
  }
  return book;
}

export function buildPositions(txns: readonly Transaction[], asOf?: IsoDate, fx?: FxToInr): Position[] {
  return buildPositionBook(txns, asOf, fx).positions();
}
