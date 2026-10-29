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
//   REWARD, SPLIT, BONUS, CORP_ACTION, GRANT, VEST, EXERCISE, EXPIRE   never flows (return, not money)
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
  defaultAssetClassForAccount,
  externalCashDelta,
  geographyForCountry,
  type ValuationContext,
} from "@/core/engine/valuation";
import { scopeValue, type AnalyticsContext } from "./context";
import type { Scope } from "./scope";
import type { CashFlow } from "./xirr";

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
}

export interface UnconvertedFlow {
  txnId: string;
  date: IsoDate;
  currency: string;
  amountNative: Dec;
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

  constructor(
    private readonly ctx: ValuationContext,
    txns: readonly Transaction[],
  ) {
    for (const t of txns) {
      if (t.instrumentId !== null && this.isPortfolioAccount(t.accountId)) this.heldInPortfolio.add(t.instrumentId);
    }
    for (const accountId of ctx.valuations.accountLevelAccounts()) {
      const account = ctx.accounts.get(accountId);
      let cls: AssetClass | null = null;
      let mixed = false;
      for (const t of txns) {
        if (t.accountId !== accountId || t.instrumentId === null) continue;
        const inst = ctx.instruments.get(t.instrumentId);
        if (!inst) continue;
        if (cls === null) cls = inst.assetClass;
        else if (cls !== inst.assetClass) {
          mixed = true;
          break;
        }
      }
      this.accountLevelClass.set(accountId, !mixed && cls !== null ? cls : defaultAssetClassForAccount(account?.type ?? "bank"));
    }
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
    if (leg.kind === "cash") return type === "credit_card" ? "liability" : "cash";
    return this.instrument(leg)?.assetClass ?? defaultAssetClassForAccount(type);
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
      return leg.accountId === scope.accountId;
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
        return t.type === "DEPOSIT" ? { from: WORLD, to: inst, amount } : { from: inst, to: WORLD, amount };
      }
      if (delta.isZero()) return null;
      return delta.gt(0) ? { from: WORLD, to: cash, amount: delta } : { from: cash, to: WORLD, amount: delta.neg() };
    }
    case "OPENING_BALANCE":
      return inst ? { from: WORLD, to: inst, amount: inKind && t.amount.isZero() ? null : t.amount } : { from: WORLD, to: cash, amount: t.amount };
    case "REWARD":
    case "SPLIT":
    case "BONUS":
    case "CORP_ACTION":
    case "GRANT":
    case "VEST":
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

export function extractFlows(a: AnalyticsContext, scope: Scope, from: IsoDate, to: IsoDate): FlowExtraction {
  const cls = new LegClassifier(a.ctx, a.txns);
  const flows: ExternalFlow[] = [];
  const unconverted: UnconvertedFlow[] = [];
  const warnings: string[] = [];

  for (const t of a.txns) {
    if (t.tradeDate <= from) continue;
    if (t.tradeDate > to) break;
    const mv = movementOf(t);
    if (!mv) continue;
    const fromIn = legInScope(mv.from, scope, cls);
    const toIn = legInScope(mv.to, scope, cls);
    if (fromIn === toIn) continue;

    // Magnitude and currency: the ledger amount, or quantity x market price for in-kind rows without one.
    let amountNative = mv.amount;
    let currency = t.currency;
    if (amountNative === null) {
      const p = t.instrumentId ? a.ctx.prices.latest(t.instrumentId, t.tradeDate) : null;
      if (p && t.quantity !== null) {
        amountNative = p.price.times(t.quantity.abs());
        currency = p.currency;
      } else if (mv.atCost) {
        amountNative = mv.atCost;
      } else {
        warnings.push(`${t.tradeDate} ${t.type} ${t.id}: in-kind transfer without amount or price; counted as zero`);
        continue;
      }
    }
    if (amountNative.isZero()) continue;

    const rate = fxToInr(a.ctx, t, currency);
    if (rate === null) {
      unconverted.push({ txnId: t.id, date: t.tradeDate, currency, amountNative });
      continue;
    }
    const signed = toIn ? amountNative.neg() : amountNative; // into scope = investor pays = negative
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
    });
  }

  if (scope.kind === "instrument") {
    const accounts = new Set(a.txns.filter((t) => t.instrumentId === scope.instrumentId).map((t) => t.accountId));
    for (const id of accounts) {
      if (a.ctx.valuations.hasAccountLevel(id)) {
        warnings.push(`account ${id} is valued as a whole; the instrument's own value is not separable there`);
      }
    }
  }

  const start = scopeValue(a.valuedAt(from), scope);
  const end = scopeValue(a.valuedAt(to), scope);
  let net = ZERO;
  for (const f of flows) net = net.minus(f.amountInr);
  if (unconverted.length > 0) warnings.push(`${unconverted.length} flow(s) skipped for missing FX`);

  return {
    scope,
    from,
    to,
    startValueInr: start.valueInr,
    endValueInr: end.valueInr,
    startUnpriced: start.unpriced,
    endUnpriced: end.unpriced,
    flows,
    netContributionInr: net,
    gainInr: end.valueInr.minus(start.valueInr).minus(net),
    unconverted,
    warnings,
  };
}

/** Flows only (no opening/closing value), as dated cash flows. */
export function flowsAsCashFlows(flows: readonly ExternalFlow[]): CashFlow[] {
  return flows.map((f) => (INCOME_FLOW_TYPES.has(f.type) ? { date: f.date, amount: f.amountInr, income: true } : { date: f.date, amount: f.amountInr }));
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
