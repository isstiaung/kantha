// What a bank debit says of an outward remittance: the foreign amount and the rate it was bought at
// ("RFX 123456ABC01234 USD100.0@80": 100 dollars at 80 rupees, 8,000 debited). Pure: shared by the Transfers page's
// "Which account?" list, the other side the owner creates from it, To settle, and the charge rule.

import type { Account, Transaction } from "@/core/db/schema";
import type { IsoDate } from "@/core/model/dates";
import { D, type Dec } from "@/core/model/decimal";
import type { AccountType } from "@/core/model/enums";

/** Currencies a bank prints on an outward remittance. */
const FOREIGN = ["USD", "EUR", "GBP", "SGD", "AED", "AUD", "CAD", "CHF", "JPY", "HKD", "NZD", "SEK", "NOK", "DKK", "SAR", "QAR", "KWD", "MYR", "THB", "CNY", "ZAR"];
export const REMIT_RE = new RegExp(String.raw`\b(${FOREIGN.join("|")})\s?(\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?)\s?@\s?(\d+(?:\.\d+)?)(?![\d.])`);
/** Accounts a remittance can arrive in: a broker's or a platform's, kept in the foreign currency. */
export const REMITTANCE_TARGET_TYPES: ReadonlySet<AccountType> = new Set(["broker", "bond_platform", "fd_platform"]);
/** The bank's money and the printed amount × rate agree to within this share (rounding of the rate). */
const AGREE = D("0.01");

export interface Remittance {
  currency: string;
  amount: Dec;
  rate: Dec;
}

/** The foreign amount and rate a debit prints, when they make up what was debited; null otherwise. */
export function remittanceOf(t: Pick<Transaction, "narration" | "amount" | "currency">): Remittance | null {
  const m = REMIT_RE.exec(t.narration ?? "");
  if (!m || m[1] === t.currency) return null;
  const amount = D(m[2]!.replace(/,/g, ""));
  const rate = D(m[3]!);
  if (amount.isZero() || rate.isZero()) return null;
  if (amount.times(rate).minus(t.amount).abs().gt(t.amount.abs().times(AGREE))) return null;
  return { currency: m[1]!, amount, rate };
}

/** The narration of the deposit the owner creates from a remittance. */
export const remittanceNarration = (r: Remittance): string => `${r.currency} ${r.amount.toFixed()} remitted at ${r.rate.toFixed()}`;

/** Whether the account was open on the day. */
export const openOn = (a: Pick<Account, "openedAt" | "closedAt">, date: IsoDate): boolean => (a.openedAt === null || a.openedAt <= date) && (a.closedAt === null || a.closedAt >= date);

/** The accounts a remittance from `from` could have arrived in: brokers and platforms kept in its currency, open that day. */
export function remittanceTargets(r: Remittance, from: Pick<Account, "id">, date: IsoDate, accounts: readonly Account[]): Account[] {
  return accounts.filter((o) => o.id !== from.id && REMITTANCE_TARGET_TYPES.has(o.type) && o.currency === r.currency && openOn(o, date));
}
