// The year's investment income other than gains, as a return's "income from other sources" part needs it: interest by
// who paid it, dividends by the five periods the return asks for, tax deducted at source by payer and kind, and the income tax
// the owner paid from a bank account. Pure TS: no DB, no Tauri, no DOM. Data and reason codes only; the page words them.
//
// NOT a tax engine: nothing is taxed here, no deduction is applied (s.80TTA, s.57), and nothing is read from a narration that
// the ledger and Cash flow do not already read. Every figure is INR, converted as Cash flow converts a row (the row's own
// rate, else the app's rate of the day).
//
// WHAT COUNTS, by the ledger's own types (model/enums.ts):
//   interest    INTEREST and COUPON rows at amount (the gross, where a tax was recorded as deducted: cash is amount − taxes),
//               and what an FD or RD paid at maturity over what was put in, which the gains report lists as not a capital gain
//               (gains.ts `notCapital`, "interest"). The two never hold the same money: Cash flow counts an FD's maturity as
//               money taken out of investments, whole, and none of it as interest; a payout along the way is its own INTEREST
//               row and is not in the maturity's amount; interest added to the deposit raised what was put in. So each rupee
//               is here once, and the total is Cash flow's interest plus the maturities' (and the differences below).
//   dividends   DIVIDEND rows at amount, on the day the row is dated (the day the money arrived).
//   TDS         `taxes` on an interest or dividend row; a TAX row whose text says so in the words
//                the bank reader types such a row by ("TDS", "tax deducted").
//   tax paid    the rows Cash flow counts as tax, less a bank's own TDS line and less GST.
//
// KEPT APART, not in the totals, each with its code:
//   - interest inside EPF, PPF or NPS (classify.ts: a retirement account holds nothing these rules tax);
//   - a dividend of an Indian company or fund received before 1 Apr 2020: exempt in the holder's hands then (the company or
//     fund paid the tax). Source: Memorandum to the Finance Bill, 2020, "Removing dividend distribution tax", items (ii), (iv)
//     and (xi): s.10(34) and s.10(35) do not apply to dividends received on or after 1 Apr 2020; s.115BBDA (10% on dividends
//     over ₹10 lakh a year) only to dividends up to 31 Mar 2020. A year before that with over ₹10 lakh of them is not sure;
//   - tax withheld abroad on a foreign dividend: a credit against Indian tax, not TDS;
//   - the paise a registrar kept when it paid a dividend or coupon cut to the rupee: booked as `taxes` (income/index.ts), and
//     told from TDS the way that module tells it: under one rupee, and what arrived is a whole number of rupees;
//   - rewards (REWARD rows: a share or cashback given as a reward): income of some kind, but the rules here do not cover them.
//
// NOT KNOWN, said by a code and never guessed:
//   - interest the app typed from a holding's own terms or because a coupon recurs is booked as it
//     arrived, with no tax: if tax was deducted before it arrived, the gross and the TDS are not in the ledger. The amount
//     here is what arrived ("interest_booked_as_received");
//   - which year a tax payment was for: the ledger has the day and the amount only.

import type { AnalyticsContext } from "@/core/analytics/context";
import { indianFy } from "@/core/analytics/periods";
import { cashFlow, type CashFlowInput } from "@/core/cashflow";
import { payerOf } from "@/core/cashflow/payers";
import type { Transaction } from "@/core/db/schema";
import { isPayoutRow } from "@/core/fixedincome/paidToBank";
import { isRecurringRow } from "@/core/income";
import { ONE, ZERO, type Dec } from "@/core/model/decimal";
import type { IsoDate } from "@/core/model/dates";
import type { AccountType } from "@/core/model/enums";
import { cardMerchant } from "@/core/spending/party";
import { depositAccrual, unpaidIn } from "./accrual";
import { classify, taxKey, type TaxInstrument } from "./classify";
import type { TaxLinesReport } from "./gains";

// -- dated data ---------------------------------------------------------------------------------------------------------------

/** Dividends of Indian companies and funds are taxed in the holder's hands when received from this day (see the head). */
export const DIVIDENDS_TAXED_IN_HAND_FROM: IsoDate = "2020-04-01";
/** Before that day, dividends over this much a year were taxed at 10% in the holder's hands (s.115BBDA); the app does not work it out. */
export const DIVIDEND_LIMIT_BEFORE_2020 = "1000000";

/**
 * The five periods a return asks dividends by (they are the advance-tax instalment days): up to 15 Jun,
 * 16 Jun to 15 Sep, 16 Sep to 15 Dec, 16 Dec to 15 Mar, 16 Mar to 31 Mar.
 */
export function returnPeriods(fy: number): { from: IsoDate; to: IsoDate }[] {
  return [
    { from: `${fy}-04-01`, to: `${fy}-06-15` },
    { from: `${fy}-06-16`, to: `${fy}-09-15` },
    { from: `${fy}-09-16`, to: `${fy}-12-15` },
    { from: `${fy}-12-16`, to: `${fy + 1}-03-15` },
    { from: `${fy + 1}-03-16`, to: `${fy + 1}-03-31` },
  ];
}

/** Which of the five periods a day falls in: 0 to 4. */
export function returnPeriodOf(date: IsoDate): number {
  const i = returnPeriods(indianFy(date)).findIndex((p) => date <= p.to);
  return i < 0 ? 4 : i;
}

// -- codes --------------------------------------------------------------------------------------------------------------------

/** Why a figure is not the whole story; the page words each code. */
export const INCOME_REASONS = [
  "interest_booked_as_received", // typed from a holding's terms or a recurring coupon: as it arrived; any tax deducted first is not known
  "fd_interest_at_maturity", // an FD's or RD's interest counted whole in the year it was paid; a return may spread it over the years it built up
  "retirement_interest_apart", // interest inside EPF, PPF or NPS is kept apart
  "dividends_exempt_before_2020", // Indian dividends received before 1 Apr 2020 are kept apart: the company or fund paid the tax
  "dividends_over_10_lakh_before_2020", // over ₹10 lakh of them in the year: 10% was due on the excess, not worked out
  "fx_conversion_rule", // an amount in another currency is at the app's exchange rates; the return converts by its own rule
  "exchange_rate", // rows left out for want of an exchange rate
  "rewards_apart", // rewards (a share, cashback) are kept apart: the rules have no row for them
  "tds_not_valued", // TDS with no rupee figure on record
  "tax_payment_year_not_known", // a tax payment is listed in the year it was paid; the ledger does not say which year it was for
] as const;
export type IncomeReason = (typeof INCOME_REASONS)[number];

/** What the figures take for granted, for the page to say once. */
export const INCOME_ASSUMPTIONS = [
  "income_on_day_received", // interest and dividends are counted on the day the money arrived, not the day they were declared or accrued
  "no_deductions", // nothing is taken off (savings interest up to a limit, interest paid to earn a dividend)
  "bank_tds_taken_as_interest", // a bank's own "TDS" line is taken as tax on the interest it paid
  "foreign_tax_not_credited", // tax withheld abroad is listed, not set against anything
] as const;
export type IncomeAssumption = (typeof INCOME_ASSUMPTIONS)[number];

export const TDS_KINDS = ["interest", "dividend", "other"] as const;
export type TdsKind = (typeof TDS_KINDS)[number];

// -- shapes -------------------------------------------------------------------------------------------------------------------

/** One row's interest or dividend, INR. */
export interface IncomeEntry {
  txnId: string;
  date: IsoDate;
  fy: number;
  kind: "interest" | "dividend";
  accountId: string;
  instrumentId: string | null;
  /** The gross where the ledger has the tax deducted; else what arrived. Negative for income taken back. */
  amount: Dec;
  /** TDS recorded on the row (never a foreign tax, never a registrar's rounding). */
  tds: Dec;
  /** A dividend from abroad: the tax withheld there. */
  foreignTax: Dec;
  /** The paise a registrar kept by paying cut to the rupee. */
  roundingKept: Dec;
  /** A dividend from abroad, or interest in another currency. */
  foreign: boolean;
  /** False: kept apart (see `apart`), in no total. */
  counted: boolean;
  apart: "retirement" | "exempt_before_2020" | null;
  /** Interest booked as it arrived by a rule of the app's: the gross is not known. */
  asReceived: boolean;
  /** What an FD or RD paid at maturity over what was put in. */
  atMaturity: boolean;
  /** Which of the five periods the day falls in, 0 to 4. */
  period: number;
}

export interface TdsEntry {
  txnId: string;
  date: IsoDate;
  fy: number;
  kind: TdsKind;
  /** Who deducted it: the holding when the row names one, else the account. */
  accountId: string;
  instrumentId: string | null;
  /** INR; null: no rupee figure on record. */
  amount: Dec | null;
}

/** A row Cash flow counts as tax paid to the government from the money side, that is not a bank's own TDS line. */
export interface TaxPayment {
  txnId: string;
  date: IsoDate;
  fy: number;
  accountId: string;
  /** INR, positive. */
  amount: Dec;
  /** GST by the row's own words; everything else Cash flow reads as tax is income tax. */
  what: "income_tax" | "gst";
  /** Money that came back from the government. */
  refund: boolean;
}

export interface InterestPayer {
  /** The holding that paid (an FD, a bond: its issuer), or the account the interest was paid in when the row names none (a bank's own). */
  kind: "instrument" | "account";
  instrumentId: string | null;
  /** `taxKey` of the instrument. */
  instrumentKey: string | null;
  /** For an account payer; for an instrument, the account of its first row in the year. */
  accountId: string;
  amount: Dec;
  tds: Dec;
  /** Of `amount`: booked as it arrived, gross not known. */
  asReceived: Dec;
  /** Of `amount`: paid at maturity over what was put in. */
  atMaturity: Dec;
  foreign: boolean;
  rows: number;
  reasons: IncomeReason[];
}

export interface DividendPeriod {
  from: IsoDate;
  to: IsoDate;
  indian: Dec;
  foreign: Dec;
}

export interface IncomeYear {
  fy: number;
  interest: {
    /** Everything counted: gross where known. */
    total: Dec;
    payers: InterestPayer[];
    asReceived: Dec;
    atMaturity: Dec;
    foreign: Dec;
    /** Interest inside EPF, PPF or NPS: not in the total. */
    retirement: Dec;
    /**
     * `total` with each deposit's interest moved to the years it was earned in (accrual.ts): what a bank reports as it accrues.
     * Equal to `total` where no deposit's interest crosses a year.
     */
    byYearEarned: Dec;
    /** Deposits that stood in the year with no interest paid so far that covers any day of it, and what was put into them. */
    depositsUnpaid: { count: number; putIn: Dec };
  };
  dividends: {
    /** The five periods, in order. */
    periods: DividendPeriod[];
    indian: Dec;
    foreign: Dec;
    foreignTaxWithheld: Dec;
    /** Indian dividends received before 1 Apr 2020: not in `indian` nor in the periods. */
    exemptBefore2020: Dec;
  };
  tds: {
    total: Dec;
    byKind: Record<TdsKind, Dec>;
    /** Per kind and payer (the holding, else the account). */
    byPayer: { kind: TdsKind; accountId: string; instrumentId: string | null; amount: Dec }[];
    /** Rows with no rupee figure: not in the totals. */
    unvalued: number;
  };
  taxPaid: {
    /** Income tax paid in the year, refunds not taken off. */
    incomeTax: Dec;
    /** The income-tax payments, by date. */
    payments: TaxPayment[];
    incomeTaxRefunds: Dec;
    /** GST paid less GST refunded: listed so the difference from Cash flow's tax line is plain; not income tax. */
    gst: Dec;
  };
  rewards: { rows: number; amount: Dec };
  roundingKept: Dec;
  reasons: IncomeReason[];
}

export interface InvestmentIncome {
  /** Interest and dividends row by row, by date: counted or kept apart. */
  entries: IncomeEntry[];
  tds: TdsEntry[];
  /** Every row Cash flow counts as tax, less a bank's own TDS lines: income tax and GST, payments and refunds. */
  taxPaid: TaxPayment[];
  /** Rows left out for want of an exchange rate. */
  unconverted: string[];
  /** Ascending, every financial year from the first with anything to the last. */
  years: IncomeYear[];
  assumptions: readonly IncomeAssumption[];
}

export interface IncomeOptions {
  /** Transfer links: Cash flow needs them to tell a tax payment from a move between own accounts. */
  links: CashFlowInput["links"];
}

// -- readings -----------------------------------------------------------------------------------------------------------------

/** The words the bank reader types a row as TAX by (importers/presets/builtin.ts), and other readers write. */
const TDS_TEXT = /\bTDS\b|TAX\s+DEDUCTED/i;
/** GST among the rows Cash flow reads as tax (cashflow/text.ts TAX_TEXT: its GST half). */
const GST_TEXT = /\bCBIC\b|\bGST|\bGOODS AND SERVICES? T/;
const FOREIGN_CLASSES: ReadonlySet<string> = new Set(["foreign_share", "foreign_fund"]);
/** Nothing in particular: only the account decides (classify.ts looks at the account first). */
const ANY_HOLDING: TaxInstrument = { kind: "cash", assetClass: "cash", subClass: null, geography: "india", exchange: null, isin: null, identifiers: {}, name: "", symbol: null };

/** Rows that are tax deducted at source and nothing else: what it was cut on, and the amount in INR, given the row's rate (null: none). */
type TdsReader = (t: Transaction, account: AccountType | null, rate: Dec | null) => Pick<TdsEntry, "kind" | "amount"> | null;
/** The first that knows a row reads it. */
export const TDS_ROWS: readonly TdsReader[] = [
  // the line says so; a bank cuts it on the interest it pays
  (t, account, rate) => (t.type === "TAX" && TDS_TEXT.test(t.narration ?? "") ? { kind: account === "bank" ? "interest" : "other", amount: rate && t.amount.times(rate) } : null),
];

/** A registrar's rounding booked as `taxes` (income/index.ts, the "rounded" fit): under a rupee, and a whole number of rupees arrived. */
function isRoundingKept(t: Transaction): boolean {
  return t.taxes.gt(0) && t.taxes.lt(1) && t.amount.minus(t.taxes).isInteger();
}

/** The text that says who a tax row's other side is, as Cash flow reads it: a card's merchant, a UPI payment's payee, else the whole text. */
function partyText(t: Transaction, type: AccountType | null): string {
  const clean = (s: string | null): string => (s ?? "").toUpperCase().replace(/\s+/g, " ").trim();
  if (type === "credit_card") return clean(cardMerchant(t.narration ?? ""));
  const p = payerOf(t.narration);
  return p.upi ? clean(p.name) : clean(t.narration);
}

const fresh = <K extends string>(keys: readonly K[]): Record<K, Dec> => Object.fromEntries(keys.map((k) => [k, ZERO])) as Record<K, Dec>;

/**
 * Interest, dividends, TDS and tax paid, row by row and per financial year. `report` is the gains report (`capitalGains` or
 * `taxLines`) of the same ledger: its `notCapital` lines carry what FDs and RDs paid at maturity.
 */
export function investmentIncome(a: AnalyticsContext, report: Pick<TaxLinesReport, "notCapital">, options: IncomeOptions): InvestmentIncome {
  const base = a.ctx.baseCurrency;
  const txnById = new Map<string, Transaction>(a.txns.map((t) => [t.id, t]));
  const typeOf = (accountId: string): AccountType | null => a.ctx.accounts.get(accountId)?.type ?? null;
  const rateOf = (t: Transaction): Dec | null => (t.currency === base ? ONE : t.fxRateToInr !== null && !t.fxRateToInr.isZero() ? t.fxRateToInr : a.ctx.fx.rate(t.currency, base, t.tradeDate));
  const tdsOf = (t: Transaction): ReturnType<TdsReader> => {
    for (const read of TDS_ROWS) {
      const cut = read(t, typeOf(t.accountId), rateOf(t));
      if (cut) return cut;
    }
    return null;
  };
  const inRetirement = (accountId: string): boolean => {
    const c = classify(ANY_HOLDING, typeOf(accountId));
    return !c.capital && c.instead === "retirement";
  };
  const fromAbroad = (t: Transaction): boolean => {
    const i = t.instrumentId === null ? undefined : a.ctx.instruments.get(t.instrumentId);
    if (!i) return t.currency !== base;
    const c = classify(i, typeOf(t.accountId));
    return c.capital && FOREIGN_CLASSES.has(c.taxClass);
  };

  const entries: IncomeEntry[] = [];
  const tds: TdsEntry[] = [];
  const taxPaid: TaxPayment[] = [];
  const rewards: { fy: number; amount: Dec }[] = [];
  const unconverted = new Set<string>();

  for (const t of a.txns) {
    const fy = indianFy(t.tradeDate);
    if (t.type === "INTEREST" || t.type === "COUPON" || t.type === "DIVIDEND") {
      if (t.amount.isZero() && t.taxes.isZero()) continue;
      const rate = rateOf(t);
      if (rate === null) {
        unconverted.add(t.id);
        continue;
      }
      const dividend = t.type === "DIVIDEND";
      const foreign = dividend ? fromAbroad(t) : t.currency !== base;
      const rounding = isRoundingKept(t);
      const tax = rounding ? ZERO : t.taxes.times(rate);
      const retirement = !dividend && inRetirement(t.accountId);
      const exempt = dividend && !foreign && t.tradeDate < DIVIDENDS_TAXED_IN_HAND_FROM;
      const withheldAbroad = dividend && foreign;
      const entry: IncomeEntry = {
        txnId: t.id,
        date: t.tradeDate,
        fy,
        kind: dividend ? "dividend" : "interest",
        accountId: t.accountId,
        instrumentId: t.instrumentId,
        amount: t.amount.times(rate),
        tds: withheldAbroad || retirement ? ZERO : tax,
        foreignTax: withheldAbroad ? tax : ZERO,
        roundingKept: rounding ? t.taxes.times(rate) : ZERO,
        foreign,
        counted: !retirement && !exempt,
        apart: retirement ? "retirement" : exempt ? "exempt_before_2020" : null,
        asReceived: !dividend && t.taxes.isZero() && (isPayoutRow(t) || isRecurringRow(t)),
        atMaturity: false,
        period: returnPeriodOf(t.tradeDate),
      };
      entries.push(entry);
      if (!entry.tds.isZero()) tds.push({ txnId: t.id, date: t.tradeDate, fy, kind: dividend ? "dividend" : "interest", accountId: t.accountId, instrumentId: t.instrumentId, amount: entry.tds });
    } else if (t.type === "REWARD") {
      const rate = rateOf(t);
      if (rate === null) unconverted.add(t.id);
      else if (!t.amount.isZero()) rewards.push({ fy, amount: t.amount.times(rate) });
    } else {
      const cut = tdsOf(t);
      if (cut) tds.push({ txnId: t.id, date: t.tradeDate, fy, accountId: t.accountId, instrumentId: t.instrumentId, ...cut });
    }
  }

  // what FDs and RDs paid at maturity over what was put in: interest, once (see the head)
  for (const l of report.notCapital) {
    if (l.instead !== "interest") continue;
    const t = txnById.get(l.saleTxnId);
    const rate = t ? rateOf(t) : null;
    const tax = t && rate !== null ? t.taxes.times(rate) : ZERO;
    const amount = l.amount.plus(tax);
    if (amount.isZero() && tax.isZero()) continue;
    entries.push({ txnId: l.saleTxnId, date: l.date, fy: l.fy, kind: "interest", accountId: l.accountId, instrumentId: l.instrumentId, amount, tds: tax, foreignTax: ZERO, roundingKept: ZERO, foreign: t !== undefined && t.currency !== base, counted: true, apart: null, asReceived: false, atMaturity: true, period: returnPeriodOf(l.date) });
    if (!tax.isZero()) tds.push({ txnId: l.saleTxnId, date: l.date, fy: l.fy, kind: "interest", accountId: l.accountId, instrumentId: l.instrumentId, amount: tax });
  }

  // the rows Cash flow counts as tax (its marks change what a payer's credits count as, never this)
  const flow = cashFlow({ accounts: a.input.accounts, transactions: a.input.transactions, links: options.links, marks: {}, rate: (currency, date) => a.ctx.fx.rate(currency, base, date) });
  for (const e of flow.entries) {
    if (e.kind !== "tax") continue;
    const t = txnById.get(e.txnId);
    if (!t || tdsOf(t)) continue;
    taxPaid.push({ txnId: e.txnId, date: e.date, fy: indianFy(e.date), accountId: t.accountId, amount: e.inr.abs(), what: GST_TEXT.test(partyText(t, typeOf(t.accountId))) ? "gst" : "income_tax", refund: e.inr.lt(0) });
  }

  const byDate = <T extends { date: IsoDate; txnId: string }>(x: T, y: T): number => x.date.localeCompare(y.date) || x.txnId.localeCompare(y.txnId);
  entries.sort(byDate);
  tds.sort(byDate);
  taxPaid.sort(byDate);

  const marks = [...entries.map((e) => e.fy), ...tds.map((e) => e.fy), ...taxPaid.map((e) => e.fy), ...rewards.map((r) => r.fy)];
  const years: IncomeYear[] = [];
  const deposits = depositsByYear(a, report, entries, rateOf);
  if (marks.length > 0) for (let fy = Math.min(...marks); fy <= Math.max(...marks); fy++) years.push(yearOf(fy, a, entries, tds, taxPaid, rewards, deposits));
  const noRateYears = new Set([...unconverted].map((id) => indianFy(txnById.get(id)!.tradeDate)));
  for (const y of years) if (noRateYears.has(y.fy)) y.reasons.push("exchange_rate");
  return { entries, tds, taxPaid, unconverted: [...unconverted], years, assumptions: INCOME_ASSUMPTIONS };
}

/** Each deposit's interest by the year it was earned, and which deposits a year has nothing paid for (accrual.ts). */
interface DepositsByYear {
  /** What moves into a year (+) or out of it (−) when deposits' interest is counted as it was earned. */
  moved(fy: number): Dec;
  unpaid(fy: number): { count: number; putIn: Dec };
}

function depositsByYear(a: AnalyticsContext, report: Pick<TaxLinesReport, "notCapital">, entries: readonly IncomeEntry[], rateOf: (t: Transaction) => Dec | null): DepositsByYear {
  const rows = new Map<string, { putIn: { date: IsoDate; amount: Dec }[]; paidBack: { date: IsoDate; amount: Dec }[]; interest: { date: IsoDate; amount: Dec }[] }>();
  const of = (instrumentId: string | null) => {
    if (instrumentId === null || a.ctx.instruments.get(instrumentId)?.kind !== "fd") return null;
    let r = rows.get(instrumentId);
    if (!r) rows.set(instrumentId, (r = { putIn: [], paidBack: [], interest: [] }));
    return r;
  };
  // of a closing row, what is principal: the cost of the lots it closed (the rest of it is interest, counted by `entries`)
  const costOfSale = new Map<string, Dec>();
  for (const l of report.notCapital) costOfSale.set(l.saleTxnId, (costOfSale.get(l.saleTxnId) ?? ZERO).plus(l.cost));
  for (const t of a.txns) {
    const r = of(t.instrumentId);
    if (!r) continue;
    const rate = rateOf(t);
    if (rate === null) continue;
    if (t.type === "BUY") r.putIn.push({ date: t.tradeDate, amount: t.amount.abs().times(rate) });
    else if (t.type === "MATURITY" || t.type === "SELL") r.paidBack.push({ date: t.tradeDate, amount: costOfSale.get(t.id) ?? t.amount.abs().times(rate) });
  }
  for (const e of entries) {
    if (e.kind !== "interest" || !e.counted) continue;
    of(e.instrumentId)?.interest.push({ date: e.date, amount: e.amount });
  }
  const all = [...rows.values()].map((r) => ({ rows: r, accrual: depositAccrual(r) }));
  const moved = new Map<number, Dec>();
  for (const { accrual } of all)
    for (const s of accrual.shares) {
      if (s.fy === s.paidFy) continue;
      moved.set(s.fy, (moved.get(s.fy) ?? ZERO).plus(s.amount));
      moved.set(s.paidFy, (moved.get(s.paidFy) ?? ZERO).minus(s.amount));
    }
  return {
    moved: (fy) => moved.get(fy) ?? ZERO,
    unpaid: (fy) => {
      const next = `${fy + 1}-04-01`;
      const open = all.filter((d) => unpaidIn(d.accrual, fy));
      const before = (list: readonly { date: IsoDate; amount: Dec }[]): Dec => list.filter((p) => p.date < next).reduce((acc, p) => acc.plus(p.amount), ZERO);
      return { count: open.length, putIn: open.reduce((acc, d) => acc.plus(before(d.rows.putIn)).minus(before(d.rows.paidBack)), ZERO) };
    },
  };
}

function yearOf(fy: number, a: AnalyticsContext, allEntries: readonly IncomeEntry[], allTds: readonly TdsEntry[], allPaid: readonly TaxPayment[], allRewards: readonly { fy: number; amount: Dec }[], deposits: DepositsByYear): IncomeYear {
  const reasons = new Set<IncomeReason>();
  const entries = allEntries.filter((e) => e.fy === fy);

  // -- interest, by who paid it
  const payers = new Map<string, InterestPayer>();
  let interest = ZERO;
  let asReceived = ZERO;
  let atMaturity = ZERO;
  let foreignInterest = ZERO;
  let retirement = ZERO;
  let roundingKept = ZERO;
  for (const e of entries) {
    roundingKept = roundingKept.plus(e.roundingKept);
    if (e.kind !== "interest") continue;
    if (e.apart === "retirement") {
      retirement = retirement.plus(e.amount);
      reasons.add("retirement_interest_apart");
      continue;
    }
    const instrument = e.instrumentId === null ? undefined : a.ctx.instruments.get(e.instrumentId);
    const key = e.instrumentId ?? `account:${e.accountId}`;
    let p = payers.get(key);
    if (!p) {
      p = { kind: e.instrumentId === null ? "account" : "instrument", instrumentId: e.instrumentId, instrumentKey: instrument ? taxKey(instrument) : null, accountId: e.accountId, amount: ZERO, tds: ZERO, asReceived: ZERO, atMaturity: ZERO, foreign: false, rows: 0, reasons: [] };
      payers.set(key, p);
    }
    const payer = p;
    const why = (code: IncomeReason): void => {
      reasons.add(code);
      if (!payer.reasons.includes(code)) payer.reasons.push(code);
    };
    p.amount = p.amount.plus(e.amount);
    p.tds = p.tds.plus(e.tds);
    p.rows++;
    interest = interest.plus(e.amount);
    if (e.asReceived) {
      p.asReceived = p.asReceived.plus(e.amount);
      asReceived = asReceived.plus(e.amount);
      why("interest_booked_as_received");
    }
    if (e.atMaturity) {
      p.atMaturity = p.atMaturity.plus(e.amount);
      atMaturity = atMaturity.plus(e.amount);
      why("fd_interest_at_maturity");
    }
    if (e.foreign) {
      p.foreign = true;
      foreignInterest = foreignInterest.plus(e.amount);
      why("fx_conversion_rule");
    }
  }

  // -- dividends, by the five periods
  const periods: DividendPeriod[] = returnPeriods(fy).map((p) => ({ ...p, indian: ZERO, foreign: ZERO }));
  let indian = ZERO;
  let foreign = ZERO;
  let foreignTaxWithheld = ZERO;
  let exemptBefore2020 = ZERO;
  for (const e of entries) {
    if (e.kind !== "dividend") continue;
    if (e.apart === "exempt_before_2020") {
      exemptBefore2020 = exemptBefore2020.plus(e.amount);
      reasons.add("dividends_exempt_before_2020");
      continue;
    }
    const period = periods[e.period]!;
    if (e.foreign) {
      period.foreign = period.foreign.plus(e.amount);
      foreign = foreign.plus(e.amount);
      foreignTaxWithheld = foreignTaxWithheld.plus(e.foreignTax);
      reasons.add("fx_conversion_rule");
    } else {
      period.indian = period.indian.plus(e.amount);
      indian = indian.plus(e.amount);
    }
  }
  if (exemptBefore2020.gt(DIVIDEND_LIMIT_BEFORE_2020)) reasons.add("dividends_over_10_lakh_before_2020");

  // -- TDS, by kind and payer
  const byKind = fresh(TDS_KINDS);
  const byPayer = new Map<string, IncomeYear["tds"]["byPayer"][number]>();
  let tdsTotal = ZERO;
  let unvalued = 0;
  for (const e of allTds) {
    if (e.fy !== fy) continue;
    if (e.amount === null) {
      unvalued++;
      reasons.add("tds_not_valued");
      continue;
    }
    tdsTotal = tdsTotal.plus(e.amount);
    byKind[e.kind] = byKind[e.kind].plus(e.amount);
    const key = `${e.kind}|${e.instrumentId ?? `account:${e.accountId}`}`;
    const p = byPayer.get(key) ?? { kind: e.kind, accountId: e.accountId, instrumentId: e.instrumentId, amount: ZERO };
    p.amount = p.amount.plus(e.amount);
    byPayer.set(key, p);
  }

  // -- tax paid
  const paid = allPaid.filter((p) => p.fy === fy);
  const sumOf = (rows: readonly TaxPayment[]): Dec => rows.reduce((acc, p) => acc.plus(p.amount), ZERO);
  const payments = paid.filter((p) => p.what === "income_tax" && !p.refund);
  if (payments.length > 0) reasons.add("tax_payment_year_not_known");

  const mine = allRewards.filter((r) => r.fy === fy);
  if (mine.length > 0) reasons.add("rewards_apart");

  return {
    fy,
    interest: { total: interest, payers: [...payers.values()].sort((x, y) => y.amount.cmp(x.amount) || (x.instrumentKey ?? x.accountId).localeCompare(y.instrumentKey ?? y.accountId)), asReceived, atMaturity, foreign: foreignInterest, retirement, byYearEarned: interest.plus(deposits.moved(fy)), depositsUnpaid: deposits.unpaid(fy) },
    dividends: { periods, indian, foreign, foreignTaxWithheld, exemptBefore2020 },
    tds: { total: tdsTotal, byKind, byPayer: [...byPayer.values()].sort((x, y) => x.kind.localeCompare(y.kind) || y.amount.cmp(x.amount)), unvalued },
    taxPaid: {
      incomeTax: sumOf(payments),
      payments,
      incomeTaxRefunds: sumOf(paid.filter((p) => p.what === "income_tax" && p.refund)),
      gst: sumOf(paid.filter((p) => p.what === "gst" && !p.refund)).minus(sumOf(paid.filter((p) => p.what === "gst" && p.refund))),
    },
    rewards: { rows: mine.length, amount: mine.reduce((acc, r) => acc.plus(r.amount), ZERO) },
    roundingKept,
    reasons: [...reasons],
  };
}
