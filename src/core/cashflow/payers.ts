// Who paid a bank credit, read from the bank's own narration, and which payers are income.
//
// A payer is named by the text the bank prints. Banks cut names ("NORTHPEAK PRIVATE L"), glue them ("NORTHPEAKPRIVATELIMITED")
// and break them ("NORTH PEAK"), so a name is compared as its letters and digits alone, without its legal form, and a cut
// name joins the one longer name it begins. Nothing here knows any payer: the rules read the shape of the text only.
//
// Income by itself:
//   - a credit whose narration says it is pay (salary, payroll, stipend, professional charges), and every other credit of its payer
//   - a payer whose bank transfers came in RUN_MONTHS calendar months in a row
// Never by itself: a UPI payment (people settling up), a fund house, broker, clearing corporation or escrow (the owner's own
// money coming back), a payer named like the place of one of the owner's own accounts, and a transfer whose payer and
// beneficiary are one name. A credit that names nobody is listed by its text without the numbers, so it can be marked too.
// The owner's mark on a payer decides over all of these. Pure; depends on the rows alone, not on their order or ids.
//
// Money paid back: a payer of income may also pay back what the owner spent for them (expenses claimed, invoices passed
// on). That is not pay; it comes off spending, as the purchases it pays back went on. Nothing in a bank's line tells the two
// apart, so the owner says: of a payer ("pays me, and pays me back"), after which the payer's regular amount (one paid in two
// or more calendar months, or a whole number of times it) and any credit that says it is pay are pay, and its other amounts are
// money paid back; or of one
// credit, which decides over everything else.
//
// An own account not in the app: the mark "own" is said of a payer here, or of anyone paid on Spending, and is one
// mark for both. This file reads it for a payer's credits and for a debit to a name the transfer layouts above print; the
// rows of a party only Spending can name are found by Spending's reading (index.ts).

import type { Transaction } from "@/core/db/schema";
import { ZERO, type Dec } from "@/core/model/decimal";

/**
 * `incomeBack`: income, and it pays back what the owner spent for it. `own`: an account of the owner's that is not in the
 * app; its credits are neither income nor paid back.
 */
export type PayerMark = "income" | "incomeBack" | "other" | "own";
export type PayerMarks = Readonly<Record<string, PayerMark>>;
export const countsAsIncome = (m: PayerMark): boolean => m === "income" || m === "incomeBack";

/** The owner's word on one credit: pay, or money paid back. It decides over what its payer counts as. */
export type CreditMark = "pay" | "back";
export type CreditMarks = Readonly<Record<string, CreditMark>>;
/** An amount a payer paid in this many calendar months is its regular pay. */
export const REGULAR_MONTHS = 2;

/** Bank transfers in this many calendar months in a row are regular pay. */
export const RUN_MONTHS = 3;
/** The shortest cut name joined to a longer one it begins; anything shorter could be anyone. */
const MIN_CUT = 7;

const LEGAL = /(?:(?:PRIVATE|PRIVAT|PRIVA|PRIV|PVT)(?:LIMITED|LIMITE|LIMIT|LIMI|LIM|LI|L|LTD)?|LIMITED|LTD|LLP)$/;
const PAY_WORDS = /(?<![A-Z])(?:SALARY|SAL(?=[\s/-]*(?:JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC|\d|$))|PAYROLL?|STIPEND|WAGES|PROF[A-Z]*\s+(?:CH[A-Z]*RG[A-Z]*|CHGS?|FEES?)(?![A-Z]))/;
const OWN_MONEY_BACK = /CLEARING|MUTUAL|BROKING|SECURITIES|REDEMPTION|ESCROW|STOCK\s?BROK/;
/** What a bank prints when it has no name for the payer. */
const NOBODY = /^(?:UNREGIST|NONAME|UNKNOWN)/;
const MONTHS = /\b(?:JAN(?:UARY)?|FEB(?:RUARY)?|MAR(?:CH)?|APR(?:IL)?|MAY|JUNE?|JULY?|AUG(?:UST)?|SEPT?(?:EMBER)?|OCT(?:OBER)?|NOV(?:EMBER)?|DEC(?:EMBER)?)\b/g;

/** The layouts banks print a payer in; the first group is the name. */
const LAYOUTS: { re: RegExp; upi?: true }[] = [
  // the second group, where there is one, is whom the bank printed as paid
  { re: /^(?:NEFT|RTGS|IMPS)\s+(?:CR|DR)-[^-]+-([^-]+)-([^-]*)/ },
  { re: /^IMPS-\d+-([^-]+)-/ },
  { re: /^\w+\s*-TPT-.*-([^-]+)$/ },
  { re: /^(?:NEFT|RTGS|IMPS) TRANSFER (?:FROM|TO) (?:ID: ?)?([^(]+?)\s*(?:\(|$)/ },
  { re: /^THIRD PARTY TRANSFER (?:FROM|TO)[- ]([^(]+?)\s*(?:\(|$)/ },
  { re: /^IMPS\/P2[AM]\/\d+\/([^/]+)/ },
  // the first field is the name when it is words, the bank's reference when it is a number
  { re: /^(?:NEFT|RTGS)\/(?![^/]*\d{4})([^/]*[A-Z]{3}[^/]*)\// },
  { re: /^(?:NEFT|RTGS)\/[^/]+\/([^/]+)/ },
  { re: /^TRF\/([^/]+)/ },
  { re: /^(?:NEFT|RTGS)-(?=[^-]*\d{6})[^-]+-([^-]+)/ },
  { re: /^(?:NEFT|RTGS)-([^-]+)-/ },
  { re: /^UPI-([^-]+)-/, upi: true },
  { re: /^UPI TRANSFER (?:FROM|TO) ([^(]+?)\s*(?:\(|$)/, upi: true },
  { re: /^UPI\/(?:CR|DR)\/\d+\/([^/]+)/, upi: true },
  { re: /^UPI\/P2[AM]\/\d+\/([^/]+)/, upi: true },
  { re: /^UPI IN\/\d+\/([^/@]+)/, upi: true },
];

export interface PayerText {
  /** The name as printed, tidied; null when the bank names nobody. */
  name: string | null;
  /** The name's letters and digits without its legal form: what names are compared by. */
  key: string | null;
  upi: boolean;
  /** The narration says the credit is pay. */
  pay: boolean;
  /** Payer and beneficiary are one name: someone moving their own money. */
  self: boolean;
}

/** Without the words that are a transfer's own number, which change with every transfer. */
const withoutRefs = (s: string): string => s.replace(/\S*\d{6}\S*/g, " ").replace(/\s+/g, " ").trim();

export function payerKey(name: string): string | null {
  const flat = name.toUpperCase().replace(/[^A-Z0-9]/g, "");
  const bare = flat.replace(LEGAL, "");
  const key = bare.length >= 4 ? bare : flat;
  return /[A-Z]{3}/.test(key) && !NOBODY.test(key) ? key : null;
}

export function payerOf(narration: string | null): PayerText {
  const text = (narration ?? "").toUpperCase().replace(/\s+/g, " ").trim();
  for (const l of LAYOUTS) {
    const m = l.re.exec(text);
    if (!m) continue;
    const name = withoutRefs(m[1]!);
    const key = payerKey(name);
    return { name: key ? name : null, key, upi: l.upi === true, pay: !l.upi && PAY_WORDS.test(text), self: key !== null && m[2] !== undefined && payerKey(m[2]) === key };
  }
  if (text.startsWith("UPI")) return { name: null, key: null, upi: true, pay: false, self: false };
  // no known layout: a company named by its legal form at the end ("AUG 2025 - 000001 - NORTHPEAK PRIVATE LIMITED")
  const last = text.split(/\s*-\s*/).pop()!;
  const name = withoutRefs(last).replace(PAY_WORDS, " ").replace(MONTHS, " ").replace(/\b\d+\b/g, " ").replace(/\s+/g, " ").trim().replace(/^(?:(?:BY|FROM|NEFT|RTGS|IMPS|TRANSFER|TRF|CR)\b[ :]*)+/, "");
  const company = LEGAL.test(name.replace(/[^A-Z0-9]/g, ""));
  return { name: company ? name : null, key: company ? payerKey(name) : null, upi: false, pay: PAY_WORDS.test(text), self: false };
}

/** Marks a key as a text, not a name: no name has it, so the two never mix. */
const TEXT = "~";
/** What a credit that names nobody is listed under: its words, without numbers, bank codes and months. */
function textOf(narration: string | null): { key: string; name: string } {
  const words = (narration ?? "").toUpperCase().replace(/\b[A-Z]{4}0[A-Z0-9]{6}\b/g, " ").replace(MONTHS, " ").replace(/[^A-Z]+/g, " ").split(" ").filter((w) => w.length >= 3);
  const name = words.slice(0, 6).join(" ");
  return { key: TEXT + words.slice(0, 6).join(""), name: name || "No text" };
}

/**
 * What a credit's mark is kept under: who paid it as its own line prints them, the day and the amount. So the mark holds when
 * the statements are imported again; two credits alike in all three are marked together.
 */
export function creditKey(t: Pick<Transaction, "narration" | "tradeDate" | "amount">): string {
  return `${payerOf(t.narration).key ?? textOf(t.narration).key}|${t.tradeDate}|${t.amount.toFixed(2)}`;
}

/** Whether a payer's printed name is that of a place the owner keeps an account at: its leading words, or a long name run together. */
function namesPlace(name: string, place: string): boolean {
  const key = payerKey(name);
  if (key === place || (place.length >= 8 && key?.startsWith(place))) return true;
  let run = "";
  for (const w of name.toUpperCase().split(/[^A-Z0-9]+/).filter(Boolean)) if ((run += w) === place) return true;
  return false;
}

export interface Payer {
  /** The longest form of the name; what a mark is kept under. */
  key: string;
  /** Every form of the name met. */
  keys: string[];
  /** The name as most often printed. */
  name: string;
  counts: PayerMark;
  why: "marked" | "says pay" | "every month" | null;
  txns: Transaction[];
  /** What they paid in all, in INR. */
  inr: Dec;
  /** Its credits that are pay, by row id. */
  pay: string[];
  /** Its credits that are money paid back, by row id, and what they come to in INR. */
  back: string[];
  backInr: Dec;
}

export interface PayerReading {
  payers: Payer[];
  /** Credits that are income, by row id. */
  income: Set<string>;
  /** Credits from an own account not in the app: row id to the marked forms of the payer's name that say so. */
  own: Map<string, string[]>;
  /** Credits that are money paid back: row id to the payer's name. */
  back: Map<string, string>;
}

const monthNo = (iso: string): number => Number(iso.slice(0, 4)) * 12 + Number(iso.slice(5, 7)) - 1;

function longestRun(months: Iterable<number>): number {
  let best = 0;
  let run = 0;
  let prev: number | null = null;
  for (const m of [...new Set(months)].sort((a, b) => a - b)) {
    run = prev !== null && m === prev + 1 ? run + 1 : 1;
    best = Math.max(best, run);
    prev = m;
  }
  return best;
}

/** Each key's group: a cut name joins the longer names it begins when those are all forms of one name themselves. */
export function groupKeys(keys: readonly string[]): Map<string, string> {
  const sorted = [...new Set(keys)].sort();
  const out = new Map<string, string>();
  sorted.forEach((k, i) => {
    let top = k;
    if (k.length >= MIN_CUT) {
      // names beginning with k follow it directly in sorted order
      for (let j = i + 1; j < sorted.length && sorted[j]!.startsWith(k); j++) {
        if (!sorted[j]!.startsWith(top)) {
          top = k; // it begins two different names: no telling whose it is
          break;
        }
        top = sorted[j]!;
      }
    }
    out.set(k, top);
  });
  return out;
}

/**
 * The marked names that make the one a debit was paid to an own account of the owner's: its name, or the longer names a cut
 * form of it begins when every one of them is marked so. None when it is not one.
 */
export function paidToOwnBy(narration: string | null, marks: PayerMarks): string[] {
  const { key } = payerOf(narration);
  if (key === null) return [];
  if (marks[key] !== undefined) return marks[key] === "own" ? [key] : [];
  const longer = key.length >= MIN_CUT ? Object.keys(marks).filter((k) => k.startsWith(key)) : [];
  return longer.every((k) => marks[k] === "own") ? longer.sort() : [];
}

/** Whether the owner marked the one a debit was paid to as an own account: by its name, or a cut form of it. */
export const paidToOwn = (narration: string | null, marks: PayerMarks): boolean => paidToOwnBy(narration, marks).length > 0;

/**
 * Of the forms one name was met in (a payer's, or a party's on Spending), the marked ones that make it an own account of the
 * owner's that is not in the app; none when it is not one. The longest marked form decides, so the answer does not
 * hang on the order marks were made in. These are what Undo takes back.
 */
export function ownForms(keys: readonly string[], marks: PayerMarks): string[] {
  const marked = [...keys].sort((a, b) => b.length - a.length || a.localeCompare(b)).filter((k) => marks[k] !== undefined);
  return marked.length > 0 && marks[marked[0]!] === "own" ? marked.filter((k) => marks[k] === "own").sort() : [];
}

/** Reads the payers of `credits` (bank deposits from outside) and which are income. `institutions`: where the owner keeps accounts that pay money back. */
export function readPayers(credits: readonly { t: Transaction; inr: Dec }[], institutions: readonly string[], marks: PayerMarks, creditMarks: CreditMarks = {}): PayerReading {
  const read = credits.map(({ t, inr }) => {
    const p = payerOf(t.narration);
    const text = p.key ? null : textOf(t.narration);
    return { t, inr, p, key: p.key ?? text!.key, name: p.name ?? text!.name };
  });
  const top = groupKeys(read.flatMap(({ p }) => (p.key ? [p.key] : [])));
  const own = institutions.flatMap((i) => payerKey(i) ?? []);
  const groups = new Map<string, typeof read>();
  for (const r of read) {
    const k = top.get(r.key) ?? r.key;
    const g = groups.get(k);
    if (g) g.push(r);
    else groups.set(k, [r]);
  }
  const income = new Set<string>();
  const fromOwn = new Map<string, string[]>();
  const paidBack = new Map<string, string>();
  const payers: Payer[] = [];
  for (const [key, rows] of groups) {
    const keys = [...new Set(rows.map((r) => r.key))].sort();
    const named = !key.startsWith(TEXT);
    const names = new Map<string, number>();
    for (const r of rows) names.set(r.name, (names.get(r.name) ?? 0) + 1);
    const name = [...names].sort((a, b) => b[1] - a[1] || b[0].length - a[0].length || a[0].localeCompare(b[0]))[0]![0];
    // the longest marked form decides, so the answer does not hang on the order marks were made in
    const marked = [...keys].sort((a, b) => b.length - a.length || a.localeCompare(b)).find((k) => marks[k] !== undefined);
    const says = rows.some((r) => r.p.pay);
    // a text that is nobody's name says nothing about who paid: only its own words, or the owner's mark, make it pay
    const back = !named || rows.some((r) => r.p.self || OWN_MONEY_BACK.test(r.name) || own.some((o) => namesPlace(r.name, o)));
    const regular = !back && longestRun(rows.filter((r) => !r.p.upi).map((r) => monthNo(r.t.tradeDate))) >= RUN_MONTHS;
    const why = marked !== undefined ? "marked" : says ? "says pay" : regular ? "every month" : null;
    const payer: Payer = { key, keys, name, counts: marked !== undefined ? marks[marked]! : says || regular ? "income" : "other", why, txns: rows.map((r) => r.t), inr: rows.reduce((s, r) => s.plus(r.inr), ZERO), pay: [], back: [], backInr: ZERO };
    payers.push(payer);
    // the months each amount was paid in: the regular amount of a payer that also pays back is the one that comes again
    const monthsOf = new Map<string, Set<number>>();
    for (const r of rows) {
      const a = r.t.amount.toFixed(2);
      const set = monthsOf.get(a);
      if (set) set.add(monthNo(r.t.tradeDate));
      else monthsOf.set(a, new Set([monthNo(r.t.tradeDate)]));
    }
    const regularAmounts = rows.filter((r) => monthsOf.get(r.t.amount.toFixed(2))!.size >= REGULAR_MONTHS).map((r) => r.t.amount);
    for (const r of rows) {
      const said = creditMarks[`${r.key}|${r.t.tradeDate}|${r.t.amount.toFixed(2)}`];
      // several months' pay sent as one is pay too: a whole number of times the regular amount
      const isRegular = regularAmounts.some((a) => a.gt(0) && r.t.amount.mod(a).isZero());
      const oneOff = payer.counts === "incomeBack" && !r.p.pay && !isRegular;
      if (said === "back" || (said === undefined && oneOff)) {
        paidBack.set(r.t.id, name);
        payer.back.push(r.t.id);
        payer.backInr = payer.backInr.plus(r.inr);
      }
      // a friend's UPI is not pay because their name is an employer's too: only the owner's mark takes UPI in
      else if (said === "pay" || (countsAsIncome(payer.counts) && (!r.p.upi || why === "marked"))) {
        income.add(r.t.id);
        payer.pay.push(r.t.id);
      } else if (payer.counts === "own") fromOwn.set(r.t.id, ownForms(keys, marks));
    }
  }
  payers.sort((a, b) => a.key.localeCompare(b.key));
  return { payers, income, own: fromOwn, back: paidBack };
}
