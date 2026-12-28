import { describe, expect, it } from "vitest";
import { countBy, fixtureBytes, fixtureJson, sumAmounts } from "../bespoke/testing";
import { zerodhaLedger } from "./ledger";

interface Expected {
  closingBalance: string;
  closingDate: string;
  rows: { particulars: string; posting_date: string; debit: number; credit: number; net_balance: number }[];
}

const bytes = fixtureBytes("zerodha", "ledger_like.xlsx");
const expected = fixtureJson<Expected>("zerodha", "ledger_like.expected.json");
const parse = () => zerodhaLedger.parse({ filename: "ledger_like.xlsx", bytes }, { accountCurrency: "INR" });

describe("zerodha ledger", () => {
  it("finds the table behind the title block and classifies every non-settlement line", async () => {
    const r = await parse();
    expect(r.warnings).toEqual([]);
    expect(r.rows).toHaveLength(12);
    expect(countBy(r.rows)).toEqual({ DEPOSIT: 2, WITHDRAWAL: 2, FEE: 6, DIVIDEND: 1, TAX: 1 });
    const narrations = r.rows.map((x) => x.narration!);
    expect(narrations.some((n) => /net obligation|bill for|opening balance/i.test(n))).toBe(false);
    // every skipped settlement line exists in the source, so skipping is a choice, not a miss
    expect(expected.rows.filter((x) => /Net obligation|Bill for/.test(x.particulars)).length).toBe(7);
  });

  it("books transfers, fees (incl. a negative reversal), dividend + TDS exactly", async () => {
    const { rows } = await parse();
    expect(rows[0]).toMatchObject({ tradeDate: "2024-01-05", type: "DEPOSIT", narration: "Funds added using UPI", currency: "INR" });
    expect(rows[0]!.amount.toFixed()).toBe("50000");
    // no running balance on a row: it moves with the skipped settlement lines too
    expect(rows[0]!.balance).toBeUndefined();
    const payout = rows.find((x) => /Payout of 10000/.test(x.narration!))!;
    expect(payout).toMatchObject({ type: "WITHDRAWAL", tradeDate: "2024-04-10" });
    expect(payout.amount.toFixed()).toBe("10000");
    const quarterly = rows.find((x) => /Quarterly settlement/.test(x.narration!))!;
    expect(quarterly).toMatchObject({ type: "WITHDRAWAL", tradeDate: "2024-06-07" });
    expect(quarterly.amount.toFixed()).toBe("25000");
    const reversal = rows.find((x) => /Brokerage reversal/.test(x.narration!))!;
    expect(reversal.type).toBe("FEE");
    expect(reversal.amount.toFixed()).toBe("-20");
    expect(reversal.raw.reversal).toBe("true");
    const dividend = rows.find((x) => x.type === "DIVIDEND")!;
    expect(dividend).toMatchObject({ tradeDate: "2024-05-20", instrumentRef: { symbol: "SAMPLECO" } });
    expect(dividend.amount.toFixed()).toBe("165");
    const tds = rows.find((x) => x.type === "TAX")!;
    expect(tds.amount.toFixed()).toBe("16.5");
    expect(sumAmounts(rows, "FEE").toFixed()).toBe("164.77");
    expect(sumAmounts(rows, "DEPOSIT").toFixed()).toBe("110000");
    expect(sumAmounts(rows, "WITHDRAWAL").toFixed()).toBe("35000");
    expect(rows.map((x) => x.rowIndex)).toEqual([...rows.map((x) => x.rowIndex)].sort((a, b) => a - b));
  });

  it("takes the balance checkpoint from the last net_balance even when that row is skipped", async () => {
    const r = await parse();
    expect(r.checkpoints).toHaveLength(1);
    expect(r.checkpoints[0]).toMatchObject({ date: expected.closingDate, kind: "balance", currency: "INR" });
    expect(r.checkpoints[0]!.value!.toFixed(2)).toBe(expected.closingBalance);
    expect(r.instrumentsSeen).toEqual([{ symbol: "SAMPLECO" }]);
  });

  it("warns about unrecognised narrations instead of guessing", async () => {
    const csv = "particulars,posting_date,cost_center,voucher_type,debit,credit,net_balance\nSomething odd,2024-01-02,,Journal Entry,10,,990\n";
    const r = await zerodhaLedger.parse({ filename: "l.csv", bytes: new TextEncoder().encode(csv) }, { accountCurrency: "INR" });
    expect(r.rows).toEqual([]);
    expect(r.warnings[0]).toMatch(/unrecognised narration: "Something odd"/);
    expect(r.checkpoints[0]!.value!.toFixed()).toBe("990");
  });
});
