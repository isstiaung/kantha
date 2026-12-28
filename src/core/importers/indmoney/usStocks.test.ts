import { describe, expect, it } from "vitest";
import { countBy, csvToXlsx, fixtureBytes, sumAmounts } from "../bespoke/testing";
import { indmoneyUsStocks } from "./usStocks";

const bytes = fixtureBytes("indmoney", "us_stocks_like.csv");
const parse = (b: Uint8Array = bytes, filename = "us_stocks_like.csv") => indmoneyUsStocks.parse({ filename, bytes: b }, { accountCurrency: "USD" });

describe("indmoney us stocks", () => {
  it("emits USD rows of every kind", async () => {
    const r = await parse();
    expect(r.warnings).toEqual([]);
    expect(r.rows).toHaveLength(12);
    expect(countBy(r.rows)).toEqual({ DEPOSIT: 2, BUY: 4, SELL: 1, DIVIDEND: 2, TAX: 2, WITHDRAWAL: 1 });
    for (const row of r.rows) expect(row.currency).toBe("USD");
    expect(sumAmounts(r.rows, "BUY").toFixed()).toBe("1100.6");
    expect(sumAmounts(r.rows, "DEPOSIT").toFixed()).toBe("1500");
    expect(sumAmounts(r.rows, "DIVIDEND").toFixed()).toBe("2.4");
    expect(sumAmounts(r.rows, "TAX").toFixed()).toBe("0.61");
    expect(r.checkpoints).toEqual([]);
  });

  it("keeps the FX rate and INR amount on wallet funding for transfer matching", async () => {
    const { rows } = await parse();
    expect(rows[0]).toMatchObject({ tradeDate: "2024-01-15", type: "DEPOSIT", narration: "Deposit (INR 41560 @ 83.12)" });
    expect(rows[0]!.amount.toFixed()).toBe("500");
    expect(rows[0]!.raw.fxRate).toBe("83.12");
    expect(rows[0]!.raw.amountInr).toBe("41560");
    expect(rows[0]!.instrumentRef).toBeUndefined();
    const w = rows[11]!;
    expect(w).toMatchObject({ tradeDate: "2024-06-28", type: "WITHDRAWAL" });
    expect(w.amount.toFixed()).toBe("150");
    expect(w.raw.amountInr).toBe("12517.5");
  });

  it("handles fractional buys, dividends and withholding tax attributed to the ticker", async () => {
    const { rows } = await parse();
    expect(rows[1]).toMatchObject({ tradeDate: "2024-01-16", type: "BUY", instrumentRef: { symbol: "SMPL", name: "Sample Corp" } });
    expect(rows[1]!.quantity!.toFixed()).toBe("1.2345");
    expect(rows[1]!.price!.toFixed()).toBe("185.5");
    expect(rows[1]!.amount.toFixed()).toBe("229");
    expect(rows[3]).toMatchObject({ type: "DIVIDEND", instrumentRef: { symbol: "SMPL", name: "Sample Corp" } });
    expect(rows[3]!.amount.toFixed()).toBe("0.3");
    expect(rows[4]).toMatchObject({ type: "TAX", instrumentRef: { symbol: "SMPL", name: "Sample Corp" } });
    expect(rows[4]!.amount.toFixed()).toBe("0.08");
    expect(rows[8]).toMatchObject({ tradeDate: "2024-04-18", type: "SELL", instrumentRef: { symbol: "DEMO", name: "Demo Technologies Inc" } });
    expect(rows[8]!.quantity!.toFixed()).toBe("0.5");
    expect(rows[8]!.amount.toFixed()).toBe("227.5");
    expect((await parse()).instrumentsSeen).toEqual([
      { symbol: "SMPL", name: "Sample Corp" },
      { symbol: "DEMO", name: "Demo Technologies Inc" },
      { symbol: "XMPL", name: "Example Holdings" },
    ]);
  });

  it("accepts an XLSX twin and alternative header spellings", async () => {
    const xlsx = await parse(csvToXlsx(bytes), "indmoney.xlsx");
    expect(xlsx.rows).toHaveLength(12);
    const alt = "Transaction Date,Type,Symbol,Name,Qty,Price (USD),Total (USD)\n2024-02-01,BOUGHT,SMPL,Sample Corp,2,10.5,21\n2024-02-02,Withholding Tax,SMPL,Sample Corp,,,0.1\n";
    const r = await parse(new TextEncoder().encode(alt), "indmoney_export.csv");
    expect(r.rows.map((x) => x.type)).toEqual(["BUY", "TAX"]);
    expect(r.rows[0]!.amount.toFixed()).toBe("21");
  });
});
