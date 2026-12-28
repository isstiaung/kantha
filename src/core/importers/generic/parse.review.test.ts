// Review: cell formats and mapping rules a real statement would trip.
// Synthetic data only.
import { describe, expect, it } from "vitest";
import { parseFile } from "./parseFile";
import { applyMapping, suggestMapping, type ColumnMapping } from "./mapping";
import { parseAmount, parseDate } from "./parse";
import { BUILTIN_PRESETS, toColumnMapping } from "../presets/builtin";

const grid = (csv: string, name = "s.csv") => parseFile(new TextEncoder().encode(csv), name);

describe("dates the auto parser still cannot read", () => {
  it.each([
    ["14 May 25", "2025-05-14"],
    ["14-May 2025", "2025-05-14"],
    ["14May2025", "2025-05-14"],
    ["Wed, 14 May 2025", "2025-05-14"],
    ["14/May/2025", "2025-05-14"],
    ["14.May.2025", "2025-05-14"],
  ])("%s", (s, iso) => {
    expect(parseDate(s, "auto")).toBe(iso);
  });

  it("a statement dated 'd MMM yy' gets a date column at all", () => {
    const g = grid("Date,Narration,Withdrawal,Deposit,Balance\n14 May 25,UPI ONE,100.00,,900.00\n15 May 25,UPI TWO,,50.00,950.00\n");
    const m = suggestMapping(g, { accountType: "bank", currency: "INR" });
    expect(m.date).toBe("Date");
    expect(applyMapping(g, m, { accountType: "bank" }).rows).toHaveLength(2);
  });
});

describe("amount cells", () => {
  it("a Unicode minus or en dash is a negative figure, not 'unparsable'", () => {
    expect(parseAmount("−1,234.00")?.toFixed()).toBe("-1234");
    expect(parseAmount("–1,234.00")?.toFixed()).toBe("-1234");
  });

  it("a European-grouped figure is refused, never read as a different number", () => {
    // "1.234,56" today parses as 1.23456: a silent thousand-fold error
    const v = parseAmount("1.234,56");
    expect(v === null || v.toFixed() === "1234.56").toBe(true);
  });
});

describe("typed amount column (one amount + a Dr/Cr column)", () => {
  const preset = (id: string) => BUILTIN_PRESETS.find((p) => p.id === id)!;

  it("a debit marker spelled 'Dr.' is a debit, not a credit", () => {
    const g = grid("Tran Date,Chq No,Particulars,Amount(INR),Dr/Cr,Balance(INR)\n01-06-2024,,UPI/MERCHANT,500.00,Dr.,9500.00\n");
    const m: ColumnMapping = toColumnMapping(preset("axis_savings_typed"), g, "INR");
    const r = applyMapping(g, m, { accountType: "bank" });
    expect(r.rows[0]?.type).toBe("WITHDRAWAL");
  });

  it("a card statement that marks only credits ('CR', blank for spends) does not turn every spend into a payment", () => {
    const g = grid("Date,Sr.No.,Transaction Details,Reward Point Header,Intl.Amount,Amount(in Rs),BillingAmountSign\n01/06/2024,1,SAMPLE MERCHANT,10,,999.00,\n15/06/2024,2,PAYMENT RECEIVED,0,,999.00,CR\n");
    const m = toColumnMapping(preset("icici_amazon_card"), g, "INR");
    const r = applyMapping(g, m, { accountType: "credit_card" });
    // either read right or reported; never a CARD_PAYMENT for a spend
    const spend = r.rows.find((x) => x.narration === "SAMPLE MERCHANT");
    expect(spend === undefined ? r.errors.length > 0 : spend.type === "CARD_SPEND").toBe(true);
  });
});
