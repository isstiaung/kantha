import type { BespokeParser } from "../bespoke/types";
import { amexCardStatement } from "./amex";
import { axisCardStatement } from "./axis";
import { hdfcCardStatement } from "./hdfc";
import { iciciCardStatement } from "./icici";
import { sbiCardStatement } from "./sbi";

export { amexCardStatement, amexRowDate, isAmexStatementText, AMEX_INSTITUTION } from "./amex";
export { cardRows, cardLineType, type CardLine, type CardSummary } from "./statement";
export const CARD_PARSERS: readonly BespokeParser[] = [amexCardStatement, hdfcCardStatement, axisCardStatement, sbiCardStatement, iciciCardStatement];
