// PPF (Canara Bank) statements are ordinary bank-style tables: they go
// through the generic column mapper with a saved preset, not a bespoke parser. This
// module supplies the preset's type rules so interest credits become INTEREST
// instead of DEPOSIT, and a helper that builds the whole suggested mapping. Canara's PDF statement has its own reader
// (canaraPpf.ts), which hashes its lines as this preset's do, so the PDF and the CSV of one statement add each line once.

import type { Grid } from "@/core/importers/types";
import { suggestMapping, type ColumnMapping, type TypeRule } from "@/core/importers/generic/mapping";

/** Narration rules for a PPF preset; first match wins. Everything else defaults to DEPOSIT/WITHDRAWAL by direction. */
export const PPF_TYPE_RULES: readonly TypeRule[] = [
  { pattern: "\\bint\\b|interest", type: "INTEREST" },
  { pattern: "opening\\s+balance|\\bob\\b|balance\\s+b/?f", type: "OPENING_BALANCE" },
];

/** suggestMapping for a PPF statement grid with the PPF type rules attached. */
export function ppfMapping(grid: Grid, currency = "INR"): ColumnMapping {
  return { ...suggestMapping(grid, { accountType: "ppf", currency }), typeRules: [...PPF_TYPE_RULES] };
}
