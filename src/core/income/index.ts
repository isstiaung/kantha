// Reported income → the bank credit that paid it.
//
// Indian dividends, SGB / G-sec / bond interest are paid to the bank, never to the broker.
// The broker's report (Zerodha Tax P&L) says which instrument paid what and when
// (ex-date / record date); the bank statement has the credit a few weeks later. Matching the two
// re-types the bank row as DIVIDEND / INTEREST of that instrument, so the income counts in the
// holding's return while the cash stays exactly where the bank says it is.
//
// Candidates: a bank credit (DEPOSIT / DIVIDEND / INTEREST, no instrument yet, not a transfer
// leg nor one the Transfers page would still suggest, not the bank's own deposit interest, not a
// person-to-person narration) in the same currency, dated from the ex-date to INCOME_WINDOW_DAYS
// after it. A credit naming one of the user's other accounts is a transfer, not a dividend,
// unless it is an ACH / NACH credit (a mandate payment, never a transfer between own accounts,
// which is how Axis Bank's dividend reaches an Axis customer). The amount is the gross — or 90% of it when the payer
// would have deducted 10% TDS: a dividend once the company's payments in the financial year reach
// the threshold and the credit reads like a payer's (names the instrument, or is an ACH / NACH /
// DIV / INT credit); interest from a listed debenture (never from a government security), whose
// issuer pays by NEFT under its own name, which the report does not carry.
// Pairs are ranked: a credit naming the instrument first, then one that reads like a payer's,
// then an exact amount before a TDS amount, then the nearest date; the best pair anywhere is
// taken first, each side once.
// A TDS match books the row gross with `taxes` = the deduction, so the engine's cash
// (amount − taxes) is what the bank received.
// One credit may pay several lines of one instrument (an interim and a special dividend declared
// together, two lines for one ex-date): it is matched to their sum when every line's window holds
// it, and the row is booked at the sum. A registrar may pay the gross cut to the rupee (26.45 paid
// as 26.00); the paise it kept are booked like TDS, as `taxes`, so the cash is still exact.

import { isPayoutRow, PAYOUT_MARK, PAYOUT_PRINTED, PAYOUT_PRIOR_TYPE, printedTypeOf } from "@/core/fixedincome/paidToBank";
import type { Db } from "@/core/db/drizzle";
import { transferLinks, type Instrument, type ReportedIncomeRow, type Transaction } from "@/core/db/schema";
import { D, ZERO, type Dec } from "@/core/model/decimal";
import { addDays, daysBetween, type IsoDate } from "@/core/model/dates";
import { fundHouseNames, narrationNamesHouse } from "@/core/holdings/fundHouse";
import * as repo from "@/core/repo";
import { suggestTransfers } from "@/core/transfers";
import { AUTO_CONFIRM_SCORE, institutionTokens, narrationNamesAccount } from "@/core/transfers/match";

export const INCOME_WINDOW_DAYS = 60;
/** Withholding on dividends and listed-bond interest; the bank receives the rest. */
export const TDS_RATE = D("0.1");
/**
 * How far a TDS credit may sit from 90% of the gross: ₹1, or 0.25% of the gross when that is more. Payers round the deduction
 * (and the net) to the rupee, sometimes per holding, so the net can sit more than ₹1 from 90%: of a coupon of ₹1,000,
 * ₹898 may arrive where 90% is ₹900.
 */
const TDS_TOLERANCE_MIN = D("1");
const TDS_TOLERANCE_RATE = D("0.0025");
export function tdsTolerance(gross: Dec): Dec {
  const rel = gross.times(TDS_TOLERANCE_RATE);
  return rel.gt(TDS_TOLERANCE_MIN) ? rel : TDS_TOLERANCE_MIN;
}
/** Lines of one instrument a single credit may pay together; more than this in one window is not a pattern payers follow. */
const MAX_LINES_PER_CREDIT = 6;
/** Dividend TDS starts once a company's payments to the holder in a financial year reach this (₹5,000; ₹10,000 from FY 2025-26). */
export function dividendTdsThreshold(date: IsoDate): Dec {
  return date >= "2025-04-01" ? D(10_000) : D(5_000);
}
/** Narrations that mark a person-to-person or card movement; such a credit is never a dividend. */
export const P2P_NARRATION_RE = /\bUPI\b|\bIMPS\b|\bATM\b|\bCASH\b|\bPOS\b|\bCARD\b/i;
/** The bank's own interest on the balance, which no issuer paid. */
export const BANK_INTEREST_RE = /INTEREST\s+PAID\s+TILL|CREDIT\s+INTEREST|INTEREST\s+CAPITALI|\bSB\s*INT(EREST)?\b|\bSAVINGS?\s+INT(EREST)?\b|\bINT\.?\s*PD\b|\bFD\s+INT(EREST)?\b/i;
/** A credit that reads like a payer's: an ACH / NACH mandate or a dividend / interest word. */
const PAYER_STYLE_RE = /\bN?ACH\b|\bDIV\b|DIVIDEND|\bINT\b|INTEREST/i;
const NAME_NOISE = new Set([
  "limited", "ltd", "india", "indian", "industries", "company", "corporation", "corp", "services", "the", "and", "of", "fund", "trust", "pvt", "private", "plan", "direct", "growth",
  "bank", "finance", "financial", "capital", "motors", "power", "steel", "energy", "insurance", "life", "general", "loan", "bond", "bonds", "gold", "savings", "securities", "holdings", "international", "technologies", "technology", "infra", "infrastructure", "projects", "products",
]);
const CANDIDATE_TYPES = new Set<Transaction["type"]>(["DEPOSIT", "DIVIDEND", "INTEREST"]);
/** Listed banks' short names, which NEFT narrations print for any customer of theirs; as a symbol they prove nothing on their own. */
const BANK_WORDS = new Set(["pnb", "iob", "idbi", "idfc", "idfcfirstb", "hdfc", "hdfcbank", "icici", "icicibank", "sbi", "sbin", "axis", "axisbank", "kotak", "kotakbank", "yes", "yesbank", "rbl", "rblbank", "boi", "bob", "bankbaroda", "canara", "canbk", "ubi", "unionbank", "uco", "ucobank", "indusind", "indusindbk", "federal", "federalbnk", "au", "aubank", "dcb", "dcbbank", "csb", "csbbank", "kvb", "karurvysya", "sib", "southbank", "tmb", "bandhan", "bandhanbnk", "equitas", "ujjivan", "esaf", "karnataka", "ktkbank", "j&k", "jkbank", "cub", "indianb", "centralbk", "maharashtra", "mahabank", "psb"]);
const MANDATE_RE = /\bN?ACH\b/i;
/** A credit from a company: its name carries a company form ("ACME FINSERV LIMITED", "… LTD", "… LLP"). */
/** A credit that says a fund house paid it: a company's name before these words is the fund house's. */
const FUND_HOUSE_RE = /\bMF(?![A-Za-z])|\bMUTUAL\s+FUND/i;
const COMPANY_CREDIT_RE = /\b(?:LIMITED|LTD|LLP|CORPORATION|CORP)\b/i;
/** Words naming a company's legal form, which a narration may print or drop: left out of a name compared whole. */
const COMPANY_FORM_WORDS = new Set(["limited", "ltd", "the", "pvt", "private", "co", "company", "corporation", "corp", "inc", "llp", "plc"]);

/**
 * An instrument's full name without its company-form words, compacted ("GAMMA MOTORS LIMITED" → "gammamotors"), when it has
 * at least two words: printed whole inside a payer's credit, it names that company and no sister company sharing a word.
 */
export function compactFullName(name: string | null | undefined): string | null {
  const words = (name ?? "").toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 0 && !COMPANY_FORM_WORDS.has(w));
  if (words.length < 2) return null;
  const c = words.join("");
  return c.length >= 6 ? c : null;
}

/** Whether a payer-style credit prints the instrument's full name (company-form words aside), separators ignored. */
export function narrationPrintsFullName(narration: string | null | undefined, name: string | null | undefined): boolean {
  const full = compactFullName(name);
  if (full === null || !PAYER_STYLE_RE.test(narration ?? "")) return false;
  return (narration ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "").includes(full);
}

export interface IncomeMatch {
  /** The first (earliest) of the lines the credit pays. */
  reported: ReportedIncomeRow;
  /** Every reported line the credit pays: one, or several of one instrument paid together. */
  lines: ReportedIncomeRow[];
  txn: Transaction;
  /** What the lines report in all: the amount the row is booked at. */
  gross: Dec;
  /** Gross minus what the bank received (zero for an exact match): TDS, or the paise a registrar's rupee rounding kept. */
  taxes: Dec;
  /** The credit's narration names the instrument or reads like a payer's credit. */
  payerNamed: boolean;
}

export interface IncomeMatchOptions {
  windowDays?: number;
  /** Only these rows were there (as of a date): a line matched to a credit not among them is still unmatched. */
  credits?: ReadonlySet<string>;
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const wordRe = (w: string) => new RegExp(`\\b${escapeRe(w)}\\b`);

/** Candidate words of an instrument's name: four letters or more, not a word every company has. */
export function nameWords(name: string | null | undefined): string[] {
  return (name ?? "")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 4 && !NAME_NOISE.has(w) && !/^\d+$/.test(w));
}

/** Per instrument, the name words no other instrument's name has ("tata", "bank" and "adani" tell nothing apart). */
export function distinctiveNameWords(instruments: readonly Pick<Instrument, "id" | "name">[]): Map<string, string[]> {
  const owners = new Map<string, Set<string>>();
  for (const i of instruments) for (const w of nameWords(i.name)) owners.set(w, (owners.get(w) ?? new Set()).add(i.id));
  const out = new Map<string, string[]>();
  for (const i of instruments) out.set(i.id, nameWords(i.name).filter((w) => owners.get(w)?.size === 1));
  return out;
}

/**
 * Whether a credit's narration names the instrument: its symbol as a word, or — on a credit that
 * reads like a payer's (ACH / NACH / DIV / INT) — a word of its name that no other instrument shares.
 * Bank names, group names and "motors" are in every third narration and prove nothing.
 */
export function narrationNamesInstrument(
  narration: string | null | undefined,
  inst: Pick<Instrument, "symbol" | "name"> | undefined,
  symbol?: string | null,
  distinctive?: readonly string[],
  /** Words that are also a bank's name (the user's banks, listed banks): as a symbol they count only on a payer-style credit. */
  bankWords: ReadonlySet<string> = BANK_WORDS,
): boolean {
  const text = (narration ?? "").toLowerCase();
  if (text === "") return false;
  const payerStyle = PAYER_STYLE_RE.test(text);
  for (const s of [symbol, inst?.symbol]) {
    const w = (s ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "");
    if (w.length >= 3 && wordRe(w).test(text) && (payerStyle || !bankWords.has(w))) return true;
  }
  if (!payerStyle) return false;
  const words = distinctive ?? nameWords(inst?.name);
  return words.some((w) => wordRe(w).test(text));
}

function financialYear(date: IsoDate): string {
  const y = Number(date.slice(0, 4));
  return date.slice(5) >= "04-01" ? `${y}` : `${y - 1}`;
}

/** Bank credits that could still be matched: not linked or suggested as transfers, not already attributed. `ownAccount` marks one that names another of the user's accounts. */
async function candidateCredits(db: Db): Promise<{ txn: Transaction; ownAccount: boolean }[]> {
  const accounts = await repo.listAccounts(db);
  const banks = new Set(accounts.filter((a) => a.type === "bank").map((a) => a.id));
  if (banks.size === 0) return [];
  const linked = new Set<string>();
  for (const l of await db.select({ outTxnId: transferLinks.outTxnId, inTxnId: transferLinks.inTxnId }).from(transferLinks)) {
    linked.add(l.outTxnId);
    linked.add(l.inTxnId);
  }
  // a pair the Transfers page would still offer is a transfer in waiting, not a dividend — when it looks like one:
  // the credit names the paying account or the pair would be confirmed on its own; a same-amount coincidence with
  // an ATM withdrawal elsewhere is not, and a mandate credit (ACH / NACH) is never a transfer between own accounts
  for (const s of await suggestTransfers(db)) {
    if (MANDATE_RE.test(s.to.narration ?? "")) continue;
    if (s.score >= AUTO_CONFIRM_SCORE || narrationNamesAccount(s.to.narration, s.fromAccount)) linked.add(s.to.id);
  }
  return (await repo.allTransactions(db))
    .filter(
      (t) =>
        banks.has(t.accountId) &&
        CANDIDATE_TYPES.has(t.type) &&
        // (or one typed from the holding's own terms: a report's line takes it over, the report's figures standing,
        // also from one an earlier version booked with a tax it worked back; it is read as the bank printed it)
        (t.instrumentId === null || isPayoutRow(t)) &&
        t.flowClass !== "internal" &&
        t.amount.gt(0) &&
        !linked.has(t.id) &&
        !P2P_NARRATION_RE.test(t.narration ?? "") &&
        !BANK_INTEREST_RE.test(t.narration ?? ""),
    )
    .map((t) => (isPayoutRow(t) ? { ...t, amount: t.amount.minus(t.taxes), taxes: ZERO } : t))
    .map((t) => ({ txn: t, ownAccount: accounts.some((o) => o.id !== t.accountId && narrationNamesAccount(t.narration, o)) }));
}

/** Pairs ready to apply: every unmatched reported income with its best bank credit. Pure given the data; nothing is written. */
/** Settings key: reported-line / bank-row pairs the user took apart by hand, never matched again. */
export const INCOME_RELEASED_KEY = "income.released";

/**
 * The bank row `txnId` is no longer what a reported line was matched to (the user re-typed it, took its instrument away or
 * deleted it): the line is free again, and the pair is remembered so matching never puts it back.
 */
export async function releaseIncomeMatchesOf(db: Db, txnId: string): Promise<number> {
  const lines = (await repo.allReportedIncome(db)).filter((r) => r.matchedTxnId === txnId);
  if (lines.length === 0) return 0;
  const released = new Set((await repo.getSetting<string[]>(db, INCOME_RELEASED_KEY)) ?? []);
  for (const r of lines) {
    await repo.setReportedIncomeMatch(db, r.id, null);
    released.add(`${r.id}|${txnId}`);
  }
  await repo.setSetting(db, INCOME_RELEASED_KEY, [...released]);
  return lines.length;
}

/** Reported lines in date order; a day's lines by what they say, not by their id, which is new on every import. */
export function compareReportedIncome(a: ReportedIncomeRow, b: ReportedIncomeRow, accountKey: (id: string) => string = () => ""): number {
  const by = (x: ReportedIncomeRow) => JSON.stringify([x.kind, x.isin ?? "", x.symbol ?? "", x.amount.toFixed(), x.quantity?.toFixed() ?? "", x.perUnit?.toFixed() ?? "", x.currency, x.source, accountKey(x.accountId)]);
  if (a.date !== b.date) return a.date < b.date ? -1 : 1;
  const ka = by(a);
  const kb = by(b);
  if (ka !== kb) return ka < kb ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function compareKeys(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Two sets of reported lines, line by line in content order. */
function compareLines(a: readonly ReportedIncomeRow[], b: readonly ReportedIncomeRow[], accountKey: (id: string) => string): number {
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const c = compareReportedIncome(a[i]!, b[i]!, accountKey);
    if (c !== 0) return c;
  }
  return a.length - b.length;
}

export async function suggestIncomeMatches(db: Db, opts: IncomeMatchOptions = {}): Promise<IncomeMatch[]> {
  const windowDays = opts.windowDays ?? INCOME_WINDOW_DAYS;
  const all = await repo.allReportedIncome(db);
  const released = new Set((await repo.getSetting<string[]>(db, INCOME_RELEASED_KEY)) ?? []);
  const pending = all.filter((r) => r.matchedTxnId === null && r.instrumentId !== null);
  if (pending.length === 0) return [];
  const [credits, instruments, accounts] = await Promise.all([candidateCredits(db), repo.listInstruments(db), repo.listAccounts(db)]);
  const instById = new Map(instruments.map((i) => [i.id, i]));
  // a credit by what it says, so equal pairs are ranked the same way in every rebuild
  const accountKey = new Map(accounts.map((a) => [a.id, `${a.institution}|${a.name}`]));
  const keyOfAccount = (id: string): string => accountKey.get(id) ?? "";
  const creditKey = (t: Transaction): string => JSON.stringify([keyOfAccount(t.accountId), t.tradeDate, t.amount.toFixed(), t.narration ?? ""]);
  const distinctive = distinctiveNameWords(instruments);
  const bankWords = new Set([...BANK_WORDS, ...accounts.flatMap((a) => institutionTokens(a.institution).map((t) => t.replace(/[^a-z0-9]+/g, "")))]);
  // dividends reach the TDS threshold cumulatively per company per financial year, in date order
  const cumulative = new Map<string, Dec>();
  for (const r of [...all].sort((a, b) => compareReportedIncome(a, b, keyOfAccount))) {
    if (r.kind !== "DIVIDEND" || !r.instrumentId) continue;
    const key = `${r.instrumentId}|${financialYear(r.date)}`;
    const sum = (cumulative.get(key) ?? ZERO).plus(r.amount);
    cumulative.set(key, sum);
    cumulative.set(`${key}|${r.id}`, sum);
  }
  const tdsPossible = (r: ReportedIncomeRow): boolean => {
    if (r.kind === "DIVIDEND") return (cumulative.get(`${r.instrumentId}|${financialYear(r.date)}|${r.id}`) ?? ZERO).gte(dividendTdsThreshold(r.date));
    // central (IN00…) and state (IN + a state code) government securities pay interest in full; companies' ISINs read INE…
    return !/^IN\d/.test((r.isin ?? instById.get(r.instrumentId!)?.isin ?? "").toUpperCase());
  };
  // how a credit pays a gross: exactly, cut to the rupee by the registrar, or net of 10% TDS
  type Fit = "exact" | "rounded" | "tds";
  const FIT_RANK: Record<Fit, number> = { exact: 0, rounded: 1, tds: 2 };
  type Pair = { lines: ReportedIncomeRow[]; txn: Transaction; gross: Dec; taxes: Dec; fit: Fit; namesInstrument: boolean; payerNamed: boolean; days: number };
  const pairs: Pair[] = [];
  const fitOf = (lines: readonly ReportedIncomeRow[], gross: Dec, t: Transaction, payerNamed: boolean): { fit: Fit; taxes: Dec; paid?: Dec } | null => {
    if (t.amount.minus(gross).abs().lt("0.005")) return { fit: "exact", taxes: ZERO };
    const kind = lines[0]!.kind;
    // a weaker reading (rounding, TDS) needs a payer's credit: one that names the instrument or reads like a payer's, or
    // for interest a company's own credit (an issuer pays its coupon by NEFT under its name, which the report does not carry);
    // a person's NEFT of a near amount is not a coupon net of tax
    if (!payerNamed && !(kind === "INTEREST" && COMPANY_CREDIT_RE.test(t.narration ?? ""))) return null;
    const whole = t.amount.isInteger();
    // paid to the nearest rupee, the half rupee upwards (386.65 as 387): the bank's figure is what was paid
    if (whole && t.amount.gt(gross) && t.amount.minus(gross).lte("0.5")) return { fit: "rounded", taxes: ZERO, paid: t.amount };
    if (!t.amount.lt(gross)) return null;
    if (whole && gross.minus(t.amount).lt(1)) return { fit: "rounded", taxes: gross.minus(t.amount) };
    // TDS is deducted from the payment as a whole: the threshold is the company's year to date including every line paid
    const last = lines[lines.length - 1]!;
    const net = gross.times(D(1).minus(TDS_RATE));
    if (tdsPossible(last) && t.amount.minus(net).abs().lte(tdsTolerance(gross))) return { fit: "tds", taxes: gross.minus(t.amount) };
    return null;
  };
  const compact = (s: string | null | undefined) => (s ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "");
  const namesAnother = (t: Transaction, instrumentId: string): boolean => {
    const self = instById.get(instrumentId);
    const own = [compact(self?.symbol), compact(self?.name)].filter((x) => x.length > 0);
    // a word of this company's own symbol or name ("TATA" inside TATAMOTORS) names no other company
    const ownWord = (w: string) => own.some((s) => s.includes(w) || w.includes(s));
    for (const [id, other] of instById) {
      if (id === instrumentId || !(other.kind === "equity" || other.kind === "etf" || other.kind === "bond" || other.kind === "sgb" || other.kind === "mf")) continue;
      const words = (distinctive.get(id) ?? []).filter((w) => !ownWord(compact(w)));
      const symbol = other.symbol && !ownWord(compact(other.symbol)) ? other.symbol : null;
      const full = compactFullName(other.name);
      if (full !== null && !ownWord(full) && narrationPrintsFullName(t.narration, other.name)) return true;
      if (words.length === 0 && !symbol) continue;
      if (narrationNamesInstrument(t.narration, { symbol, name: words.join(" ") }, symbol, words, bankWords)) return true;
    }
    return false;
  };
  /** The houses of the other funds held, each by its names, but those of this fund's own house. */
  const otherHouses = (instrumentId: string, own: readonly string[]): string[][] =>
    [...instById.entries()].filter(([id, i]) => id !== instrumentId && i.kind === "mf").map(([, i]) => fundHouseNames(i.name)).filter((names) => names.length > 0 && !names.some((n) => own.includes(n)));
  const consider = (lines: ReportedIncomeRow[], t: Transaction, ownAccount: boolean) => {
    if (lines.some((l) => released.has(`${l.id}|${t.id}`))) return;
    const r = lines[0]!;
    const inst = instById.get(r.instrumentId!);
    const namesInstrument = narrationNamesInstrument(t.narration, inst, r.symbol, distinctive.get(r.instrumentId!), bankWords) || narrationPrintsFullName(t.narration, inst?.name);
    const mandate = MANDATE_RE.test(t.narration ?? "");
    // a payout from the broker or a transfer from another of our accounts is never a dividend; a mandate credit
    // (ACH / NACH) is never such a transfer, which is how a bank's own dividend reaches its customer
    if (ownAccount && !mandate) return;
    // a credit that names another company we hold pays that company, not this one (alone or as a sum of lines)
    // (a fund's payout comes from a fund house: "DIV-RELIANCE MF" pays a fund's line, not the company of that name; so
    // for it the other names that count are the houses of the other funds held: a credit that says one of those is that
    // fund's payout, whatever the amount)
    const fromFundHouse = inst?.kind === "mf" && FUND_HOUSE_RE.test(t.narration ?? "");
    const ownHouse = fromFundHouse ? fundHouseNames(inst!.name) : [];
    const namesOther = fromFundHouse
      ? !narrationNamesHouse(t.narration, ownHouse) && otherHouses(r.instrumentId!, ownHouse).some((names) => narrationNamesHouse(t.narration, names))
      : namesAnother(t, r.instrumentId!);
    if (!namesInstrument && namesOther) return;
    const payerNamed = namesInstrument || PAYER_STYLE_RE.test(t.narration ?? "");
    // several lines paid as one credit: only a payer's credit (or an issuer's interest), and never on a guess of TDS or rounding
    if (lines.length > 1 && r.kind !== "INTEREST" && !payerNamed) return;
    const gross = lines.reduce((sum, l) => sum.plus(l.amount), ZERO);
    const fit = fitOf(lines, gross, t, payerNamed);
    if (!fit || (lines.length > 1 && fit.fit === "rounded")) return;
    const days = Math.min(...lines.map((l) => daysBetween(l.date, t.tradeDate)));
    pairs.push({ lines, txn: t, gross: fit.paid ?? gross, taxes: fit.taxes, fit: fit.fit, namesInstrument, payerNamed, days });
  };
  // lines of one instrument, kind and currency, by date: a credit may pay any of them on its own or several together
  const groups = new Map<string, ReportedIncomeRow[]>();
  for (const r of [...pending].sort((a, b) => compareReportedIncome(a, b, keyOfAccount))) {
    const key = `${r.instrumentId}|${r.kind}|${r.currency}`;
    groups.set(key, [...(groups.get(key) ?? []), r]);
  }
  for (const lines of groups.values()) {
    const windows = lines.map((r) => ({ r, until: addDays(r.date, windowDays) }));
    const first = lines[0]!.date;
    const last = windows.reduce((m, w) => (w.until > m ? w.until : m), first);
    for (const { txn: t, ownAccount } of credits) {
      if (t.currency !== lines[0]!.currency || t.tradeDate < first || t.tradeDate > last) continue;
      const open = windows.filter((w) => t.tradeDate >= w.r.date && t.tradeDate <= w.until).map((w) => w.r);
      for (const r of open) consider([r], t, ownAccount);
      if (open.length < 2 || open.length > MAX_LINES_PER_CREDIT) continue;
      // every combination of two or more lines whose windows all hold the credit
      for (let mask = 1; mask < 1 << open.length; mask++) {
        if ((mask & (mask - 1)) === 0) continue; // a single line: done above
        consider(open.filter((_, i) => mask & (1 << i)), t, ownAccount);
      }
    }
  }
  // best pair first, anywhere: a credit naming the instrument, then one that reads like a payer's, then exact before rounded
  // before TDS, then a single line before a sum of several, then nearest
  pairs.sort(
    (a, b) =>
      Number(b.namesInstrument) - Number(a.namesInstrument) ||
      Number(b.payerNamed) - Number(a.payerNamed) ||
      FIT_RANK[a.fit] - FIT_RANK[b.fit] ||
      a.lines.length - b.lines.length ||
      a.days - b.days ||
      compareLines(a.lines, b.lines, keyOfAccount) ||
      compareKeys(creditKey(a.txn), creditKey(b.txn)),
  );
  const takenTxn = new Set<string>();
  const takenReported = new Set<string>();
  const out: IncomeMatch[] = [];
  for (const p of pairs) {
    if (takenTxn.has(p.txn.id) || p.lines.some((l) => takenReported.has(l.id))) continue;
    takenTxn.add(p.txn.id);
    for (const l of p.lines) takenReported.add(l.id);
    out.push({ reported: p.lines[0]!, lines: p.lines, txn: p.txn, gross: p.gross, taxes: p.taxes, payerNamed: p.payerNamed });
  }
  return out.sort((a, b) => compareLines(a.lines, b.lines, keyOfAccount) || compareKeys(creditKey(a.txn), creditKey(b.txn)));
}

/** Apply every suggested match: the bank row becomes the instrument's DIVIDEND / INTEREST, booked gross (the sum of the lines it pays) with TDS as taxes. */
export async function attributeReportedIncome(db: Db, opts: IncomeMatchOptions = {}): Promise<IncomeMatch[]> {
  const matches = await suggestIncomeMatches(db, opts);
  for (const m of matches) {
    // a credit the terms' rule had typed is the report's now: its marks go, and what it was before either is what the bank
    // printed (a plain deposit, or the interest the bank's own type rule read)
    const typed = isPayoutRow(m.txn);
    const { [PAYOUT_MARK]: _mark, [PAYOUT_PRINTED]: _printed, [PAYOUT_PRIOR_TYPE]: _prior, ...raw } = (m.txn.raw as Record<string, unknown> | null) ?? {};
    await repo.updateTransaction(db, m.txn.id, { type: m.reported.kind, instrumentId: m.reported.instrumentId, amount: m.gross, taxes: m.taxes, ...(typed ? { raw } : {}) });
    for (const l of m.lines) await repo.setReportedIncomeMatch(db, l.id, { txnId: m.txn.id, priorType: typed ? printedTypeOf(m.txn) : m.txn.type });
  }
  return matches;
}

/** Undo the matches of these reported rows: the bank rows get their prior type, net amount and no instrument back. */
export async function unattributeReportedIncome(db: Db, rows: readonly ReportedIncomeRow[]): Promise<number> {
  let n = 0;
  let all: ReportedIncomeRow[] | null = null;
  for (const r of rows) {
    if (!r.matchedTxnId) continue;
    const t = await repo.getTransaction(db, r.matchedTxnId);
    // only a row still as the match left it is restored; one the user re-typed or re-linked since is theirs
    // a row a bond's redemption booked and the line was matched to afterwards is the redemption's own, not a bank
    // credit the match re-typed: it stays what it is, and only the match goes
    if (t && (t.raw as Record<string, unknown> | null)?.redeems !== undefined) {
      await repo.setReportedIncomeMatch(db, r.id, null);
      continue;
    }
    if (t && t.type === r.kind && t.instrumentId === r.instrumentId) {
      await repo.updateTransaction(db, t.id, { type: r.matchedPriorType ?? "DEPOSIT", instrumentId: null, amount: t.amount.minus(t.taxes), taxes: ZERO });
      n += 1;
      // the credit paid other lines too (several lines in one credit): they lose it with this one and are matched afresh
      all ??= await repo.allReportedIncome(db);
      for (const other of all) if (other.id !== r.id && other.matchedTxnId === t.id) await repo.setReportedIncomeMatch(db, other.id, null);
    }
    await repo.setReportedIncomeMatch(db, r.id, null);
  }
  return n;
}

/** Reported income whose payment window has closed with no bank credit found, for the health check. Lines without an instrument can never match and are left out. */
export async function overdueReportedIncome(db: Db, asOf: IsoDate, opts: IncomeMatchOptions = {}): Promise<ReportedIncomeRow[]> {
  const windowDays = opts.windowDays ?? INCOME_WINDOW_DAYS;
  const credits = opts.credits;
  const rows = credits === undefined ? await repo.listReportedIncome(db, { unmatched: true }) : (await repo.allReportedIncome(db)).filter((r) => r.matchedTxnId === null || !credits.has(r.matchedTxnId));
  return rows.filter((r) => r.instrumentId !== null && addDays(r.date, windowDays) <= asOf);
}

/** The reported rows matched to these transactions (a bank import being deleted), so the caller can see what it undoes. */
export async function reportedIncomeForTransactions(db: Db, txnIds: readonly string[]): Promise<ReportedIncomeRow[]> {
  if (txnIds.length === 0) return [];
  const rows = await repo.allReportedIncome(db);
  const ids = new Set(txnIds);
  return rows.filter((r) => r.matchedTxnId !== null && ids.has(r.matchedTxnId));
}
