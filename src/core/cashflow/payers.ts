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

import type { Transaction } from "@/core/db/schema";
import { ZERO, type Dec } from "@/core/model/decimal";

/** `own`: an account of the owner's that is not in the app; its credits are neither income nor paid back. */
export type PayerMark = "income" | "other" | "own";
export type PayerMarks = Readonly<Record<string, PayerMark>>;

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
}

export interface PayerReading {
  payers: Payer[];
  /** Credits that are income, and credits from an own account not in the app, by row id. */
  income: Set<string>;
  own: Set<string>;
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

/** Whether the owner marked the one a debit was paid to as an own account: by its name, or a cut form of it. */
export function paidToOwn(narration: string | null, marks: PayerMarks): boolean {
  const { key } = payerOf(narration);
  if (key === null) return false;
  if (marks[key] !== undefined) return marks[key] === "own";
  const longer = key.length >= MIN_CUT ? Object.keys(marks).filter((k) => k.startsWith(key)) : [];
  return longer.length > 0 && longer.every((k) => marks[k] === "own");
}

/** Reads the payers of `credits` (bank deposits from outside) and which are income. `institutions`: where the owner keeps accounts that pay money back. */
export function readPayers(credits: readonly { t: Transaction; inr: Dec }[], institutions: readonly string[], marks: PayerMarks): PayerReading {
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
  const fromOwn = new Set<string>();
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
    const payer: Payer = { key, keys, name, counts: marked !== undefined ? marks[marked]! : says || regular ? "income" : "other", why, txns: rows.map((r) => r.t), inr: rows.reduce((s, r) => s.plus(r.inr), ZERO) };
    payers.push(payer);
    for (const r of rows) {
      // a friend's UPI is not pay because their name is an employer's too: only the owner's mark takes UPI in
      if (payer.counts === "income" && (!r.p.upi || why === "marked")) income.add(r.t.id);
      if (payer.counts === "own") fromOwn.add(r.t.id);
    }
  }
  payers.sort((a, b) => a.key.localeCompare(b.key));
  return { payers, income, own: fromOwn };
}
