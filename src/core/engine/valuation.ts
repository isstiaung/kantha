// Values positions on a date in native currency and INR, and classifies them for slicing.
// Pure TS: no DB, no Tauri, no DOM.

import type { Account, FxRate, Instrument, Price, Transaction, Valuation } from "@/core/db/schema";
import { ZERO, type Dec } from "@/core/model/decimal";
import type { IsoDate } from "@/core/model/dates";
import {
  LIABILITY_ACCOUNT_TYPES,
  HAND_VALUED_ACCOUNT_TYPES,
  PORTFOLIO_ACCOUNT_TYPES,
  type AccountType,
  type AssetClass,
  type Geography,
  type Liquidity,
} from "@/core/model/enums";
import { ACCRUAL_SOURCE } from "@/core/market/types";
import { DEFAULT_STALE_DAYS, FxIndex, PriceIndex, ValuationIndex, lastIndexLE, staleDaysFor, valuedByEstimates, type ValuationPoint } from "./market";
import { buildPositionBook, instrumentKey, type Position } from "./positions";

/**
 * What a holding is valued by on a day, decided once, here, and read by every place that shows, flags or prices it (health,
 * To settle, Market data, the tax estimates, the holdings sheet):
 * - `price`: a price, fetched or entered by hand; `accrual`: a price the app works out from the terms;
 * - `valuation`: a dated value of the holding, or of its whole account;
 * - `cost`: nothing prices it, so it is counted at what it cost; `none`: nothing does, not even a cost.
 * `date` is the day the figure is of: null for cost and none, and for money in a broker's overnight fund, which is worth what
 * was put in whatever the day (`CASH_SWEEP`). `stale`: that figure is older than the app takes for a current one. The age of
 * the exchange rate is `fxStale`'s, not counted here.
 */
export interface ValuedBy {
  kind: "price" | "valuation" | "accrual" | "cost" | "none";
  date: IsoDate | null;
  stale: boolean;
}

/** Nothing gives the holding a value of its own: no price, no accrual and no dated value. */
export const withoutValue = (by: ValuedBy): boolean => by.kind === "none" || by.kind === "cost";

export interface ValuedPosition {
  position: Position;
  /** Value in `currency`; null when neither price nor valuation was found. */
  valueNative: Dec | null;
  /** Value in the base currency (INR); null when unpriced or FX is missing. */
  valueInr: Dec | null;
  /** Unit price used (null for cash and valuation-based rows). */
  priceNative: Dec | null;
  /** Date of the price/valuation used. */
  priceDate: IsoDate | null;
  /** Currency `valueNative` is in: price/valuation currency, or the cash currency. */
  currency: string;
  /** What the value rests on; null for cash, which is its own value. */
  valuedBy: ValuedBy | null;
  /** The value is not current: its price or valuation is old, or the exchange rate it was converted at is (`fxStale`). */
  stale: boolean;
  /** Converted to INR at an exchange rate older than the staleness window: the rate is from `fxDate`. */
  fxStale: boolean;
  /** Date of the exchange rate `valueInr` was converted at; null in INR or with no rate. */
  fxDate: IsoDate | null;
  /** No price, valuation or FX rate was found for the date: the value shown is at cost (`atCost`) or null. */
  unpriced: boolean;
  /** Valued at its open-lot cost because no price or valuation exists on or before the date yet. */
  atCost: boolean;
  assetClass: AssetClass;
  subClass: string | null;
  geography: Geography;
  liquidity: Liquidity;
  accountType: AccountType;
  isPortfolio: boolean;
  /** True for the single synthetic row that replaces an account's positions when it has an account-level valuation. */
  accountLevel: boolean;
}

/** Everything the engine needs, as plain row arrays. */
export interface EngineInput {
  transactions: Transaction[];
  instruments: Instrument[];
  accounts: Account[];
  prices: Price[];
  fxRates: FxRate[];
  valuations: Valuation[];
  baseCurrency?: "INR";
  staleDays?: number;
  /** Settings: vested, unexercised ESOP options counted in net worth (default on). Off, they are projected. */
  esopVestedInNetWorth?: boolean;
}

export interface ValuationContext {
  instruments: Map<string, Instrument>;
  accounts: Map<string, Account>;
  prices: PriceIndex;
  fx: FxIndex;
  valuations: ValuationIndex;
  /** External cash flows per account, for rolling an account-level valuation forward (the EPF/PPF rule). */
  cashFlows: AccountCashFlowIndex;
  baseCurrency: "INR";
  staleDays?: number;
  /** As `EngineInput.esopVestedInNetWorth`; absent = on. */
  esopVestedInNetWorth?: boolean;
  /** Optional memo shared across calls; pass the same instance through a date sweep to skip repeated Decimal work. */
  memo?: ValuationMemo;
  /**
   * Units an account held of an instrument at the end of a valuation's day, carried through the splits, bonuses and corporate
   * actions up to `asOf` (units those add are not money in): a valuation is of the units held on its date.
   */
  unitsOn?: (accountId: string, instrumentId: string, date: IsoDate, asOf: IsoDate) => Dec | null;
  /** The asset class of each account valued as a whole (`wholeAccountClasses`), shared with the flows so both agree. */
  wholeAccountClass?: ReadonlyMap<string, AssetClass>;
}

/**
 * The asset class of each account valued as a whole (an account-level valuation, an EPF or PPF passbook): its instruments' class
 * when every row it ever booked with an instrument agrees, else its type's default. One class for the account's whole life,
 * for every position in it, before its first valuation as after: the flows into the account (analytics/flows.ts) are classed
 * by it, so a value classed otherwise on some day would read as money arriving in one class and its value in another.
 */
export function wholeAccountClasses(ctx: Pick<ValuationContext, "accounts" | "instruments" | "valuations">, txns: Iterable<Transaction>): Map<string, AssetClass> {
  const ids = new Set(ctx.valuations.accountLevelAccounts());
  const seen = new Map<string, AssetClass | "mixed">();
  for (const t of txns) {
    if (!ids.has(t.accountId) || t.instrumentId === null) continue;
    const inst = ctx.instruments.get(t.instrumentId);
    if (!inst) continue;
    const was = seen.get(t.accountId);
    seen.set(t.accountId, was === undefined || was === inst.assetClass ? inst.assetClass : "mixed");
  }
  const out = new Map<string, AssetClass>();
  for (const id of ids) {
    const cls = seen.get(id);
    out.set(id, cls !== undefined && cls !== "mixed" ? cls : defaultAssetClassForAccount(ctx.accounts.get(id)?.type ?? FALLBACK_ACCOUNT_TYPE));
  }
  return out;
}

// -- External cash flows ------------------------------------------------------

/** Signed cash effect of a transaction that moves money across the account boundary; null for internal/in-kind events. */
export function externalCashDelta(t: Transaction): Dec | null {
  const inKind = t.instrumentId !== null && t.quantity !== null && !t.quantity.isZero();
  switch (t.type) {
    case "DEPOSIT":
      return inKind ? null : t.amount;
    case "WITHDRAWAL":
      return inKind ? null : t.amount.plus(t.fees).neg();
    case "CARD_SPEND":
      return t.amount.neg();
    case "CARD_PAYMENT":
      return t.amount;
    default:
      return null;
  }
}

/** Cumulative external cash flow per (account, currency), queryable over a date window. */
export class AccountCashFlowIndex {
  private readonly series = new Map<string, { dates: string[]; cum: Dec[] }>();

  constructor(txns: Iterable<Transaction>) {
    const groups = new Map<string, Map<IsoDate, Dec>>();
    for (const t of txns) {
      const delta = externalCashDelta(t);
      if (delta === null || delta.isZero()) continue;
      const key = `${t.accountId}|${t.currency}`;
      let byDate = groups.get(key);
      if (!byDate) {
        byDate = new Map();
        groups.set(key, byDate);
      }
      byDate.set(t.tradeDate, (byDate.get(t.tradeDate) ?? ZERO).plus(delta));
    }
    for (const [key, byDate] of groups) {
      const dates = [...byDate.keys()].sort();
      const cum: Dec[] = [];
      let acc = ZERO;
      for (const d of dates) {
        acc = acc.plus(byDate.get(d) ?? ZERO);
        cum.push(acc);
      }
      this.series.set(key, { dates, cum });
    }
  }

  /** Net external cash flow into (account, currency) with `after` < tradeDate ≤ `through`. */
  netBetween(accountId: string, currency: string, after: IsoDate, through: IsoDate): Dec {
    const s = this.series.get(`${accountId}|${currency}`);
    if (!s) return ZERO;
    const hi = lastIndexLE(s.dates, through);
    const lo = lastIndexLE(s.dates, after);
    const a = hi < 0 ? ZERO : (s.cum[hi] ?? ZERO);
    const b = lo < 0 ? ZERO : (s.cum[lo] ?? ZERO);
    return a.minus(b);
  }
}

// -- Classification -----------------------------------------------------------

export function geographyForCountry(country: string | undefined): Geography {
  switch (country?.toUpperCase()) {
    case "IN":
      return "india";
    case "US":
      return "us";
    case "SG":
      return "singapore";
    default:
      return "global";
  }
}

/** Asset class of an account valued as a whole (no instrument breakdown); cash for one not here. */
export const ACCOUNT_CLASS: ReadonlyMap<AccountType, AssetClass> = new Map<AccountType, AssetClass>([
  ["credit_card", "liability"],
  ["bank", "cash"],
  ["physical", "gold"],
  ["epf", "debt"],
  ["ppf", "debt"],
  ["nps", "debt"],
  ["fd_platform", "debt"],
  ["bond_platform", "debt"],
  ["broker", "equity"],
  ["mf_folio_set", "equity"],
  ["esop_plan", "equity"],
]);
export const defaultAssetClassForAccount = (type: AccountType): AssetClass => ACCOUNT_CLASS.get(type) ?? "cash";

/** Accounts whose balance is itself the investment: a provident fund's money is debt and locked, not cash to spend. */
const BALANCE_IS_DEBT: ReadonlySet<AccountType> = new Set(["ppf", "epf"]);

/** Asset class of the money an account holds outside any instrument; the flows class a cash leg by it too, so both agree. */
export function cashClassForAccount(type: AccountType): AssetClass {
  if (LIABILITY_ACCOUNT_TYPES.has(type)) return "liability";
  return BALANCE_IS_DEBT.has(type) ? "debt" : "cash";
}

function liquidityForAccount(type: AccountType): Liquidity {
  if (HAND_VALUED_ACCOUNT_TYPES.has(type)) return "illiquid";
  switch (type) {
    case "epf":
    case "ppf":
    case "nps":
    case "esop_plan":
      return "locked";
    case "physical":
      return "illiquid";
    default:
      return "liquid";
  }
}

interface Classification {
  assetClass: AssetClass;
  subClass: string | null;
  geography: Geography;
  liquidity: Liquidity;
  accountType: AccountType;
  isPortfolio: boolean;
  instrument: Instrument | null;
}

const FALLBACK_ACCOUNT_TYPE: AccountType = "bank";

/**
 * A holding's asset class: its instrument's, except an option grant's. Vested, unexercised options are equity in net worth
 * by default, however the grant was classed when created (the form proposes "projected"); with the Settings
 * toggle off they are projected: shown, not counted. The flows class a grant's leg by this too (analytics/flows.ts).
 */
export function holdingClass(instrument: Instrument, ctx: Pick<ValuationContext, "esopVestedInNetWorth">): AssetClass {
  if (instrument.kind !== "option_grant") return instrument.assetClass;
  if (ctx.esopVestedInNetWorth === false) return "projected";
  return instrument.assetClass === "projected" ? "equity" : instrument.assetClass;
}

/**
 * What vested options are worth on `date`: the fair value of a share less the strike, never below nothing, times the
 * options, `lots` each with its own strike. The fair value per share is the grant's price that day: entered by hand on the
 * grant (a manual price, replayed from the journal). A strike in another currency than the price is converted at
 * the day's rate. Null, in the price's currency, when no price, an unknown strike or a missing rate leaves it unknown.
 */
export function vestedOptionsWorth(ctx: ValuationContext, instrumentId: string, lots: readonly { quantity: Dec; strike?: Dec | null }[], lotCurrency: string, date: IsoDate): { amount: Dec; currency: string; date: IsoDate; stale: boolean } | null {
  const inst = ctx.instruments.get(instrumentId);
  const fair = ctx.prices.latest(instrumentId, date, staleDaysFor(inst?.kind, ctx.staleDays ?? DEFAULT_STALE_DAYS));
  if (!fair) return null;
  const rate = lotCurrency === fair.currency ? null : ctx.fx.rate(lotCurrency, fair.currency, date);
  if (lotCurrency !== fair.currency && rate === null) return null;
  let amount = ZERO;
  for (const lot of lots) {
    if (lot.strike === undefined || lot.strike === null) return null;
    const strike = rate === null ? lot.strike : lot.strike.times(rate);
    const each = fair.price.minus(strike);
    if (each.gt(0)) amount = amount.plus(each.times(lot.quantity));
  }
  return { amount, currency: fair.currency, date: fair.date, stale: fair.stale };
}

function classify(pos: Position, ctx: ValuationContext): Classification {
  const account = ctx.accounts.get(pos.accountId);
  const accountType = account?.type ?? FALLBACK_ACCOUNT_TYPE;
  // Cash follows its account (bank cash and card balances are net-worth-only); a holding is an
  // investment wherever it sits, including an FD reconstructed inside a bank account.
  const isPortfolio = PORTFOLIO_ACCOUNT_TYPES.has(accountType) || pos.instrumentId !== null;
  // an account valued as a whole is one class and its own country's, whatever it holds and on every day, as its flows are
  const whole = ctx.wholeAccountClass?.get(pos.accountId);
  if (whole !== undefined) {
    const instrument = pos.instrumentId === null ? null : (ctx.instruments.get(pos.instrumentId) ?? null);
    return {
      assetClass: whole,
      subClass: instrument ? (instrument.subClass ?? instrument.kind) : accountType,
      geography: geographyForCountry(account?.country),
      liquidity: instrument?.liquidity ?? liquidityForAccount(accountType),
      accountType,
      isPortfolio,
      instrument,
    };
  }
  if (pos.instrumentId === null) {
    const assetClass = cashClassForAccount(accountType);
    return {
      assetClass,
      subClass: assetClass === "cash" ? pos.currency : accountType,
      geography: geographyForCountry(account?.country),
      liquidity: assetClass === "debt" ? liquidityForAccount(accountType) : "liquid",
      accountType,
      isPortfolio,
      instrument: null,
    };
  }
  const instrument = ctx.instruments.get(pos.instrumentId) ?? null;
  if (!instrument) {
    return {
      assetClass: defaultAssetClassForAccount(accountType),
      subClass: null,
      geography: geographyForCountry(account?.country),
      liquidity: liquidityForAccount(accountType),
      accountType,
      isPortfolio,
      instrument: null,
    };
  }
  return {
    assetClass: holdingClass(instrument, ctx),
    subClass: instrument.subClass ?? instrument.kind,
    geography: instrument.geography,
    liquidity: instrument.liquidity,
    accountType,
    isPortfolio,
    instrument,
  };
}

// -- Memo ----------------------------------------------------------------------

interface ValueMemo {
  price: Dec | null;
  quantity: Dec | null;
  valueNative: Dec | null;
  rate: Dec | null;
  /** The native value `valueInr` was computed from. Kept apart from `valueNative`, which `multiply` overwrites first. */
  baseOf: Dec | null;
  valueInr: Dec | null;
}

/** Per-position-key cache. Decimal objects are immutable, so identity checks tell us when nothing changed. */
export class ValuationMemo {
  readonly classes = new Map<string, Classification>();
  readonly values = new Map<string, ValueMemo>();

  value(key: string): ValueMemo {
    let m = this.values.get(key);
    if (!m) {
      m = { price: null, quantity: null, valueNative: null, rate: null, baseOf: null, valueInr: null };
      this.values.set(key, m);
    }
    return m;
  }
}

function classification(pos: Position, ctx: ValuationContext): Classification {
  const memo = ctx.memo;
  if (!memo) return classify(pos, ctx);
  let c = memo.classes.get(pos.key);
  if (!c) {
    c = classify(pos, ctx);
    memo.classes.set(pos.key, c);
  }
  return c;
}

function multiply(price: Dec, quantity: Dec, m: ValueMemo | null): Dec {
  if (m && m.price === price && m.quantity === quantity && m.valueNative) return m.valueNative;
  const v = price.times(quantity);
  if (m) {
    m.price = price;
    m.quantity = quantity;
    m.valueNative = v;
  }
  return v;
}

function toBase(valueNative: Dec, currency: string, date: IsoDate, ctx: ValuationContext, m: ValueMemo | null): Dec | null {
  if (currency === ctx.baseCurrency) return valueNative;
  const rate = ctx.fx.rate(currency, ctx.baseCurrency, date);
  if (rate === null) return null;
  if (m && m.rate === rate && m.baseOf === valueNative && m.valueInr) return m.valueInr;
  const v = valueNative.times(rate);
  if (m) {
    m.rate = rate;
    m.baseOf = valueNative;
    m.valueInr = v;
  }
  return v;
}

/** The exchange rate a value in `currency` was converted at on `date`: its date, and whether it is older than the window allows. */
function fxUsed(valueInr: Dec | null, currency: string, date: IsoDate, ctx: ValuationContext): { fxStale: boolean; fxDate: IsoDate | null } {
  if (valueInr === null || currency === ctx.baseCurrency) return { fxStale: false, fxDate: null };
  const p = ctx.fx.latest(currency, ctx.baseCurrency, date);
  return { fxStale: ctx.fx.stale(currency, ctx.baseCurrency, date, ctx.staleDays ?? DEFAULT_STALE_DAYS), fxDate: p?.date ?? null };
}

// -- Valuation ---------------------------------------------------------------

/**
 * `instruments.identifiers` key of a broker's cash sweep (its overnight fund): money parked a rupee a unit and held outside
 * the demat account. What was put in is its value, exactly, so it is priced, never a holding carried at cost for want of a price.
 */
export const CASH_SWEEP = "sweep";

/**
 * What a holding of an account is marked at on `date`, picked as the valuation picks it: the newer of its latest valuation and
 * its latest price, the valuation when both are of one day (`manualValued` no longer orders them). A
 * price is the latest on or before the day, or for a kind valued by estimates the one that
 * stands for the day. A valuation is of the units held on its own date (`units`): `heldOn`, the units held at the end of
 * `date`, stands in when those are unknown or none. Null when neither exists (the holding is then counted at cost).
 */
type HoldingMark =
  | { kind: "price"; price: Dec; source: string; date: IsoDate; stale: boolean; currency: string }
  | { kind: "valuation"; value: Dec; units: Dec | null; date: IsoDate; stale: boolean; currency: string };

function holdingMark(ctx: ValuationContext, accountId: string, instrumentId: string, date: IsoDate): HoldingMark | null {
  const inst = ctx.instruments.get(instrumentId);
  const staleDays = ctx.staleDays ?? DEFAULT_STALE_DAYS;
  const fromPrice = (): HoldingMark | null => {
    const days = staleDaysFor(inst?.kind, staleDays);
    const p = valuedByEstimates(inst?.kind) ? ctx.prices.estimate(instrumentId, date, days) : ctx.prices.latest(instrumentId, date, days);
    return p ? { kind: "price", price: p.price, source: p.source, date: p.date, stale: p.stale, currency: p.currency } : null;
  };
  const fromValuation = (): HoldingMark | null => {
    const v = ctx.valuations.latest(accountId, instrumentId, date, staleDays);
    if (!v) return null;
    const then = ctx.unitsOn?.(accountId, instrumentId, v.date, date) ?? null;
    return { kind: "valuation", value: v.value, units: then !== null && then.gt(0) ? then : null, date: v.date, stale: v.stale, currency: v.currency };
  };
  // the newer figure wins, and a hand value on a tie: an old valuation typed by hand does
  // not outrank a price the app worked out or fetched since, nor an old price a valuation typed since. Days only, so the pick
  // is the same whatever order the rows were written in.
  const price = fromPrice();
  const valuation = fromValuation();
  if (!price || !valuation) return valuation ?? price;
  return price.date > valuation.date ? price : valuation;
}

/**
 * What `quantity` units of a holding in an account are worth on `date`, in the currency returned: the value the valuation gives
 * them that day (`valueOne` and this share `holdingMark`), a price times the units, a valuation scaled to the units. Null when
 * nothing marks the holding that day. Units that arrive or leave in kind are counted at this (analytics/flows.ts), so the day
 * adds exactly what the valuation then shows for them.
 */
export function unitsWorthOn(ctx: ValuationContext, accountId: string, instrumentId: string, quantity: Dec, date: IsoDate): { amount: Dec; currency: string } | null {
  const mark = holdingMark(ctx, accountId, instrumentId, date);
  if (!mark) return null;
  if (mark.kind === "price") return { amount: mark.price.times(quantity), currency: mark.currency };
  // a valuation of units unknown on its date is of the holding as it stands at the end of the day, as `valueOne` reads it
  const of = mark.units ?? ctx.unitsOn?.(accountId, instrumentId, date, date) ?? null;
  if (of === null || !of.gt(0)) return null;
  return { amount: mark.value.times(quantity).div(of), currency: mark.currency };
}

function valueOne(pos: Position, date: IsoDate, ctx: ValuationContext): ValuedPosition {
  const cls = classification(pos, ctx);
  const m = ctx.memo ? ctx.memo.value(pos.key) : null;

  let valueNative: Dec | null = null;
  let priceNative: Dec | null = null;
  let priceDate: IsoDate | null = null;
  let currency = pos.currency;
  let stale = false;
  let valuedBy: ValuedBy | null = pos.instrumentId === null ? null : { kind: "none", date: null, stale: false };

  if (pos.instrumentId === null) {
    valueNative = pos.quantity;
  } else if (cls.instrument?.kind === "option_grant") {
    // vested options: their intrinsic value, never the share's price times the options
    const worth = pos.quantity.gt(0) ? vestedOptionsWorth(ctx, pos.instrumentId, pos.lots, pos.currency, date) : null;
    if (worth) {
      valueNative = worth.amount;
      currency = worth.currency;
      priceDate = worth.date;
      stale = worth.stale;
      valuedBy = { kind: "price", date: worth.date, stale: worth.stale };
    }
  } else {
    const mark = holdingMark(ctx, pos.accountId, pos.instrumentId, date);
    if (mark) {
      priceDate = mark.date;
      stale = mark.stale;
      currency = mark.currency;
      valuedBy = { kind: mark.kind === "price" && mark.source === ACCRUAL_SOURCE ? "accrual" : mark.kind, date: mark.date, stale: mark.stale };
      if (mark.kind === "price") {
        priceNative = mark.price;
        valueNative = multiply(mark.price, pos.quantity, m);
      } else {
        // a valuation is of the units held on its date: units sold or bought since change the holding's value with them
        valueNative = mark.units !== null && !mark.units.eq(pos.quantity) ? mark.value.times(pos.quantity).div(mark.units) : mark.value;
      }
    }
  }

  // Before the first price or valuation, a holding is worth what was paid for it, not nothing: money paid into a
  // fund a week before its first NAV has not vanished. Flagged unpriced so the health list still says so.
  let atCost = false;
  if (valueNative === null && pos.instrumentId !== null && pos.quantity.gt(0) && pos.costMixed && pos.costInr?.gt(0)) {
    // lots paid in currencies that cannot be put in one: what they cost in rupees
    valueNative = pos.costInr;
    currency = ctx.baseCurrency;
    atCost = cls.instrument?.identifiers?.[CASH_SWEEP] === undefined;
  } else if (valueNative === null && pos.instrumentId !== null && pos.quantity.gt(0) && pos.costNative.gt(0)) {
    valueNative = pos.costNative;
    currency = pos.currency;
    atCost = cls.instrument?.identifiers?.[CASH_SWEEP] === undefined;
  }

  if (atCost) valuedBy = { kind: "cost", date: null, stale: false };
  // the overnight fund's rupee a unit (CASH_SWEEP): priced, on no particular day
  else if (valueNative !== null && valuedBy?.kind === "none") valuedBy = { kind: "price", date: null, stale: false };

  const valueInr = valueNative === null ? null : toBase(valueNative, currency, date, ctx, m);
  // a value converted at an old exchange rate is no more current than one at an old price
  const fx = fxUsed(valueInr, currency, date, ctx);
  if (fx.fxStale) stale = true;
  return {
    position: pos,
    valueNative,
    valueInr,
    priceNative,
    priceDate,
    currency,
    valuedBy,
    stale,
    ...fx,
    unpriced: valueInr === null || atCost,
    atCost,
    assetClass: cls.assetClass,
    subClass: cls.subClass,
    geography: cls.geography,
    liquidity: cls.liquidity,
    accountType: cls.accountType,
    isPortfolio: cls.isPortfolio,
    accountLevel: false,
  };
}

/**
 * One synthetic row for an account with an account-level valuation: latest valuation ≤ date,
 * rolled forward by external cash flows (DEPOSIT/WITHDRAWAL/CARD_*) after the valuation date.
 */
function valueAccountLevel(
  accountId: string,
  overridden: readonly Position[],
  v: ValuationPoint,
  date: IsoDate,
  ctx: ValuationContext,
): ValuedPosition | null {
  const account = ctx.accounts.get(accountId);
  const accountType = account?.type ?? FALLBACK_ACCOUNT_TYPE;
  const adjustment = ctx.cashFlows.netBetween(accountId, v.currency, v.date, date);
  // A liability account's valuation is the amount owed (statement balance), so it enters as a negative value.
  const base = LIABILITY_ACCOUNT_TYPES.has(accountType) ? v.value.abs().neg() : v.value;
  const valueNative = adjustment.isZero() ? base : base.plus(adjustment);
  if (valueNative.isZero() && overridden.length === 0) return null;

  // Asset class: the account's one class; without the context's map, the overridden instruments' class when unanimous,
  // else the account-type default.
  let assetClass: AssetClass | null = ctx.wholeAccountClass?.get(accountId) ?? null;
  const fixed = assetClass !== null;
  let costNative = ZERO;
  let costInr: Dec | null = overridden.length === 0 ? null : ZERO;
  for (const p of overridden) {
    if (p.currency === v.currency) costNative = costNative.plus(p.costNative);
    costInr = costInr !== null && p.costInr !== null ? costInr.plus(p.costInr) : null;
    if (p.instrumentId === null || fixed) continue;
    const inst = ctx.instruments.get(p.instrumentId);
    if (!inst) continue;
    if (assetClass === null) assetClass = inst.assetClass;
    else if (assetClass !== inst.assetClass) {
      assetClass = null;
      break;
    }
  }
  assetClass ??= defaultAssetClassForAccount(accountType);

  const valueInr = toBase(valueNative, v.currency, date, ctx, null);
  const fx = fxUsed(valueInr, v.currency, date, ctx);
  const stale = v.stale || fx.fxStale;
  return {
    position: {
      key: `${accountId}|valuation`,
      accountId,
      instrumentId: null,
      currency: v.currency,
      quantity: valueNative,
      lots: [],
      costNative,
      costInr,
      realizedNative: ZERO,
    },
    valueNative,
    valueInr,
    priceNative: null,
    priceDate: v.date,
    currency: v.currency,
    valuedBy: { kind: "valuation", date: v.date, stale: v.stale },
    stale,
    ...fx,
    unpriced: valueInr === null,
    assetClass,
    subClass: accountType,
    geography: geographyForCountry(account?.country),
    liquidity: liquidityForAccount(accountType),
    accountType,
    isPortfolio: PORTFOLIO_ACCOUNT_TYPES.has(accountType),
    accountLevel: true,
    atCost: false,
  };
}

/**
 * Value every non-zero position on `date`. Accounts with an account-level valuation on/before `date`
 * are collapsed into one synthetic row (also emitted for such accounts that have no positions at all).
 */
export function valuePositions(positions: readonly Position[], date: IsoDate, ctx: ValuationContext): ValuedPosition[] {
  const staleDays = ctx.staleDays ?? DEFAULT_STALE_DAYS;
  const out: ValuedPosition[] = [];
  const accountLevel = new Map<string, { v: ValuationPoint; positions: Position[] }>();
  const noAccountLevel = new Set<string>();

  for (const pos of positions) {
    if (pos.quantity.isZero()) continue;
    if (ctx.valuations.hasAccountLevel(pos.accountId)) {
      let entry = accountLevel.get(pos.accountId);
      if (!entry && !noAccountLevel.has(pos.accountId)) {
        const v = ctx.valuations.latest(pos.accountId, null, date, staleDays);
        if (v) {
          entry = { v, positions: [] };
          accountLevel.set(pos.accountId, entry);
        } else {
          noAccountLevel.add(pos.accountId);
        }
      }
      if (entry) {
        entry.positions.push(pos);
        continue;
      }
    }
    out.push(valueOne(pos, date, ctx));
  }

  for (const accountId of ctx.valuations.accountLevelAccounts()) {
    if (accountLevel.has(accountId) || noAccountLevel.has(accountId)) continue;
    const v = ctx.valuations.latest(accountId, null, date, staleDays);
    if (v) accountLevel.set(accountId, { v, positions: [] });
  }
  for (const [accountId, entry] of accountLevel) {
    const row = valueAccountLevel(accountId, entry.positions, entry.v, date, ctx);
    if (row) out.push(row);
  }
  return out;
}

/**
 * What each holding of each instrument is valued by on `date`, by instrument: a holding in an account valued as a whole is
 * valued by that account's value.
 */
export function valuedByInstrument(positions: readonly Position[], date: IsoDate, ctx: ValuationContext): Map<string, { position: Position; by: ValuedBy }[]> {
  const own = new Map<string, ValuedBy>();
  const whole = new Map<string, ValuedBy>();
  for (const v of valuePositions(positions, date, ctx)) {
    if (v.valuedBy) (v.accountLevel ? whole : own).set(v.accountLevel ? v.position.accountId : v.position.key, v.valuedBy);
  }
  const out = new Map<string, { position: Position; by: ValuedBy }[]>();
  for (const position of positions) {
    if (position.instrumentId === null || position.quantity.isZero()) continue;
    const by = own.get(position.key) ?? whole.get(position.accountId);
    if (!by) continue;
    const list = out.get(position.instrumentId);
    if (list) list.push({ position, by });
    else out.set(position.instrumentId, [{ position, by }]);
  }
  return out;
}

/** The one to speak of when an instrument is held in several accounts: one with no value first, then an old one. */
export function weakestValue(all: readonly ValuedBy[]): ValuedBy | null {
  const rank = (b: ValuedBy) => (b.kind === "none" ? 0 : b.kind === "cost" ? 1 : b.stale ? 2 : 3);
  return [...all].sort((a, b) => rank(a) - rank(b) || (a.date ?? "").localeCompare(b.date ?? ""))[0] ?? null;
}

/** Rows that change units without money moving: what a valuation's units are carried through. */
const CORPORATE_TYPES: ReadonlySet<string> = new Set(["SPLIT", "BONUS", "CORP_ACTION"]);

/**
 * The index of one list of prices, made once however many figures are worked out from that list: a page asks for several,
 * and the prices are by far the longest list. A list that has grown since is indexed again.
 */
const priceIndexes = new WeakMap<object, { length: number; index: PriceIndex }>();
function priceIndexOf(rows: EngineInput["prices"]): PriceIndex {
  const had = priceIndexes.get(rows);
  if (had && had.length === rows.length) return had.index;
  const index = new PriceIndex(rows);
  priceIndexes.set(rows, { length: rows.length, index });
  return index;
}

/** Build indexes and lookup maps once from raw rows. */
export function buildValuationContext(input: EngineInput): ValuationContext {
  const ctx: ValuationContext = {
    instruments: new Map(input.instruments.map((i) => [i.id, i])),
    accounts: new Map(input.accounts.map((a) => [a.id, a])),
    prices: priceIndexOf(input.prices),
    fx: new FxIndex(input.fxRates),
    valuations: new ValuationIndex(input.valuations),
    cashFlows: new AccountCashFlowIndex(input.transactions),
    baseCurrency: input.baseCurrency ?? "INR",
  };
  if (input.staleDays !== undefined) ctx.staleDays = input.staleDays;
  if (input.esopVestedInNetWorth !== undefined) ctx.esopVestedInNetWorth = input.esopVestedInNetWorth;
  ctx.wholeAccountClass = wholeAccountClasses(ctx, input.transactions);
  // units held on a valuation's date, from the account's own rows (valuations are few: computed when asked, remembered)
  const byAccount = new Map<string, Transaction[]>();
  for (const t of input.transactions) {
    const rows = byAccount.get(t.accountId);
    if (rows) rows.push(t);
    else byAccount.set(t.accountId, [t]);
  }
  const units = new Map<string, Dec | null>();
  ctx.unitsOn = (accountId, instrumentId, date, asOf) => {
    // the valuation day's holding, and after it only what changes units without money: a split, a bonus, a corporate action
    const key = `${accountId}|${instrumentId}|${date}|${asOf}`;
    if (!units.has(key)) {
      const rows = (byAccount.get(accountId) ?? []).filter((t) => t.tradeDate <= date || (t.instrumentId === instrumentId && CORPORATE_TYPES.has(t.type)));
      units.set(key, buildPositionBook(rows, asOf).get(instrumentKey(accountId, instrumentId))?.quantity ?? null);
    }
    return units.get(key)!;
  };
  return ctx;
}
