import type { BespokeParser } from "@/core/importers/bespoke/types";
import { fixedIncomeHoldings } from "./holdings";
import { stableBondsReport } from "./stableBonds";

export { fixedIncomeHoldings } from "./holdings";
export { stableBondsReport } from "./stableBonds";
export const FIXED_INCOME_PARSERS: readonly BespokeParser[] = [stableBondsReport, fixedIncomeHoldings];
