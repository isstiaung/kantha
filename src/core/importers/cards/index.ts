import type { BespokeParser } from "../bespoke/types";
import { amexCardStatement } from "./amex";

export { amexCardStatement, amexRowDate, isAmexStatementText, AMEX_INSTITUTION } from "./amex";
export { cardRows, cardLineType, type CardLine, type CardSummary } from "./statement";
export const CARD_PARSERS: readonly BespokeParser[] = [amexCardStatement];
