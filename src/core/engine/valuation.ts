// Values positions on a date in native currency and INR, and classifies them for slicing.
// Pure TS: no DB, no Tauri, no DOM.

import type { Account, FxRate, Instrument, Price, Transaction, Valuation } from "@/core/db/schema";
import { ZERO, type Dec } from "@/core/model/decimal";
import type { IsoDate } from "@/core/model/dates";
import {
  LIABILITY_ACCOUNT_TYPES,
  PORTFOLIO_ACCOUNT_TYPES,
  type AccountType,
  type AssetClass,
  type Geography,
  type Liquidity,
} from "@/core/model/enums";
import { DEFAULT_STALE_DAYS, FxIndex, PriceIndex, ValuationIndex, estimatesCarryBack, lastIndexLE, staleDaysFor, type ValuationPoint } from "./market";
import { buildPositionBook, instrumentKey, type Position } from "./positions";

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
  stale: boolean;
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

/** Asset class of an account valued as a whole (no instrument breakdown). */
export function defaultAssetClassForAccount(type: AccountType): AssetClass {
  switch (type) {
    case "credit_card":
      return "liability";
    case "bank":
      return "cash";
    case "physical":
      return "gold";
    case "property":
      return "real_estate";
    case "epf":
    case "ppf":
    case "nps":
    case "fd_platform":
    case "bond_platform":
      return "debt";
    case "broker":
    case "mf_folio_set":
    case "esop_plan":
      return "equity";
    default:
      return "cash";
  }
}

function liquidityForAccount(type: AccountType): Liquidity {
  switch (type) {
    case "epf":
    case "ppf":
    case "nps":
    case "esop_plan":
      return "locked";
    case "physical":
    case "property":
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
    const liability = LIABILITY_ACCOUNT_TYPES.has(accountType);
    return {
      assetClass: liability ? "liability" : "cash",
      subClass: liability ? accountType : pos.currency,
      geography: geographyForCountry(account?.country),
      liquidity: "liquid",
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
    assetClass: instrument.assetClass,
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

// -- Valuation ---------------------------------------------------------------

/**
 * `instruments.identifiers` key of a broker's cash sweep (its overnight fund): money parked a rupee a unit and held outside
 * the demat account. What was put in is its value, exactly, so it is priced, never a holding carried at cost for want of a price.
 */
export const CASH_SWEEP = "sweep";

/**
 * The price a unit of an instrument is valued at on `date`, as `valueOne` picks it: the latest price on or before the day, or
 * for a kind whose estimates carry back (a property) the estimate that stands for the day. Null when it has no price
 * for the day (it is then counted at cost). Units that arrive in kind are counted at this, so the day they arrive adds
 * what they are worth and no gain (analytics/flows.ts).
 */
export function unitPriceOn(ctx: ValuationContext, instrumentId: string, date: IsoDate): { price: Dec; currency: string } | null {
  const kind = ctx.instruments.get(instrumentId)?.kind;
  const days = staleDaysFor(kind, ctx.staleDays ?? DEFAULT_STALE_DAYS);
  const p = estimatesCarryBack(kind) ? ctx.prices.estimate(instrumentId, date, days) : ctx.prices.latest(instrumentId, date, days);
  return p ? { price: p.price, currency: p.currency } : null;
}

function valueOne(pos: Position, date: IsoDate, ctx: ValuationContext): ValuedPosition {
  const cls = classification(pos, ctx);
  const m = ctx.memo ? ctx.memo.value(pos.key) : null;
  const staleDays = ctx.staleDays ?? DEFAULT_STALE_DAYS;

  let valueNative: Dec | null = null;
  let priceNative: Dec | null = null;
  let priceDate: IsoDate | null = null;
  let currency = pos.currency;
  let stale = false;

  if (pos.instrumentId === null) {
    valueNative = pos.quantity;
  } else {
    const id = pos.instrumentId;
    const priceStaleDays = staleDaysFor(cls.instrument?.kind, staleDays);
    const fromPrice = (): boolean => {
      const p = estimatesCarryBack(cls.instrument?.kind) ? ctx.prices.estimate(id, date, priceStaleDays) : ctx.prices.latest(id, date, priceStaleDays);
      if (!p) return false;
      priceNative = p.price;
      priceDate = p.date;
      stale = p.stale;
      currency = p.currency;
      valueNative = multiply(p.price, pos.quantity, m);
      return true;
    };
    const fromValuation = (): boolean => {
      const v = ctx.valuations.latest(pos.accountId, id, date, staleDays);
      if (!v) return false;
      priceDate = v.date;
      stale = v.stale;
      currency = v.currency;
      // a valuation is of the units held on its date: units sold or bought since change the holding's value with them
      const then = ctx.unitsOn?.(pos.accountId, id, v.date, date) ?? null;
      valueNative = then !== null && then.gt(0) && !then.eq(pos.quantity) ? v.value.times(pos.quantity).div(then) : v.value;
      return true;
    };
    if (cls.instrument?.manualValued) fromValuation() || fromPrice();
    else fromPrice() || fromValuation();
  }

  // Before the first price or valuation, a holding is worth what was paid for it, not nothing: money paid into a
  // fund a week before its first NAV has not vanished. Flagged unpriced so the health list still says so.
  let atCost = false;
  if (valueNative === null && pos.instrumentId !== null && pos.quantity.gt(0) && pos.costNative.gt(0)) {
    valueNative = pos.costNative;
    currency = pos.currency;
    atCost = cls.instrument?.identifiers?.[CASH_SWEEP] === undefined;
  }

  const valueInr = valueNative === null ? null : toBase(valueNative, currency, date, ctx, m);
  // a value converted at an old exchange rate is no more current than one at an old price
  if (valueInr !== null && ctx.fx.stale(currency, ctx.baseCurrency, date, staleDays)) stale = true;
  return {
    position: pos,
    valueNative,
    valueInr,
    priceNative,
    priceDate,
    currency,
    stale,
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
  const stale = v.stale || (valueInr !== null && ctx.fx.stale(v.currency, ctx.baseCurrency, date, ctx.staleDays ?? DEFAULT_STALE_DAYS));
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
    stale,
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

/** Build indexes and lookup maps once from raw rows. */
/** Rows that change units without money moving: what a valuation's units are carried through. */
const CORPORATE_TYPES: ReadonlySet<string> = new Set(["SPLIT", "BONUS", "CORP_ACTION"]);

export function buildValuationContext(input: EngineInput): ValuationContext {
  const ctx: ValuationContext = {
    instruments: new Map(input.instruments.map((i) => [i.id, i])),
    accounts: new Map(input.accounts.map((a) => [a.id, a])),
    prices: new PriceIndex(input.prices),
    fx: new FxIndex(input.fxRates),
    valuations: new ValuationIndex(input.valuations),
    cashFlows: new AccountCashFlowIndex(input.transactions),
    baseCurrency: input.baseCurrency ?? "INR",
  };
  if (input.staleDays !== undefined) ctx.staleDays = input.staleDays;
  ctx.wholeAccountClass = wholeAccountClasses(ctx, input.transactions);
  // units held on a valuation's date, from the account's own rows (valuations are few: computed when asked, remembered)
  const byAccount = new Map<string, Transaction[]>();
  for (const t of input.transactions) byAccount.set(t.accountId, [...(byAccount.get(t.accountId) ?? []), t]);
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
