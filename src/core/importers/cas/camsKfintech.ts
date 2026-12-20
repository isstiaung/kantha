// CAMS / KFintech consolidated account statement (detailed), PDF.
//
// The statement is a sequence of folio blocks:
//   Folio No: 12345678 / 0            PAN: XXXXX1234X  KYC: OK
//   101TSDG-INF123A01234-Some Fund - Direct Plan - Growth (Advisor: DIRECT) Registrar : CAMS
//   Opening Unit Balance: 0.000
//   dd-MMM-yyyy  Description                 Amount     Units     Price      Unit Balance
//   dd-MMM-yyyy  *** Stamp Duty ***          0.25
//   Closing Unit Balance: 270.738  NAV on 30-Jun-2024: INR 125.1234  Valuation on 30-Jun-2024: INR 33,873.79
//
// Parsing is text-based (lines rebuilt from pdf.js positions, columns read as the
// numeric tail of the line) rather than geometry-based, because CAMS and KFintech
// place columns differently and both change their templates over the years.
// Transaction lines are the only lines that start with a date, and their numeric
// columns always carry decimals (amount .2, units .3, NAV .4), which is what
// separates them from numbers inside descriptions ("Instalment 3 of 36").
//
// Emitted:
//   BUY       purchase / SIP / switch-in / IDCW reinvestment (units, NAV)
//   SELL      redemption / SWP / switch-out (|units|, NAV)
//   DIVIDEND  IDCW payout; reinvested IDCW is DIVIDEND + BUY sharing raw.groupId
//   TAX       "*** Stamp Duty ***", "*** STT Paid ***" (amount, no units)
// Switch-out and switch-in legs share raw.groupId so the engine can treat the pair
// as one event even though they sit in different scheme blocks: legs are paired
// after the pass, same date and amounts within 0.1% (the switch-in is net of stamp
// duty, 0.005%), nearest amount first.
// One holding checkpoint per scheme from the Closing Unit Balance line.
//
// The statement as CAMS has sent it since its "V3" template heads a scheme the other way round, the
// name before the ISIN and the way the units are held between them:
//   101MCGPG-Some Fund - Regular Growth (Non Demat) - ISIN: INF123A01234(Advisor: ARN-0005)     Registrar : KFINTECH
// A long name pushes the end of the ISIN and the advisor onto the next line. Units held in demat form ("(Demat)") are a demat
// account's: their trades are in the broker's tradebook and their balance in the depository's statement, so those schemes are
// left out here, and said. "*** Transaction charges ***" is a FEE the fund kept out of the money paid in; an IDCW paid out
// ("***IDCW Payout @ Rs.0.45 per unit***") is a DIVIDEND with no units.

import { ZERO, type Dec } from "@/core/model/decimal";
import type { IsoDate } from "@/core/model/dates";
import { parseAmount, parseDate } from "../generic/parse";
import type { CanonicalRow } from "../types";
import { allLines, emptyResult, finishResult, isPdfInput, pagesText, pdfPagesFor, type TextLine } from "../bespoke/helpers";
import type { BespokeParser, ParseInput, ParseResult } from "../bespoke/types";

const DMY = /^(\d{1,2}-[A-Za-z]{3}-\d{4})\b/;
const ISIN_RE = /\b(INF[A-Z0-9]{9})\b/;
const FOLIO_RE = /Folio\s*No\.?\s*:?\s*([0-9][0-9\/ -]*[0-9]|[0-9])/i;
const PERIOD_RE = /(\d{2}-[A-Za-z]{3}-\d{4})\s+To\s+(\d{2}-[A-Za-z]{3}-\d{4})/i;
/** A numeric column cell: optional parentheses/minus, digits with grouping, mandatory decimals. */
const NUM_TOKEN = /^\(?-?[\d,]*\.\d+\)?$/;
/**
 * A line that cannot be a wrapped description: dated lines, table headers, folio/scheme
 * metadata and the statement's own page furniture (title, investor contact, page numbers),
 * which repeats at the top of every page right where a continuation would sit.
 */
const NOT_WRAP_RE =
  /\d{1,2}-[A-Za-z]{3}-\d{4}|Unit\s+Balance|Registrar|Folio|^Date\b|^Page\b|Nominee|PAN\b|KYC|Consolidated\s+Account\s+Statement|\bEmail\b|\bMobile\b|\bPhone\b|Statement\s+Period|Portfolio\s+Summary|^Total\b|www\./i;

interface Scheme {
  isin: string;
  name: string;
  amfi?: string;
  advisor?: string;
  registrar?: string;
  /** The units are held in a demat account ("(Demat)"): not a folio's, left out. */
  demat?: boolean;
}

/** "CODE-Name (Non Demat) - ISIN: INF…[ - Reinvest](Advisor: …)": the heading since the V3 template. */
const V3_SCHEME_RE = /^([A-Z0-9]{2,12})-(.+?)\s*\((Non\s+Demat|Demat)\)\s*-\s*ISIN\s*:\s*([A-Z0-9]*)/i;

/**
 * The V3 heading, with the line under it when the heading ran over (the ISIN's last characters and the advisor), or null when
 * the line is not one. `used` says whether the next line was taken.
 */
function parseV3SchemeLine(text: string, nextText: string | undefined): { scheme: Scheme; used: boolean } | null {
  const registrarAt = text.search(/\s*Registrar\s*:/i);
  let head = (registrarAt >= 0 ? text.slice(0, registrarAt) : text).trim();
  let registrar = registrarAt >= 0 ? text.slice(registrarAt).match(/Registrar\s*:\s*([A-Za-z]+)/i)?.[1] : undefined;
  if (!V3_SCHEME_RE.test(head)) return null;
  let used = false;
  const next = (nextText ?? "").trim();
  // the heading ran over: "…ISIN: INF456B01BB" / "9(Advisor: X)", or "…ISIN: INF123A01AB1" / "(Advisor: X) KFINTECH"
  const over = next.match(/^([A-Z0-9]{0,11})(\(Advisor\s*:[^)]*\))\s*(.*)$/i);
  if (over && !/\(Advisor/i.test(head)) {
    head = `${head}${over[1]}${over[2]}`;
    if (!registrar && /^[A-Za-z]+$/.test(over[3]!.trim())) registrar = over[3]!.trim();
    used = true;
  } else if (!registrar && /^[A-Za-z]{3,10}$/.test(next) && /^(CAMS|KFIN|KARVY)/i.test(next)) {
    registrar = next; // "Registrar :" with the registrar's name under it
    used = true;
  }
  const m = head.match(V3_SCHEME_RE)!;
  const isin = m[4]!.toUpperCase();
  if (!/^IN[A-Z0-9]{10}$/.test(isin)) return null;
  // a run of digits printed inside a name is not part of it
  const name = m[2]!.replace(/\s\d{6,}(?=\s|$)/g, "").replace(/\s+/g, " ").trim();
  const scheme: Scheme = { isin, name, amfi: m[1]!.toUpperCase() };
  const advisor = head.match(/\(Advisor\s*:\s*([^)]*)\)/i)?.[1]?.trim();
  if (advisor) scheme.advisor = advisor;
  if (registrar) scheme.registrar = registrar.toUpperCase();
  if (/^demat$/i.test(m[3]!)) scheme.demat = true;
  return { scheme, used };
}

function parseSchemeLine(text: string): Scheme | null {
  const m = text.match(ISIN_RE);
  if (!m || m.index === undefined) return null;
  const isin = m[1]!;
  const before = text.slice(0, m.index).trim().replace(/-$/, "").trim();
  const after = text.slice(m.index + isin.length).replace(/^\s*-\s*/, "");
  const advisor = after.match(/\(Advisor\s*:\s*([^)]*)\)/i)?.[1]?.trim();
  const registrar = after.match(/Registrar\s*:\s*([A-Za-z]+)/i)?.[1];
  const cut = after.search(/\(Advisor|Registrar\s*:|\bISIN\b/i);
  const name = (cut >= 0 ? after.slice(0, cut) : after).trim().replace(/[-\s]+$/, "");
  const scheme: Scheme = { isin, name };
  if (/^[A-Z0-9]{3,12}$/i.test(before)) scheme.amfi = before;
  if (advisor) scheme.advisor = advisor;
  if (registrar) scheme.registrar = registrar.toUpperCase();
  return scheme;
}

interface TxnLine {
  date: IsoDate;
  description: string;
  /** Up to four numeric columns, left to right: amount, units, price, unit balance. */
  nums: Dec[];
}

function parseTxnLine(text: string): TxnLine | null {
  const m = text.match(DMY);
  if (!m) return null;
  const date = parseDate(m[1]!, "DD-MMM-YYYY");
  if (!date) return null;
  const tokens = text.slice(m[0].length).trim().split(/\s+/).filter(Boolean);
  const nums: Dec[] = [];
  while (tokens.length > 0 && nums.length < 4) {
    const t = tokens[tokens.length - 1]!;
    if (!NUM_TOKEN.test(t)) break;
    const v = parseAmount(t);
    if (v === null) break;
    nums.unshift(v);
    tokens.pop();
  }
  return { date, description: tokens.join(" "), nums };
}

type Kind = "BUY" | "SELL" | "DIVIDEND" | "DIVIDEND_REINVEST" | "SWITCH_OUT" | "SWITCH_IN" | "TAX" | "FEE" | "UNKNOWN";

function classify(description: string, units: Dec | null): Kind {
  const d = description.toLowerCase();
  if (units === null && /transaction charges?/.test(d)) return "FEE";
  if (units === null && /stamp duty|\bstt\b|\btds\b|\btax\b/.test(d)) return "TAX";
  if (/switch[\s-]*out|lateral shift[\s-]*out|switch over out/.test(d)) return "SWITCH_OUT";
  if (/switch[\s-]*in|lateral shift[\s-]*in|switch over in/.test(d)) return "SWITCH_IN";
  if (/idcw|dividend/.test(d)) return /reinvest/.test(d) ? "DIVIDEND_REINVEST" : "DIVIDEND";
  if (/redemption|redeem|\bswp\b|systematic withdrawal|repurchase/.test(d)) return "SELL";
  if (/purchase|\bsip\b|systematic investment|subscription|investment|allotment|lumpsum|instal/.test(d)) return "BUY";
  if (units !== null && !units.isZero()) return units.isNegative() ? "SELL" : "BUY";
  return "UNKNOWN";
}

/**
 * The keyword's leg, corrected by the sign of the units. A rejected or reversed purchase
 * is printed with the purchase wording and negative amount and units ("Purchase - Rejected
 * (999.95) (8.205)"): it undoes an earlier BUY, so it is a SELL, never a second purchase.
 * A flipped switch leg loses its pairing (the counter-leg was reversed too).
 */
function legForSign(kind: Kind, units: Dec | null): Kind {
  if (units === null || units.isZero()) return kind;
  if ((kind === "BUY" || kind === "SWITCH_IN") && units.isNegative()) return "SELL";
  if ((kind === "SELL" || kind === "SWITCH_OUT") && !units.isNegative()) return "BUY";
  return kind;
}

function detectScore(text: string): number {
  if (!/Consolidated\s+Account\s+Statement/i.test(text)) return 0;
  const unitBalance = /(Opening|Closing)\s+Unit\s+Balance/i.test(text);
  // An NSDL/CDSL CAS also says "Consolidated Account Statement" and lists MF folios,
  // but it is a holdings snapshot: demat ids and no unit-balance ledger.
  if (/\bDP\s*ID\b/i.test(text) && !unitBalance) return 0;
  let score = 0;
  if (/Folio\s*No/i.test(text)) score += 0.3;
  if (unitBalance) score += 0.4;
  if (/Registrar\s*:/i.test(text) || /\b(CAMS|KFINTECH|KFin)\b/i.test(text)) score += 0.2;
  return score >= 0.5 ? Math.min(1, score + 0.1) : 0;
}

export const camsKfintechCas: BespokeParser = {
  id: "cams_cas",
  label: "CAMS / KFintech consolidated MF statement (PDF)",
  accountTypes: ["mf_folio_set"],

  async detect(input: ParseInput) {
    if (!isPdfInput(input)) return 0;
    const pages = await pdfPagesFor(input); // may throw PdfPasswordError — by design
    return detectScore(pagesText(pages, 3));
  },

  async parse(input, opts) {
    const result = emptyResult();
    if (!isPdfInput(input)) {
      result.warnings.push("Not a PDF");
      return result;
    }
    const pages = await pdfPagesFor(input);
    const lines = allLines(pages);
    const currency = opts.accountCurrency || "INR";
    parseLines(lines, currency, result);
    // every folio at every fund house: one account of fund folios
    result.accountHints = [{ institution: "CAMS / KFintech", accountType: "mf_folio_set", part: "fund folios" }];
    return finishResult(result);
  },
};

/** Exposed for tests: the whole state machine over already-extracted lines. */
export function parseLines(lines: readonly TextLine[], currency: string, result: ParseResult): void {
  let periodEnd: IsoDate | undefined;
  let folio: string | undefined;
  let scheme: Scheme | undefined;
  let openingUnits: Dec | null = null;
  let running: Dec = ZERO;
  let rowIndex = 0;
  let lastRow: CanonicalRow | undefined; // for wrapped description continuation
  /** Schemes held in demat form, left out. */
  const inDemat: string[] = [];
  // Everything printed above the first folio (title, investor name and address) is page
  // furniture that repeats on later pages; none of it is a wrapped description.
  const furniture = new Set<string>();
  const key = (t: string) => t.replace(/\s+/g, " ").trim().toLowerCase();

  const schemeLabel = () => `${scheme?.name ?? "?"} [${scheme?.isin ?? "?"}] folio ${folio ?? "?"}`;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const text = line.text;

    if (!periodEnd) {
      const pm = text.match(PERIOD_RE);
      if (pm) periodEnd = parseDate(pm[2]!, "DD-MMM-YYYY") ?? undefined;
    }

    if (folio === undefined) furniture.add(key(text));

    const fm = text.match(FOLIO_RE);
    if (fm) {
      folio = fm[1]!.replace(/\s+/g, "");
      scheme = undefined;
      lastRow = undefined;
      continue;
    }

    // the V3 heading comes first: its name may hold words the lines below would take for something else
    const v3 = parseV3SchemeLine(text, lines[i + 1]?.text);
    if (v3) {
      scheme = v3.scheme;
      openingUnits = null;
      running = ZERO;
      lastRow = undefined;
      if (scheme.demat) inDemat.push(`${scheme.name} [${scheme.isin}]`);
      if (v3.used) i++;
      continue;
    }
    // a scheme held in demat form is its demat account's: nothing of its block is read
    if (scheme?.demat) continue;

    if (/^Opening\s+Unit\s+Balance/i.test(text)) {
      openingUnits = parseAmount(text.replace(/^Opening\s+Unit\s+Balance\s*:?\s*/i, "").split(/\s+/)[0] ?? "") ?? ZERO;
      running = openingUnits;
      if (!openingUnits.isZero()) {
        result.warnings.push(`${schemeLabel()}: opens with ${openingUnits.toFixed()} units — statement does not cover the full history; enter an OPENING_BALANCE`);
      }
      lastRow = undefined;
      continue;
    }

    if (/^Closing\s+Unit\s+Balance/i.test(text)) {
      // The closing line sometimes wraps: pull the next line in when it carries the NAV/valuation.
      let full = text;
      const next = lines[i + 1];
      if (next && !/Valuation|Market\s+Value/i.test(full) && /NAV\s+on|Valuation|Market\s+Value/i.test(next.text)) {
        full = `${full} ${next.text}`;
        i++;
      }
      const closing = parseAmount(full.match(/Closing\s+Unit\s+Balance\s*:?\s*([\d,().-]+)/i)?.[1] ?? "");
      const navM = full.match(/NAV\s+on\s+(\d{2}-[A-Za-z]{3}-\d{4})\s*:?\s*(?:INR|Rs\.?)?\s*([\d,.]+)/i);
      const valM = full.match(/(?:Valuation|Market\s+Value)(?:\s+on\s+(\d{2}-[A-Za-z]{3}-\d{4}))?\s*:?\s*(?:INR|Rs\.?)?\s*([\d,.]+)/i);
      const date = (valM?.[1] && parseDate(valM[1], "DD-MMM-YYYY")) || (navM?.[1] && parseDate(navM[1], "DD-MMM-YYYY")) || periodEnd;
      if (scheme && date) {
        const cp: (typeof result.checkpoints)[number] = { date, kind: "holding", instrumentRef: { isin: scheme.isin, name: scheme.name }, currency };
        if (closing !== null) cp.quantity = closing;
        const value = valM ? parseAmount(valM[2] ?? "") : null;
        if (value !== null) cp.value = value;
        result.checkpoints.push(cp);
        if (closing !== null && closing.minus(running).abs().gt("0.0015")) {
          result.warnings.push(`${schemeLabel()}: closing units ${closing.toFixed()} ≠ opening + transactions ${running.toFixed()}; some lines may be missing or misread`);
        }
      } else {
        result.warnings.push(`Closing balance line without a scheme context: "${text}"`);
      }
      lastRow = undefined;
      continue;
    }

    const txn = parseTxnLine(text);
    if (txn) {
      if (txn.nums.length === 0) continue; // dated info lines (nominee/address updates)
      if (!scheme || !folio) {
        result.warnings.push(`Transaction before any folio/scheme header, skipped: "${text}"`);
        continue;
      }
      const [amount, units, price] = [txn.nums[0]!, txn.nums[1] ?? null, txn.nums[2] ?? null];
      const keyword = classify(txn.description, units);
      const kind = legForSign(keyword, units);
      if (kind !== keyword) {
        result.warnings.push(`${schemeLabel()}: "${txn.description}" on ${txn.date} carries ${units!.toFixed()} units; booked as ${kind} (a reversal), not ${keyword}`);
      }
      const base = {
        tradeDate: txn.date,
        fees: ZERO,
        taxes: ZERO,
        currency,
        instrumentRef: { isin: scheme.isin, name: scheme.name },
        rowIndex,
      };
      const raw = (extra: Record<string, string> = {}): Record<string, string> => {
        const r: Record<string, string> = { folio: folio!, isin: scheme!.isin, scheme: scheme!.name, description: txn.description, line: text, page: String(line.page), ...extra };
        if (scheme!.amfi) r.amfi = scheme!.amfi;
        if (scheme!.registrar) r.registrar = scheme!.registrar;
        return r;
      };
      // Folio + ISIN in the narration keep dedupe hashes unique: a stamp-duty line is otherwise
      // identical across schemes bought on the same day, and a longer CAS may add schemes in between.
      const narration = `${txn.description} (folio ${folio}, ${scheme.isin})`;
      const push = (row: CanonicalRow) => {
        result.rows.push(row);
        lastRow = row;
      };
      const unitRow = (type: "BUY" | "SELL", groupId?: string): CanonicalRow => {
        const row: CanonicalRow = { ...base, type, amount: amount.abs(), fees: ZERO, taxes: ZERO, narration, raw: raw(groupId ? { groupId } : {}) };
        if (units !== null) row.quantity = units.abs();
        if (price !== null) row.price = price;
        return row;
      };

      switch (kind) {
        case "TAX":
          // A reversed stamp duty is printed negative; TAX keeps the sign (a refund, the sanctioned exception in enums.ts).
          push({ ...base, type: "TAX", amount, narration, raw: raw() });
          break;
        case "FEE":
          push({ ...base, type: "FEE", amount: amount.abs(), narration, raw: raw() });
          break;
        case "BUY":
          push(unitRow("BUY"));
          break;
        case "SELL":
          push(unitRow("SELL"));
          break;
        case "SWITCH_OUT":
          push(unitRow("SELL", "switch-out"));
          break;
        case "SWITCH_IN":
          push(unitRow("BUY", "switch-in"));
          break;
        case "DIVIDEND":
          push({ ...base, type: "DIVIDEND", amount: amount.abs(), narration, raw: raw() });
          break;
        case "DIVIDEND_REINVEST": {
          // Income received and immediately reinvested: cash +amount then −amount, position +units.
          const groupId = `idcw:${folio}:${scheme.isin}:${txn.date}:${amount.abs().toFixed(2)}`;
          push({ ...base, type: "DIVIDEND", amount: amount.abs(), narration, raw: raw({ groupId }) });
          push(unitRow("BUY", groupId));
          break;
        }
        case "UNKNOWN":
          result.warnings.push(`${schemeLabel()}: unrecognised line skipped: "${text}"`);
          continue;
      }
      if (units !== null) running = running.plus(units);
      rowIndex++;
      continue;
    }

    // A line with no date, no numbers and no keywords right after a transaction, on the same
    // page, is a wrapped description ("Switch Out - To Some Very Long Fund Name - Direct Plan").
    // Page furniture is excluded, or a transaction that ends a page would absorb the next
    // page's title and its hash would depend on pagination.
    if (lastRow && scheme && lastRow.raw.page === String(line.page) && !NOT_WRAP_RE.test(text) && !furniture.has(key(text)) && !/\d\.\d/.test(text) && text.length < 80) {
      lastRow.narration = `${lastRow.raw.description} ${text} (folio ${folio}, ${scheme.isin})`;
      lastRow.raw.description = `${lastRow.raw.description} ${text}`;
      continue;
    }
    lastRow = undefined;

    const sch = parseSchemeLine(text);
    if (sch) {
      scheme = sch;
      openingUnits = null;
      running = ZERO;
      continue;
    }
  }
  pairSwitches(result.rows);
  settledOutside(result, currency);
  // one scheme in two folios is one holding of the account: its closing balances add up
  const merged: ParseResult["checkpoints"] = [];
  for (const cp of result.checkpoints) {
    const same = merged.find((m) => m.kind === "holding" && cp.kind === "holding" && m.date === cp.date && m.instrumentRef?.isin !== undefined && m.instrumentRef.isin === cp.instrumentRef?.isin);
    if (!same) {
      merged.push(cp);
      continue;
    }
    if (cp.quantity !== undefined) same.quantity = (same.quantity ?? ZERO).plus(cp.quantity);
    if (cp.value !== undefined) same.value = (same.value ?? ZERO).plus(cp.value);
  }
  result.checkpoints = merged;
  if (inDemat.length > 0) {
    const shown = inDemat.slice(0, 5).join("; ");
    result.warnings.push(`${inDemat.length} scheme${inDemat.length === 1 ? "" : "s"} held in demat form left out: their units and trades are the demat account's (its broker's tradebook and the depository's statement). ${shown}${inDemat.length > 5 ? `; and ${inDemat.length - 5} more` : ""}`);
  }
}

const sameHolding = (a: CanonicalRow, b: CanonicalRow) => a.raw.folio === b.raw.folio && a.raw.isin === b.raw.isin && a.tradeDate === b.tradeDate;

/**
 * A folio holds no money: what a purchase cost is what the bank paid, and what a redemption or a payout brought is what
 * the bank received. So the lines the statement prints under a trade become part of it, and a payout is the bank's to show:
 *   - "*** Stamp Duty ***" and "*** Transaction charges ***" under a purchase are its taxes and fees (the bank paid the
 *     purchase's amount and these on top);
 *   - "*** STT Paid ***" under a redemption is its tax: the amount printed is already net of it, so the sale is booked at the
 *     gross with the tax, and what it brings is the amount printed;
 *   - an IDCW paid out is income the fund reports and the bank receives: reported, to be matched to the bank's credit,
 *     never money in this account. A reinvested one stays here, with the units it bought.
 * A charge with no trade above it (a reversal on its own) stays the row it was.
 */
function settledOutside(result: ParseResult, currency: string): void {
  const rows = result.rows;
  const kept: CanonicalRow[] = [];
  const reported: NonNullable<ParseResult["reportedIncome"]> = [];
  for (const row of rows) {
    const prev = kept[kept.length - 1];
    const description = String(row.raw.description ?? "");
    const loose = (row.type === "TAX" || row.type === "FEE") && row.quantity === undefined && row.amount.gt(0);
    if (loose && prev && sameHolding(prev, row)) {
      if (prev.type === "BUY" && /stamp\s*duty/i.test(description)) {
        prev.taxes = prev.taxes.plus(row.amount);
        prev.raw.stampDuty = row.amount.toFixed();
        continue;
      }
      if (prev.type === "BUY" && /transaction charges?/i.test(description)) {
        prev.fees = prev.fees.plus(row.amount);
        prev.raw.charges = row.amount.toFixed();
        continue;
      }
      if (prev.type === "SELL" && /\bstt\b/i.test(description)) {
        prev.amount = prev.amount.plus(row.amount);
        prev.taxes = prev.taxes.plus(row.amount);
        prev.raw.stt = row.amount.toFixed();
        continue;
      }
    }
    if (row.type === "DIVIDEND" && !row.raw.groupId && row.instrumentRef) {
      reported.push({ kind: "DIVIDEND", date: row.tradeDate, instrumentRef: row.instrumentRef, amount: row.amount, currency });
      continue;
    }
    kept.push(row);
  }
  kept.forEach((r, i) => (r.rowIndex = i));
  result.rows = kept;
  if (reported.length > 0) result.reportedIncome = [...(result.reportedIncome ?? []), ...reported];
}

/** Give each switch-out the groupId of its switch-in (same day, amount within 0.1%, closest first); unpaired legs keep a solitary id. */
function pairSwitches(rows: CanonicalRow[]): void {
  const outs = rows.filter((r) => r.raw.groupId === "switch-out");
  const ins = rows.filter((r) => r.raw.groupId === "switch-in");
  let n = 0;
  for (const out of outs) {
    let best: CanonicalRow | undefined;
    let bestDiff: Dec | undefined;
    for (const inn of ins) {
      if (inn.tradeDate !== out.tradeDate || inn.raw.groupId !== "switch-in") continue;
      const diff = inn.amount.minus(out.amount).abs();
      if (diff.gt(out.amount.times("0.001"))) continue;
      if (!bestDiff || diff.lt(bestDiff)) {
        best = inn;
        bestDiff = diff;
      }
    }
    const id = `switch:${out.tradeDate}:${++n}`;
    out.raw.groupId = id;
    if (best) best.raw.groupId = id;
  }
  for (const inn of ins) if (inn.raw.groupId === "switch-in") inn.raw.groupId = `switch:${inn.tradeDate}:${++n}`;
}
