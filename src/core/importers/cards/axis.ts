// Axis Bank credit card statement (PDF). Not written yet: recognises nothing.
import type { BespokeParser, ParseInput, ParseOptions, ParseResult } from "../bespoke/types";

export const axisCardStatement: BespokeParser = {
  id: "axis_card_pdf",
  label: "Axis Bank card statement (PDF)",
  accountTypes: ["credit_card"],
  async detect(_input: ParseInput): Promise<number> {
    return 0;
  },
  async parse(_input: ParseInput, _ctx: ParseOptions): Promise<ParseResult> {
    throw new Error("not written yet");
  },
};
