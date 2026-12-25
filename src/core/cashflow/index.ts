// Cash flow: what came in, what was saved of it, and what was invested. Pure over the ledger: no DB, no Tauri, no DOM.
//
// The owner's accounts are one household with two sides: money (banks, cards) and investments (PORTFOLIO_ACCOUNT_TYPES and
// property, and any holding wherever it is kept). Only money crossing the household's edge is earned or spent:
//
//   Income        pay (payers.ts), interest, coupons and dividends wherever they were paid, and an EPF account's contributions,
//                 less income tax and GST paid to the government from the bank: what an employer deducts never arrives, and what
//                 the owner pays over themselves (GST collected for the government with it) was not theirs to keep either
//   Other in      every other credit from outside: refunds, people paying back, gifts, a payment in from an account not here
//   Money out     every debit to outside, and bank charges
//   Spending      money out − other in: a refund or a friend paying back undoes spending, it is not income
//   Saved         income − spending
//   Invested      net new money into the investment side: cash moved in less cash taken out, plus income that stayed there
//   Left in bank  saved − invested
//
// Netting other in against money out also makes a transfer nobody linked harmless: its debit and its credit cancel.
// Selling an investment is not income: its proceeds come back out of Invested, and its gain is a gain, not a saving.
//
// Linked rows (transfer_links) are one move. Between the two sides it is Invested, at the money side's figure; within the money
// side only what went missing on the way (a charge, an exchange difference) is money out.
//
// A card starts owing nothing, so whatever its statements do not show it was owed for was spent all the same: what it
// owed when its first statement starts, and what it owes more where a later statement starts than the rows before it add up
// to, is money out on the day before that statement; owing less there is other money in (a payment no row shows). A payment
// to a card that no statement of the card shows (its row there is the app's counterpart, raw.mirrorOf) is a move as far as it
// pays what the card's own rows show it owed; beyond that it stands in for the card's unseen spending on its own day,
// and comes off the next such line of the card, which would count it again.
//
// An unlinked payment to a fund house, broker or clearing corporation, or a credit from one, is money invested or taken out, unless
// the investment account shows an unlinked row of its own for it (the two then cancel, as above).
//
// Not counted, and reported: opening balances and the app's balance plugs other than a card's, an EPF balance moved between
// accounts, the credit a card shows for a payment made after its last statement (as far as its spending is not in the app), and moves marked
// as the owner's own whose other side is not in the app (a transfer marked internal, or a payer or payee the owner marked as an
// own account). Units arriving or leaving in kind with no cash are not money saved; they show in the change in net worth.
//
//   change in net worth = saved + not counted + gains        (gains is that remainder: prices, exchange rates, units in kind)
//
// An own account that is not in the app: money the owner keeps where no statement comes from (a payment app's deposit,
// an account abroad, a chit, money parked with family) is neither spent when it goes nor earned when it comes back. The owner
// says so of a name, once, from either page: of a payer on Cash flow's "Who pays you", or of anyone paid on Spending. Both
// keep the one mark ("own", marks.ts) under the name as statements print it, and it is read three ways, each a not counted
// entry that names the marked forms it was read by (`ownBy`):
//   1. a bank credit whose payer is marked (payers.ts: readPayers), whatever the app would have read it as
//   2. a debit paid to a marked name as the bank's transfer layouts print it (payers.ts: paidToOwnBy)
//   3. every row Spending shows under a party that is marked, money out and money back alike. Spending names the other side
//      of more rows than a payer's layouts do (a card's merchant, a company known under several names, a bank that prints
//      only a handle), so this reading is Spending's own, run here over the entries above: the rows that leave are exactly
//      those the owner saw under that party, a cut name joined to its longer one with them. What is left is what Spending
//      adds up, so the two pages agree to the paisa with any marks.
// Saved goes up by what such rows had spent and not counted comes down by the same, so the line above still holds.

import type { Account, Transaction, TransferLink } from "@/core/db/schema";
import { cashEffect, isBalancePlug } from "@/core/credits";
import { ONE, ZERO, type Dec } from "@/core/model/decimal";
import { addDays, daysBetween, type IsoDate } from "@/core/model/dates";
import { PORTFOLIO_ACCOUNT_TYPES } from "@/core/model/enums";
import { addYears, fyLabel, indianFy } from "@/core/analytics/periods";
import { paidToOwnBy, readPayers, type CreditMarks, type Payer, type PayerMarks } from "./payers";
import { spending } from "@/core/spending";
import { cardMerchant } from "@/core/spending/party";
import { isEpfMoved, isInvestmentHouse, isTaxPayee, isTaxText } from "./text";

export * from "./payers";

export const FLOW_KINDS = ["pay", "interest", "dividends", "tax", "otherIn", "out", "invested", "notCounted"] as const;
export type FlowKind = (typeof FLOW_KINDS)[number];

/** One row's part in one figure, in INR. `out` and `tax` are positive for money spent; the others are positive for money arriving. */
export interface CashFlowEntry {
  date: IsoDate;
  kind: FlowKind;
  inr: Dec;
  txnId: string;
  /** On money in that a payer of income paid back: the payer's name. */
  paidBackBy?: string;
  /** On a row not counted because its other side is an own account not in the app: the marked forms of the name that say so. */
  ownBy?: readonly string[];
}

export interface CashFlowInput {
  accounts: readonly Account[];
  transactions: readonly Transaction[];
  links: readonly Pick<TransferLink, "outTxnId" | "inTxnId">[];
  marks: PayerMarks;
  /** The owner's word on single credits. */
  credits?: CreditMarks;
  /** INR per unit of a currency on a day; null when unknown. */
  rate: (currency: string, date: IsoDate) => Dec | null;
}

export interface CashFlow {
  entries: CashFlowEntry[];
  payers: Payer[];
  /** Rows left out for want of an exchange rate. */
  unconverted: string[];
}

const mirrored = (t: Transaction): boolean => ((t.raw as Record<string, unknown> | null) ?? {}).mirrorOf !== undefined;

/** Accounts that pay the owner's own money back; an employer's ESOP plan or EPF does not. */
const PAYS_BACK: ReadonlySet<string> = new Set(["bank", "broker", "mf_folio_set", "fd_platform", "bond_platform"]);
/** Days and share an investment account's own row may differ by from the bank's row of the same move. */
const SAME_MOVE_DAYS = 10;
const SAME_MOVE_SHARE = "0.02";

/** Rows joined by links, each group once: a payment split over several rows is still one move. */
function linkGroups(txnById: ReadonlyMap<string, Transaction>, links: CashFlowInput["links"]): Transaction[][] {
  const parent = new Map<string, string>();
  const find = (x: string): string => {
    let r = x;
    while (parent.has(r) && parent.get(r) !== r) r = parent.get(r)!;
    return r;
  };
  for (const l of links) {
    if (!txnById.has(l.outTxnId) || !txnById.has(l.inTxnId)) continue;
    for (const id of [l.outTxnId, l.inTxnId]) if (!parent.has(id)) parent.set(id, id);
    parent.set(find(l.outTxnId), find(l.inTxnId));
  }
  const groups = new Map<string, Transaction[]>();
  for (const id of parent.keys()) {
    const r = find(id);
    const g = groups.get(r);
    if (g) g.push(txnById.get(id)!);
    else groups.set(r, [txnById.get(id)!]);
  }
  return [...groups.values()];
}

export function cashFlow(input: CashFlowInput): CashFlow {
  const accountById = new Map(input.accounts.map((a) => [a.id, a]));
  const txnById = new Map(input.transactions.map((t) => [t.id, t]));
  const typeOf = (t: Transaction) => accountById.get(t.accountId)?.type ?? "bank";
  const investSide = (t: Transaction): boolean => PORTFOLIO_ACCOUNT_TYPES.has(typeOf(t)) || typeOf(t) === "property";
  const entries: CashFlowEntry[] = [];
  const unconverted = new Set<string>();
  const rateOf = (t: Transaction): Dec | null => (t.currency === "INR" ? ONE : t.fxRateToInr !== null && !t.fxRateToInr.isZero() ? t.fxRateToInr : input.rate(t.currency, t.tradeDate));
  const toInr = (t: Transaction, native: Dec): Dec | null => {
    if (native.isZero()) return ZERO;
    const rate = rateOf(t);
    if (rate === null) unconverted.add(t.id);
    return rate === null ? null : native.times(rate);
  };
  const add = (t: Transaction, kind: FlowKind, inr: Dec, ownBy?: readonly string[]) => {
    if (!inr.isZero()) entries.push({ date: t.tradeDate, kind, inr, txnId: t.id, ...(ownBy ? { ownBy } : {}) });
  };

  // A card's rows that are only the app's counterpart of a bank's row (no statement shows them), walked in day order with
  // what the card's own rows show it owed. Such a payment is a move between own accounts as far as it pays what was owed: those
  // purchases were counted when they were made. Beyond that it paid for spending the app cannot see, and stands in for it on its
  // own day; the same the other way for money the issuer paid back, beyond the credit the rows show. Where a later
  // statement then starts from a balance the rows do not add up to, its opening line is that unseen spending in full, so
  // what has stood in since the line before comes off it. And where the next statement starts with no such line, the rows
  // with the payment in them add up to what it printed: the payment was a move, all of it.
  const inLink = new Set(input.links.filter((l) => txnById.has(l.outTxnId) && txnById.has(l.inTxnId)).flatMap((l) => [l.outTxnId, l.inTxnId]));
  /** Per counterpart: the part of its cash that stands in, signed as its cash is. */
  const standsIn = new Map<string, Dec>();
  /** Per opening or gap line of a card: what has stood in since the line before, in the card's currency. */
  const takenUp = new Map<string, Dec>();
  for (const a of input.accounts) {
    if (a.type !== "credit_card") continue;
    // a line of the app's dated the day before a statement stands where that statement starts: after everything else of the day
    const rows = input.transactions
      .filter((x) => x.accountId === a.id)
      .sort((x, y) => x.tradeDate.localeCompare(y.tradeDate) || Number(isBalancePlug(x)) - Number(isBalancePlug(y)) || x.id.localeCompare(y.id));
    let balance = ZERO;
    let waiting: { id: string; beyond: Dec }[] = [];
    for (const t of rows) {
      const cash = cashEffect(t);
      if (mirrored(t) && inLink.has(t.id)) {
        const room = cash.gt(0) ? balance.neg() : balance;
        const within = room.lt(0) ? ZERO : room.gt(cash.abs()) ? cash.abs() : room;
        waiting.push({ id: t.id, beyond: cash.gt(0) ? cash.minus(within) : cash.plus(within) });
      } else if (isBalancePlug(t)) {
        for (const w of waiting) standsIn.set(w.id, w.beyond);
        takenUp.set(t.id, waiting.reduce((sum, w) => sum.plus(w.beyond), ZERO));
        waiting = [];
      } else {
        waiting = [];
      }
      balance = balance.plus(cash);
    }
    // after the card's last statement nothing takes the balance up
    for (const w of waiting) standsIn.set(w.id, w.beyond);
  }
  /** The share of a linked row that is a move between own accounts. */
  const moved = (t: Transaction): Dec => {
    const beyond = standsIn.get(t.id);
    const cash = cashEffect(t);
    return beyond === undefined || cash.isZero() ? ONE : ONE.minus(beyond.div(cash));
  };

  const linked = new Set<string>();
  for (const group of linkGroups(txnById, input.links)) {
    for (const t of group) linked.add(t.id);
    const share = new Map(group.map((t) => [t.id, moved(t)]));
    const rows = group.filter((t) => !share.get(t.id)!.isZero());
    const money = rows.filter((t) => !investSide(t));
    const crosses = rows.some(investSide);
    for (const t of group) if (!share.get(t.id)!.eq(ONE)) add(t, "notCounted", (toInr(t, cashEffect(t)) ?? ZERO).times(ONE.minus(share.get(t.id)!)));
    // between own banks a side without a rate leaves nothing to compare the other with: neither is counted
    if (!crosses && money.filter((t) => toInr(t, cashEffect(t)) === null).length > 0) continue;
    let left = ZERO;
    let last: Transaction | null = null;
    for (const t of money) {
      const inr = toInr(t, cashEffect(t));
      if (inr === null) continue;
      if (crosses) {
        const fee = t.type === "WITHDRAWAL" ? (toInr(t, t.fees) ?? ZERO) : ZERO;
        add(t, "invested", inr.plus(fee).neg());
        add(t, "out", fee);
      } else {
        left = left.plus(inr.times(share.get(t.id)!));
        // what is left is shown on the later row; of two on one day, on the statement's own and not the app's counterpart
        if (last === null || t.tradeDate > last.tradeDate || (t.tradeDate === last.tradeDate && (mirrored(last) !== mirrored(t) ? mirrored(last) : t.id > last.id))) last = t;
      }
    }
    if (last) add(last, "out", left.neg());
  }

  // the rows by day, so that what pairs with what does not depend on the order they came in
  const inOrder = [...input.transactions].sort((a, b) => a.tradeDate.localeCompare(b.tradeDate) || a.id.localeCompare(b.id));
  // an investment account's own cash rows nobody linked: the bank's row of the same move cancels against one of them
  const openMoves = inOrder
    .filter((t) => !linked.has(t.id) && investSide(t) && (t.type === "DEPOSIT" || t.type === "WITHDRAWAL") && t.flowClass !== "internal" && !cashEffect(t).isZero())
    .map((t) => ({ t, inr: cashEffect(t).times(rateOf(t) ?? ZERO), used: false }));
  const shownThere = (t: Transaction, inr: Dec): boolean => {
    const o = openMoves.find((m) => !m.used && Math.abs(daysBetween(m.t.tradeDate, t.tradeDate)) <= SAME_MOVE_DAYS && m.inr.plus(inr).abs().lte(inr.abs().times(SAME_MOVE_SHARE)));
    if (o) o.used = true;
    return o !== undefined;
  };
  const ofInvestment = (t: Transaction, inr: Dec) => typeOf(t) === "bank" && isInvestmentHouse(t.narration) && !shownThere(t, inr);

  const credits: { t: Transaction; inr: Dec }[] = [];
  for (const t of inOrder) {
    if (linked.has(t.id)) continue;
    const cash = cashEffect(t);
    if (typeOf(t) === "credit_card" && isBalancePlug(t)) {
      // a card's balance no row accounts for was spent, or paid, where no statement shows it: less what payments since
      // the line before have stood in for already, which is this line's share of nothing new
      const stood = takenUp.get(t.id) ?? ZERO;
      const all = toInr(t, cash);
      const before = toInr(t, stood);
      if (all === null || before === null) continue;
      const spent = all.neg().minus(before);
      add(t, spent.gt(0) ? "out" : "otherIn", spent.abs());
      add(t, "notCounted", before.neg());
      continue;
    }
    if (cash.isZero()) continue;
    const inr = toInr(t, cash);
    if (inr === null) continue;
    const invest = investSide(t);
    if (isBalancePlug(t)) {
      add(t, "notCounted", inr);
      continue;
    }
    switch (t.type) {
      case "INTEREST":
      case "COUPON":
      case "DIVIDEND":
        add(t, t.type === "DIVIDEND" ? "dividends" : "interest", inr);
        if (invest) add(t, "invested", inr);
        break;
      case "BUY":
      case "SELL":
      case "MATURITY":
        // inside an investment account cash and holding are one side; in a bank the holding is the investment
        if (!invest) add(t, "invested", inr.neg());
        break;
      case "FEE":
        if (!invest) add(t, isTaxText(t.narration) ? "tax" : "out", inr.neg());
        break;
      case "TAX":
        if (!invest) add(t, "tax", inr.neg());
        break;
      case "REWARD":
        add(t, "interest", inr);
        if (invest) add(t, "invested", inr);
        break;
      default: {
        if (t.flowClass === "internal" || (typeOf(t) === "epf" && isEpfMoved(t.narration))) {
          add(t, "notCounted", inr);
          break;
        }
        if (invest) add(t, "invested", inr);
        else if (typeOf(t) === "bank" ? isTaxText(t.narration) : typeOf(t) === "credit_card" && isTaxPayee(cardMerchant(t.narration ?? ""))) {
          // tax paid by card is tax all the same: the card prints the payee with its town glued on
          add(t, "tax", inr.neg());
          break;
        } else {
          const ownBy = inr.lt(0) ? paidToOwnBy(t.narration, input.marks) : [];
          if (ownBy.length > 0) {
            add(t, "notCounted", inr, ownBy);
            break;
          }
        }
        if (inr.lt(0)) add(t, ofInvestment(t, inr) ? "invested" : "out", inr.neg());
        else if (typeOf(t) === "epf") add(t, "pay", inr);
        else if (typeOf(t) === "bank") credits.push({ t, inr });
        else add(t, "otherIn", inr);
      }
    }
  }
  const reading = readPayers(credits, input.accounts.filter((a) => PAYS_BACK.has(a.type)).map((a) => a.institution), input.marks, input.credits);
  const marked = new Set(reading.payers.filter((p) => p.why === "marked").flatMap((p) => p.txns.map((t) => t.id)));
  for (const { t, inr } of credits) {
    const backBy = reading.back.get(t.id);
    // paid back for what the owner spent for the payer: it comes off spending, as those purchases went on
    if (backBy !== undefined) entries.push({ date: t.tradeDate, kind: "otherIn", inr, txnId: t.id, paidBackBy: backBy });
    else if (reading.own.has(t.id)) add(t, "notCounted", inr, reading.own.get(t.id));
    else if (reading.income.has(t.id) || t.flowClass === "income") add(t, "pay", inr);
    else if (!marked.has(t.id) && ofInvestment(t, inr)) add(t, "invested", inr.neg());
    else add(t, "otherIn", inr);
  }
  // The rows Spending shows under a party the owner marked as an own account: neither spent nor paid back. Somebody
  // paid has one money out or money back entry a row (a row with more is a statement's own line, which cannot be marked).
  if (Object.values(input.marks).includes("own")) {
    const aside = spending({ accounts: input.accounts, transactions: input.transactions, links: input.links, entries, marks: {}, payers: input.marks }).aside;
    const ownBy = new Map(aside.map((i) => [i.txnId, i.ownBy]));
    entries.forEach((e, i) => {
      const by = e.kind === "out" || e.kind === "otherIn" ? ownBy.get(e.txnId) : undefined;
      if (by !== undefined) entries[i] = { date: e.date, kind: "notCounted", inr: e.kind === "out" ? e.inr.neg() : e.inr, txnId: e.txnId, ownBy: by };
    });
  }
  entries.sort((a, b) => a.date.localeCompare(b.date) || a.txnId.localeCompare(b.txnId) || a.kind.localeCompare(b.kind));
  return { entries, payers: reading.payers, unconverted: [...unconverted] };
}

export interface CashFlowTotals {
  from: IsoDate;
  to: IsoDate;
  pay: Dec;
  interest: Dec;
  dividends: Dec;
  /** Income tax and GST paid to the government, less refunds. */
  tax: Dec;
  /** pay + interest + dividends − tax. */
  income: Dec;
  otherIn: Dec;
  out: Dec;
  /** out − otherIn. */
  spending: Dec;
  /** income − spending. */
  saved: Dec;
  /** putIn − takenOut. */
  invested: Dec;
  /** Money moved into investments, and income kept there. */
  putIn: Dec;
  /** Money that came back out of them: sold, matured, withdrawn. */
  takenOut: Dec;
  /** saved − invested. */
  leftInBank: Dec;
  notCounted: Dec;
  /** saved ÷ income; null when nothing was earned. */
  savingsRate: Dec | null;
  investedRate: Dec | null;
  /** Rows behind each figure, oldest first. */
  txnIds: Record<FlowKind | "putIn" | "takenOut", string[]>;
}

/** Totals over [from, to], both days included. */
export function cashFlowTotals(entries: readonly CashFlowEntry[], from: IsoDate, to: IsoDate): CashFlowTotals {
  const sum = Object.fromEntries(FLOW_KINDS.map((k) => [k, ZERO])) as Record<FlowKind, Dec>;
  const txnIds = { ...Object.fromEntries(FLOW_KINDS.map((k) => [k, [] as string[]])), putIn: [], takenOut: [] } as unknown as CashFlowTotals["txnIds"];
  let putIn = ZERO;
  let takenOut = ZERO;
  for (const e of entries) {
    if (e.date < from || e.date > to) continue;
    sum[e.kind] = sum[e.kind].plus(e.inr);
    txnIds[e.kind].push(e.txnId);
    if (e.kind !== "invested") continue;
    if (e.inr.gt(0)) putIn = putIn.plus(e.inr);
    else takenOut = takenOut.minus(e.inr);
    txnIds[e.inr.gt(0) ? "putIn" : "takenOut"].push(e.txnId);
  }
  const income = sum.pay.plus(sum.interest).plus(sum.dividends).minus(sum.tax);
  const spending = sum.out.minus(sum.otherIn);
  const saved = income.minus(spending);
  const rate = (x: Dec) => (income.gt(0) ? x.div(income) : null);
  return { from, to, ...sum, putIn, takenOut, income, spending, saved, leftInBank: saved.minus(sum.invested), savingsRate: rate(saved), investedRate: rate(sum.invested), txnIds };
}

export type CashFlowStep = "fy" | "year" | "month";

export interface CashFlowPeriod {
  key: string;
  label: string;
  from: IsoDate;
  /** The period's last day, or the as-of day when that comes first. */
  to: IsoDate;
  /** The as-of day falls inside: the period is not over. */
  soFar: boolean;
}

/** The periods from `first` to `asOf`, oldest first. */
export function cashFlowPeriods(step: CashFlowStep, first: IsoDate, asOf: IsoDate): CashFlowPeriod[] {
  const out: CashFlowPeriod[] = [];
  let from: IsoDate = step === "fy" ? `${indianFy(first)}-04-01` : step === "year" ? `${first.slice(0, 4)}-01-01` : `${first.slice(0, 7)}-01`;
  while (from <= asOf) {
    const y = Number(from.slice(0, 4));
    const m = Number(from.slice(5, 7));
    const next: IsoDate = step === "month" ? (m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, "0")}-01`) : `${y + 1}${from.slice(4)}`;
    const end = addDays(next, -1);
    out.push({ key: from, label: step === "fy" ? fyLabel(y) : step === "year" ? String(y) : from.slice(0, 7), from, to: end < asOf ? end : asOf, soFar: end > asOf });
    from = next;
  }
  return out;
}

/** The same period a year earlier; of a period not over yet, the same days. */
export function yearBefore(p: CashFlowPeriod): { from: IsoDate; to: IsoDate } {
  return { from: addYears(p.from, -1), to: p.soFar ? addYears(p.to, -1) : addDays(addYears(addDays(p.to, 1), -1), -1) };
}

/** Net worth as a share of all income so far: what is left of everything earned, gains included, so it can pass 1. Null when nothing was earned. */
export function keptOfIncome(all: CashFlowTotals, netWorth: Dec): Dec | null {
  return all.income.gt(0) ? netWorth.div(all.income) : null;
}

/** What the change in net worth was besides saving: prices, exchange rates and units in kind. */
export function gainsOf(t: CashFlowTotals, netWorthBefore: Dec, netWorthAfter: Dec): Dec {
  return netWorthAfter.minus(netWorthBefore).minus(t.saved).minus(t.notCounted);
}
