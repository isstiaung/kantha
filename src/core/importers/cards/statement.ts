// What every card statement reader shares. A card statement prints what was owed before it (previous or opening
// balance), its credits and debits, and what is owed after it (closing balance); its lines print no running balance. A reader
// names each line; this module turns the lines into rows carrying the amount owed after each, running on from the printed
// previous balance in date order, so a card statement goes through the same checks as a bank statement (its start, its closing
// balance, a missing month showing as a difference). The lines must add up to the statement's own totals and reach its
// closing balance, or the reader says a line was missed or misread and the folder import leaves the file for import by hand.
//
// A statement dates a line by the day of the purchase, and a purchase can reach the issuer after the statement before has
// closed: it is then printed in this statement with a day on or before that one's last. What was owed on the earlier statement's
// day did not include it, so it is booked on this statement's first day (`from`), its own day kept in `raw["Transaction date"]`:
// every statement's closing balance then stands on its own day, whichever statements are in. Pure TS.

import type { IsoDate } from "@/core/model/dates";
import { ZERO, type Dec } from "@/core/model/decimal";
import type { TransactionType } from "@/core/model/enums";
import type { CanonicalRow } from "../types";

/** One line of a card statement, as its reader read it. */
export interface CardLine {
  date: IsoDate;
  narration: string;
  /** Always positive: `credit` says which way it moved what is owed. */
  amount: Dec;
  /** A payment, refund, cashback or reversal: it lowers what is owed. */
  credit: boolean;
  /** The issuer's own charge (a fee, interest, a mark-up, the tax on one), not a purchase. */
  fee?: boolean;
  raw: Record<string, string>;
}

/** The statement's own figures, as amounts owed: a credit balance (the issuer owes the cardholder) is negative. */
export interface CardSummary {
  previous: Dec;
  closing: Dec;
  /** The totals of the period's credits and debits, where the statement prints them. */
  credits?: Dec;
  debits?: Dec;
}

/** A card line's type: every credit is a CARD_PAYMENT (the one inflow type on a card, refunds and cashback too), a charge of the issuer's a FEE. */
export function cardLineType(l: Pick<CardLine, "credit" | "fee">): TransactionType {
  return l.credit ? "CARD_PAYMENT" : l.fee ? "FEE" : "CARD_SPEND";
}

const money = (d: Dec) => d.toFixed(2);

/**
 * The statement's rows in date order (lines of one day in the order printed), each with the amount owed after it, and what
 * does not add up. `rowIndex` is the line's place as printed. `from` is the statement's first day, where it is known: a line
 * dated before it is booked on it.
 */
export function cardRows(lines: readonly CardLine[], summary: CardSummary, currency: string, from?: IsoDate): { rows: CanonicalRow[]; warnings: string[] } {
  const warnings: string[] = [];
  const placed = lines.map((line) => (from !== undefined && line.date < from ? { ...line, date: from, raw: { ...line.raw, "Transaction date": line.date } } : line));
  const ordered = placed.map((line, i) => ({ line, i })).sort((a, b) => (a.line.date < b.line.date ? -1 : a.line.date > b.line.date ? 1 : a.i - b.i));
  let owed = summary.previous;
  let credits = ZERO;
  let debits = ZERO;
  const rows: CanonicalRow[] = ordered.map(({ line, i }) => {
    if (line.credit) credits = credits.plus(line.amount);
    else debits = debits.plus(line.amount);
    owed = line.credit ? owed.minus(line.amount) : owed.plus(line.amount);
    return { tradeDate: line.date, type: cardLineType(line), amount: line.amount, fees: ZERO, taxes: ZERO, currency, narration: line.narration, balance: owed, rowIndex: i, raw: line.raw };
  });
  if (summary.credits !== undefined && !summary.credits.eq(credits)) {
    warnings.push(`The statement's credits come to ${money(summary.credits)}, the credit lines read add up to ${money(credits)}: a line was missed or misread`);
  }
  if (summary.debits !== undefined && !summary.debits.eq(debits)) {
    warnings.push(`The statement's debits come to ${money(summary.debits)}, the debit lines read add up to ${money(debits)}: a line was missed or misread`);
  }
  if (!owed.eq(summary.closing)) {
    warnings.push(`The statement's closing balance is ${money(summary.closing)}, its previous balance and the lines read give ${money(owed)}: a line was missed or misread`);
  }
  return { rows, warnings };
}
