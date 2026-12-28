// External cash flows of a scope over a period, in INR. Pure TS: no DB, no Tauri, no DOM.
//
// SIGN CONVENTION (investor perspective, spreadsheet XIRR): a flow is NEGATIVE when the investor puts
// money into the scope and POSITIVE when the investor takes money out. The opening value is a negative
// flow on `from`, the closing value a positive flow on `to` (see `toCashFlows`).
//
// LEG MODEL. Every transaction moves value between two legs: the account's cash, an instrument held in
// the account, or the outside world. A flow exists only when exactly one leg is inside the scope; value
// moving between two in-scope legs (or two out-of-scope legs) is internal and never a flow. This single
// rule gives each scope its own flows:
//
//   type                      from leg          to leg            value
//   BUY                       cash              instrument        amount + fees + taxes
//   SELL / MATURITY           instrument        cash              amount - fees - taxes
//   DIVIDEND/INTEREST/COUPON  instrument        cash              amount - taxes        (no instrument: internal income)
//   FEE / TAX                 cash              instrument        amount                (no instrument: internal loss)
//   DEPOSIT (cash)            world             cash              externalCashDelta
//   DEPOSIT (in kind)         world             instrument        amount, else qty x price on the day
//   WITHDRAWAL (cash)         cash              world             externalCashDelta (fees travel with it)
//   WITHDRAWAL (in kind)      instrument        world             amount, else qty x price on the day
//   CARD_PAYMENT / CARD_SPEND world / cash      cash / world      externalCashDelta
//   OPENING_BALANCE           world             cash|instrument   amount (a contribution on that date)
//   side-pocket DEPOSIT       main fund         side pocket       qty x price on the day (else its cost)
//   merger DEPOSIT            old scheme*       new scheme        qty x price on the day (else its cost)
//   merger WITHDRAWAL         old scheme        new scheme*       qty x price on the day (else its cost)
//   demerger DEPOSIT          (no parent named on the row)        never a flow
//   VEST (ESOP)               world             instrument        the options' intrinsic value that day
//   REWARD, SPLIT, BONUS, CORP_ACTION, GRANT, EXERCISE, EXPIRE   never flows (return, not money)
//
// * a counterpart leg: the other scheme of a merger, classed as that holding for every scope but never inside a single
//   holding's scope, so the move is counted once on each side, each at its own scheme's price.
//
// Consequences per scope:
//   portfolio  : DEPOSIT/WITHDRAWAL/OPENING_BALANCE into or out of portfolio accounts. A transfer between
//                two portfolio accounts is a + and a - of the same amount on the same day and nets to zero
//                once flows are collapsed by date (transfer_links are not needed for that).
//   account    : DEPOSIT/WITHDRAWAL/CARD_*/OPENING_BALANCE of that account. BUY/SELL/DIVIDEND/FEE are
//                internal (cash and instrument are both inside).
//   instrument : BUY (-), SELL/MATURITY (+), DIVIDEND/INTEREST/COUPON (+), FEE/TAX (-), in-kind
//                transfers, OPENING_BALANCE (-). Cash is outside, so these all cross the boundary.
//   assetClass : like instrument, for every portfolio position of that class; `cash` is the class of
//                cash legs so BUY/SELL also appear in a cash-class scope with the opposite sign.
//   geography  : like assetClass, keyed on geography.
//
// FX: a flow is converted at `txn.fxRateToInr` when the ledger carries one (the actual rate of that
// remittance), else the FX table rate on the flow date, carried forward. Flows with neither are reported
// in `unconverted` and left out, so a result is never silently wrong by a missing rate.

import type { Instrument, Transaction } from "@/core/db/schema";
import { ONE, ZERO, type Dec } from "@/core/model/decimal";
import type { IsoDate } from "@/core/model/dates";
import { PORTFOLIO_ACCOUNT_TYPES, type AssetClass, type Geography, type TransactionType } from "@/core/model/enums";
import {
  cashClassForAccount,
  defaultAssetClassForAccount,
  externalCashDelta,
  geographyForCountry,
  holdingClass,
  unitsWorthOn,
  vestedOptionsWorth,
  wholeAccountClasses,
  type ValuationContext,
} from "@/core/engine/valuation";
import { estimatesCarryBack } from "@/core/engine/market";
import { InKindMoves, grantKeys } from "@/core/engine/positions";
import { scopeValue, type AnalyticsContext } from "./context";
import type { Scope } from "./scope";
import type { CashFlow } from "./xirr";
import { t } from "@/strings";
import { money } from "@/strings/format";

/** An instrument and an account as a note names them: by name, never by id (the id only when the record is not there). A note's day and its sum in rupees are written as every text writes them (strings/format.ts). */
export const noteInstrument = (ctx: ValuationContext, id: string): string => ctx.instruments.get(id)?.name ?? id;
export function noteAccount(ctx: ValuationContext, id: string): string {
  const account = ctx.accounts.get(id);
  return account ? `${account.institution} · ${account.name}` : id;
}
/** What a transaction's note is about: its instrument, else its account. */
export const noteSubject = (ctx: ValuationContext, txn: Pick<Transaction, "accountId" | "instrumentId">): string =>
  txn.instrumentId !== null ? noteInstrument(ctx, txn.instrumentId) : noteAccount(ctx, txn.accountId);

/** The notes a period's figures carry, as a page says them. */
const NOTE = {
  movedNoWorth: (ctx: ValuationContext, txn: Transaction): string => t("returns.notes.movedNoWorth", { date: txn.tradeDate, name: noteSubject(ctx, txn) }),
  wholeAccount: (ctx: ValuationContext, accountId: string): string => t("returns.notes.wholeAccount", { account: noteAccount(ctx, accountId) }),
  noRate: (count: number): string => t("returns.notes.noRate", { count }),
  atCost: (count: number, day: IsoDate, sum: Dec): string => t("returns.notes.atCost", { count, date: day, amount: money(sum, "INR") }),
  oldPrice: (count: number, day: IsoDate, sum: Dec): string => t("returns.notes.oldPrice", { count, date: day, amount: money(sum, "INR") }),
  oldRate: (count: number, day: IsoDate, sum: Dec): string => t("returns.notes.oldRate", { count, date: day, amount: money(sum, "INR") }),
};

export interface ExternalFlow {
  date: IsoDate;
  txnId: string;
  type: TransactionType;
  accountId: string;
  instrumentId: string | null;
  /** Unsigned magnitude in `currency`. */
  amountNative: Dec;
  currency: string;
  /** Signed, investor perspective (contribution negative). */
  amountInr: Dec;
  fxRate: Dec;
  /**
   * For units that crossed in kind carrying an amount: what they were worth that day, signed like `amountInr`. The
   * time-weighted return uses it in place of the amount; the gain and the money-weighted return do not.
   */
  twrInr?: Dec;
}

export interface UnconvertedFlow {
  txnId: string;
  date: IsoDate;
  currency: string;
  amountNative: Dec;
}

/** Holdings in a scope's value that are not at a price of the day: how many at cost and at an old price, and what they sum to. */
export interface NotPriced {
  atCost: number;
  atCostInr: Dec;
  oldPrice: number;
  oldPriceInr: Dec;
}

export interface FlowExtraction {
  scope: Scope;
  from: IsoDate;
  to: IsoDate;
  /** INR value of the scope at end of `from` / end of `to`. */
  startValueInr: Dec;
  endValueInr: Dec;
  /** In-scope positions without an INR value at each end (the values above are understated). */
  startUnpriced: number;
  endUnpriced: number;
  /**
   * What each end's value rests on where it is not a price of the day (E4): holdings counted at what was paid (no price
   * yet) and holdings counted at an old price. The gain between such a figure and the first real price falls into this
   * period whenever it was earned, so the period's return is not to be relied on for them.
   */
  startNotPriced: NotPriced;
  endNotPriced: NotPriced;
  /** Individual flows with `from` < date <= `to`, investor perspective. */
  flows: ExternalFlow[];
  /** Net money added to the scope over the window, portfolio perspective (= -sum of flows). */
  netContributionInr: Dec;
  /** end - start - netContribution: what the scope earned in INR. */
  gainInr: Dec;
  unconverted: UnconvertedFlow[];
  warnings: string[];
}

// -- Legs ---------------------------------------------------------------------

type Leg =
  | { kind: "cash"; accountId: string; currency: string }
  /** `counterpart`: the other scheme of a merger's row, never inside a single holding's scope (see the table above). */
  | { kind: "instrument"; accountId: string; instrumentId: string; counterpart?: true }
  | { kind: "world" };

const WORLD: Leg = { kind: "world" };

interface Movement {
  from: Leg;
  to: Leg;
  /** Unsigned, in txn.currency; null means "value the in-kind quantity at market". */
  amount: Dec | null;
  /** With no market price, the value to use instead (a carved row's cost, as an unpriced holding is valued at cost). */
  atCost?: Dec;
  /** Units crossing in kind: counted at the day's price when the valuation has one, whatever amount the row carries. */
  atMarket?: true;
}

/**
 * Classifies legs the way valuation.ts classifies positions, so `legInScope` and `valuedInScope` agree.
 * Accounts with an account-level valuation are one unit in the engine (one synthetic row whose class is
 * the unanimous class of its instruments, else the account default); every leg of such an account takes
 * that class and the account's geography.
 */
class LegClassifier {
  private readonly portfolio = new Map<string, boolean>();
  private readonly accountLevelClass = new Map<string, AssetClass>();
  /** Instruments that have ever been booked inside a portfolio account. */
  private readonly heldInPortfolio = new Set<string>();
  /** Each instrument's unit-moving rows in date order: which account gained or gave up how many. */
  private readonly unitRows = new Map<string, { date: IsoDate; accountId: string; delta: Dec }[]>();

  constructor(
    private readonly ctx: ValuationContext,
    txns: readonly Transaction[],
  ) {
    for (const t of txns) {
      if (t.instrumentId !== null && this.isPortfolioAccount(t.accountId)) this.heldInPortfolio.add(t.instrumentId);
      // who holds each instrument's units, row by row in date order (the rows come sorted by date)
      if (t.instrumentId !== null && t.quantity !== null && !t.quantity.isZero()) {
        const into = t.type === "BUY" || t.type === "OPENING_BALANCE" || t.type === "BONUS" || t.type === "DEPOSIT";
        const outOf = t.type === "SELL" || t.type === "MATURITY" || t.type === "WITHDRAWAL";
        if (into || outOf) {
          const list = this.unitRows.get(t.instrumentId) ?? [];
          list.push({ date: t.tradeDate, accountId: t.accountId, delta: into ? t.quantity.abs() : t.quantity.abs().neg() });
          this.unitRows.set(t.instrumentId, list);
        }
      }
    }
    // an account valued as a whole is one class, the same the valuation gives its positions (E13)
    for (const [accountId, cls] of ctx.wholeAccountClass ?? wholeAccountClasses(ctx, txns)) this.accountLevelClass.set(accountId, cls);
  }

  /**
   * Whether a leg sits inside the portfolio. Cash legs follow their account. An instrument leg follows
   * its account too, except when the instrument is held in a portfolio account and the row merely lands
   * its income in a bank (dividends, SGB interest and coupons are paid to the bank but belong
   * to the holding): that leg is the holding, so the income is a flow out of the portfolio.
   */
  isPortfolioLeg(leg: Leg): boolean {
    if (leg.kind === "world") return false;
    if (leg.kind === "instrument") return true; // a holding is an investment wherever it is held
    return this.isPortfolioAccount(leg.accountId);
  }

  /**
   * Income paid into one account for a holding kept in another (a dividend, a deposit's interest, a coupon landing in the
   * bank) leaves the holding where the holding is. The row carries the bank's account, so its holding leg
   * is moved to the account that held the units the day before: the one with the most of them when several did, the one
   * that last held them when none does any more (a last coupon after the redemption). A row in an account that itself holds
   * the instrument stays there. Without this the holder's own row never sees the income its holding earned.
   */
  atItsHolder(t: Transaction, mv: Movement | null): Movement | null {
    if (!mv || mv.from.kind !== "instrument" || !(t.type === "DIVIDEND" || t.type === "INTEREST" || t.type === "COUPON")) return mv;
    const holder = this.holderOf(mv.from.instrumentId, t.tradeDate, t.accountId);
    return holder === t.accountId ? mv : { ...mv, from: { ...mv.from, accountId: holder } };
  }

  private holderOf(instrumentId: string, date: IsoDate, rowAccountId: string): string {
    const rows = this.unitRows.get(instrumentId) ?? [];
    const held = new Map<string, Dec>();
    let last: string | null = null;
    for (const r of rows) {
      if (r.date >= date) break;
      held.set(r.accountId, (held.get(r.accountId) ?? ZERO).plus(r.delta));
      last = r.accountId;
    }
    if ((held.get(rowAccountId) ?? ZERO).gt(0)) return rowAccountId;
    const holders = [...held].filter(([, q]) => q.gt(0)).sort((x, y) => y[1].cmp(x[1]) || x[0].localeCompare(y[0]));
    return holders[0]?.[0] ?? last ?? rowAccountId;
  }

  isPortfolioAccount(accountId: string): boolean {
    let p = this.portfolio.get(accountId);
    if (p === undefined) {
      const type = this.ctx.accounts.get(accountId)?.type ?? "bank";
      p = PORTFOLIO_ACCOUNT_TYPES.has(type);
      this.portfolio.set(accountId, p);
    }
    return p;
  }

  instrument(leg: Leg): Instrument | null {
    return leg.kind === "instrument" ? (this.ctx.instruments.get(leg.instrumentId) ?? null) : null;
  }

  assetClass(leg: Leg): AssetClass {
    if (leg.kind === "world") return "cash";
    const al = this.accountLevelClass.get(leg.accountId);
    if (al !== undefined) return al;
    const type = this.ctx.accounts.get(leg.accountId)?.type ?? "bank";
    if (leg.kind === "cash") return cashClassForAccount(type);
    const instrument = this.instrument(leg);
    return instrument ? holdingClass(instrument, this.ctx) : defaultAssetClassForAccount(type);
  }

  geography(leg: Leg): Geography {
    if (leg.kind === "world") return "global";
    const accountGeo = geographyForCountry(this.ctx.accounts.get(leg.accountId)?.country);
    if (leg.kind === "cash" || this.accountLevelClass.has(leg.accountId)) return accountGeo;
    return this.instrument(leg)?.geography ?? accountGeo;
  }
}

function legInScope(leg: Leg, scope: Scope, cls: LegClassifier): boolean {
  if (leg.kind === "world") return false;
  switch (scope.kind) {
    case "portfolio":
      return cls.isPortfolioLeg(leg) && cls.assetClass(leg) !== "projected";
    case "account":
      return leg.accountId === scope.accountId && (!scope.holdingsOnly || leg.kind === "instrument");
    case "instrument":
      return (
        leg.kind === "instrument" &&
        leg.counterpart !== true &&
        leg.instrumentId === scope.instrumentId &&
        (scope.accountId === undefined || leg.accountId === scope.accountId)
      );
    case "assetClass":
      return cls.isPortfolioLeg(leg) && cls.assetClass(leg) === scope.assetClass;
    case "geography":
      return cls.isPortfolioLeg(leg) && cls.geography(leg) === scope.geography;
  }
}

/** In-kind rows that move units between holdings already in the portfolio: a demerger, a side pocket, a merger. */
const CARVED_IN_KIND: ReadonlySet<unknown> = new Set(["demerger", "side_pocket", "merger"]);
export const carvedInKind = (t: Transaction): boolean => CARVED_IN_KIND.has((t.raw as Record<string, unknown> | null)?.inKind);

/**
 * A carved in-kind row moves value between two holdings of one account: no flow for the portfolio, the account or a
 * class both sit in, but a flow for a single holding's scope, valued at the row's units at that day's price. A side pocket's
 * allotment is the move out of the main fund (raw.from) into the side pocket; the main fund keeps its units, so no other row
 * shows it. A merger moves the old scheme out on its WITHDRAWAL (raw.to) and the new scheme in on its DEPOSITs (raw.from); the
 * other scheme of each is a counterpart leg, so each side counts its own row once, at its own price. A demerger's rows name no
 * parent and stay no flow anywhere.
 */
function carvedMovement(t: Transaction, inst: Leg): Movement | null {
  const r = (t.raw as Record<string, unknown> | null) ?? {};
  const merger = r.inKind === "merger";
  const other = (id: unknown): Leg | null => (typeof id === "string" && id !== "" ? { kind: "instrument", accountId: t.accountId, instrumentId: id, ...(merger ? { counterpart: true as const } : {}) } : null);
  const atCost = t.amount.isZero() ? {} : { atCost: t.amount };
  if (t.type === "DEPOSIT" && (merger || r.inKind === "side_pocket")) {
    const from = other(r.from);
    return from ? { from, to: inst, amount: null, ...atCost } : null;
  }
  if (t.type === "WITHDRAWAL" && merger) {
    const to = other(r.to);
    return to ? { from: inst, to, amount: null, ...atCost } : null;
  }
  return null;
}

/** The value movement a transaction represents, or null when it moves nothing across any boundary. */
export function movementOf(t: Transaction): Movement | null {
  const cash: Leg = { kind: "cash", accountId: t.accountId, currency: t.currency };
  const inst: Leg | null = t.instrumentId === null ? null : { kind: "instrument", accountId: t.accountId, instrumentId: t.instrumentId };
  const inKind = inst !== null && t.quantity !== null && !t.quantity.isZero();
  switch (t.type) {
    case "BUY":
      return inst ? { from: cash, to: inst, amount: t.amount.plus(t.fees).plus(t.taxes) } : null;
    case "SELL":
    case "MATURITY":
      return inst ? { from: inst, to: cash, amount: t.amount.minus(t.fees).minus(t.taxes) } : null;
    case "DIVIDEND":
    case "INTEREST":
    case "COUPON":
      return inst ? { from: inst, to: cash, amount: t.amount.minus(t.taxes) } : null;
    case "FEE":
    case "TAX":
      return inst ? { from: cash, to: inst, amount: t.amount } : null;
    case "DEPOSIT":
    case "WITHDRAWAL":
    case "CARD_SPEND":
    case "CARD_PAYMENT": {
      const delta = externalCashDelta(t);
      if (delta === null) {
        // in-kind transfer of an instrument
        if (!inst) return null;
        // a demerged company's units are carved out of a holding already in the portfolio: no money came in; so are a
        // side pocket's, and a merged scheme's units are the same money in another fund: a move between two holdings
        if (carvedInKind(t)) return carvedMovement(t, inst);
        const amount = t.amount.isZero() ? null : t.amount;
        return t.type === "DEPOSIT" ? { from: WORLD, to: inst, amount, atMarket: true } : { from: inst, to: WORLD, amount, atMarket: true };
      }
      if (delta.isZero()) return null;
      return delta.gt(0) ? { from: WORLD, to: cash, amount: delta } : { from: cash, to: WORLD, amount: delta.neg() };
    }
    case "OPENING_BALANCE":
      return inst ? { from: WORLD, to: inst, amount: inKind && t.amount.isZero() ? null : t.amount, ...(inKind ? { atMarket: true as const } : {}) } : { from: WORLD, to: cash, amount: t.amount };
    case "VEST":
      // vesting is value arriving, like pay in kind, not a gain: counted in at what the options are worth that day
      return inst && inKind ? { from: WORLD, to: inst, amount: null } : null;
    case "REWARD":
    case "SPLIT":
    case "BONUS":
    case "CORP_ACTION":
    case "GRANT":
    case "EXERCISE":
    case "EXPIRE":
      return null;
  }
}

// -- Extraction ----------------------------------------------------------------

function fxToInr(ctx: ValuationContext, t: Transaction, currency: string): Dec | null {
  if (currency === ctx.baseCurrency) return ONE;
  if (currency === t.currency && t.fxRateToInr !== null && !t.fxRateToInr.isZero()) return t.fxRateToInr;
  return ctx.fx.rate(currency, ctx.baseCurrency, t.tradeDate);
}

/** The rate the valuation converts a value in `currency` at on `date`: a day's worth is turned into rupees as the value is. */
function dayRate(ctx: ValuationContext, currency: string, date: IsoDate): Dec | null {
  return currency === ctx.baseCurrency ? ONE : ctx.fx.rate(currency, ctx.baseCurrency, date);
}

/** What units crossing in kind on a row are worth that day, by the value the valuation gives them, in their own currency. */
function worthOf(ctx: ValuationContext, t: Transaction, txns: readonly Transaction[]): { amount: Dec; currency: string } | null {
  if (!t.instrumentId || t.quantity === null) return null;
  if (t.type === "VEST") {
    // the options' intrinsic value, at the strike the position book gives the lot (the row's, else its grant's)
    const strike = t.price ?? grantStrike(txns, t);
    return vestedOptionsWorth(ctx, t.instrumentId, [{ quantity: t.quantity.abs(), strike }], t.currency, t.tradeDate);
  }
  return unitsWorthOn(ctx, t.accountId, t.instrumentId, t.quantity.abs(), t.tradeDate);
}

/** A vest's grant's strike, found as the position book finds it (`grantKeys`): the grant it names, else the holding's latest. */
function grantStrike(txns: readonly Transaction[], vest: Transaction): Dec | null {
  const [own, latest] = grantKeys(vest);
  let byId: Dec | null = null;
  let last: Dec | null = null;
  for (const t of txns) {
    if (t.tradeDate > vest.tradeDate) break;
    if (t.type !== "GRANT" || t.price === null) continue;
    const [k, holding] = grantKeys(t);
    if (k === own) byId = t.price;
    if (holding === latest) last = t.price;
  }
  return byId ?? last;
}

/**
 * In-kind moves between two own accounts inside (from, to], the same day or under one reference: each withdrawal and the
 * arrival it pairs with, by the pairing the position book carries lots on (positions.ts `InKindMoves`, ledger order,
 * which is by content: no import order or row id decides). Keyed both ways: row id to the other row.
 */
function pairedMoves(txns: readonly Transaction[], from: IsoDate, to: IsoDate): Map<string, Transaction> {
  const moves = new InKindMoves();
  const byId = new Map<string, Transaction>();
  const out = new Map<string, Transaction>();
  for (const t of txns) {
    if (t.tradeDate <= from) continue;
    if (t.tradeDate > to) break;
    if (t.instrumentId === null || t.quantity === null || t.quantity.isZero()) continue;
    if (t.type === "DEPOSIT") {
      byId.set(t.id, t);
      // a withdrawal dated before it under the same reference
      const left = moves.arrived(t);
      const sent = left ? byId.get(left.txnId) : undefined;
      if (sent) {
        out.set(sent.id, t);
        out.set(t.id, sent);
      }
    } else if (t.type === "WITHDRAWAL") {
      byId.set(t.id, t);
      const arrival = moves.take(t);
      const into = arrival ? byId.get(arrival.txnId) : undefined;
      if (into) {
        out.set(t.id, into);
        out.set(into.id, t);
      }
    }
  }
  return out;
}

/**
 * The one figure a paired move is counted at on both its rows, so every scope holding both sides nets it to nothing and
 * each account sees the same units leave one and enter the other: what the units were worth that day as the sending account
 * valued them (else as the receiving one does), converted at the day's rate; with nothing valuing them, the arrival's amount,
 * else the withdrawal's, each at its own row's rate. Null when neither row nor the valuation gives a figure.
 */
function pairFigure(ctx: ValuationContext, out: Transaction, into: Transaction): { amountNative: Dec; currency: string; rate: Dec } | null {
  for (const t of [out, into]) {
    const w = worthOf(ctx, t, []);
    if (w === null || w.amount.isZero()) continue;
    const rate = dayRate(ctx, w.currency, t.tradeDate);
    if (rate !== null) return { amountNative: w.amount, currency: w.currency, rate };
  }
  for (const t of [into, out]) {
    if (t.amount.isZero()) continue;
    const rate = fxToInr(ctx, t, t.currency);
    if (rate !== null) return { amountNative: t.amount, currency: t.currency, rate };
  }
  return null;
}

/**
 * What every scope's flows start from and no scope changes: who holds what, each row's movement, and the pairs of a window.
 * Worked out once for a ledger, not once for each account and holding on the Returns page.
 */
interface FlowBasis {
  cls: LegClassifier;
  moves: (t: Transaction) => Movement | null;
  pairedIn: (from: IsoDate, to: IsoDate) => ReadonlyMap<string, Transaction>;
}
const flowBases = new WeakMap<AnalyticsContext, FlowBasis>();
function flowBasis(a: AnalyticsContext): FlowBasis {
  let basis = flowBases.get(a);
  if (!basis) {
    const cls = new LegClassifier(a.ctx, a.txns);
    const moved = new Map<Transaction, Movement | null>();
    const windows = new Map<string, ReadonlyMap<string, Transaction>>();
    basis = {
      cls,
      moves: (t) => {
        let mv = moved.get(t);
        if (mv === undefined) moved.set(t, (mv = cls.atItsHolder(t, movementOf(t))));
        return mv;
      },
      pairedIn: (from, to) => {
        const key = `${from}|${to}`;
        let paired = windows.get(key);
        if (!paired) windows.set(key, (paired = pairedMoves(a.txns, from, to)));
        return paired;
      },
    };
    flowBases.set(a, basis);
  }
  return basis;
}

export function extractFlows(a: AnalyticsContext, scope: Scope, from: IsoDate, to: IsoDate): FlowExtraction {
  const { cls, moves, pairedIn } = flowBasis(a);
  const flows: ExternalFlow[] = [];
  const unconverted: UnconvertedFlow[] = [];
  const warnings: string[] = [];
  const paired = pairedIn(from, to);

  for (const t of a.txns) {
    if (t.tradeDate <= from) continue;
    if (t.tradeDate > to) break;
    const mv = moves(t);
    if (!mv) continue;
    const fromIn = legInScope(mv.from, scope, cls);
    const toIn = legInScope(mv.to, scope, cls);
    if (fromIn === toIn) continue;

    // units moved between two own accounts the same day: both rows at one figure, so the move is no money in or out of
    // any scope that holds both sides, whatever amount each row prints
    const partner = paired.get(t.id);
    if (partner !== undefined) {
      const fig = t.type === "WITHDRAWAL" ? pairFigure(a.ctx, t, partner) : pairFigure(a.ctx, partner, t);
      if (fig === null) {
        warnings.push(NOTE.movedNoWorth(a.ctx, t));
        continue;
      }
      const signed = toIn ? fig.amountNative.neg() : fig.amountNative;
      flows.push({ date: t.tradeDate, txnId: t.id, type: t.type, accountId: t.accountId, instrumentId: t.instrumentId, amountNative: fig.amountNative, currency: fig.currency, amountInr: signed.times(fig.rate), fxRate: fig.rate });
      continue;
    }

    // Magnitude and currency: the ledger amount. Units that arrive or leave in kind (an opening balance, a transfer, an
    // inheritance) have a second figure: what they are worth that day, by the price the valuation itself uses.
    //  - A row with no amount is counted at that worth (at cost when the holding has no price yet and is itself at cost).
    //  - A row that says the units were acquired before its own date (an inherited or long-held property entered now) is
    //    counted at that worth too: its amount is a price from years before, not money that moved on this day. So is any
    //    arrival of a kind whose estimate is carried back (a property): it is valued at that estimate from its first
    //    day, so an arrival at any other figure would show the difference as that day's gain.
    //  - Any other in-kind row keeps its amount as the money put in (a holding a statement lists at what was paid for it on
    //    the day it was bought), so the gain and the money-weighted return rest on money actually paid. The time-weighted
    //    return, which measures the holdings and not the money, takes the day's worth (`twrInr`): a holding entered at an old
    //    cost on a later day would otherwise link its whole earlier gain into that one day.
    //  A day's worth is turned into rupees at the day's rate, as the value it stands beside is; the row's own rate is for its
    //  own amount (what was paid, when it was paid).
    let amountNative = mv.amount;
    let currency = t.currency;
    let atDayRate = false;
    const worth = amountNative === null || mv.atMarket ? worthOf(a.ctx, t, a.txns) : null;
    let twrWorth: typeof worth = null;
    if (amountNative === null || (mv.atMarket && worth && (acquiredEarlier(t) || estimatesCarryBack(a.ctx.instruments.get(t.instrumentId ?? "")?.kind)))) {
      if (worth) {
        amountNative = worth.amount;
        currency = worth.currency;
        atDayRate = true;
      } else if (mv.atCost) {
        amountNative = mv.atCost;
      } else {
        warnings.push(NOTE.movedNoWorth(a.ctx, t));
        continue;
      }
    } else if (mv.atMarket && worth) twrWorth = worth;
    if (amountNative.isZero()) continue;

    const rate = atDayRate ? dayRate(a.ctx, currency, t.tradeDate) : fxToInr(a.ctx, t, currency);
    if (rate === null) {
      unconverted.push({ txnId: t.id, date: t.tradeDate, currency, amountNative });
      continue;
    }
    const signed = toIn ? amountNative.neg() : amountNative; // into scope = investor pays = negative
    const twrRate = twrWorth ? dayRate(a.ctx, twrWorth.currency, t.tradeDate) : null;
    flows.push({
      date: t.tradeDate,
      txnId: t.id,
      type: t.type,
      accountId: t.accountId,
      instrumentId: t.instrumentId,
      amountNative,
      currency,
      amountInr: signed.times(rate),
      fxRate: rate,
      ...(twrWorth && twrRate !== null ? { twrInr: (toIn ? twrWorth.amount.neg() : twrWorth.amount).times(twrRate) } : {}),
    });
  }

  if (scope.kind === "instrument") {
    const accounts = new Set(a.txns.filter((t) => t.instrumentId === scope.instrumentId).map((t) => t.accountId));
    for (const id of accounts) {
      if (a.ctx.valuations.hasAccountLevel(id)) {
        warnings.push(NOTE.wholeAccount(a.ctx, id));
      }
    }
  }

  const start = scopeValue(a.valuedAt(from), scope);
  const end = scopeValue(a.valuedAt(to), scope);
  let net = ZERO;
  for (const f of flows) net = net.minus(f.amountInr);
  if (unconverted.length > 0) warnings.push(NOTE.noRate(unconverted.length));
  const notPriced = (v: typeof start): NotPriced => ({ atCost: v.atCost, atCostInr: v.atCostInr, oldPrice: v.stale, oldPriceInr: v.staleInr });
  for (const [day, v] of [[from, start], [to, end]] as const) {
    if (v.atCost > 0) warnings.push(NOTE.atCost(v.atCost, day, v.atCostInr));
    // an old exchange rate is said as such: the price may be the day's
    const oldPriceOnly = v.stale - v.oldRate;
    if (oldPriceOnly > 0) warnings.push(NOTE.oldPrice(oldPriceOnly, day, v.staleInr.minus(v.oldRateInr)));
    if (v.oldRate > 0) warnings.push(NOTE.oldRate(v.oldRate, day, v.oldRateInr));
  }

  return {
    scope,
    from,
    to,
    startValueInr: start.valueInr,
    endValueInr: end.valueInr,
    startUnpriced: start.unpriced,
    endUnpriced: end.unpriced,
    startNotPriced: notPriced(start),
    endNotPriced: notPriced(end),
    flows,
    netContributionInr: net,
    gainInr: end.valueInr.minus(start.valueInr).minus(net),
    unconverted,
    warnings,
  };
}

/** Flows only (no opening/closing value), as dated cash flows. `forTwr`: in-kind arrivals at the day's worth (`twrInr`). */
export function flowsAsCashFlows(flows: readonly ExternalFlow[], forTwr = false): CashFlow[] {
  const amount = (f: ExternalFlow): Dec => (forTwr && f.twrInr !== undefined ? f.twrInr : f.amountInr);
  return flows.map((f) => (INCOME_FLOW_TYPES.has(f.type) ? { date: f.date, amount: amount(f), income: true } : { date: f.date, amount: amount(f) }));
}

/** Whether a row says its units were acquired before its own date (a property inherited years ago and entered today). */
function acquiredEarlier(t: Transaction): boolean {
  const d = (t.raw as Record<string, unknown> | null)?.acquiredDate;
  return typeof d === "string" && d < t.tradeDate;
}
/** Income a holding pays out of its scope: after a sale it belongs to the period that held it (twr.ts). */
const INCOME_FLOW_TYPES: ReadonlySet<TransactionType> = new Set(["DIVIDEND", "INTEREST", "COUPON"]);

/** The XIRR input: -opening value on `from`, the flows, +closing value on `to`. Zero values are omitted. */
export function toCashFlows(x: FlowExtraction): CashFlow[] {
  const out: CashFlow[] = [];
  if (!x.startValueInr.isZero()) out.push({ date: x.from, amount: x.startValueInr.neg() });
  out.push(...flowsAsCashFlows(x.flows));
  if (!x.endValueInr.isZero()) out.push({ date: x.to, amount: x.endValueInr });
  return out;
}
