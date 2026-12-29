// NSDL / CDSL consolidated account statement (monthly PDF): a holdings snapshot across the investor's demat accounts and
// mutual fund folios, not a transaction list. It only produces holding checkpoints.
//
// The layout is read by position, as a CDSL-issued CAS prints it:
//   - a summary names each demat account's depository participant: "ZERODHA BROKING LIMITED / CDSL Demat Account /
//     DP Id: … Client Id: …", then "Mutual Fund Folios";
//   - each depository's section ("DEMAT ACCOUNTS HELD WITH CDSL") has a STATEMENT OF TRANSACTIONS (skipped: its opening
//     and closing balances are not holdings), a HOLDING STATEMENT AS ON <date> (ISIN, security, Current Bal, Frozen,
//     Pledge, Free Bal, Market Price / Face Value, Value), an "(Other Details)" lock-in table (skipped), a HOLDING STATEMENT
//     OF BONDS (ISIN, name, coupon, maturity, Quantity, face value per bond, value), and a TER & commission table (skipped:
//     it lists funds held at any time in the half-year);
//   - MUTUAL FUND UNITS HELD AS ON <date>: folios held with the fund house (scheme name, ISIN, folio, closing units, NAV,
//     amount invested, valuation).
// A security's name wraps over the lines above and below its ISIN line; a row is the lines between gaps. The quantity is
// the number under the "Current" (or "Quantity", or "Closing") header; the value the one under "Value" (or "Valuation").
//
// A statement covers several accounts. Imported into one, it keeps the holdings of the demat account whose participant is
// that account's institution (or the folios, for a fund-folio account) and lists what it left out. Those holdings are all
// the account held that day (`completeHoldings`). A layout without these headings falls back to reading every ISIN line,
// and says so.

import { D, type Dec } from "@/core/model/decimal";
import type { IsoDate } from "@/core/model/dates";
import { parseAmount, parseDate } from "../generic/parse";
import { allLines, emptyResult, finishResult, isPdfInput, pagesText, pdfPagesFor, type TextLine } from "../bespoke/helpers";
import type { AccountHint, BespokeParser, ParsedCheckpoint, ParseOptions, ParseResult } from "../bespoke/types";
import { money as showMoney } from "@/strings/format";

const ISIN_RE = /\b(IN[A-Z0-9]{10})\b/;
const ISIN_EXACT = /^IN[A-Z0-9]{9}[0-9]$/;
const NUM_TOKEN = /^\(?-?[\d,]*\.?\d+\)?$/;
const DATE_RE = /(\d{1,2}-(?:\d{2}|[A-Za-z]{3})-\d{4})/;
const DP_RE = /DP\s*ID\s*:?\s*([A-Z0-9#]+).*?Client\s*ID\s*:?\s*([A-Z0-9#]+)/i;
/** Rows are separated by a larger gap than the lines of one wrapped row. */
const ROW_GAP = 11.5;

function detectScore(text: string): number {
  if (!/Consolidated\s+Account\s+Statement/i.test(text)) return 0;
  if (/(Opening|Closing)\s+Unit\s+Balance/i.test(text)) return 0; // CAMS/KFintech detailed CAS
  let score = 0;
  if (/\b(NSDL|CDSL)\b/i.test(text)) score += 0.4;
  if (/\bDP\s*ID\b/i.test(text) || /\bClient\s*ID\b/i.test(text)) score += 0.3;
  if (/\bISIN\b/i.test(text)) score += 0.1;
  if (/demat/i.test(text)) score += 0.1;
  return score >= 0.6 ? Math.min(1, score + 0.1) : 0;
}

/** A day and a month name in any of the ways a date is written ("30 Jun 2022", "30th June, 2022"). */
const NAMED_DATE_RE = /\d{1,2}(?:st|nd|rd|th)?[\s\-/.,]*[A-Za-z]{3,9}\.?[\s\-/.,]*\d{2,4}/;

/** The date of a heading's "AS ON …": dd-mm-yyyy and dd-MMM-yyyy as printed, else any date the auto parser reads. */
function dateOf(s: string): IsoDate | null {
  const m = s.match(DATE_RE);
  const fixed = m ? (/[A-Za-z]/.test(m[1]!) ? parseDate(m[1]!, "DD-MMM-YYYY") : parseDate(m[1]!, "DD-MM-YYYY")) : null;
  if (fixed) return fixed;
  const rest = s.replace(/^\s*AS\s+ON\s*:?\s*/i, "").trim();
  return parseDate(rest, "auto") ?? (NAMED_DATE_RE.exec(rest) ? parseDate(NAMED_DATE_RE.exec(rest)![0], "auto") : null);
}

const numberOf = (s: string): Dec | null => (NUM_TOKEN.test(s.trim()) ? parseAmount(s.trim()) : null);

/** A demat account or the folios, as the statement's summary lists them. */
export interface CasAccount {
  kind: "demat" | "folios";
  depository: "CDSL" | "NSDL" | null;
  /** The depository participant (the broker): "ZERODHA BROKING LIMITED". */
  participant: string;
  dpId: string | null;
  /** The client id after the DP id; with it, the demat account number. */
  clientId?: string | null;
}

/** The accounts in the summary ("Your Demat Account and Mutual Fund Folios"), in the order the statement lists them. */
export function summaryAccounts(lines: readonly TextLine[]): CasAccount[] {
  const title = lines.findIndex((l) => /Your\s+Demat\s+Account/i.test(l.text));
  if (title < 0) return [];
  // the table starts under its header ("Account Type … Account Details … Value"); names before it are the holder's
  const header = lines.findIndex((l, k) => k > title && l.page === lines[title]!.page && /Account\s+Details/i.test(l.text));
  const start = header < 0 ? title : header;
  const out: CasAccount[] = [];
  let nameParts: string[] = [];
  let pending: CasAccount | null = null;
  for (const l of lines.slice(start + 1)) {
    if (/Grand\s+Total|^Total\b/i.test(l.text.trim()) || l.page !== lines[start]!.page) break;
    const type = l.items.find((it) => /^(CDSL|NSDL)\s+Demat\s+Account$/i.test(it.str.trim()) || /^Mutual\s+Fund\s+Folios$/i.test(it.str.trim()));
    // the participant's name sits to the right of the type column, over one or more lines
    for (const it of l.items) {
      const t = it.str.trim();
      // the participant column: right of the type, left of the counts and values
      if (it.x < 100 || it.x >= 350 || !t || numberOf(t) !== null || /DP\s*Id|Client\s*Id|Folios$/i.test(t) || /^(Account|No\.|Value|ISIN)/i.test(t)) continue;
      nameParts.push(t);
    }
    if (type) {
      const kind = /Folios/i.test(type.str) ? "folios" : "demat";
      pending = { kind, depository: kind === "demat" ? (type.str.trim().slice(0, 4).toUpperCase() as "CDSL" | "NSDL") : null, participant: "", dpId: null };
      if (kind === "folios") {
        out.push({ ...pending, participant: "Mutual fund folios" });
        pending = null;
        nameParts = [];
      }
    }
    const dp = l.text.match(DP_RE);
    if (dp && pending) {
      out.push({ ...pending, participant: nameParts.join(" ").replace(/\s+/g, " ").trim(), dpId: dp[1]!, clientId: dp[2] ?? null });
      pending = null;
      nameParts = [];
    }
  }
  return out;
}

/** Brokers whose depository participant goes by another name. */
const PARTICIPANT_ALIASES: readonly [RegExp, RegExp][] = [
  // a participant that renamed itself: FourDegreeWater Services, now Wint Securities
  [/wint/i, /FOURDEGREEWATER|\bWINT\b/i],
  [/kite|coin/i, /ZERODHA/i],
  [/upstox/i, /RKSV|UPSTOX/i],
  [/groww/i, /NEXTBILLION|GROWW/i],
  [/indmoney|indstocks/i, /INDSTOCKS|INDMONEY|FINWIZARD/i],
];

/** Words that name no institution. */
const COMPANY_WORDS: ReadonlySet<string> = new Set(["BANK", "LIMITED", "SECURITIES", "BROKING", "ACCOUNT", "DEMAT", "SAVINGS", "BONDS", "CARD", "CARDS", "CREDIT"]);
/** Words of an account's own name that say what kind of account it is, or what is in it: "Old Broker" is not "Sample Securities · Broker". */
export const KIND_WORDS: ReadonlySet<string> = new Set([
  "ACCOUNTS", "BOND", "BROKER", "BROKERAGE", "CASH", "CURRENT", "DEPOSIT", "DEPOSITS", "EQUITY", "ESOP", "ESOPS", "FIXED", "FOLIO", "FOLIOS",
  "FOREX", "FUND", "FUNDS", "GOLD", "INVESTMENT", "INVESTMENTS", "JOINT", "LOCKER", "MUTUAL", "PHYSICAL", "PLAN", "RECURRING", "SALARY", "SHARES", "STOCKS",
  "TIER", "TRADING",
]);
const wordsOf = (text: string): string[] => text.toUpperCase().split(/[^A-Z0-9]+/).filter((w) => w.length >= 4 && !COMPANY_WORDS.has(w));

/** Whether a demat account's participant is the target account's institution. */
export function participantMatches(participant: string, account: { institution: string; name: string }): boolean {
  const p = participant.toUpperCase();
  const words = [...wordsOf(account.institution), ...wordsOf(account.name).filter((w) => !KIND_WORDS.has(w))];
  if (words.some((w) => new RegExp(`\\b${w}\\b`).test(p))) return true;
  // an institution typed as one word ("WintWealth") against a participant that leads with its first ("WINT SECURITIES …"),
  // or the other way round: the leading names only, never a word further in ("Stable Money" is not "MONEYLICIOUS …")
  const lead = p.split(/[^A-Z0-9]+/).find((w) => w.length >= 4);
  const own = account.institution.toUpperCase().split(/[^A-Z0-9]+/).find((w) => w.length >= 4);
  if (lead && own && (own.startsWith(lead) || lead.startsWith(own))) return true;
  return PARTICIPANT_ALIASES.some(([acc, part]) => acc.test(`${account.institution} ${account.name}`) && part.test(participant));
}

type Mode = "none" | "skip" | "holdings" | "bonds" | "folios";

interface Columns {
  qty: number;
  value: number;
  nameFrom: number;
  nameTo: number;
}

interface Holding {
  account: CasAccount | null;
  date: IsoDate;
  isin: string;
  name: string;
  quantity: Dec;
  value: Dec | null;
  folio?: string;
  bond: boolean;
}

/** Column positions from a table's header lines. */
function columnsOf(header: readonly TextLine[], mode: Mode): Columns | null {
  const items = header.flatMap((l) => l.items);
  const at = (re: RegExp) => items.find((it) => re.test(it.str.trim()))?.x ?? null;
  const isinX = at(/^ISIN$/i);
  if (mode === "folios") {
    const qty = at(/^Closing$/i) ?? at(/^\(Units\)$/i);
    const value = at(/^Valuation/i);
    if (isinX === null || qty === null || value === null) return null;
    return { qty, value, nameFrom: 0, nameTo: isinX - 10 };
  }
  const qty = mode === "bonds" ? at(/^Quantity$/i) : at(/^Current$/i);
  const value = at(/^Value\s*(\(|in\b)/i) ?? at(/^Value/i);
  if (isinX === null || qty === null || value === null) return null;
  return { qty, value, nameFrom: isinX + 30, nameTo: qty - 5 };
}

/** The holdings a table's rows carry. */
function readRows(rows: readonly TextLine[][], cols: Columns, mode: Mode, account: CasAccount | null, date: IsoDate, warnings: string[]): Holding[] {
  const out: Holding[] = [];
  for (const row of rows) {
    const isinItems = row.flatMap((l) => l.items.filter((it) => ISIN_EXACT.test(it.str.trim())).map((it) => ({ it, line: l })));
    if (isinItems.length === 0) continue;
    if (isinItems.length > 1) {
      warnings.push(`A row with ${isinItems.length} ISINs (${isinItems.map((x) => x.it.str.trim()).join(", ")}) was not read`);
      continue;
    }
    const { it: isinItem, line: isinLine } = isinItems[0]!;
    const isin = isinItem.str.trim();
    // the quantity: the number under the quantity header, on the ISIN line if it is there, else elsewhere in the row
    const near = (l: TextLine, x: number, from: number, to: number) =>
      l.items
        .map((i) => ({ i, v: numberOf(i.str) }))
        .filter((c) => c.v !== null && c.i.x >= x - from && c.i.x <= x + to)
        .sort((a, b) => Math.abs(a.i.x - x) - Math.abs(b.i.x - x))[0]?.v ?? null;
    const qtyRange: [number, number] = mode === "folios" ? [12, 30] : mode === "bonds" ? [15, 45] : [15, 45];
    let quantity = near(isinLine, cols.qty, ...qtyRange);
    if (quantity === null) for (const l of row) if (l !== isinLine && (quantity = near(l, cols.qty, ...qtyRange)) !== null) break;
    const value = near(isinLine, cols.value, 15, 40);
    if (quantity === null) {
      warnings.push(`${isin}: no quantity under the ${mode === "bonds" ? "Quantity" : mode === "folios" ? "Closing balance" : "Current balance"} column; not read`);
      continue;
    }
    // the name column: not the ISIN, a number, a dash or a date (a bond's maturity sits beside its name)
    const nameItems = row.flatMap((l) => l.items.filter((i) => i.x >= cols.nameFrom && i.x < cols.nameTo && !ISIN_EXACT.test(i.str.trim()) && numberOf(i.str) === null && i.str.trim() !== "--" && !/^\d{1,2}-(\d{2}|[A-Za-z]{3})-\d{4}$/.test(i.str.trim())));
    const raw = nameItems.map((i) => i.str.trim()).join(" ").replace(/\s+/g, " ").trim();
    // "AMC LTD#SCHEME NAME" for funds, "COMPANY LIMITED#EQUITY SHARES …" for shares: the part that names the security
    const [before, after] = raw.includes("#") ? [raw.slice(0, raw.indexOf("#")).trim(), raw.slice(raw.indexOf("#") + 1).trim()] : [raw, ""];
    const name = (isin.startsWith("INF") && after ? after : before || after || raw).replace(/\s+-\s*$/, "").trim();
    const folioItems = mode === "folios" ? row.flatMap((l) => l.items.filter((i) => i.x >= cols.nameTo + 40 && i.x < cols.qty - 12)) : [];
    const folio = folioItems.map((i) => i.str.trim()).filter((t) => t && !/^(DIRECT|REGULAR)$/i.test(t)).join(" ");
    out.push({
      account,
      date,
      isin,
      name,
      quantity,
      value,
      ...(folio ? { folio } : {}),
      bond: mode === "bonds" || (/^INE/.test(isin) && /^(07|08)$/.test(isin.slice(7, 9))),
    });
  }
  return out;
}

/** Group a table's data lines into rows: a gap wider than the wrap of one row starts the next. */
function rowsOf(lines: readonly TextLine[]): TextLine[][] {
  const rows: TextLine[][] = [];
  for (const l of lines) {
    const last = rows.at(-1)?.at(-1);
    if (last && last.page === l.page && l.y - last.y <= ROW_GAP) rows.at(-1)!.push(l);
    else rows.push([l]);
  }
  return rows;
}

const isFurniture = (l: TextLine) => /Central\s+Depository|CONSOLIDATED ACCOUNT STATEMENT|FORM AND INVESTMENTS|Marathon Futurex|Lower Parel|^Summary of|Page \d+ of \d+/i.test(l.text);

export function parseDepositoryCas(lines: readonly TextLine[], opts: ParseOptions): ParseResult {
  const result = emptyResult();
  const currency = opts.accountCurrency || "INR";
  const accounts = summaryAccounts(lines);
  const used = new Set<CasAccount>();
  let mode = "none" as Mode;
  let account: CasAccount | null = null;
  let date: IsoDate | null = null;
  let table: TextLine[] = [];
  const holdings: Holding[] = [];
  let tables = 0;

  // a table's lines, page by page: the rows above the first row that carries an ISIN are its header (repeated on every
  // page the table runs over, under the page's own furniture); the rows from there on are holdings
  const flush = () => {
    if ((mode === "holdings" || mode === "bonds" || mode === "folios") && table.length > 0 && !date) {
      result.warnings.push(`A ${mode === "bonds" ? "bonds" : mode === "folios" ? "fund folio" : "holdings"} table's heading carries no date that could be read; its rows were not read`);
    }
    if ((mode === "holdings" || mode === "bonds" || mode === "folios") && table.length > 0 && date) {
      let cols: Columns | null = null;
      const owner = mode === "folios" ? (accounts.find((a) => a.kind === "folios") ?? null) : account;
      for (const page of [...new Set(table.map((l) => l.page))]) {
        const rows = rowsOf(table.filter((l) => l.page === page));
        const first = rows.findIndex((r) => r.some((l) => l.items.some((it) => ISIN_EXACT.test(it.str.trim()))));
        if (first < 0) continue;
        cols = columnsOf(rows.slice(0, first).flat(), mode) ?? cols;
        if (!cols) {
          result.warnings.push(`A ${mode === "bonds" ? "bonds" : mode === "folios" ? "fund folio" : "holdings"} table's columns could not be found on page ${page}; its rows were not read`);
          continue;
        }
        holdings.push(...readRows(rows.slice(first), cols, mode, owner, date, result.warnings));
      }
    }
    table = [];
  };
  const start = (next: Mode, d: IsoDate | null) => {
    flush();
    mode = next;
    if (d) date = d;
    if (next !== "none" && next !== "skip") tables++;
  };

  for (const l of lines) {
    const text = l.text;
    const depo = text.match(/DEMAT\s+ACCOUNTS\s+HELD\s+WITH\s+(CDSL|NSDL)/i);
    if (depo) {
      start("none", null);
      account = accounts.find((a) => a.kind === "demat" && a.depository === depo[1]!.toUpperCase() && !used.has(a)) ?? null;
      if (account) used.add(account);
      continue;
    }
    const dp = text.match(DP_RE);
    if (dp && mode !== "holdings" && mode !== "bonds") {
      const hit = accounts.find((a) => a.dpId === dp[1]);
      if (hit) account = hit;
      continue;
    }
    if (/STATEMENT\s+OF\s+TRANSACTIONS/i.test(text) || /TER\s*&\s*COMMISSION/i.test(text) || /\(Other\s+Details\)/i.test(text)) {
      start("skip", null);
      continue;
    }
    if (/HOLDING\s+STATEMENT\s+OF\s+BONDS\s+AS\s+ON/i.test(text)) {
      start("bonds", dateOf(text.slice(text.search(/AS\s+ON/i))));
      continue;
    }
    if (/HOLDING\s+STATEMENT\s+AS\s+ON/i.test(text)) {
      start("holdings", dateOf(text.slice(text.search(/AS\s+ON/i))));
      continue;
    }
    if (/MUTUAL\s+FUND\s+UNITS\s+HELD\s+AS\s+ON/i.test(text)) {
      start("folios", dateOf(text.slice(text.search(/AS\s+ON/i))));
      continue;
    }
    if (/MUTUAL\s+FUND\s+UNITS\s+HELD\s+WITH/i.test(text)) {
      start("skip", null);
      continue;
    }
    if (mode !== "holdings" && mode !== "bonds" && mode !== "folios") continue;
    if (/Portfolio\s+Value|Grand\s+Total/i.test(text)) {
      start("skip", null);
      continue;
    }
    if (isFurniture(l)) continue;
    table.push(l);
  }
  flush();
  // every warning so far is a table or a row of one that was not read: the statement then does not list every holding
  const unread = result.warnings.length;

  if (tables === 0) return legacyParse(lines, opts);

  // keep the target account's holdings; say what was left out
  const target = opts.account;
  const forTarget = (h: Holding) => {
    if (!target) return true;
    if (target.type === "mf_folio_set") return h.account?.kind === "folios" || (h.account === null && !!h.folio);
    return h.account?.kind === "demat" && participantMatches(h.account.participant, target);
  };
  const kept = holdings.filter(forTarget);
  const left = holdings.filter((h) => !forTarget(h));
  const groups = new Map<string, Holding[]>();
  for (const h of left) {
    const key = h.account ? (h.account.kind === "folios" ? "fund folios held with the fund houses" : `the ${h.account.depository} demat account with ${h.account.participant}`) : "an account the statement did not name";
    groups.set(key, [...(groups.get(key) ?? []), h]);
  }
  for (const [key, hs] of groups) {
    const total = hs.reduce((s, h) => (h.value ? s.plus(h.value) : s), D(0));
    result.warnings.push(`Not recorded in this account: ${hs.length} holding${hs.length === 1 ? "" : "s"} in ${key} (${showMoney(total, currency)}). Import this statement into that account to record ${hs.length === 1 ? "it" : "them"}.`);
  }
  if (target && kept.length === 0 && holdings.length > 0) result.warnings.push(`Nothing in this statement belongs to ${target.institution} · ${target.name}: no demat account with that participant${target.type === "mf_folio_set" ? " and no fund folios" : ""}.`);

  for (const h of kept) {
    const cp: ParsedCheckpoint = { date: h.date, kind: "holding", instrumentRef: { isin: h.isin, ...(h.name ? { name: h.name } : {}) }, quantity: h.quantity, currency };
    if (h.value) cp.value = h.value;
    cp.note = h.folio ? `folio ${h.folio}` : h.account ? `${h.account.depository ?? ""} demat with ${h.account.participant}`.trim() : "demat";
    result.checkpoints.push(cp);
  }
  // every holding of the account that day: what the ledger holds beyond them was not held
  // the demat these holdings sit in: an account that shares it (a platform delivering bonds here) is linked by it
  const demats = [...new Set(kept.map((h) => (h.account?.kind === "demat" && h.account.dpId && h.account.clientId ? `${h.account.dpId}${h.account.clientId}` : null)))];
  if (target && demats.length === 1 && demats[0] && /^[A-Z0-9]{12,}$/i.test(demats[0])) result.accountIdentifiers = { demat: demats[0].toUpperCase() };
  const dates = [...new Set(kept.map((h) => h.date))];
  if (target && kept.length > 0 && dates.length === 1 && unread === 0) result.completeHoldings = dates[0]!;
  result.accountHints = casAccountHints(holdings);
  if (result.checkpoints.length === 0 && holdings.length === 0) result.warnings.push("No holdings found in this statement's holdings tables");
  const out = finishResult(result);
  for (const seen of out.instrumentsSeen) {
    const h = kept.find((x) => x.isin === seen.isin);
    if (!h) continue;
    if (h.folio) seen.kind = "mf";
    else if (h.bond) seen.kind = "bond";
  }
  return out;
}

/** The demat number a CAS account carries: DP id + client id, as `identifiers.demat` keeps it. */
function dematOf(a: CasAccount): string | null {
  const n = a.dpId && a.clientId ? `${a.dpId}${a.clientId}`.toUpperCase() : null;
  return n && /^[A-Z0-9]{12,}$/.test(n) ? n : null;
}

/**
 * The accounts the statement holds something in, in the order it lists them: each demat account (its participant, the broker,
 * and its demat number) and the fund folios held with the fund houses. A demat or the folios holding nothing this month is left
 * out: imported into its account, the statement would record nothing there.
 */
export function casAccountHints(holdings: readonly { account: CasAccount | null; folio?: string }[]): AccountHint[] {
  const out: AccountHint[] = [];
  const seen = new Set<CasAccount>();
  let folios = false;
  for (const h of holdings) {
    if (h.account?.kind === "folios" || (h.account === null && h.folio)) {
      folios = true;
      continue;
    }
    if (!h.account || seen.has(h.account)) continue;
    seen.add(h.account);
    const demat = dematOf(h.account);
    out.push({ institution: h.account.participant, ...(demat ? { demat } : {}), part: `${h.account.depository ?? ""} demat with ${h.account.participant}`.trim() });
  }
  if (folios) out.push({ institution: "CAMS / KFintech", accountType: "mf_folio_set", part: "fund folios" });
  return out;
}

/** The first layout this parser read (every line carrying an ISIN is a holding), for a statement without the headings above. */
function legacyParse(lines: readonly TextLine[], opts: ParseOptions): ParseResult {
  const result = emptyResult();
  result.warnings.push("This statement's layout was not recognised: holdings were read line by line. Check each quantity before importing.");
  const currency = opts.accountCurrency || "INR";
  let date: IsoDate | undefined;
  let account: string | undefined;
  const folioIsins = new Set<string>();
  for (const line of lines) {
    const text = line.text;
    if (!date) {
      const asOn = text.match(/as\s+on\s+(\d{1,2}-[A-Za-z]{3}-\d{4})/i);
      const period = text.match(/(\d{1,2}-[A-Za-z]{3}-\d{4})\s+to\s+(\d{1,2}-[A-Za-z]{3}-\d{4})/i);
      const d = asOn?.[1] ?? period?.[2];
      if (d) date = parseDate(d, "DD-MMM-YYYY") ?? undefined;
    }
    const dp = text.match(DP_RE);
    if (dp) {
      account = `${dp[1]}/${dp[2]}`;
      continue;
    }
    if (/mutual\s+fund\s+folios/i.test(text)) {
      account = undefined;
      continue;
    }
    const im = text.match(ISIN_RE);
    if (!im || im.index === undefined) continue;
    const isin = im[1]!;
    const before = text.slice(0, im.index).trim();
    const folio = /^[\d][\d\/\s-]*$/.test(before) ? before.replace(/\s+/g, "") : undefined;
    const after = text.slice(im.index + isin.length).trim().split(/\s+/).filter(Boolean);
    // a line naming a holding this reader takes no quantity from is said, never passed over: the layout note above is no line left out
    const firstNum = after.findIndex((t) => /^\(?-?[\d,]*\.\d+\)?$/.test(t));
    if (firstNum < 0) {
      result.warnings.push(`A line with ${isin} shows no quantity this reader could read; skipped: "${text.trim()}"`);
      continue;
    }
    const name = after.slice(0, firstNum).join(" ").replace(/[-:]+$/, "").trim();
    const nums = after.slice(firstNum).map((t) => parseAmount(t)).filter((v): v is Dec => v !== null);
    if (nums.length === 0) {
      result.warnings.push(`A line with ${isin} shows no quantity this reader could read; skipped: "${text.trim()}"`);
      continue;
    }
    if (!date) {
      result.warnings.push(`Holding ${isin} found before any statement date; skipped`);
      continue;
    }
    const cp: ParsedCheckpoint = { date, kind: "holding", instrumentRef: name ? { isin, name } : { isin }, quantity: nums[0]!, currency };
    if (nums.length >= 2) cp.value = nums[nums.length - 1]!;
    if (folio) {
      cp.note = `folio ${folio}`;
      folioIsins.add(isin);
    } else if (account) cp.note = `demat ${account}`;
    result.checkpoints.push(cp);
  }
  // read line by line, a statement giving no holding at all may print them otherwise: its holdings were not read (an unread note)
  if (result.checkpoints.length === 0) result.warnings.push("No ISIN holdings lines recognised in this statement: its holdings were not read");
  // without its headings the statement cannot say which holdings are whose: imported into one account, it keeps them only
  // when they all sit in one demat account
  const sources = new Set(result.checkpoints.map((c) => (c.note?.startsWith("folio") ? "folios" : (c.note ?? "?"))));
  if (opts.account && sources.size > 1) {
    result.warnings.push(`This statement covers ${sources.size} accounts and its layout was not recognised, so it cannot say which holdings are ${opts.account.institution}'s: nothing was recorded.`);
    result.checkpoints = [];
  }
  const out = finishResult(result);
  for (const seen of out.instrumentsSeen) if (seen.isin && folioIsins.has(seen.isin)) seen.kind = "mf";
  return out;
}

export const nsdlCdslCas: BespokeParser = {
  id: "nsdl_cdsl_cas",
  cashMovements: false,
  label: "NSDL / CDSL consolidated holdings statement (PDF)",
  accountTypes: ["broker", "bond_platform", "mf_folio_set"],

  async detect(input) {
    if (!isPdfInput(input)) return 0;
    const pages = await pdfPagesFor(input);
    return detectScore(pagesText(pages, 2));
  },

  async parse(input, opts) {
    if (!isPdfInput(input)) {
      const r = emptyResult();
      r.warnings.push("Not a PDF");
      return r;
    }
    return parseDepositoryCas(allLines(await pdfPagesFor(input)), opts);
  },
};
