// NSDL / CDSL consolidated account statement (monthly PDF): a holdings snapshot
// across demat accounts (and MF folios), not a transaction list. By its layout
// it only produces holding checkpoints the reconciliation view compares against.
//
// Best-effort and text-based: every line carrying an ISIN is a holding; the first
// decimal number after the security name is the quantity (Current Balance for
// demat, Units for MF folios), the last is the value. Statement date comes from
// "as on dd-MMM-yyyy" or the period's end date.

import type { Dec } from "@/core/model/decimal";
import type { IsoDate } from "@/core/model/dates";
import { parseAmount, parseDate } from "../generic/parse";
import { allLines, emptyResult, finishResult, isPdfInput, pagesText, pdfPagesFor } from "../bespoke/helpers";
import type { BespokeParser, ParsedCheckpoint } from "../bespoke/types";

const ISIN_RE = /\b(IN[A-Z0-9]{10})\b/;
const NUM_TOKEN = /^\(?-?[\d,]*\.\d+\)?$/;
const AS_ON_RE = /as\s+on\s+(\d{1,2}-[A-Za-z]{3}-\d{4})/i;
const PERIOD_RE = /(\d{1,2}-[A-Za-z]{3}-\d{4})\s+to\s+(\d{1,2}-[A-Za-z]{3}-\d{4})/i;
const DP_RE = /DP\s*ID\s*:?\s*([A-Z0-9]+).*?Client\s*ID\s*:?\s*([A-Z0-9]+)/i;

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

export const nsdlCdslCas: BespokeParser = {
  id: "nsdl_cdsl_cas",
  cashMovements: false,
  label: "NSDL / CDSL consolidated holdings statement (PDF)",
  accountTypes: ["broker"],

  async detect(input) {
    if (!isPdfInput(input)) return 0;
    const pages = await pdfPagesFor(input);
    return detectScore(pagesText(pages, 2));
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

    let date: IsoDate | undefined;
    let account: string | undefined;
    const folioIsins = new Set<string>();
    for (const line of lines) {
      const text = line.text;
      if (!date) {
        const asOn = text.match(AS_ON_RE);
        const period = text.match(PERIOD_RE);
        const d = asOn?.[1] ?? period?.[2];
        if (d) date = parseDate(d, "DD-MMM-YYYY") ?? undefined;
      }
      const dp = text.match(DP_RE);
      if (dp) {
        account = `${dp[1]}/${dp[2]}`;
        continue;
      }
      if (/mutual\s+fund\s+folios/i.test(text)) {
        account = undefined; // MF section: holdings are per folio, not per demat account
        continue;
      }
      const im = text.match(ISIN_RE);
      if (!im || im.index === undefined) continue;
      const isin = im[1]!;
      const before = text.slice(0, im.index).trim();
      const folio = /^[\d][\d\/\s-]*$/.test(before) ? before.replace(/\s+/g, "") : undefined;
      const after = text.slice(im.index + isin.length).trim().split(/\s+/).filter(Boolean);
      const firstNum = after.findIndex((t) => NUM_TOKEN.test(t));
      if (firstNum < 0) continue; // ISIN mentioned in prose or a header
      const name = after.slice(0, firstNum).join(" ").replace(/[-:]+$/, "").trim();
      const nums = after.slice(firstNum).map((t) => parseAmount(t)).filter((v): v is Dec => v !== null);
      if (nums.length === 0) continue;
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
    if (result.checkpoints.length === 0) result.warnings.push("No ISIN holdings lines recognised in this statement");
    const out = finishResult(result);
    // Folio holdings are fund units, not demat ETFs: say so, or an INF ISIN resolves as "etf".
    for (const seen of out.instrumentsSeen) if (seen.isin && folioIsins.has(seen.isin)) seen.kind = "mf";
    return out;
  },
};
