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
// money coming back), and a payer named like one of the owner's own accounts' institutions.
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
  { re: /^(?:NEFT|RTGS|IMPS)\s+CR-[^-]+-([^-]+)-/ },
  { re: /^IMPS-\d+-([^-]+)-/ },
  { re: /^\w+\s*-TPT-.*-([^-]+)$/ },
  { re: /^(?:NEFT|RTGS|IMPS) TRANSFER FROM (?:ID: ?)?([^(]+?)\s*(?:\(|$)/ },
  { re: /^THIRD PARTY TRANSFER FROM[- ]([^(]+?)\s*(?:\(|$)/ },
  { re: /^IMPS\/P2[AM]\/\d+\/([^/]+)/ },
  { re: /^(?:NEFT|RTGS)\/[^/]+\/([^/]+)/ },
  { re: /^TRF\/([^/]+)/ },
  { re: /^(?:NEFT|RTGS)-([^-]+)-/ },
  { re: /^UPI-([^-]+)-/, upi: true },
  { re: /^UPI TRANSFER FROM ([^(]+?)\s*(?:\(|$)/, upi: true },
  { re: /^UPI\/CR\/\d+\/([^/]+)/, upi: true },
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
}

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
    const name = m[1]!.trim();
    const key = payerKey(name);
    return { name: key ? name : null, key, upi: l.upi === true, pay: !l.upi && PAY_WORDS.test(text) };
  }
  if (text.startsWith("UPI")) return { name: null, key: null, upi: true, pay: false };
  // no known layout: a company named by its legal form at the end ("AUG 2025 - 000001 - NORTHPEAK PRIVATE LIMITED")
  const last = text.split(/\s*-\s*/).pop()!;
  const name = last.replace(PAY_WORDS, " ").replace(MONTHS, " ").replace(/\b\d+\b/g, " ").replace(/\s+/g, " ").trim();
  const company = LEGAL.test(name.replace(/[^A-Z0-9]/g, ""));
  return { name: company ? name : null, key: company ? payerKey(name) : null, upi: false, pay: PAY_WORDS.test(text) };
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
  /** Payer per credit, by row id; a credit naming nobody is absent. */
  byTxn: Map<string, Payer>;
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
function groupKeys(keys: readonly string[]): Map<string, string> {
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

/** Reads the payers of `credits` (bank deposits from outside) and which are income. `institutions`: the owner's own accounts'. */
export function readPayers(credits: readonly { t: Transaction; inr: Dec }[], institutions: readonly string[], marks: PayerMarks): PayerReading {
  const read = credits.map(({ t, inr }) => ({ t, inr, p: payerOf(t.narration) }));
  const top = groupKeys(read.flatMap(({ p }) => (p.key ? [p.key] : [])));
  const own = institutions.flatMap((i) => payerKey(i) ?? []);
  const groups = new Map<string, typeof read>();
  for (const r of read) {
    if (!r.p.key) continue;
    const k = top.get(r.p.key)!;
    const g = groups.get(k);
    if (g) g.push(r);
    else groups.set(k, [r]);
  }
  const byTxn = new Map<string, Payer>();
  const income = new Set<string>();
  const fromOwn = new Set<string>();
  const payers: Payer[] = [];
  for (const [key, rows] of groups) {
    const keys = [...new Set(rows.map((r) => r.p.key!))].sort();
    const names = new Map<string, number>();
    for (const r of rows) names.set(r.p.name!, (names.get(r.p.name!) ?? 0) + 1);
    const name = [...names].sort((a, b) => b[1] - a[1] || b[0].length - a[0].length || a[0].localeCompare(b[0]))[0]![0];
    // the longest marked form decides, so the answer does not hang on the order marks were made in
    const marked = [...keys].sort((a, b) => b.length - a.length || a.localeCompare(b)).find((k) => marks[k] !== undefined);
    const says = rows.some((r) => r.p.pay);
    const back = rows.some((r) => OWN_MONEY_BACK.test(r.p.name!)) || own.some((o) => key.startsWith(o));
    const regular = !back && longestRun(rows.filter((r) => !r.p.upi).map((r) => monthNo(r.t.tradeDate))) >= RUN_MONTHS;
    const why = marked !== undefined ? "marked" : says ? "says pay" : regular ? "every month" : null;
    const payer: Payer = { key, keys, name, counts: marked !== undefined ? marks[marked]! : says || regular ? "income" : "other", why, txns: rows.map((r) => r.t), inr: rows.reduce((s, r) => s.plus(r.inr), ZERO) };
    payers.push(payer);
    for (const r of rows) {
      byTxn.set(r.t.id, payer);
      // a friend's UPI is not pay because their name is an employer's too: only the owner's mark takes UPI in
      if (payer.counts === "income" && (!r.p.upi || why === "marked")) income.add(r.t.id);
      if (payer.counts === "own") fromOwn.add(r.t.id);
    }
  }
  for (const { t, p } of read) if (!p.key && p.pay) income.add(t.id);
  payers.sort((a, b) => a.key.localeCompare(b.key));
  return { payers, byTxn, income, own: fromOwn };
}
