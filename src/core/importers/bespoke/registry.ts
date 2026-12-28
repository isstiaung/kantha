// Registry of bespoke parsers + detection.
//
// Import UI flow:
//   const input = { filename, bytes, grid?, password? };
//   const hit = await detectParser(input);          // PdfPasswordError → prompt, retry with password
//   const result = await hit.parser.parse(input, { accountCurrency: account.currency });
//   … hashRows(hit.parser.id, accountId, result.rows) → partitionByHash → commitImport
//   result.checkpoints → repo.addCheckpoint per entry (resolve instrumentRef first)
//   result.instrumentsSeen → resolveInstruments (importers/resolve.ts) for the mapping step

import type { BespokeParser, ParseInput } from "./types";
import { zerodhaTradebook } from "../zerodha/tradebook";
import { zerodhaLedger } from "../zerodha/ledger";
import { zerodhaCoin } from "../zerodha/coin";
import { zerodhaTaxPnl } from "../zerodha/taxpnl";
import { camsKfintechCas } from "../cas/camsKfintech";
import { nsdlCdslCas } from "../cas/nsdlCdsl";
import { indmoneyUsStocks } from "../indmoney/usStocks";
import { indmoneyUsTrades } from "../indmoney/usTrades";
import { equitylistGrants } from "../equitylist/grants";
import { axisRelationship } from "../axis/relationship";
import { hdfcFdSummary } from "../hdfc/fdSummary";
import { dbsConsolidated } from "../dbs/consolidated";
import { FIXED_INCOME_PARSERS } from "../fixedincome";
import { RETIREMENT_PARSERS } from "../retirement";
import { CARD_PARSERS } from "../cards";
import { manualTemplate } from "../template/template";
import { ghostfolioActivities } from "../interop/ghostfolio";

export type { BespokeParser, ParseInput, ParseOptions, ParseResult, ParsedCheckpoint } from "./types";

/** In the order they are tried. An add-on's readers are put into this list when it is installed. */
export const PARSERS: readonly BespokeParser[] = [
  zerodhaTradebook,
  zerodhaLedger,
  zerodhaCoin,
  zerodhaTaxPnl,
  camsKfintechCas,
  nsdlCdslCas,
  indmoneyUsStocks,
  indmoneyUsTrades,
  equitylistGrants,
  axisRelationship,
  hdfcFdSummary,
  dbsConsolidated,
  ...FIXED_INCOME_PARSERS,
  ...RETIREMENT_PARSERS,
  ...CARD_PARSERS,
  manualTemplate,
  ghostfolioActivities,
];

export function parserById(id: string): BespokeParser | undefined {
  return PARSERS.find((p) => p.id === id);
}

/** Whether rows and balances from this import source show the account's own cash movements; the generic column mapper always does. */
export function sourceListsCashMovements(source: string): boolean {
  if (source === "holdings_reconstruction") return false; // rows the app itself derived, not a statement
  return parserById(source)?.cashMovements ?? true;
}

export interface Detection {
  parser: BespokeParser;
  confidence: number;
}

/**
 * Every parser's opinion, best first, zeros dropped — for a "detected as X, change?"
 * control in the UI. Runs sequentially: PDF parsers share one cached text extraction
 * and an encrypted PDF throws `PdfPasswordError` on the first of them.
 */
export async function detectAll(input: ParseInput): Promise<Detection[]> {
  const out: Detection[] = [];
  for (const parser of PARSERS) {
    const confidence = await parser.detect(input);
    if (confidence > 0) out.push({ parser, confidence });
  }
  return out.sort((a, b) => b.confidence - a.confidence);
}

/** The most confident parser, or null when nothing recognises the file (→ generic mapper). */
export async function detectParser(input: ParseInput): Promise<Detection | null> {
  const all = await detectAll(input);
  return all[0] ?? null;
}
