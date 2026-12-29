// Money in, per bank account, split by kind.
//
// For each bank account (type "bank" only) and each period, every row that adds cash to the account is counted at the cash it
// added, by the ledger's own sign conventions (enums.ts TRANSACTION_TYPES, as PositionBook applies them): an income row at
// amount − taxes, a cash DEPOSIT at its amount, a SELL or MATURITY at amount − fees − taxes, a FEE or TAX booked negative (a
// refund) at |amount|, and any other row whose cash effect is positive at that effect. Interest, a coupon or a dividend taken
// back (a row whose cash effect is negative) is netted inside its own column. Any other row that adds nothing (an in-kind
// arrival, a debit) is not counted.
//
// Buckets, by the row's type first and then by its transfer link:
//   Interest                INTEREST and COUPON (savings and deposit interest alike), net of any taken back
//   Dividends               DIVIDEND, net of any taken back
//   From your investments   SELL / MATURITY in the bank account, and a DEPOSIT linked as the in-leg of a transfer whose
//                           out-leg is in a portfolio account (PORTFOLIO_ACCOUNT_TYPES) or one for an asset valued by hand (a property)
//   From your own accounts  a DEPOSIT linked as the in-leg of a transfer whose out-leg is in another own account (a bank, a
//                           card), and a DEPOSIT the ledger marks as a transfer (flowClass "internal") with no link at all
//   Other money in          everything else that adds cash (salary, refunds, an unlinked deposit)
// A counterpart the app created for a transfer (raw.mirrorOf) is an ordinary row here and is bucketed by its link.
//
// Not counted, and reported so nothing is hidden:
//   - OPENING_BALANCE rows and the rows the app wrote to bridge or plug a balance (raw.impliedBalance, raw.adjustment);
//   - a payment that came back: a credit marked internal with no link, with a debit of the same amount and currency in
//     the same account, also marked internal with no link, dated up to REVERSAL_DAYS before it. That pair is the only marking
//     the ledger keeps for a reversal in a bank account (classifyReversals); a reversal the bank printed as a negative
//     withdrawal is read as an ordinary credit at import and carries no marking, so it stays in Other money in.
//
// Pure over accounts, transactions and links: the result depends on the rows alone, not on import order or row ids.

import type { Db } from "@/core/db/drizzle";
import { transferLinks, type Account, type Transaction, type TransferLink } from "@/core/db/schema";
import { ZERO, type Dec } from "@/core/model/decimal";
import { HAND_VALUED_ACCOUNT_TYPES, PORTFOLIO_ACCOUNT_TYPES } from "@/core/model/enums";
import { addDays, type IsoDate } from "@/core/model/dates";
import { t, type StringKey } from "@/strings";

export const CREDIT_BUCKETS = ["interest", "dividends", "investments", "ownAccounts", "other"] as const;
export type CreditBucket = (typeof CREDIT_BUCKETS)[number];

const CREDIT_BUCKET_KEY: Record<CreditBucket, StringKey> = {
  interest: "transactions.credits.bucket.interest",
  dividends: "transactions.credits.bucket.dividends",
  investments: "transactions.credits.bucket.investments",
  ownAccounts: "transactions.credits.bucket.ownAccounts",
  other: "transactions.credits.bucket.rest",
};
/** What a kind of money coming in is called. */
export const creditBucketLabel = (b: CreditBucket): string => t(CREDIT_BUCKET_KEY[b]);

/** A map of labels read when asked for, never when the module loads: the language is set after that. */
function labelsBy<K extends string, V>(keys: readonly K[], label: (k: K) => V): Record<K, V> {
  const out = {} as Record<K, V>;
  for (const k of keys) Object.defineProperty(out, k, { enumerable: true, get: () => label(k) });
  return out;
}

/** The same labels by kind, for the pages that read them as a map (`creditBucketLabel` is the one to call). */
export const CREDIT_BUCKET_LABELS: Record<CreditBucket, string> = labelsBy(CREDIT_BUCKETS, creditBucketLabel);

export interface CreditGroup {
  total: Dec;
  /** The rows counted, oldest first (ties by id), for a click-through to them. */
  txnIds: string[];
}

export const NOT_COUNTED_KINDS = ["balances", "reversals"] as const;
export type NotCountedKind = (typeof NOT_COUNTED_KINDS)[number];
const NOT_COUNTED_KEY: Record<NotCountedKind, StringKey> = {
  balances: "transactions.credits.notCounted.balances",
  reversals: "transactions.credits.notCounted.reversals",
};
/** What `count` credits of a kind that is not counted are called: "payment that came back", "payments that came back". */
export const notCountedLabel = (k: NotCountedKind, count: number): string => t(NOT_COUNTED_KEY[k], { count });
/** The same as a pair for one and for many, for the pages that read it so (`notCountedLabel` is the one to call). */
export const NOT_COUNTED_LABELS: Record<NotCountedKind, [one: string, many: string]> = labelsBy(NOT_COUNTED_KINDS, (k): [string, string] => [notCountedLabel(k, 1), notCountedLabel(k, 2)]);
/** The window for a payment that came back: a reversal is dated up to this many days after the payment it returns. */
export const REVERSAL_DAYS = 3;

export interface AccountCredits {
  accountId: string;
  /** The rows' currency: an account's own currency always has an entry; a row in another currency gets its own. */
  currency: string;
  buckets: Record<CreditBucket, CreditGroup>;
  /** Sum of the buckets. */
  total: Dec;
  txnIds: string[];
  /** Credits in the period that are not money in: opening balances and the app's balance plugs, and payments that came back. */
  notCounted: Record<NotCountedKind, CreditGroup>;
}

export interface CreditsInput {
  accounts: readonly Account[];
  transactions: readonly Transaction[];
  links: readonly Pick<TransferLink, "outTxnId" | "inTxnId">[];
  /** Inclusive, on the row's trade date. */
  from: IsoDate;
  to: IsoDate;
}

const rawOf = (t: Transaction) => (t.raw as Record<string, unknown> | null) ?? {};
const inKind = (t: Transaction) => t.instrumentId !== null && t.quantity !== null && !t.quantity.isZero();

/** What a row does to its account's cash, by the ledger's sign conventions (enums.ts); zero when it moves no cash. */
export function cashEffect(t: Transaction): Dec {
  switch (t.type) {
    case "DIVIDEND":
    case "INTEREST":
    case "COUPON":
      return t.amount.minus(t.taxes);
    case "SELL":
    case "MATURITY":
      return t.amount.minus(t.fees).minus(t.taxes);
    case "BUY":
      return t.amount.plus(t.fees).plus(t.taxes).neg();
    case "DEPOSIT":
      return inKind(t) ? ZERO : t.amount;
    case "WITHDRAWAL":
      return inKind(t) ? ZERO : t.amount.plus(t.fees).neg();
    case "FEE":
      return inKind(t) ? ZERO : t.amount.neg();
    case "TAX":
    case "CARD_SPEND":
      return t.amount.neg();
    case "CARD_PAYMENT":
      return t.amount;
    case "REWARD":
    case "OPENING_BALANCE":
      return t.instrumentId === null ? t.amount : ZERO;
    default:
      return ZERO;
  }
}

/** A row that is not money arriving: an opening balance, or a plug or adjustment the app wrote to reach a printed balance. */
export function isBalancePlug(t: Transaction): boolean {
  const raw = rawOf(t);
  return t.type === "OPENING_BALANCE" || raw.impliedBalance !== undefined || raw.adjustment !== undefined;
}

const emptyGroup = (): CreditGroup => ({ total: ZERO, txnIds: [] });
const emptyBuckets = (): Record<CreditBucket, CreditGroup> => ({
  interest: emptyGroup(),
  dividends: emptyGroup(),
  investments: emptyGroup(),
  ownAccounts: emptyGroup(),
  other: emptyGroup(),
});

const INCOME_TYPES = new Set<Transaction["type"]>(["INTEREST", "COUPON", "DIVIDEND"]);

/** Money in per bank account (type "bank") and currency over [from, to], split by kind. One entry per bank account at least. */
export function creditsByAccount(input: CreditsInput): AccountCredits[] {
  const accountById = new Map(input.accounts.map((a) => [a.id, a]));
  const txnById = new Map(input.transactions.map((t) => [t.id, t]));
  // every out-leg's account type each in-leg is linked to (a set, so the link order never matters), and every row in a link
  const linkedFrom = new Map<string, Set<Account["type"]>>();
  const linked = new Set<string>();
  for (const l of input.links) {
    linked.add(l.outTxnId).add(l.inTxnId);
    const out = txnById.get(l.outTxnId);
    const acc = out ? accountById.get(out.accountId) : undefined;
    if (!acc) continue;
    linkedFrom.set(l.inTxnId, (linkedFrom.get(l.inTxnId) ?? new Set()).add(acc.type));
  }
  const fromInvestments = (ty: Account["type"]) => PORTFOLIO_ACCOUNT_TYPES.has(ty) || HAND_VALUED_ACCOUNT_TYPES.has(ty);
  const bucketOf = (t: Transaction): CreditBucket => {
    switch (t.type) {
      case "INTEREST":
      case "COUPON":
        return "interest";
      case "DIVIDEND":
        return "dividends";
      case "SELL":
      case "MATURITY":
        return "investments";
      case "DEPOSIT": {
        const types = linkedFrom.get(t.id);
        if (types && types.size > 0) return [...types].some(fromInvestments) ? "investments" : "ownAccounts";
        // marked as a move between own accounts, its other side never linked (that account's statement not in the app)
        return t.flowClass === "internal" && !linked.has(t.id) ? "ownAccounts" : "other";
      }
      default:
        return "other";
    }
  };

  const banks = input.accounts.filter((a) => a.type === "bank");
  const bankIds = new Set(banks.map((a) => a.id));
  // the debits marked as having come back: internal, in no link, in a bank account
  const markedDebits = new Map<string, Transaction[]>();
  for (const t of input.transactions) {
    if (!bankIds.has(t.accountId) || t.flowClass !== "internal" || linked.has(t.id) || !cashEffect(t).lt(0)) continue;
    markedDebits.set(t.accountId, [...(markedDebits.get(t.accountId) ?? []), t]);
  }
  const isReversal = (t: Transaction) =>
    t.flowClass === "internal" &&
    !linked.has(t.id) &&
    (markedDebits.get(t.accountId) ?? []).some((d) => d.currency === t.currency && d.amount.eq(t.amount) && d.tradeDate <= t.tradeDate && d.tradeDate >= addDays(t.tradeDate, -REVERSAL_DAYS));

  const out = new Map<string, AccountCredits>();
  const entry = (accountId: string, currency: string): AccountCredits => {
    const k = `${accountId}|${currency}`;
    let e = out.get(k);
    if (!e) {
      e = { accountId, currency, buckets: emptyBuckets(), total: ZERO, txnIds: [], notCounted: { balances: emptyGroup(), reversals: emptyGroup() } };
      out.set(k, e);
    }
    return e;
  };
  for (const a of banks) entry(a.id, a.currency);
  const add = (g: CreditGroup, cash: Dec, id: string) => {
    g.total = g.total.plus(cash);
    g.txnIds.push(id);
  };

  const rows = input.transactions
    .filter((t) => bankIds.has(t.accountId) && t.tradeDate >= input.from && t.tradeDate <= input.to)
    .sort((x, y) => x.tradeDate.localeCompare(y.tradeDate) || x.id.localeCompare(y.id));
  for (const t of rows) {
    const cash = cashEffect(t);
    if (isBalancePlug(t)) {
      if (cash.gt(0)) add(entry(t.accountId, t.currency).notCounted.balances, cash, t.id);
      continue;
    }
    // income taken back is netted in its column; any other row counts only when it adds cash
    if (!(cash.gt(0) || (cash.lt(0) && INCOME_TYPES.has(t.type)))) continue;
    const e = entry(t.accountId, t.currency);
    if (cash.gt(0) && isReversal(t)) {
      add(e.notCounted.reversals, cash, t.id);
      continue;
    }
    add(e.buckets[bucketOf(t)], cash, t.id);
    e.total = e.total.plus(cash);
    e.txnIds.push(t.id);
  }
  // in the accounts' order, an account's own currency first
  const order = new Map(banks.map((a, i) => [a.id, i]));
  return [...out.values()].sort(
    (x, y) =>
      order.get(x.accountId)! - order.get(y.accountId)! ||
      Number(y.currency === accountById.get(y.accountId)!.currency) - Number(x.currency === accountById.get(x.accountId)!.currency) ||
      x.currency.localeCompare(y.currency),
  );
}

export const CREDIT_PERIODS = ["month", "fy", "lastFy", "custom"] as const;
export type CreditPeriod = (typeof CREDIT_PERIODS)[number];

const CREDIT_PERIOD_KEY: Record<CreditPeriod, StringKey> = {
  month: "transactions.credits.period.month",
  fy: "transactions.credits.period.fy",
  lastFy: "transactions.credits.period.lastFy",
  custom: "transactions.credits.period.custom",
};
/** What a period of the money-in view is called. */
export const creditPeriodLabel = (p: CreditPeriod): string => t(CREDIT_PERIOD_KEY[p]);
/** The same labels by period, for the pages that read them as a map (`creditPeriodLabel` is the one to call). */
export const CREDIT_PERIOD_LABELS: Record<CreditPeriod, string> = labelsBy(CREDIT_PERIODS, creditPeriodLabel);

/** The dates of a named period around `today` (a local date): a calendar month, or an Indian financial year (April to March). */
export function creditPeriodDates(period: Exclude<CreditPeriod, "custom">, today: IsoDate): { from: IsoDate; to: IsoDate } {
  const y = Number(today.slice(0, 4));
  const m = Number(today.slice(5, 7));
  if (period === "month") {
    const from = `${today.slice(0, 7)}-01`;
    const next = m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, "0")}-01`;
    return { from, to: addDays(next, -1) };
  }
  const fyStart = m >= 4 ? y : y - 1;
  const start = period === "fy" ? fyStart : fyStart - 1;
  return { from: `${start}-04-01`, to: `${start + 1}-03-31` };
}

/** Every transfer link, as stored: what `creditsByAccount` reads. */
export async function allTransferLinks(db: Db): Promise<TransferLink[]> {
  return db.select().from(transferLinks);
}
