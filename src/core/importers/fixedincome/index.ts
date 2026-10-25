import type { BespokeParser } from "@/core/importers/bespoke/types";
import { fixedIncomeHoldings } from "./holdings";

export { fixedIncomeHoldings } from "./holdings";
export const FIXED_INCOME_PARSERS: readonly BespokeParser[] = [fixedIncomeHoldings];
