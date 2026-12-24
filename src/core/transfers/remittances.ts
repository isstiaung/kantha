// Outward remittances. A bank debit whose narration prints the foreign amount and the rate it was bought at
// ("RFX 123456ABC01234 USD100.0@80", remittanceText.ts) is money sent abroad: to the owner's own broker or platform account
// kept in that currency, or to someone else. Only the owner knows which, so the app creates nothing by itself. The Transfers
// page lists each one under "Which account?" with the accounts kept in that currency (open that day, not declined, no statement
// of their own covering it); choosing one creates the deposit there as the other side (`transfer.mirror`: the printed amount in
// that currency, the printed rate as its own rate) and links it; "None of these" (`transfer.decline`) leaves it a plain bank
// debit for good. To settle lists what is still open, per currency.
//
// Derived here, after every import and on every open: the bank's charge for a remittance (a debit the same day or the next
// carrying its reference and "commission", "charges", "fee" or "GST") is a FEE. Deposits an earlier version made unasked
// (raw.remittanceOf) are put right: one the owner linked becomes the other side they chose, one they rejected is declined for
// that account, any other goes.

import { eq, or } from "drizzle-orm";
import type { Db } from "@/core/db/drizzle";
import { transferLinks, type Account, type Transaction } from "@/core/db/schema";
import { reconstructAfterLedgerChange } from "@/core/holdings/reconstruct";
import { addDays, type IsoDate } from "@/core/model/dates";
import { ZERO } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import type { OpenItem } from "@/core/settle/types";
import { declineMirror, deriveLinkedRates, LINKED_RATE_KEY, listDeclined, listRejectedPairs, rowIdentity, unplacedTransfers } from "./index";
import { isOutflowLeg } from "./match";
import { REMIT_RE, remittanceOf, remittanceTargets } from "./remittanceText";
import { t } from "@/strings";
import { list, money } from "@/strings/format";

// GST as a bank splits it: central, state or integrated ("010125ABC01111 DPO# CGST COM")
const CHARGE_RE = /\b(commission|charges?|fees?|[cis]?gst|service tax)\b/i;

/** A narration's reference words: six or more characters with a digit in them, the amount-at-rate left out. */
function refs(narration: string | null): Set<string> {
  const text = (narration ?? "").replace(REMIT_RE, " ");
  return new Set(text.split(/[\s/|,;:]+/).filter((w) => w.length >= 6 && /\d/.test(w)));
}

const raw = (t: Transaction): Record<string, unknown> => (t.raw as Record<string, unknown> | null) ?? {};

/** The bank debits that are remittances. */
function remittances(accounts: readonly Account[], txns: readonly Transaction[]) {
  const byId = new Map(accounts.map((a) => [a.id, a]));
  const out: { bank: Transaction; account: Account; remittance: NonNullable<ReturnType<typeof remittanceOf>> }[] = [];
  for (const t of txns) {
    const a = byId.get(t.accountId);
    if (!a || a.type !== "bank" || !isOutflowLeg(t)) continue;
    const r = remittanceOf(t);
    if (r) out.push({ bank: t, account: a, remittance: r });
  }
  return out;
}

export interface RemittanceResult {
  lines: string[];
  /** Accounts whose rows changed. */
  accounts: string[];
}

/** The remittances' charges as fees, and deposits made unasked by an earlier version put right (see the head of this file). */
export async function settleRemittances(db: Db): Promise<RemittanceResult> {
  const [accounts, txns] = await Promise.all([repo.listAccounts(db), repo.allTransactions(db)]);
  const found = remittances(accounts, txns);
  const legacy = txns.filter((t) => typeof raw(t).remittanceOf === "string" && raw(t).mirrorOf === undefined);
  // the printed rate linked legs take from their bank row, followed or taken back as the rows and links now stand
  if (found.length > 0 || txns.some((t) => raw(t)[LINKED_RATE_KEY] !== undefined)) await deriveLinkedRates(db);
  if (found.length === 0 && legacy.length === 0) return { lines: [], accounts: [] };
  const changed = new Set<string>();
  let charges = 0;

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

  // deposits an earlier version made unasked
  if (legacy.length > 0) {
    const [rejected, declined] = await Promise.all([listRejectedPairs(db), listDeclined(db)]);
    const refused = new Set([...rejected, ...declined.pairs].map(([a, b]) => `${a}|${b}`));
    const byId = new Map(txns.map((t) => [t.id, t]));
    for (const d of legacy) {
      const [link] = await db.select().from(transferLinks).where(or(eq(transferLinks.outTxnId, d.id), eq(transferLinks.inTxnId, d.id)));
      const bank = byId.get(raw(d).remittanceOf as string) ?? (link ? byId.get(link.outTxnId === d.id ? link.inTxnId : link.outTxnId) : undefined);
      if (link && bank && (link.outTxnId === bank.id || link.inTxnId === bank.id)) {
        // the owner linked it: it is the other side they chose
        const { remittanceOf: of, ...rest } = raw(d);
        void of;
        await repo.updateTransaction(db, d.id, { raw: { ...rest, mirrorOf: bank.id } });
        continue;
      }
      // the owner said it was not a transfer: the money did not go there
      if (bank && refused.has(`${rowIdentity(bank)}|${rowIdentity(d)}`)) await declineMirror(db, bank.id, d.accountId);
      if (link) await db.delete(transferLinks).where(eq(transferLinks.id, link.id));
      await repo.deleteTransaction(db, d.id);
      changed.add(d.accountId);
    }
  }
  for (const id of changed) if (accounts.find((x) => x.id === id)?.type === "broker") await reconstructAfterLedgerChange(db, id);
  const lines: string[] = [];
  if (charges > 0) lines.push(t("transfers.remittances.chargesAsFees", { count: charges }));
  return { lines, accounts: [...changed] };
}

/**
 * To settle, per currency: remittances the owner has not yet placed ("which went to …?"), and remittances no account
 * here is kept in their currency for. One the owner placed, or declined for every account it could have reached, is not listed.
 */
export async function remittanceItems(db: Db, asOf: IsoDate, cut = false): Promise<OpenItem[]> {
  const [accounts, all, links] = await Promise.all([repo.listAccounts(db), repo.allTransactions(db), db.select().from(transferLinks)]);
  const txns = cut ? all.filter((t) => t.tradeDate <= asOf) : all;
  const linked = new Set(links.flatMap((l) => [l.outTxnId, l.inTxnId]));
  const open = (await unplacedTransfers(db, cut ? { asOf } : {})).filter((u) => u.remittance);
  const groups = new Map<string, { currency: string; legs: { leg: Transaction; foreign: string }[]; to: Account[] }>();
  const add = (key: string, currency: string, leg: Transaction, foreign: string, to: Account[]) => {
    const g = groups.get(key) ?? { currency, legs: [], to: [] };
    g.legs.push({ leg, foreign });
    for (const a of to) if (!g.to.some((x) => x.id === a.id)) g.to.push(a);
    groups.set(key, g);
  };
  for (const u of open) add(`${u.remittance!.currency}|ask`, u.remittance!.currency, u.leg, u.remittance!.amount.toFixed(), u.candidates);
  for (const f of remittances(accounts, txns)) {
    if (linked.has(f.bank.id) || f.bank.flowClass !== null) continue;
    const targets = remittanceTargets(f.remittance, f.account, f.bank.tradeDate, accounts);
    // an account it could have reached exists: asked above, or declined by the owner for every one (a plain debit, for good),
    // or that account's own statement covers the day
    if (targets.length > 0) continue;
    add(`${f.remittance.currency}|none`, f.remittance.currency, f.bank, f.remittance.amount.toFixed(), []);
  }
  const out: OpenItem[] = [];
  for (const [key, g] of groups) {
    const n = g.legs.length;
    const foreign = g.legs.reduce((s, l) => s.plus(l.foreign), ZERO);
    const home = g.legs.reduce((s, l) => s.plus(l.leg.amount), ZERO);
    const dates = g.legs.map((l) => l.leg.tradeDate).sort();
    const ask = key.endsWith("|ask");
    const accounts = list(g.to.map((a) => `${a.institution} · ${a.name}`), "or");
    const amount = money(foreign, g.currency);
    // what left the bank, in the bank account's own currency
    const homeAmount = money(home, g.legs[0]!.leg.currency);
    const left =
      dates[0] === dates[n - 1]
        ? t("transfers.remittances.leftOnDay", { date: dates[0]!, amount: homeAmount, currency: g.currency })
        : t("transfers.remittances.leftBetween", { from: dates[0]!, to: dates[n - 1]!, amount: homeAmount, currency: g.currency });
    out.push({
      id: `gap:remittance:${key}`,
      basis: `${n}|${foreign.toFixed()}`,
      kind: "gap",
      title: ask ? t("transfers.remittances.whichAccount", { count: n, amount, accounts }) : t("transfers.remittances.noAccount", { count: n, amount, currency: g.currency }),
      detail: `${left} ${ask ? t("transfers.remittances.whichAccountDetail") : t("transfers.remittances.noAccountDetail", { currency: g.currency })}`,
      atStake: { amount: home, currency: "INR", inr: home, measure: "unrecorded" },
      settlers: [],
      route: ask ? "/transfers" : "/accounts",
    });
  }
  return out;
}
