// Outward remittances. A bank debit whose narration prints the foreign amount and the rate it was bought at
// ("RFX 123456ABC01234 USD200.0@80.00": 200 dollars at 80 rupees, 16,000 debited) is money sent abroad. It arrives as that
// currency in the owner's broker or platform account kept in it: when exactly one such account was open that day, the
// remittance becomes a deposit there (that currency, the printed amount, the printed rate as the row's own rate), and the
// Transfers page proposes the pair for the owner to confirm. Nothing is linked here; a pair the existing scoring clears is
// linked by Confirm all like any other. With no such account or several, the debit stays as it is and To settle lists it.
//
// The bank's charge for the same remittance (a debit the same day carrying the remittance's reference and "commission",
// "charges", "fee" or "GST") is a FEE.
//
// Derived, never decided: run after every import and on every open, the deposits follow their remittances (created, updated,
// removed), so the result is the same whichever file comes first and after Start over. A deposit is not made, and one made is
// removed, when the account's own cash statement covers that day (its own row is the money), when the owner rejected or unlinked
// the pair (the money went elsewhere), or when the bank row is linked to something else. Each deposit is named after its bank
// row's import hash, so a confirmation (transfer.confirm) or rejection finds it again on replay.

import { or, eq } from "drizzle-orm";
import type { Db } from "@/core/db/drizzle";
import { transferLinks, type Account, type Transaction } from "@/core/db/schema";
import { reconstructAfterLedgerChange } from "@/core/holdings/reconstruct";
import { addDays, type IsoDate } from "@/core/model/dates";
import { D, ZERO, type Dec } from "@/core/model/decimal";
import type { AccountType } from "@/core/model/enums";
import * as repo from "@/core/repo";
import type { OpenItem } from "@/core/settle/types";
import { isCovered } from "./coverage";
import { listDeclined, listRejectedPairs, loadStatementCoverage, rowIdentity, unlinkTransfer } from "./index";
import { isOutflowLeg } from "./match";

/** Currencies a bank prints on an outward remittance. */
const FOREIGN = ["USD", "EUR", "GBP", "SGD", "AED", "AUD", "CAD", "CHF", "JPY", "HKD", "NZD", "SEK", "NOK", "DKK", "SAR", "QAR", "KWD", "MYR", "THB", "CNY", "ZAR"];
const REMIT_RE = new RegExp(String.raw`\b(${FOREIGN.join("|")})\s?(\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?)\s?@\s?(\d+(?:\.\d+)?)(?![\d.])`);
const CHARGE_RE = /\b(commission|charges?|fees?|gst|service tax)\b/i;
/** Accounts a remittance can arrive in: a broker's or a platform's, kept in the foreign currency. */
export const REMITTANCE_TARGET_TYPES: ReadonlySet<AccountType> = new Set(["broker", "bond_platform", "fd_platform"]);
/** The bank's rupees and the printed amount × rate agree to within this share (rounding of the rate). */
const AGREE = D("0.01");

export interface Remittance {
  currency: string;
  amount: Dec;
  rate: Dec;
}

/** The foreign amount and rate a bank debit prints, when they make up what was debited; null otherwise. */
export function remittanceOf(t: Pick<Transaction, "narration" | "amount" | "currency">): Remittance | null {
  const m = REMIT_RE.exec(t.narration ?? "");
  if (!m || m[1] === t.currency) return null;
  const amount = D(m[2]!.replace(/,/g, ""));
  const rate = D(m[3]!);
  if (amount.isZero() || rate.isZero()) return null;
  const inHome = amount.times(rate);
  if (inHome.minus(t.amount).abs().gt(t.amount.abs().times(AGREE))) return null;
  return { currency: m[1]!, amount, rate };
}

/** A narration's reference words: six or more characters with a digit in them, the amount-at-rate left out. */
function refs(narration: string | null): Set<string> {
  const text = (narration ?? "").replace(REMIT_RE, " ");
  return new Set(text.split(/[\s/|,;:]+/).filter((w) => w.length >= 6 && /\d/.test(w)));
}

const raw = (t: Transaction): Record<string, unknown> => (t.raw as Record<string, unknown> | null) ?? {};
const createdFor = (t: Transaction): string | null => (typeof raw(t).remittanceOf === "string" ? (raw(t).remittanceOf as string) : null);
const nameOf = (bank: Transaction) => `remittance:${bank.sourceRowHash ?? bank.id}`;
const openOn = (a: Account, date: IsoDate) => (a.openedAt === null || a.openedAt <= date) && (a.closedAt === null || a.closedAt >= date);

interface Found {
  bank: Transaction;
  account: Account;
  remittance: Remittance;
  /** The accounts it could have gone to: exactly one is where it went. */
  targets: Account[];
}

function findRemittances(accounts: readonly Account[], txns: readonly Transaction[]): Found[] {
  const byId = new Map(accounts.map((a) => [a.id, a]));
  const out: Found[] = [];
  for (const t of txns) {
    const a = byId.get(t.accountId);
    if (!a || a.type !== "bank" || !isOutflowLeg(t)) continue;
    const r = remittanceOf(t);
    if (!r) continue;
    const targets = accounts.filter((o) => o.id !== a.id && REMITTANCE_TARGET_TYPES.has(o.type) && o.currency === r.currency && openOn(o, t.tradeDate));
    out.push({ bank: t, account: a, remittance: r, targets });
  }
  return out;
}

export interface RemittanceResult {
  lines: string[];
  /** Accounts whose deposits changed. */
  accounts: string[];
}

/** Bring the remittances' deposits and their charges in line with the bank rows (see the head of this file). */
export async function settleRemittances(db: Db): Promise<RemittanceResult> {
  const [accounts, txns, rejected, declined] = await Promise.all([repo.listAccounts(db), repo.allTransactions(db), listRejectedPairs(db), listDeclined(db)]);
  const found = findRemittances(accounts, txns);
  if (found.length === 0 && !txns.some((t) => createdFor(t) !== null)) return { lines: [], accounts: [] };
  const changed = new Set<string>();
  let created = 0;
  let charges = 0;

  // the bank's charge for each remittance: a FEE
  const byAccountDay = new Map<string, Transaction[]>();
  for (const t of txns) {
    const k = `${t.accountId}|${t.tradeDate}`;
    byAccountDay.set(k, [...(byAccountDay.get(k) ?? []), t]);
  }
  for (const f of found) {
    const mine = refs(f.bank.narration);
    if (mine.size === 0) continue;
    for (const day of [f.bank.tradeDate, addDays(f.bank.tradeDate, 1)]) {
      for (const c of byAccountDay.get(`${f.bank.accountId}|${day}`) ?? []) {
        if (c.id === f.bank.id || c.type !== "WITHDRAWAL" || c.instrumentId !== null || remittanceOf(c) || !CHARGE_RE.test(c.narration ?? "")) continue;
        if (![...refs(c.narration)].some((w) => mine.has(w))) continue;
        const [link] = await db.select({ id: transferLinks.id }).from(transferLinks).where(or(eq(transferLinks.outTxnId, c.id), eq(transferLinks.inTxnId, c.id)));
        if (link) continue;
        await repo.updateTransaction(db, c.id, { type: "FEE", raw: { ...raw(c), remittanceCharge: f.bank.sourceRowHash ?? f.bank.id } });
        charges++;
      }
    }
  }

  const links = await db.select().from(transferLinks);
  const linkOf = (id: string) => links.find((l) => l.outTxnId === id || l.inTxnId === id);
  const coverage = await loadStatementCoverage(db, txns);
  const existing = new Map<string, Transaction>();
  for (const t of txns) if (createdFor(t)) existing.set(t.sourceRowHash ?? t.id, t);
  const refused = new Set([...rejected, ...declined.pairs].map(([a, b]) => `${a}|${b}`));

  const wanted = new Set<string>();
  for (const f of found) {
    if (f.targets.length !== 1) continue;
    const to = f.targets[0]!;
    const name = nameOf(f.bank);
    const have = existing.get(name);
    // the account's own statement shows that day's money: its row is the deposit
    if (isCovered(coverage, to.id, f.bank.tradeDate)) continue;
    // the bank row is linked to something else
    const bankLink = linkOf(f.bank.id);
    if (bankLink && (!have || (bankLink.outTxnId !== have.id && bankLink.inTxnId !== have.id))) continue;
    // the owner said this money did not go there
    const bankId = rowIdentity(f.bank);
    const depositId = `h:${to.id}:${name}`;
    if (refused.has(`${bankId}|${depositId}`) || (have && refused.has(`${bankId}|${rowIdentity(have)}`))) continue;
    wanted.add(name);
    const r = f.remittance;
    const fields = {
      accountId: to.id,
      tradeDate: f.bank.tradeDate,
      amount: r.amount,
      currency: r.currency,
      fxRateToInr: f.account.currency === "INR" ? r.rate : null,
    };
    if (have) {
      if (have.accountId !== fields.accountId || have.tradeDate !== fields.tradeDate || !have.amount.eq(fields.amount) || have.currency !== fields.currency) {
        const link = linkOf(have.id);
        if (link) await unlinkTransfer(db, link.id);
        await repo.updateTransaction(db, have.id, fields);
        changed.add(to.id).add(have.accountId);
      }
      continue;
    }
    await repo.createTransaction(db, {
      ...fields,
      instrumentId: null,
      type: "DEPOSIT",
      quantity: null,
      price: null,
      fees: ZERO,
      taxes: ZERO,
      // the bank is named in the note, not the narration: a narration naming it would be the matcher's evidence for the pair,
      // which is the owner's to give
      narration: `${r.currency} ${r.amount.toFixed()} remitted at ${r.rate.toFixed()}`,
      notes: `Made from ${f.account.institution} · ${f.account.name}'s outward remittance of ${f.bank.tradeDate}: confirm it on Transfers, or reject it if the money went elsewhere.`,
      raw: { remittanceOf: f.bank.id, fxRate: r.rate.toFixed(), amountHome: f.bank.amount.toFixed(), homeCurrency: f.bank.currency },
      sourceRowHash: name,
    });
    created++;
    changed.add(to.id);
  }
  // deposits whose remittance is gone, moved, covered or refused
  for (const [name, t] of existing) {
    if (wanted.has(name)) continue;
    const link = linkOf(t.id);
    if (link) await unlinkTransfer(db, link.id);
    await repo.deleteTransaction(db, t.id);
    changed.add(t.accountId);
  }
  for (const id of changed) {
    const a = accounts.find((x) => x.id === id);
    if (a?.type === "broker") await reconstructAfterLedgerChange(db, id);
  }
  const lines: string[] = [];
  if (created > 0) lines.push(`Recorded ${created} outward remittance${created === 1 ? "" : "s"} arriving in the account kept in that currency: confirm them on Transfers.`);
  if (charges > 0) lines.push(`Marked ${charges} remittance charge${charges === 1 ? "" : "s"} as fees.`);
  return { lines, accounts: [...changed] };
}

/** To settle: remittances no account here can take (none kept in the currency, or several), per currency and reason. */
export async function remittanceItems(db: Db, asOf: IsoDate, cut = false): Promise<OpenItem[]> {
  const [accounts, all] = await Promise.all([repo.listAccounts(db), repo.allTransactions(db)]);
  const txns = cut ? all.filter((t) => t.tradeDate <= asOf) : all;
  const linked = new Set((await db.select().from(transferLinks)).flatMap((l) => [l.outTxnId, l.inTxnId]));
  const groups = new Map<string, { found: Found[]; several: boolean }>();
  for (const f of findRemittances(accounts, txns)) {
    if (f.targets.length === 1 || linked.has(f.bank.id)) continue;
    const several = f.targets.length > 1;
    const key = `${f.remittance.currency}|${several ? "several" : "none"}`;
    const g = groups.get(key) ?? { found: [], several };
    g.found.push(f);
    groups.set(key, g);
  }
  const out: OpenItem[] = [];
  for (const [key, g] of groups) {
    const currency = g.found[0]!.remittance.currency;
    const total = g.found.reduce((s, f) => s.plus(f.remittance.amount), ZERO);
    const home = g.found.reduce((s, f) => s.plus(f.bank.amount), ZERO);
    const dates = g.found.map((f) => f.bank.tradeDate).sort();
    const n = g.found.length;
    const names = g.several ? [...new Set(g.found.flatMap((f) => f.targets.map((a) => `${a.institution} · ${a.name}`)))].join(", ") : "";
    out.push({
      id: `gap:remittance:${key}`,
      basis: `${n}|${total.toFixed()}`,
      kind: "gap",
      title: `${n} outward remittance${n === 1 ? "" : "s"} (${currency} ${total.toFixed(2)}) ${g.several ? `could have gone to any of ${names}` : `and no account here kept in ${currency}`}`,
      detail:
        `From ${dates[0]} to ${dates[n - 1]}, ${home.toFixed(2)} left the bank as ${currency}. ` +
        (g.several
          ? "Nothing says which account received it: link each on Transfers once its deposit is entered there."
          : `Until the account it went to (a broker or platform kept in ${currency}) is here, the money reads as spent. If it paid someone else, accept this with that reason.`),
      atStake: { amount: home, currency: "INR", inr: home, measure: "unrecorded" },
      settlers: [],
      route: g.several ? "/transfers" : "/accounts",
    });
  }
  return out;
}
