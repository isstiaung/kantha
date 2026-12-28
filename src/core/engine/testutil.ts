// Row factories for engine tests: sane defaults, override what matters.

import type { Account, FxRate, Instrument, Price, Transaction, Valuation } from "@/core/db/schema";
import { D, type Decimal } from "@/core/model/decimal";
import type { IsoDate } from "@/core/model/dates";

export type Num = Decimal.Value;

export const NOW = "2026-01-01T00:00:00.000Z";

let seq = 0;
export function nextId(prefix: string): string {
  return `${prefix}${++seq}`;
}

export function byId<T extends { id: string }>(rows: readonly T[]): Map<string, T> {
  return new Map(rows.map((r) => [r.id, r]));
}

export function mkAccount(o: Partial<Account> = {}): Account {
  return {
    id: nextId("acc"),
    name: "Account",
    institution: "Inst",
    type: "broker",
    currency: "INR",
    country: "IN",
    status: "active",
    openedAt: null,
    closedAt: null,
    identifiers: {},
    notes: null,
    createdAt: NOW,
    updatedAt: NOW,
    ...o,
  };
}

export function mkInstrument(o: Partial<Instrument> = {}): Instrument {
  return {
    id: nextId("ins"),
    kind: "equity",
    name: "Instrument",
    symbol: null,
    isin: null,
    exchange: null,
    currency: "INR",
    assetClass: "equity",
    subClass: null,
    geography: "india",
    liquidity: "liquid",
    identifiers: {},
    priceSource: null,
    manualValued: false,
    notes: null,
    createdAt: NOW,
    updatedAt: NOW,
    ...o,
  };
}

export type TxnInput = Partial<Omit<Transaction, "quantity" | "price" | "amount" | "fees" | "taxes" | "fxRateToInr">> & {
  quantity?: Num | null;
  price?: Num | null;
  amount?: Num;
  fees?: Num;
  taxes?: Num;
  fxRateToInr?: Num | null;
};

export function mkTxn(o: TxnInput = {}): Transaction {
  const { quantity, price, amount, fees, taxes, fxRateToInr, ...rest } = o;
  return {
    id: nextId("t"),
    accountId: "acc1",
    instrumentId: null,
    type: "DEPOSIT",
    tradeDate: "2024-01-01",
    tradeAt: null,
    quantity: quantity == null ? null : D(quantity),
    price: price == null ? null : D(price),
    amount: D(amount ?? 0),
    fees: D(fees ?? 0),
    taxes: D(taxes ?? 0),
    currency: "INR",
    fxRateToInr: fxRateToInr == null ? null : D(fxRateToInr),
    narration: null,
    notes: null,
    groupId: null,
    flowClass: null,
    importBatchId: null,
    sourceRowHash: null,
    raw: null,
    createdAt: NOW,
    ...rest,
  };
}

/** BUY `quantity` @ `price`; amount = quantity × price. */
export function buy(accountId: string, instrumentId: string, tradeDate: IsoDate, quantity: Num, price: Num, extra: TxnInput = {}) {
  return mkTxn({ accountId, instrumentId, type: "BUY", tradeDate, quantity, price, amount: D(quantity).times(price), ...extra });
}

/** SELL `quantity` @ `price`; amount = quantity × price. */
export function sell(accountId: string, instrumentId: string, tradeDate: IsoDate, quantity: Num, price: Num, extra: TxnInput = {}) {
  return mkTxn({ accountId, instrumentId, type: "SELL", tradeDate, quantity, price, amount: D(quantity).times(price), ...extra });
}

export function deposit(accountId: string, tradeDate: IsoDate, amount: Num, extra: TxnInput = {}) {
  return mkTxn({ accountId, type: "DEPOSIT", tradeDate, amount, ...extra });
}

export function withdrawal(accountId: string, tradeDate: IsoDate, amount: Num, extra: TxnInput = {}) {
  return mkTxn({ accountId, type: "WITHDRAWAL", tradeDate, amount, ...extra });
}

export function mkPrice(instrumentId: string, date: IsoDate, price: Num, currency = "INR"): Price {
  return { instrumentId, date, price: D(price), currency, source: "test" };
}

export function mkFx(base: string, quote: string, date: IsoDate, rate: Num): FxRate {
  return { base, quote, date, rate: D(rate), source: "test" };
}

export function mkValuation(o: Partial<Omit<Valuation, "value">> & { accountId: string; date: IsoDate; value: Num }): Valuation {
  const { value, ...rest } = o;
  return {
    id: nextId("v"),
    instrumentId: null,
    currency: "INR",
    note: null,
    createdAt: NOW,
    ...rest,
    value: D(value),
  };
}

/** `n` consecutive ISO dates starting at `from`. */
export function datesFrom(from: IsoDate, n: number): IsoDate[] {
  const out: IsoDate[] = [];
  const d = new Date(from + "T00:00:00Z");
  for (let i = 0; i < n; i++) {
    out.push(d.toISOString().slice(0, 10));
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return out;
}
