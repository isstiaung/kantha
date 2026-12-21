import type { BespokeParser } from "@/core/importers/bespoke/types";
import { epfoPassbook } from "./epfo";
import { npsStatement } from "./nps";
import { npsCraStatement } from "./npsCra";
import { canaraPpfStatement } from "./canaraPpf";

export { epfoPassbook } from "./epfo";
export { npsStatement, npsSchemeSymbol } from "./nps";
export { npsCraStatement } from "./npsCra";
export { PPF_TYPE_RULES, ppfMapping } from "./ppf";
export { canaraPpfStatement, ppfLineType, isCanaraPpfText } from "./canaraPpf";
export const RETIREMENT_PARSERS: readonly BespokeParser[] = [epfoPassbook, npsCraStatement, npsStatement, canaraPpfStatement];
