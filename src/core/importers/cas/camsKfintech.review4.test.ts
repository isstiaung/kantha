// Review 4: the registrar's reader says what an earlier version of it made of a line (`earlierReading`) for a
// redemption less STT only. A reinvested payout changed too: it was a DIVIDEND at the amount printed, and is now one at
// that amount plus the stamp duty (and the TDS) printed under it. Synthetic lines only.
import { describe, expect, it } from "vitest";
import { D } from "@/core/model/decimal";
import type { CanonicalRow } from "../types";
import type { ParseResult } from "../bespoke/types";
import { hashRows } from "../hash";
import { rowHashes, type Reader } from "../statementImport";
import { camsKfintechCas, parseLines } from "./camsKfintech";

const mk = (text: string, i: number) => ({ page: 1, y: i * 10, text, items: [] });
function read(body: string[]): ParseResult {
  const lines = ["Consolidated Account Statement", "01-Apr-2008 To 31-Dec-2023", ...body].map(mk);
  const result = { rows: [] as CanonicalRow[], warnings: [] as string[], checkpoints: [], instrumentsSeen: [] } as unknown as ParseResult;
  parseLines(lines, "INR", result);
  return result;
}
const CLOSE = (units: string) => `Closing Unit Balance: ${units} NAV on 29-Dec-2023: INR 100.0000 Total Cost Value: 0.00 Market Value on 29-Dec-2023: INR 0.00`;

describe("review 4: a reinvested payout imported at the amount printed, printed again by a later statement", () => {
  it("is known by the hash of its earlier reading (the amount printed), so the later statement does not book the payout a second time", async () => {
    const r = read([
      "Folio No: 333 / 0 PAN: XXXXX0000X KYC: OK",
      "DMFTSADD-DEMO INDIA EQUITY FUND - IDCW PLAN (Non Demat) - ISIN: INF789C01D40 - Reinvest(Advisor: ARN-0005) Registrar : CAMS",
      "Opening Unit Balance: 0.000",
      "02-Dec-2010 Purchase 60,000.00 4,800.000 12.5000 4,800.000",
      "23-Aug-2022 IDCW Reinvestment @ Rs.1.50000000 per unit 7,199.64 199.990 36.0000 4,999.990",
      "23-Aug-2022 *** Stamp Duty *** 0.36",
      CLOSE("4,999.990"),
    ]);
    const i = r.rows.findIndex((x) => x.type === "DIVIDEND");
    // today: the payout pays for the purchase and its duty, 7,199.64 + 0.36
    expect(r.rows[i]!.amount.toFixed(2)).toBe("7200.00");
    // as an earlier version imported it: the amount printed
    const before = r.rows.map((x, k) => (k === i ? { ...x, amount: D("7199.64") } : x));
    const stored = (await hashRows(camsKfintechCas.id, "acct", before))[i]!;
    const reader: Reader = { kind: "parser", id: camsKfintechCas.id, label: camsKfintechCas.label, parser: camsKfintechCas };
    const known = await rowHashes({ source: camsKfintechCas.id, rows: r.rows, reader }, "acct");
    expect([known.hashes[i], ...known.legacy[i]!]).toContain(stored);
  });
});
