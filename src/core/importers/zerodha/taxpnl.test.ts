import { describe, expect, it } from "vitest";
import * as XLSX from "xlsx";
import { ZERO } from "@/core/model/decimal";
import { detectAll } from "../bespoke/registry";
import { countBy, fixtureBytes, fixtureJson, sumAmounts } from "../bespoke/testing";
import { zerodhaLedger } from "./ledger";
import { zerodhaTaxPnl } from "./taxpnl";
import { zerodhaTradebook } from "./tradebook";

interface IncomeLine {
  symbol: string;
  isin: string;
  date: string;
  quantity: string;
  perUnit: string;
  amount: string;
}
interface Expected {
  period: { from: string; to: string };
  sheetNames: string[];
  charges: { head: string; type: "FEE" | "TAX"; amount: string }[];
  other: { segment: string; particulars: string; date: string; amount: string }[];
  otherNet: Record<string, string>;
  sums: { FEE: string; TAX: string };
  checkpoints: { date: string; value: string }[];
  dividends: IncomeLine[];
  interest: IncomeLine[];
  totals: { dividend: string; interest: string };
}

const FILENAME = "taxpnl_like.xlsx";
const bytes = fixtureBytes("zerodha", FILENAME);
const expected = fixtureJson<Expected>("zerodha", "taxpnl_like.expected.json");
const parse = (b: Uint8Array = bytes, filename = FILENAME) => zerodhaTaxPnl.parse({ filename, bytes: b }, { accountCurrency: "INR" });

type Cell = string | number | null | undefined;
type Aoa = Cell[][];

/** The fixture with some cells changed: `edit` mutates each sheet's array-of-arrays in place (numbers stay numbers). */
function variant(edit: (sheets: Map<string, Aoa>) => void): Uint8Array {
  const src = XLSX.read(bytes, { type: "array" });
  const sheets = new Map<string, Aoa>();
  for (const name of src.SheetNames) sheets.set(name, XLSX.utils.sheet_to_json<Cell[]>(src.Sheets[name]!, { header: 1, blankrows: true, defval: null }));
  edit(sheets);
  const wb = XLSX.utils.book_new();
  for (const [name, aoa] of sheets) XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(aoa), name);
  return new Uint8Array(XLSX.write(wb, { type: "array", bookType: "xlsx" }) as ArrayBuffer);
}

/** Row index of the first row whose first cell is `label`, starting at `from`. */
function rowOf(aoa: Aoa, label: string, from = 0): number {
  const i = aoa.findIndex((r, idx) => idx >= from && String(r[0] ?? "").trim() === label);
  if (i < 0) throw new Error(`no row "${label}"`);
  return i;
}

describe("zerodha tax p&l", () => {
  it("reads the fixture cleanly: period, 15 rows, nothing from the ignored sheets", async () => {
    const r = await parse();
    expect(r.warnings).toEqual([]);
    expect(r.period).toEqual(expected.period);
    expect(r.rows).toHaveLength(15);
    expect(countBy(r.rows)).toEqual({ FEE: 12, TAX: 3 });
    expect(r.rows.map((x) => x.rowIndex)).toEqual(r.rows.map((_, i) => i));
    expect(r.rows.every((x) => x.currency === "INR" && x.fees.isZero() && x.taxes.isZero())).toBe(true);
    // the "Other Credits & Debits" net line of each segment sheet is never a row of its own
    expect(r.rows.some((x) => /other credits/i.test(x.narration ?? ""))).toBe(false);
    // tradewise exits, open positions and realised P&L tables are ignored: nothing carries an instrument or a trade
    expect(r.rows.some((x) => x.instrumentRef !== undefined)).toBe(false);
    expect(r.rows.some((x) => x.type === "BUY" || x.type === "SELL")).toBe(false);
    // the fixture really has all eleven Console sheets, in Console's order
    expect(XLSX.read(bytes, { type: "array" }).SheetNames).toEqual(expected.sheetNames);
  });

  it("books one FEE/TAX row per non-zero equity charge head, dated the period's last day", async () => {
    const { rows } = await parse();
    const charges = rows.slice(0, 7);
    expect(charges.map((x) => ({ head: x.raw.head, type: x.type, amount: x.amount.toFixed() }))).toEqual(expected.charges);
    for (const x of charges) {
      expect(x.tradeDate).toBe("2025-03-31");
      expect(x.narration).toBe(`${x.raw.head} · Equity charges 2024-04-01 to 2025-03-31`);
      expect(x.raw).toMatchObject({ sheet: "Equity and Non Equity", segment: "Equity", period: "2024-04-01 to 2025-03-31" });
      expect(x.raw.reversal).toBeUndefined();
    }
    // zero heads (Clearing, CGST, SGST, Currency's Brokerage) and the Mutual Funds segment (no heads) emit nothing
    const heads = charges.map((x) => x.raw.head);
    expect(heads).not.toContain("Clearing Charges - Z");
    expect(heads).not.toContain("Central GST - Z");
    expect(heads).not.toContain("State GST - Z");
    expect(rows.filter((x) => x.raw.sheet === "Currency" || x.raw.sheet === "Mutual Funds" || x.raw.sheet === "F&O" || x.raw.sheet === "Commodity")).toEqual([]);
    expect(rows.filter((x) => x.raw.segment === "Equity" && x.raw.head !== undefined)).toHaveLength(7);
  });

  it("books every dated 'Other Debits and Credits' line as a FEE on its posting date, credits negative", async () => {
    const { rows } = await parse();
    const dated = rows.slice(7);
    expect(dated).toHaveLength(8);
    expect(dated.map((x) => ({ segment: x.raw.segment, particulars: x.narration, date: x.tradeDate, amount: x.amount.toFixed() }))).toEqual(expected.other);
    expect(dated.every((x) => x.type === "FEE" && x.raw.sheet === "Other Debits and Credits")).toBe(true);
    const reversal = dated.find((x) => /Brokerage reversal/.test(x.narration!))!;
    expect(reversal.amount.toFixed()).toBe("-20");
    expect(reversal.raw.reversal).toBe("true");
    expect(reversal.raw).toMatchObject({ segment: "Equity", postingDate: "2024-09-02", debit: "0", credit: "20" });
    expect(dated.filter((x) => x.raw.reversal === "true")).toHaveLength(1);
    expect(dated.filter((x) => x.raw.segment === "Equity")).toHaveLength(7);
    expect(dated.filter((x) => x.raw.segment === "Mutual Funds")).toHaveLength(1);
    // the dated lines net to what each segment sheet's "Other Credits & Debits" line says
    expect(sumAmounts(dated.filter((x) => x.raw.segment === "Equity")).toFixed()).toBe(expected.otherNet.Equity);
    expect(sumAmounts(dated.filter((x) => x.raw.segment === "Mutual Funds")).toFixed()).toBe(expected.otherNet["Mutual Funds"]);
    expect(expected.otherNet.Equity).toBe("306.6");
  });

  it("sums FEE and TAX exactly", async () => {
    const { rows } = await parse();
    expect(sumAmounts(rows, "FEE").toFixed()).toBe(expected.sums.FEE);
    expect(sumAmounts(rows, "TAX").toFixed()).toBe(expected.sums.TAX);
    // pinned literally so a generator slip cannot move both sides at once
    expect(sumAmounts(rows, "FEE").toFixed()).toBe("427.0627");
    expect(sumAmounts(rows, "TAX").toFixed()).toBe("1063.274");
  });

  it("records Zerodha's opening (day before the period) and closing ledger balances as checkpoints", async () => {
    const r = await parse();
    expect(r.checkpoints).toHaveLength(2);
    expect(r.checkpoints.map((c) => ({ date: c.date, value: c.value!.toFixed() }))).toEqual(expected.checkpoints);
    expect(r.checkpoints[0]).toMatchObject({ date: "2024-03-31", kind: "balance", currency: "INR" });
    expect(r.checkpoints[1]).toMatchObject({ date: "2025-03-31", kind: "balance", currency: "INR" });
    expect(r.checkpoints[0]!.value!.toFixed()).toBe("-50.255");
    expect(r.checkpoints[1]!.value!.toFixed()).toBe("-20.5055");
    expect(r.checkpoints.some((c) => c.kind === "holding" || c.instrumentRef !== undefined)).toBe(false);
  });

  it("reports every dividend (ex-date) and interest payment (record date) with its ISIN, never as a row", async () => {
    const r = await parse();
    const income = r.reportedIncome ?? [];
    expect(income).toHaveLength(8);
    const flat = (kind: "DIVIDEND" | "INTEREST") =>
      income
        .filter((i) => i.kind === kind)
        .map((i) => ({ symbol: i.instrumentRef.symbol!, isin: i.instrumentRef.isin!, date: i.date, quantity: i.quantity!.toFixed(), perUnit: i.perUnit!.toFixed(), amount: i.amount.toFixed() }));
    expect(flat("DIVIDEND")).toEqual(expected.dividends);
    expect(flat("INTEREST")).toEqual(expected.interest);
    expect(income.every((i) => i.currency === "INR")).toBe(true);
    const total = (kind: "DIVIDEND" | "INTEREST") => income.filter((i) => i.kind === kind).reduce((acc, i) => acc.plus(i.amount), ZERO);
    expect(total("DIVIDEND").toFixed()).toBe(expected.totals.dividend);
    expect(total("INTEREST").toFixed()).toBe(expected.totals.interest);
    expect(total("DIVIDEND").toFixed()).toBe("808.75");
    expect(total("INTEREST").toFixed()).toBe("2022.43");
    // the amount column is what is reported, not quantity × per-unit (50 × 3.5 ≠ 175.22)
    const gsec = income.find((i) => i.instrumentRef.symbol === "700GS2031")!;
    expect(gsec.amount.toFixed()).toBe("175.22");
    expect(gsec.quantity!.times(gsec.perUnit!).toFixed()).toBe("175");
    // dividends and interest are paid to the bank, so they are not ledger rows here
    expect(r.rows.some((x) => x.type === "DIVIDEND" || x.type === "INTEREST")).toBe(false);
    // the quarterly breakdown and the footnotes are not income lines
    expect(income.some((i) => /upto|to 15-|credited/i.test(i.instrumentRef.symbol ?? ""))).toBe(false);
  });

  it("lists exactly the six instruments the income lines name, and no others", async () => {
    const r = await parse();
    expect(r.instrumentsSeen).toEqual([
      { symbol: "SAMPLECO", isin: "INE000A01001" },
      { symbol: "DEMOTECH", isin: "INE000B01002" },
      { symbol: "OILCO", isin: "INE000C01003" },
      { symbol: "SGBSMPL30", isin: "IN0020000001" },
      { symbol: "985SMPL27", isin: "INE000B07001" },
      { symbol: "700GS2031", isin: "IN0020000002" },
    ]);
  });

  it("warns when the sheet's dividend total disagrees with its lines", async () => {
    const b = variant((sheets) => {
      const aoa = sheets.get("Dividends & Interest")!;
      aoa[rowOf(aoa, "Total Dividend Amount")]![1] = 900;
    });
    const r = await parse(b);
    expect(r.warnings).toHaveLength(1);
    expect(r.warnings[0]).toMatch(/dividend lines add up to ₹808\.75 but the sheet's total is ₹900$/);
    expect(r.reportedIncome).toHaveLength(8); // the lines are still taken
    expect(r.rows).toHaveLength(15);
  });

  it("warns about a non-zero commodities ledger and still records only Zerodha's two checkpoints", async () => {
    const b = variant((sheets) => {
      const aoa = sheets.get("Ledger Balances")!;
      const commodities = rowOf(aoa, "Zerodha Commodities Pvt Ltd");
      aoa[rowOf(aoa, "Closing Balance", commodities)]![1] = 12.5;
    });
    const r = await parse(b);
    expect(r.warnings).toHaveLength(1);
    expect(r.warnings[0]).toMatch(/Zerodha Commodities Pvt Ltd: closing balance of ₹12\.50 /);
    expect(r.checkpoints.map((c) => ({ date: c.date, value: c.value!.toFixed() }))).toEqual(expected.checkpoints);
  });

  it("is detected from the sheet names, and does not claim (or get claimed by) the tradebook or ledger", async () => {
    const input = { filename: FILENAME, bytes };
    expect(await zerodhaTaxPnl.detect(input)).toBeGreaterThanOrEqual(0.9);
    const all = await detectAll(input);
    expect(all[0]!.parser.id).toBe("zerodha_taxpnl");
    expect(await zerodhaLedger.detect(input)).toBeLessThan(0.5);
    expect(await zerodhaTradebook.detect(input)).toBeLessThan(0.5);
    // a Tax P&L saved under a neutral name is still recognised (the filename is only a bonus)
    expect(await zerodhaTaxPnl.detect({ filename: "report.xlsx", bytes })).toBeGreaterThanOrEqual(0.9);
    expect(await zerodhaTaxPnl.detect({ filename: "ledger_like.xlsx", bytes: fixtureBytes("zerodha", "ledger_like.xlsx") })).toBe(0);
    expect(await zerodhaTaxPnl.detect({ filename: "tradebook_like.csv", bytes: fixtureBytes("zerodha", "tradebook_like.csv") })).toBe(0);
  });

  it("gives up with a warning when no sheet carries a '… from … to …' period line", async () => {
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([["Client ID", "AB1234"], ["Zerodha"], ["Opening Balance", -1], ["Closing Balance", 5]]), "Ledger Balances");
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([["Charges"], ["Account Head", "Amount"], ["Brokerage - Z", 1]]), "Equity and Non Equity");
    const b = new Uint8Array(XLSX.write(wb, { type: "array", bookType: "xlsx" }) as ArrayBuffer);
    const r = await parse(b, "taxpnl.xlsx");
    expect(r.rows).toEqual([]);
    expect(r.checkpoints).toEqual([]);
    expect(r.period).toBeUndefined();
    expect(r.warnings).toHaveLength(1);
    expect(r.warnings[0]).toMatch(/No "… from YYYY-MM-DD to YYYY-MM-DD" period line found/);
  });

  it("parses the same bytes identically twice (the per-call sheet cache holds nothing over)", async () => {
    const a = await parse();
    const b = await parse();
    expect(b).toEqual(a);
    expect(JSON.stringify(b)).toBe(JSON.stringify(a));
    expect(b.rows).toHaveLength(15);
  });
});
