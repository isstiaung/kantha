// NPS transaction statement as Protean CRA's site downloads it (CSV, one financial year a file; fitted 2026-12).
//
// The file is a report, not a table: the subscriber, an investment summary, a "Scheme Wise Summary" (value, units and NAV of
// each scheme at the period's end), the money paid in ("Contribution/Redemption Details": date, who uploaded it, employee and
// employer shares, total), then one section per scheme under its name, each "Date, Description, Amount (in Rs), NAV, Units"
// from an "Opening balance" line to a "Closing Balance" line. Amounts and units leaving are in brackets.
//
// How it is booked, so the account's own cash stays at zero:
//   - money paid in is a DEPOSIT of the contribution's total on its date (it pairs with the bank's debit as a transfer);
//   - each scheme's share of it is a BUY of the units at the NAV printed;
//   - a charge taken by redeeming units ("Billing for Q4 2020-2021", "To unit redemption - on account of payment of annual
//     persistency charges to POP") is a SELL of those units and a FEE of the same money, grouped;
//   - a rebalancing between schemes is a SELL in the scheme it leaves ("To Switch out to …") and a BUY in the one it enters
//     ("By Switch In From …"), which the CRA dates a few days apart;
//   - a holding moved to the scheme's direct variant ("… TIER II DIRECT", its own scheme with its own NAV) is the same: a SELL
//     of all the units ("Scheme change …") and a BUY ("Credit of units in Direct scheme");
//   - any other line that takes units out is a SELL, and the reader says it has not met it: its money stays in the account
//     for the user to see.
// Each scheme's closing balance is a holding checkpoint, valued as the summary values it; the lines read are checked against
// the opening and closing balances, and each contribution's total against the schemes' shares of it.

import * as Papa from "papaparse";
import { D, ZERO, type Dec } from "@/core/model/decimal";
import type { IsoDate } from "@/core/model/dates";
import type { CanonicalRow } from "@/core/importers/types";
import type { BespokeParser, InstrumentSeen, ParseInput, ParseOptions, ParseResult, ParsedCheckpoint } from "@/core/importers/bespoke/types";
import { groupIdFor } from "@/core/importers/readerKit";
import { npsSchemeSymbol } from "./nps";
import { money as showMoney, quantity as showUnits } from "@/strings/format";

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const DATE_RE = /^(\d{1,2})-([A-Za-z]{3})-(\d{4})$/;
const SCHEME_RE = /\bSCHEME\s+(?:[ECGA]|TAX\s*SAVER)\b.*\bTIER\b/i;
const CHARGE_RE = /\bbilling\b|\bcharges?\b/i;
// units moving between the subscriber's own schemes: a rebalancing, or a holding moved to the scheme's direct variant
// ("Scheme change …" out, "Credit of units in Direct scheme …" in)
const SWITCH_RE = /\bswitch\b|\bscheme change\b|\bcredit of units\b/i;
const CONTRIBUTION_RE = /\bcontributions?\b/i;

/** "13-Dec-2021" → "2021-12-13". */
function craDate(s: string): IsoDate | null {
  const m = s.trim().match(DATE_RE);
  if (!m) return null;
  const month = MONTHS.indexOf(m[2]!.toLowerCase());
  return month < 0 ? null : `${m[3]}-${String(month + 1).padStart(2, "0")}-${m[1]!.padStart(2, "0")}`;
}

/** "5000.00", "Rs 13000.00", "(10.00)" (leaving: negative), "" → null. */
function craNumber(s: string | undefined): Dec | null {
  const t = (s ?? "").replace(/rs\.?/i, "").replace(/[,\s]/g, "");
  if (t === "") return null;
  const m = t.match(/^(\()?(-?\d+(?:\.\d+)?)\)?$/);
  if (!m) return null;
  const v = D(m[2]!);
  return m[1] ? v.neg() : v;
}

function cellsOf(input: ParseInput): string[][] {
  const text = new TextDecoder("utf-8").decode(input.bytes).replace(/^\uFEFF/, "");
  const parsed = Papa.parse<string[]>(text, { skipEmptyLines: false });
  return parsed.data.map((r) => r.map((c) => (c ?? "").replace(/\s+/g, " ").trim()));
}

const isCsv = (input: ParseInput) => /\.(csv|txt)$/i.test(input.filename);
const titleOf = (cells: readonly string[][]) => cells.find((r) => r.some((c) => c !== ""))?.[0] ?? "";

interface SchemeSummary {
  value: Dec;
  units: Dec;
}

export const npsCraStatement: BespokeParser = {
  id: "nps_cra_statement",
  label: "NPS transaction statement, Protean CRA download (CSV)",
  accountTypes: ["nps"],

  async detect(input: ParseInput): Promise<number> {
    if (!isCsv(input)) return 0;
    try {
      const cells = cellsOf(input);
      return /^NPS Transaction Statement\b/i.test(titleOf(cells)) && cells.some((r) => r[0] === "Date" && r[1] === "Description" && /^units$/i.test(r[4] ?? "")) ? 0.97 : 0;
    } catch {
      return 0;
    }
  },

  async parse(input: ParseInput, opts: ParseOptions): Promise<ParseResult> {
    const cells = cellsOf(input);
    const warnings: string[] = [];
    const rows: CanonicalRow[] = [];
    const checkpoints: ParsedCheckpoint[] = [];
    const seen = new Map<string, InstrumentSeen>();
    const currency = opts.accountCurrency || "INR";
    if (!/^NPS Transaction Statement\b/i.test(titleOf(cells))) return { rows, warnings: ["Not an NPS transaction statement"], checkpoints, instrumentsSeen: [] };

    const refOf = (name: string) => {
      const symbol = npsSchemeSymbol(name);
      if (!seen.has(symbol)) seen.set(symbol, { symbol, name, kind: "nps_scheme", currency });
      return { symbol, name };
    };

    const summary = new Map<string, SchemeSummary>();
    /** The days the file accounts for: its schemes' opening balances to their closing ones. */
    const covers: { from?: IsoDate; to?: IsoDate } = {};
    /** Money paid in, by date: what the contributions table says, and what the schemes' lines add up to. */
    const paidIn = new Map<IsoDate, Dec>();
    const bought = new Map<IsoDate, Dec>();
    const opening = new Map<string, Dec>();
    const running = new Map<string, Dec>();
    const add = <K>(m: Map<K, Dec>, k: K, d: Dec) => m.set(k, (m.get(k) ?? ZERO).plus(d));

    type Mode = "none" | "summary" | "paidIn" | "scheme";
    let mode: Mode = "none";
    let scheme: { symbol: string; name: string } | null = null;

    cells.forEach((r, i) => {
      const first = r[0] ?? "";
      const filled = r.filter((c) => c !== "").length;
      if (filled === 0) return;
      if (first === "Particulars" && /scheme wise value/i.test(r[1] ?? "")) return void (mode = "summary");
      if (first === "Date" && r[1] === "Particulars") return void (mode = "paidIn");
      if (first === "Date" && r[1] === "Description") return void (mode = scheme ? "scheme" : "none");
      // a scheme's name alone on its line opens its section
      if (filled === 1 && SCHEME_RE.test(first)) {
        scheme = refOf(first);
        mode = "none";
        return;
      }
      if (mode === "summary") {
        if (!SCHEME_RE.test(first)) return void (mode = "none");
        const [value, units] = [craNumber(r[1]), craNumber(r[2])];
        if (value && units) summary.set(refOf(first).symbol, { value, units });
        return;
      }
      const date = craDate(first);
      if (!date) return;
      const base = { tradeDate: date, fees: ZERO, taxes: ZERO, currency, rowIndex: i } as const;

      if (mode === "paidIn") {
        const particulars = r[1] ?? "";
        const by = (r[2] ?? "").replace(/\s*\(\d+\)\s*$/, "");
        const total = craNumber(r[5]) ?? craNumber(r[3])?.plus(craNumber(r[4]) ?? ZERO) ?? null;
        if (!total || total.isZero()) return void warnings.push(`Line ${i + 1}: "${particulars}" on ${date} has no amount; skipped`);
        const leaving = total.lt(0) || /withdraw|redemption/i.test(particulars);
        if (!leaving) add(paidIn, date, total);
        rows.push({
          ...base,
          type: leaving ? "WITHDRAWAL" : "DEPOSIT",
          amount: total.abs(),
          narration: `${particulars}${by ? ` · ${by}` : ""}`,
          raw: { source: "nps_cra", particulars, uploadedBy: by, employee: craNumber(r[3])?.toFixed() ?? "", employer: craNumber(r[4])?.toFixed() ?? "" },
        });
        return;
      }
      if (mode !== "scheme" || !scheme) return;
      const description = r[1] ?? "";
      const [amount, nav, units] = [craNumber(r[2]), craNumber(r[3]), craNumber(r[4])];
      const symbol = scheme.symbol;
      if (/^opening balance$/i.test(description)) {
        if (units) opening.set(symbol, units);
        if (!covers.from || date < covers.from) covers.from = date;
        return;
      }
      if (/^closing balance$/i.test(description)) {
        if (!units) return void warnings.push(`Line ${i + 1}: ${symbol}'s closing balance has no units; skipped`);
        const read = (opening.get(symbol) ?? ZERO).plus(running.get(symbol) ?? ZERO);
        if (!read.eq(units)) warnings.push(`${symbol}: the lines read give ${showUnits(read, 4)} units and the statement closes at ${showUnits(units, 4)}: a line was not read`);
        const s = summary.get(symbol);
        checkpoints.push({ date, kind: "holding", instrumentRef: scheme, quantity: units, ...(s && s.units.eq(units) ? { value: s.value } : {}), currency });
        if (!covers.to || date > covers.to) covers.to = date;
        return;
      }
      if (!units || units.isZero() || !amount) return void warnings.push(`Line ${i + 1}: "${description}" on ${date} has no units or no amount; skipped`);
      add(running, symbol, units);
      const quantity = units.abs();
      const money = amount.abs();
      const trade = { ...base, quantity, ...(nav && !nav.isZero() ? { price: nav } : {}), amount: money, instrumentRef: scheme, narration: `${description} · ${scheme.name}` };
      const raw = { source: "nps_cra", description, scheme: scheme.name };
      if (units.gt(0)) {
        if (CONTRIBUTION_RE.test(description) && !SWITCH_RE.test(description)) add(bought, date, money);
        rows.push({ ...trade, type: "BUY", raw });
        return;
      }
      if (CHARGE_RE.test(description) && !SWITCH_RE.test(description)) {
        const groupId = groupIdFor("nps", date, symbol, String(i));
        rows.push({ ...trade, type: "SELL", groupId, raw });
        rows.push({ ...base, type: "FEE", amount: money, groupId, narration: `${description} · ${scheme.name} (charge)`, raw });
        return;
      }
      if (!SWITCH_RE.test(description)) warnings.push(`Line ${i + 1}: "${description}" takes ${showUnits(quantity, 4)} units out of ${symbol} for a reason this reader has not met: booked as a sale, its ${showMoney(money, currency)} left in the account`);
      rows.push({ ...trade, type: "SELL", raw });
    });

    // every rupee the schemes took in on a day is a rupee the contributions table says arrived that day
    for (const [date, total] of bought) {
      const said = paidIn.get(date);
      if (said === undefined) {
        rows.push({ tradeDate: date, type: "DEPOSIT", amount: total, fees: ZERO, taxes: ZERO, currency, narration: "By Contribution", rowIndex: cells.length, raw: { source: "nps_cra", from: "scheme lines" } });
        warnings.push(`${date}: the schemes took in ${showMoney(total, currency)} that the contributions table does not list: booked as money paid in`);
      } else if (!said.eq(total)) warnings.push(`${date}: the contributions table says ${showMoney(said, currency)} was paid in and the schemes took in ${showMoney(total, currency)}`);
    }
    for (const [date, said] of paidIn) if (!bought.has(date)) warnings.push(`${date}: ${showMoney(said, currency)} was paid in and no scheme shows units bought with it`);
    if (seen.size === 0) warnings.push("No scheme sections found");

    rows.sort((a, b) => (a.tradeDate < b.tradeDate ? -1 : a.tradeDate > b.tradeDate ? 1 : (a.rowIndex ?? 0) - (b.rowIndex ?? 0)));
    // no `period`: a year's file is a list of dated lines like a bank statement's, so a file downloaded again (the current year,
    // later) adds only its new lines; it does not replace the earlier import as a summary report would
    // what it covers is printed all the same: from its schemes' opening balances to their closing ones
    const span = covers.from && covers.to && covers.from <= covers.to ? { covers: { from: covers.from, to: covers.to } } : {};
    return { rows, warnings, checkpoints, instrumentsSeen: [...seen.values()], accountHints: [{ institution: "Protean CRA (NPS)", accountType: "nps" }], ...span };
  },
};
