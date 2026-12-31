// Spending: whom the money went to, what on and when. Pure over the ledger and Cash flow's own entries.
//
// Nothing is counted here that Cash flow does not count: every item is one of its "money out" or "other money in" entries,
// so for any days the items add up to its Spending to the paisa. What this adds is a name and a category for each:
//
//   - a row nobody linked is spent with whoever its statement names (party.ts) on whatever that name says (categories.ts);
//     money coming back from the same party (a refund, a friend settling up) comes off what was spent with it
//   - a card's bill paid from a bank is one move between own accounts and no spending: the card's own lines are. What is left
//     of such a pair is a charge on the way, or the cashback of the service that paid the bill
//   - a bill paid to a card whose statement is not in the app stands in for that card's purchases, as its own category; so
//     does what a card owes that none of its rows account for: a first statement starting from a balance owed, months
//     between two statements
//   - a payment on a card that no account here made (someone else paid it, or its bank debit was never paired) is its
//     own line, never set against a shop
//   - a statement's own fees are a party per institution and kind of charge, by the line's own words (fees.ts): annual
//     and membership fees, which are a category of their own, forex markup, interest and penal charges, other charges, and
//     the GST no fee is shown for; a fee waived or reversed comes off the kind its words name
//
// The owner files a party under another category once (marks.ts); every row of that party follows, on a replay too.
//
// The owner may also say a party is no spending at all: their own account or investment that is not in the app. That
// is kept with Cash flow's marks (cashflow/payers.ts) and holds on both pages. Cash flow asks this reading which rows
// are a marked party's (`payers`), counts them as not counted, and its entries for them name the mark (`ownBy`). Such rows
// are read like any other, so a party is one party whether marked or not, and are returned apart as `aside`, never among
// the items: the items still add up to Cash flow's Spending.
//
// To be reimbursed (claims.ts): the owner says of a party, or of one row, that it was bought for somebody who pays it back.
// Such a row stays an item, so every total still agrees with Cash flow; it only carries the word (`claim`). The owner's own
// spending is the items without those rows and without what was reimbursed (`back`, a payer's "Reimbursed by" line):
// `ownItems`. What was marked less what was reimbursed, over all days, is what is still owed to the owner (`stillOwed`).

import type { Account, Transaction, TransferLink } from "@/core/db/schema";
import type { CashFlowEntry } from "@/core/cashflow";
import { groupKeys, ownForms, payerKey, type PayerMarks } from "@/core/cashflow/payers";
import { ZERO, type Dec } from "@/core/model/decimal";
import type { IsoDate } from "@/core/model/dates";
import { isBalancePlug } from "@/core/credits";
import { isCardBillPaid } from "@/core/transfers/match";
import { t, type StringKey } from "@/strings";
import { categoryOf, type SpendCategory } from "./categories";
import { feeKinds, type FeeKind } from "./fees";
import { claimRowKey, type ClaimMarks } from "./claims";
import type { MerchantMarks } from "./marks";
import { partyOf, type Party } from "./party";

export * from "./categories";
export type { MerchantMarks } from "./marks";
export type { ClaimMark, ClaimMarks } from "./claims";

export interface SpendItem {
  date: IsoDate;
  txnId: string;
  accountId: string;
  /** In INR: positive is money spent, negative is money that came back. */
  inr: Dec;
  /** The party's key: what its rows are gathered and marked by. */
  party: string;
  category: SpendCategory;
  /** The owner is to be paid back for it: said of the row, or of its party. */
  claim: boolean;
  /** A reimbursement received: a payer's "Reimbursed by" line. */
  back: boolean;
  /** What the row's own mark is kept under (claims.ts); null for a line of the statement itself, which cannot be marked. */
  rowKey: string | null;
  /** What the owner said of this row alone, when they did. */
  rowSaid: "yes" | "no" | null;
}

/** How the key of a line of the statement itself begins (`fix`), and of one that is a payer's reimbursements. */
const FIXED = "=";
const PAID_BACK = "BACK:";

/** The payer whose reimbursements this line is (as Cash flow's "Who pays you" knows it), or null for any other line. */
export const reimbursedBy = (party: { key: string }): string | null => (party.key.startsWith(FIXED + PAID_BACK) ? party.key.slice(FIXED.length + PAID_BACK.length) : null);

export interface SpendParty {
  key: string;
  /** Every form of the name met; a mark is kept under each. */
  keys: string[];
  name: string;
  /** The owner filed it. */
  marked: boolean;
  /** A line of the statement itself (fees, a bill, a payment), not somebody paid: it cannot be filed elsewhere. */
  fixed: boolean;
  /** The marked names its rows are set aside by as an own account not in the app: what Undo takes back. Empty when none are. */
  ownBy: string[];
  /** The owner said everything paid to it is to be reimbursed. */
  claimAll: boolean;
}

/** A row that is no spending: its party is the owner's own account or investment that is not in the app. Positive is money put there, negative is money that came back. */
export interface AsideItem extends SpendItem {
  ownBy: readonly string[];
}

export interface Spending {
  items: SpendItem[];
  parties: Map<string, SpendParty>;
  /** The rows of parties marked as an own account: no part of the items or of any total of them. */
  aside: AsideItem[];
}

export interface SpendingInput {
  accounts: readonly Account[];
  transactions: readonly Transaction[];
  links: readonly Pick<TransferLink, "outTxnId" | "inTxnId">[];
  /** Cash flow's entries for the same ledger. */
  entries: readonly CashFlowEntry[];
  marks: MerchantMarks;
  /** What the owner said is to be reimbursed. */
  claims?: ClaimMarks;
  /** Cash flow's marks on names, given by Cash flow alone when it asks which rows are a marked party's. A page gives Cash flow's entries, which say so themselves. */
  payers?: PayerMarks;
}

const mirrored = (t: Transaction): boolean => ((t.raw as Record<string, unknown> | null) ?? {}).mirrorOf !== undefined;
/** A charge given back. "FSW" is how a statement abbreviates a fuel surcharge waiver ("Consolidated FSW for …"). */
const WAIVED = /\bWAIVER\b|\bWAIVED\b|\bFSW\b|\bREVERSAL OF (?:FEE|CHARGE|INTEREST)|\bFEE REVERSAL\b|\bCHARGES? REVERS/i;
const GIVEN = /CASH\s*BACK|\bREWARDS?\b|CREDIT\s+ADJUSTMENT/i;
/** "SBI Card" is a card already; "HDFC" is "the HDFC card". */
const cardOf = (a: Account): string => (/\bcards?\b/i.test(a.institution) ? a.institution : t("spending.parties.card", { institution: a.institution }));

const FEE_NAME: Record<FeeKind, StringKey> = {
  membership: "spending.parties.fees.membership",
  forex: "spending.parties.fees.forex",
  interest: "spending.parties.fees.interest",
  tax: "spending.parties.fees.tax",
  other: "spending.parties.fees.otherCharges",
};

/** The names of the lines that are a statement's own, not somebody paid: shown, never stored (a fixed party cannot be filed). */
const NAMES = {
  cardBill: (a: Account): string => t("spending.parties.cardBill", { card: cardOf(a) }),
  cashbackOnBills: (): string => t("spending.parties.cashbackOnBills"),
  transferCharges: (): string => t("spending.parties.transferCharges"),
  paidBackBy: (payer: string): string => t("spending.parties.paidBackBy", { payer }),
  cardUnseen: (a: Account): string => t("spending.parties.cardUnseen", { card: cardOf(a) }),
  fees: (a: Account, kind: FeeKind): string => t(FEE_NAME[kind], { institution: a.institution }),
  cashback: (a: Account): string => t("spending.parties.cashback", { institution: a.institution }),
  cardPayments: (a: Account): string => t("spending.parties.cardPayments", { card: cardOf(a) }),
};

export function spending(input: SpendingInput): Spending {
  const accountById = new Map(input.accounts.map((a) => [a.id, a]));
  const txnById = new Map(input.transactions.map((t) => [t.id, t]));
  // whom a linked row is linked with
  const linkedWith = new Map<string, string[]>();
  for (const l of input.links) {
    for (const [a, b] of [[l.outTxnId, l.inTxnId], [l.inTxnId, l.outTxnId]] as const) {
      const list = linkedWith.get(a);
      if (list) list.push(b);
      else linkedWith.set(a, [b]);
    }
  }

  interface Draft {
    e: CashFlowEntry;
    t: Transaction;
    inr: Dec;
    fixed: { key: string; name: string; category: SpendCategory } | null;
    read: Party | null;
    brand: string | null;
    category: SpendCategory | null;
  }
  // a statement's own fee lines by kind of charge: every fee row and every fee a card waived, so that a tax line
  // finds the fee it is on whether or not both are among the entries
  const feeKind = feeKinds(
    input.transactions.flatMap((t) => {
      const waived = t.type !== "FEE";
      if (waived && !(accountById.get(t.accountId)?.type === "credit_card" && WAIVED.test(t.narration ?? ""))) return [];
      return [{ id: t.id, accountId: t.accountId, date: t.tradeDate, amount: t.amount.abs(), credit: waived, narration: t.narration }];
    }),
  );
  const fee = (fix: (key: string, name: string, category: SpendCategory) => Draft, account: Account, t: Transaction): Draft => {
    const kind = feeKind.get(t.id) ?? "other";
    return fix(`FEES:${account.institution}:${kind}`, NAMES.fees(account, kind), kind === "membership" ? "membership" : "fees");
  };
  const drafts: Draft[] = [];
  for (const e of input.entries) {
    // a row Cash flow did not count because its other side is an own account is read like the others, and set aside below
    if (e.kind !== "out" && e.kind !== "otherIn" && e.ownBy === undefined) continue;
    const t = txnById.get(e.txnId);
    const account = t ? accountById.get(t.accountId) : undefined;
    if (!t || !account) continue;
    const inr = e.kind === "out" ? e.inr : e.inr.neg();
    const fix = (key: string, name: string, category: SpendCategory): Draft => ({ e, t, inr, fixed: { key: `${FIXED}${key}`, name, category }, read: null, brand: null, category });
    const others = linkedWith.get(t.id);
    if (others) {
      // what is left of a move between own accounts
      // the card's side the app created, whichever row of the two carries what is left
      const card = [t, ...others.map((id) => txnById.get(id))].find((o) => o && mirrored(o) && accountById.get(o.accountId)?.type === "credit_card");
      const cardAccount = card ? accountById.get(card.accountId) : undefined;
      if (cardAccount) drafts.push(fix(`BILL:${cardAccount.institution}`, NAMES.cardBill(cardAccount), "cardBills"));
      else if (inr.lt(0)) drafts.push(fix("OWN:BACK", NAMES.cashbackOnBills(), "cashback"));
      else drafts.push(fix("OWN:CHARGE", NAMES.transferCharges(), "fees"));
      continue;
    }
    if (e.paidBackBy !== undefined) {
      // a payer of income paying back what the owner spent for it: one line a payer, beside the card payments made for the owner
      drafts.push(fix(`${PAID_BACK}${payerKey(e.paidBackBy) ?? e.paidBackBy}`, NAMES.paidBackBy(e.paidBackBy), "paidForYou"));
      continue;
    }
    if (account.type === "credit_card" && isBalancePlug(t)) {
      drafts.push(fix(`UNSEEN:${account.institution}`, NAMES.cardUnseen(account), "cardBills"));
      continue;
    }
    if (t.type === "FEE") {
      drafts.push(fee(fix, account, t));
      continue;
    }
    if (account.type === "credit_card" && inr.lt(0)) {
      const n = t.narration ?? "";
      if (WAIVED.test(n)) {
        drafts.push(fee(fix, account, t));
        continue;
      }
      if (GIVEN.test(n)) {
        drafts.push(fix(`GIVEN:${account.institution}`, NAMES.cashback(account), "cashback"));
        continue;
      }
      if (isCardBillPaid(n)) {
        drafts.push(fix(`PAID:${account.institution}`, NAMES.cardPayments(account), "paidForYou"));
        continue;
      }
    }
    const read = partyOf(t, account);
    // what was typed with a payment says what it was for only when the owner typed it: on money sent, not on money received
    // the handle the money went to or came from is the other side's own, typed by nobody: it counts both ways
    const named = categoryOf(read.name, inr.lt(0) && account.type !== "credit_card" ? "" : read.said, read.code, read.handle);
    drafts.push({ e, t, inr, fixed: null, read, brand: named.brand, category: named.category });
  }

  // a name the statement cut short joins the one longer name it begins
  const claims = input.claims ?? {};
  const top = groupKeys(drafts.flatMap((d) => (d.read && !d.brand ? [d.read.key] : [])));
  const parties = new Map<string, SpendParty & { names: Map<string, number>; shop: boolean }>();
  const items: SpendItem[] = [];
  for (const d of drafts) {
    const own = d.fixed ? d.fixed.key : d.brand ? `=${d.brand}` : d.read!.key;
    const key = d.fixed || d.brand ? own : (top.get(own) ?? own);
    const name = d.fixed ? d.fixed.name : (d.brand ?? d.read!.name);
    let p = parties.get(key);
    if (!p) parties.set(key, (p = { key, keys: [], name, marked: false, fixed: d.fixed !== null, ownBy: [], claimAll: false, names: new Map(), shop: false }));
    if (d.read?.kind === "merchant") p.shop = true;
    if (!p.keys.includes(own)) p.keys.push(own);
    p.names.set(name, (p.names.get(name) ?? 0) + 1);
    const rowKey = d.read ? claimRowKey(d.read.key, d.t, d.inr.lt(0)) : null;
    const rowSaid = rowKey === null ? undefined : claims[rowKey];
    items.push({
      date: d.e.date,
      txnId: d.t.id,
      accountId: d.t.accountId,
      inr: d.inr,
      party: key,
      category: d.category ?? "other",
      claim: false,
      back: reimbursedBy({ key }) !== null,
      rowKey,
      rowSaid: rowSaid === "yes" || rowSaid === "no" ? rowSaid : null,
    });
  }
  // a row whose text says nothing of what was bought is filed by what the party is: cash, a person, or a shop of some kind.
  // A party one statement shows as a shop is a shop on every statement, though another prints it like a person
  drafts.forEach((d, i) => {
    if (d.category !== null || !d.read) return;
    const shop = parties.get(items[i]!.party)!.shop;
    items[i]!.category = d.read.kind === "cash" ? "cash" : d.read.kind === "person" && !shop ? "people" : "other";
  });
  for (const p of parties.values()) {
    p.keys.sort();
    p.name = [...p.names].sort((a, b) => b[1] - a[1] || b[0].length - a[0].length || a[0].localeCompare(b[0]))[0]![0];
    if (p.fixed) continue;
    // the longest marked form decides, so the answer does not hang on the order marks were made in
    const marked = [...p.keys].sort((a, b) => b.length - a.length || a.localeCompare(b)).find((k) => input.marks[k] !== undefined);
    if (marked === undefined) continue;
    p.marked = true;
    for (const it of items) if (it.party === p.key) it.category = input.marks[marked]!;
  }
  // to be reimbursed: every row of a party said to be, but one the owner said was their own; and a row said to be, of any party
  for (const p of parties.values()) if (!p.fixed) p.claimAll = p.keys.some((k) => claims[k] === "all");
  for (const it of items) it.claim = it.rowKey !== null && (it.rowSaid === "yes" || (it.rowSaid === null && parties.get(it.party)!.claimAll));
  // no spending: a row Cash flow read as an own account's, and every row of a party marked as one
  const aside: AsideItem[] = [];
  const said = new Map<string, string[]>();
  if (input.payers) for (const p of parties.values()) if (!p.fixed) said.set(p.key, ownForms(p.keys, input.payers));
  const spent = items.filter((it, i) => {
    const p = parties.get(it.party)!;
    const read = drafts[i]!.e.ownBy;
    const by = read ?? said.get(p.key) ?? [];
    if (read === undefined && by.length === 0) return true;
    aside.push({ ...it, ownBy: by });
    p.ownBy = [...new Set([...p.ownBy, ...by])].sort();
    return false;
  });
  const byDay = (a: SpendItem, b: SpendItem) => a.date.localeCompare(b.date) || a.txnId.localeCompare(b.txnId);
  return { items: spent.sort(byDay), aside: aside.sort(byDay), parties: new Map([...parties].map(([k, { names: _names, shop: _shop, ...p }]) => [k, p])) };
}

const within = (items: readonly SpendItem[], from: IsoDate, to: IsoDate) => items.filter((i) => i.date >= from && i.date <= to);

/** What was spent over [from, to], both days included: Cash flow's Spending for the same days. */
export function spendTotal(items: readonly SpendItem[], from: IsoDate, to: IsoDate): Dec {
  return within(items, from, to).reduce((s, i) => s.plus(i.inr), ZERO);
}

export interface CategoryLine {
  category: SpendCategory;
  inr: Dec;
  count: number;
  txnIds: string[];
}

/** Each category's total over the days, the most spent first; money that came back (negative) last. */
export function byCategory(items: readonly SpendItem[], from: IsoDate, to: IsoDate): CategoryLine[] {
  const lines = new Map<SpendCategory, CategoryLine>();
  for (const i of within(items, from, to)) {
    let l = lines.get(i.category);
    if (!l) lines.set(i.category, (l = { category: i.category, inr: ZERO, count: 0, txnIds: [] }));
    l.inr = l.inr.plus(i.inr);
    l.count++;
    l.txnIds.push(i.txnId);
  }
  return [...lines.values()].sort((a, b) => b.inr.cmp(a.inr) || a.category.localeCompare(b.category));
}

export interface PartyLine {
  party: SpendParty;
  /** The category most of its money went under. */
  category: SpendCategory;
  inr: Dec;
  count: number;
  first: IsoDate;
  last: IsoDate;
  txnIds: string[];
}

/** Each party's total over the days, the most spent with first. `category` keeps only that category's rows. */
export function byParty(s: Spending, from: IsoDate, to: IsoDate, category?: SpendCategory): PartyLine[] {
  const lines = new Map<string, PartyLine & { by: Map<SpendCategory, Dec> }>();
  for (const i of within(s.items, from, to)) {
    if (category !== undefined && i.category !== category) continue;
    const party = s.parties.get(i.party);
    if (!party) continue;
    let l = lines.get(i.party);
    if (!l) lines.set(i.party, (l = { party, category: i.category, inr: ZERO, count: 0, first: i.date, last: i.date, txnIds: [], by: new Map() }));
    l.inr = l.inr.plus(i.inr);
    l.count++;
    if (i.date < l.first) l.first = i.date;
    if (i.date > l.last) l.last = i.date;
    l.txnIds.push(i.txnId);
    l.by.set(i.category, (l.by.get(i.category) ?? ZERO).plus(i.inr.abs()));
  }
  return [...lines.values()]
    .map(({ by, ...l }) => ({ ...l, category: [...by].sort((a, b) => b[1].cmp(a[1]) || a[0].localeCompare(b[0]))[0]![0] }))
    .sort((a, b) => b.inr.cmp(a.inr) || a.party.key.localeCompare(b.party.key));
}

export interface MonthLine {
  /** YYYY-MM. */
  month: string;
  inr: Dec;
  /** Of it, what is to be reimbursed. */
  claim: Dec;
  txnIds: string[];
}

/** The owner's own spending: the items without what is to be reimbursed and without what was reimbursed. */
export const ownItems = (items: readonly SpendItem[]): SpendItem[] => items.filter((i) => !i.claim && !i.back);

export interface ClaimSplit {
  /** The owner's own spending. */
  own: Dec;
  /** Marked as to be reimbursed. */
  claim: Dec;
  /** Reimbursed, as a positive amount. */
  back: Dec;
}

/** How the spending over [from, to] splits: own + claim − back is the total (`spendTotal`). */
export function claimSplit(items: readonly SpendItem[], from: IsoDate, to: IsoDate): ClaimSplit {
  const split = { own: ZERO, claim: ZERO, back: ZERO };
  for (const i of within(items, from, to)) {
    if (i.back) split.back = split.back.minus(i.inr);
    else if (i.claim) split.claim = split.claim.plus(i.inr);
    else split.own = split.own.plus(i.inr);
  }
  return split;
}

/**
 * What is still owed to the owner on a day: everything marked as to be reimbursed up to it, less everything reimbursed up to it.
 * Negative when more was reimbursed than was marked: some of what it paid for is not marked.
 */
export function stillOwed(items: readonly SpendItem[], asOf: IsoDate): Dec {
  const all = claimSplit(items.filter((i) => i.date <= asOf), "0000-01-01", asOf);
  return all.claim.minus(all.back);
}

/** Each calendar month's total over the days, oldest first; a month with nothing in it is left out. */
export function byMonth(items: readonly SpendItem[], from: IsoDate, to: IsoDate): MonthLine[] {
  const lines = new Map<string, MonthLine>();
  for (const i of within(items, from, to)) {
    const month = i.date.slice(0, 7);
    let l = lines.get(month);
    if (!l) lines.set(month, (l = { month, inr: ZERO, claim: ZERO, txnIds: [] }));
    l.inr = l.inr.plus(i.inr);
    if (i.claim) l.claim = l.claim.plus(i.inr);
    l.txnIds.push(i.txnId);
  }
  return [...lines.values()].sort((a, b) => a.month.localeCompare(b.month));
}

/** The largest single amounts spent over the days, largest first. Bills of a card whose statement is not in are left out: they are many purchases. */
export function biggest(items: readonly SpendItem[], from: IsoDate, to: IsoDate, n: number): SpendItem[] {
  return within(items, from, to)
    .filter((i) => i.inr.gt(0) && i.category !== "cardBills")
    .sort((a, b) => b.inr.cmp(a.inr) || a.date.localeCompare(b.date) || a.txnId.localeCompare(b.txnId))
    .slice(0, n);
}
