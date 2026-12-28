import { describe, expect, it } from "vitest";
import { hashRows } from "../hash";
import { countBy, csvToXlsx, fixtureBytes, sumAmounts } from "../bespoke/testing";
import { tradebookTradeAt, tradebookTradeAtFromRaw, zerodhaTradebook } from "./tradebook";

const bytes = fixtureBytes("zerodha", "tradebook_like.csv");
const parse = (b: Uint8Array = bytes, filename = "tradebook_like.csv") => zerodhaTradebook.parse({ filename, bytes: b }, { accountCurrency: "INR" });

describe("zerodha tradebook", () => {
  it("emits one BUY/SELL per fill with amount = quantity × price", async () => {
    const r = await parse();
    expect(r.warnings).toEqual([]);
    expect(r.rows).toHaveLength(12);
    expect(countBy(r.rows)).toEqual({ BUY: 9, SELL: 3 });
    expect(sumAmounts(r.rows).toFixed()).toBe("133649.2");
    expect(sumAmounts(r.rows, "SELL").toFixed()).toBe("26504");
    expect(r.checkpoints).toEqual([]);
    for (const row of r.rows) {
      expect(row.currency).toBe("INR");
      expect(row.fees.isZero() && row.taxes.isZero()).toBe(true);
      expect(row.amount.eq(row.quantity!.times(row.price!))).toBe(true);
    }
  });

  it("reproduces exact rows incl. partial fills, SGB and a BSE sell", async () => {
    const { rows } = await parse();
    expect(rows[0]).toMatchObject({ tradeDate: "2024-01-08", type: "BUY", instrumentRef: { symbol: "SAMPLECO", isin: "INE123A01016" }, rowIndex: 0 });
    expect(rows[0]!.quantity!.toFixed()).toBe("10");
    expect(rows[0]!.price!.toFixed()).toBe("1452.35");
    expect(rows[0]!.amount.toFixed()).toBe("14523.5");
    expect(rows[0]!.raw).toMatchObject({ trade_id: "100000001", order_id: "2400000000000001", exchange: "NSE", segment: "EQ" });
    // second fill of the same order: different trade_id, same order_id
    expect(rows[1]!.raw.order_id).toBe("2400000000000001");
    expect(rows[1]!.raw.trade_id).toBe("100000002");
    expect(rows[1]!.narration).toBe("BUY 5 SAMPLECO @ 1452.4 on NSE #100000002");
    expect(rows[4]).toMatchObject({ tradeDate: "2024-02-20", type: "BUY", instrumentRef: { symbol: "SGBAUG29V-GB", isin: "IN0020230123" } });
    expect(rows[4]!.amount.toFixed()).toBe("24600");
    expect(rows[5]).toMatchObject({ tradeDate: "2024-03-11", type: "SELL", instrumentRef: { symbol: "DEMOTECH", isin: "INE456B01024" } });
    expect(rows[5]!.raw.exchange).toBe("BSE");
    expect(rows[5]!.amount.toFixed()).toBe("7240");
  });

  it("lists every distinct instrument once", async () => {
    const r = await parse();
    expect(r.instrumentsSeen).toEqual([
      { symbol: "SAMPLECO", isin: "INE123A01016" },
      { symbol: "DEMOTECH", isin: "INE456B01024" },
      { symbol: "NIFTYBEEZ", isin: "INF204KB14I2" },
      { symbol: "SGBAUG29V-GB", isin: "IN0020230123" },
      { symbol: "GOLDBEEZ", isin: "INF204KB17I5" },
    ]);
  });

  it("gives two fills of one order distinct dedupe hashes", async () => {
    const { rows } = await parse();
    const hashes = await hashRows(zerodhaTradebook.id, "acct", rows);
    expect(new Set(hashes).size).toBe(rows.length);
  });

  it("parses the XLSX export identically", async () => {
    const csv = await parse();
    const xlsx = await parse(csvToXlsx(bytes), "tradebook_like.xlsx");
    const strip = (r: typeof csv) => r.rows.map((x) => [x.tradeDate, x.type, x.amount.toFixed(), x.quantity?.toFixed(), x.price?.toFixed(), x.narration, x.instrumentRef]);
    expect(strip(xlsx)).toEqual(strip(csv));
  });

  it("warns on an unknown trade_type and skips the row", async () => {
    const text = "symbol,isin,trade_date,exchange,segment,series,trade_type,quantity,price,trade_id,order_id,order_execution_time\nX,INE000A00001,2024-01-01,NSE,EQ,EQ,short,1,10,1,1,2024-01-01T10:00:00\n";
    const r = await parse(new TextEncoder().encode(text), "t.csv");
    expect(r.rows).toEqual([]);
    expect(r.warnings[0]).toMatch(/unknown trade_type "short"/);
  });

  it("keeps each fill's execution time as a UTC instant (IST wall clock in the file)", async () => {
    const { rows } = await parse();
    expect(rows[0]!.tradeAt).toBe("2024-01-08T04:32:11Z"); // 10:02:11 IST
    expect(rows.every((r) => r.tradeAt === undefined || r.tradeAt.startsWith(r.tradeDate))).toBe(true);
  });

  it("reads midnight, a date alone, an empty cell or another day as no time (the MF segment prints midnight)", () => {
    expect(tradebookTradeAt("2022-07-06T00:00:00", "2022-07-06")).toBeNull();
    expect(tradebookTradeAt("2022-07-06", "2022-07-06")).toBeNull();
    expect(tradebookTradeAt("", "2022-07-06")).toBeNull();
    expect(tradebookTradeAt("2022-07-07T09:20:00", "2022-07-06")).toBeNull();
    expect(tradebookTradeAt("2024-11-12T15:12:00", "2024-11-12")).toBe("2024-11-12T09:42:00Z");
    expect(tradebookTradeAt("2024-11-12 10:00:05", "2024-11-12")).toBe("2024-11-12T04:30:05Z");
  });

  it("reads the time from a stored row's raw cells whatever the header's spelling", () => {
    expect(tradebookTradeAtFromRaw({ order_execution_time: "2024-11-12T09:48:21" }, "2024-11-12")).toBe("2024-11-12T04:18:21Z");
    expect(tradebookTradeAtFromRaw({ "Order Execution Time": "2024-11-12T09:48:21" }, "2024-11-12")).toBe("2024-11-12T04:18:21Z");
    expect(tradebookTradeAtFromRaw({ trade_id: "1" }, "2024-11-12")).toBeNull();
    expect(tradebookTradeAtFromRaw(null, "2024-11-12")).toBeNull();
  });
});
