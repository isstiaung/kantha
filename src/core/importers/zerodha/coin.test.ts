import { describe, expect, it } from "vitest";
import { countBy, csvToXlsx, fixtureBytes, sumAmounts } from "../bespoke/testing";
import { zerodhaCoin } from "./coin";

const bytes = fixtureBytes("zerodha", "coin_like.csv");
const parse = (b: Uint8Array = bytes, filename = "coin_like.csv") => zerodhaCoin.parse({ filename, bytes: b }, { accountCurrency: "INR" });

describe("zerodha coin", () => {
  it("emits BUY/SELL with units as quantity and NAV as price, skipping rejected orders", async () => {
    const r = await parse();
    expect(r.rows).toHaveLength(7);
    expect(countBy(r.rows)).toEqual({ BUY: 6, SELL: 1 });
    expect(r.warnings).toEqual(['Row 8: status "REJECTED"; skipped']);
    expect(sumAmounts(r.rows, "BUY").toFixed()).toBe("74996.23");
    expect(sumAmounts(r.rows, "SELL").toFixed()).toBe("20000");
    expect(r.checkpoints).toEqual([]);
  });

  it("reproduces exact rows", async () => {
    const { rows } = await parse();
    expect(rows[0]).toMatchObject({ tradeDate: "2024-01-05", type: "BUY", currency: "INR", instrumentRef: { isin: "INF123A01234", name: "Sample Flexi Cap Fund - Direct Growth" } });
    expect(rows[0]!.quantity!.toFixed()).toBe("45.123");
    expect(rows[0]!.price!.toFixed()).toBe("110.8");
    expect(rows[0]!.amount.toFixed()).toBe("4999.63");
    expect(rows[0]!.raw.folio).toBe("91023456789");
    const sell = rows.find((x) => x.type === "SELL")!;
    expect(sell).toMatchObject({ tradeDate: "2024-05-15", instrumentRef: { isin: "INF456B01987", name: "Sample Liquid Fund - Direct Growth" } });
    expect(sell.quantity!.toFixed()).toBe("7.912");
    expect(sell.amount.toFixed()).toBe("20000");
    expect(sell.raw.folio).toBe("91023456790");
  });

  it("lists both schemes once, with names", async () => {
    const r = await parse();
    expect(r.instrumentsSeen).toEqual([
      { isin: "INF123A01234", name: "Sample Flexi Cap Fund - Direct Growth" },
      { isin: "INF456B01987", name: "Sample Liquid Fund - Direct Growth" },
    ]);
  });

  it("computes amount from units × NAV when the column is missing, and reads XLSX", async () => {
    const csv = "Scheme Name,ISIN,Folio,Type,Date,Units,NAV\nSome Fund,INF111A01111,123,Purchase,12/03/2024,10.5,100.2\n";
    const r = await parse(csvToXlsx(new TextEncoder().encode(csv)), "coin.xlsx");
    expect(r.rows).toHaveLength(1);
    expect(r.rows[0]!.tradeDate).toBe("2024-03-12");
    expect(r.rows[0]!.amount.toFixed()).toBe("1052.1");
  });
});
