import type { BespokeParser } from "@/core/importers/bespoke/types";
import { epfoPassbook } from "./epfo";
import { npsStatement } from "./nps";

export { epfoPassbook } from "./epfo";
export { npsStatement, npsSchemeSymbol } from "./nps";
export { PPF_TYPE_RULES, ppfMapping } from "./ppf";
export const RETIREMENT_PARSERS: readonly BespokeParser[] = [epfoPassbook, npsStatement];
