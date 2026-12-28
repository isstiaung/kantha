// Axis-style relationship statements: several tables per file, "date narration" and "deposit
// balance" printed as single runs, section titles and the UPI line hugging the header, amounts
// right-aligned past the header midpoint.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { applyMapping } from "../generic/mapping";
import { loadGrid } from "../loadGrid";
import { headerSignatures, matchBuiltinPreset, toColumnMapping } from "../presets";
import { balanceContinuity, openingBalanceFromRows } from "../toTransactions";
import type { PdfTextItem } from "./extract";
import { pdfPagesToCells } from "./table";

const dir = join(process.cwd(), "fixtures", "axis");
const bytes = new Uint8Array(readFileSync(join(dir, "axis_relationship_like.pdf")));
const expected = JSON.parse(readFileSync(join(dir, "axis_relationship_like.expected.json"), "utf8")) as {
  openingBalance: number;
  rows: { date: string; narration: string; chq: string; withdrawal: string | null; deposit: string | null; balance: string }[];
};

const SAVINGS = ["Date", "Transaction Details", "Withdrawal", "Deposits", "Balance"];
const fs = 9;
const it9 = (str: string, x: number, y: number, width: number, fontSize = fs): PdfTextItem => ({ str, x, y, width, fontSize });
const header = (y: number) => [it9("Date", 24.5, y, 20), it9("Transaction Details", 78.5, y, 81), it9("Chq No.", 319, y, 36), it9("Withdrawal", 420.2, y, 50), it9("Deposits", 481.1, y, 36.5), it9("Balance", 539.2, y, 33.8)];
const page = (items: PdfTextItem[], pageNumber = 1) => ({ pageNumber, width: 595, height: 842, items });
const body = (t: ReturnType<typeof pdfPagesToCells>) => t.cells.slice(t.headerRow! + 1);

describe("Axis-like relationship statement (fixture)", () => {
  it("reads only the savings table across its two pages, via the preset, and reconciles every row", async () => {
    const { grid, warnings } = await loadGrid(bytes, "axis_relationship_like.pdf", { pdf: { preferHeaders: headerSignatures("bank") } });
    expect(grid.headers).toEqual(["Date", "Transaction Details", "Chq No.", "Withdrawal", "Deposits", "Balance"]);
    // the forex card table on the last page is skipped without a word: the wanted table was recognised by signature
    expect(warnings).toEqual([]);
    const preset = matchBuiltinPreset(grid, { accountType: "bank" });
    expect(preset?.id).toBe("axis_savings_pdf");
    const { rows, errors } = applyMapping(grid, toColumnMapping(preset!, grid, "INR"), { accountType: "bank" });
    expect(errors).toEqual([]);
    expect(rows).toHaveLength(expected.rows.length);
    rows.forEach((r, i) => {
      const e = expected.rows[i]!;
      const [dd, mm, yyyy] = e.date.split("-");
      expect(r.tradeDate).toBe(`${yyyy}-${mm}-${dd}`);
      expect(r.narration).toBe(e.narration);
      expect(r.amount.toFixed(2)).toBe(e.withdrawal ?? e.deposit);
      expect(r.balance?.toFixed(2)).toBe(e.balance);
      expect(["WITHDRAWAL", "FEE", "TAX"].includes(r.type)).toBe(e.withdrawal !== null);
    });
    expect(balanceContinuity(rows).breaks).toEqual([]);
    expect(openingBalanceFromRows(rows)?.balance.toFixed(2)).toBe(expected.openingBalance.toFixed(2));
    // the cheque number sits in its own column
    expect(grid.rows.find((r) => r[0] === "12-10-2022")?.[2]).toBe("000123");
  });
});

describe("typed runs", () => {
  it("splits a 'date narration' run and a 'deposit balance' run at the column boundary", () => {
    const items = [
      ...header(100),
      it9("07-11-2018 UPI TO MERCHANT : CRED (831112345678)", 24.5, 116, 234),
      it9("2,416.19", 433.1, 116, 37.1),
      it9("4,35,175.16", 522.7, 116, 50.3),
      it9("08-11-2018 NEFT TRANSFER FROM A N OTHER (P18312000012345)", 24.5, 132, 289),
      it9("23,475.00 4,58,650.16", 475.2, 132, 97.8),
    ];
    const rows = body(pdfPagesToCells([page(items)]));
    expect(rows).toEqual([
      ["07-11-2018", "UPI TO MERCHANT : CRED (831112345678)", "", "2,416.19", "", "4,35,175.16"],
      ["08-11-2018", "NEFT TRANSFER FROM A N OTHER (P18312000012345)", "", "", "23,475.00", "4,58,650.16"],
    ]);
  });
  it("leaves a long narration whole even when it reaches under the next column", () => {
    const items = [...header(100), it9("19-02-2019 UPI TRANSFER FROM SOMEONE WITH A VERY LONG NAME INDEED (905012345678)", 24.5, 116, 340), it9("1,875.00 4,62,282.16", 480, 116, 93)];
    const rows = body(pdfPagesToCells([page(items)]));
    expect(rows[0]).toEqual(["19-02-2019", "UPI TRANSFER FROM SOMEONE WITH A VERY LONG NAME INDEED (905012345678)", "", "", "1,875.00", "4,62,282.16"]);
  });
});

describe("several tables in one file", () => {
  const savings = (y: number) => [...header(y), it9("03-02-2020 UPI TO MERCHANT : CRED (1)", 24.5, y + 16, 200), it9("100.00", 440, y + 16, 30), it9("900.00", 540, y + 16, 33), it9("Closing Balance", 165, y + 32, 70), it9("900.00", 540, y + 32, 33), it9("Total", 337, y + 48, 25), it9("100.00", 440, y + 48, 30)];
  const forex = (y: number) => [
    it9("Date", 25, y, 20),
    it9("Transaction Detail", 97, y, 80),
    it9("Txn CRN", 268, y, 36),
    it9("Withdrawal", 354, y, 50),
    it9("Deposits", 459, y, 36),
    it9("Balance", 539, y, 33),
    ...[0, 1, 2].flatMap((k) => [it9(`0${5 + k}-02-2020`, 25, y + 16 * (k + 1), 45), it9(`${k + 1}-Purchase`, 97, y + 16 * (k + 1), 50), it9("EUR", 268, y + 16 * (k + 1), 18), it9("22.40", 368, y + 16 * (k + 1), 25), it9("0.00", 500, y + 16 * (k + 1), 18), it9("210.30", 544, y + 16 * (k + 1), 30)]),
    it9("Total", 303, y + 64, 25),
    it9("67.20", 415, y + 64, 25),
  ];
  it("prefers the first complete table over a later one with more rows", () => {
    const t = pdfPagesToCells([page([...savings(100), ...forex(200)])]);
    expect(t.cells[t.headerRow!]).toEqual(["Date", "Transaction Details", "Chq No.", "Withdrawal", "Deposits", "Balance"]);
    expect(body(t).map((r) => r[0])).toEqual(["03-02-2020", ""]); // its row and Closing Balance; the Total line is the stop
  });
  it("a preferred signature wins the page even with no rows beneath it", () => {
    const empty = [...header(100), it9("Opening Balance", 162, 116, 69), it9("900.00", 540, 116, 33), it9("Closing Balance", 165, 132, 70), it9("900.00", 540, 132, 33), it9("Total", 337, 148, 25)];
    const t = pdfPagesToCells([page([...empty, ...forex(200)])], { preferHeaders: [SAVINGS] });
    expect(t.cells[t.headerRow!]).toEqual(["Date", "Transaction Details", "Chq No.", "Withdrawal", "Deposits", "Balance"]);
    expect(body(t).every((r) => !/^\d\d-\d\d-\d{4}$/.test(r[0]!))).toBe(true);
    const u = pdfPagesToCells([page([...empty, ...forex(200)])], { preferHeaders: [["Date", "Transaction Detail", "Txn CRN", "Balance"]] });
    expect(u.cells[u.headerRow!]![1]).toBe("Transaction Detail");
    expect(body(u).filter((r) => /^\d\d-\d\d-\d{4}$/.test(r[0]!))).toHaveLength(3);
  });
  it("with preferences, a matching table on a later page beats an earlier complete one", () => {
    const t = pdfPagesToCells([page([...savings(100)], 1), page([...forex(100)], 2)], { preferHeaders: [["Date", "Transaction Detail", "Txn CRN", "Balance"]] });
    expect(t.cells[t.headerRow!]![2]).toBe("Txn CRN");
    expect(body(t).filter((r) => /^\d\d-\d\d-\d{4}$/.test(r[0]!))).toHaveLength(3);
    expect(t.warnings).toEqual([]);
  });
  it("after the stop line a later page only continues the table by repeating its header", () => {
    const p1 = page([...savings(100)], 1);
    const p2 = page([...forex(100)], 2);
    const t = pdfPagesToCells([p1, p2]);
    expect(body(t).filter((r) => /^\d\d-\d\d-\d{4}$/.test(r[0]!))).toHaveLength(1);
    expect(t.warnings).toEqual([expect.stringMatching(/Page 2: 3 row\(s\) under another table/)]);
    const p3 = page([...header(100), it9("04-02-2020 UPI TO MERCHANT : CRED (2)", 24.5, 116, 200), it9("50.00", 440, 116, 30), it9("850.00", 540, 116, 33)], 3);
    const u = pdfPagesToCells([p1, p3]);
    expect(body(u).filter((r) => /^\d\d-\d\d-\d{4}$/.test(r[0]!)).map((r) => r[0])).toEqual(["03-02-2020", "04-02-2020"]);
  });
});

describe("header neighbours", () => {
  it("does not absorb a larger section title or a label/e-mail line into the header", () => {
    const items = [it9("Summary", 24.5, 84, 50, 11), it9("UPI ID:", 360, 213, 30), it9("someone@axisbank", 393, 213, 78), ...header(229), it9("03-02-2020 UPI TO MERCHANT : CRED (1)", 24.5, 245, 200), it9("100.00", 440, 245, 30), it9("900.00", 540, 245, 33)];
    const t = pdfPagesToCells([page(items)]);
    expect(t.cells[t.headerRow!]).toEqual(["Date", "Transaction Details", "Chq No.", "Withdrawal", "Deposits", "Balance"]);
  });
  it("splits header words printed too close to separate, where a signature word ends", () => {
    const items = [it9("Date", 24.5, 100, 20), it9("Transaction Details", 78.5, 100, 81), it9("Chq No. Withdrawal", 341, 100, 88), it9("Deposits", 481.1, 100, 36.5), it9("Balance", 539.2, 100, 33.8), it9("09-12-2019 DEBIT VIA SI TO- RD/1/A N OTHER", 24.5, 116, 240), it9("4,000.00", 433.1, 116, 37.1), it9("1,87,402.36", 522.7, 116, 50.3)];
    const t = pdfPagesToCells([page(items)], { preferHeaders: [SAVINGS] });
    expect(t.cells[t.headerRow!]).toEqual(["Date", "Transaction Details", "Chq No.", "Withdrawal", "Deposits", "Balance"]);
    expect(body(t)[0]).toEqual(["09-12-2019", "DEBIT VIA SI TO- RD/1/A N OTHER", "", "4,000.00", "", "1,87,402.36"]);
  });
});

describe("right-aligned amounts widen their column", () => {
  it("keeps a short '0.00' placeholder in Deposits although it ends past the midpoint to Balance", () => {
    // an earlier Axis layout: Deposits header at 405–441, Balance at 485; "0.00" ends at 474.5 like every deposit figure
    const hdr = [it9("Date", 35, 190, 20), it9("Transaction Details", 95, 190, 80), it9("Chq No.", 277, 190, 36), it9("Withdrawal", 325, 190, 50), it9("Deposits", 405, 190, 36), it9("Balance", 485, 190, 33)];
    const items = [
      ...hdr,
      it9("07-03-2017", 35, 216, 45),
      it9("IMPS TRANSFER FROM ID: 1", 95, 216, 110),
      it9("0.00", 376, 216, 18.5),
      it9("247.00", 446, 216, 28.5),
      it9("318,592.00", 522, 216, 44),
      it9("21-03-2017", 35, 241, 45),
      it9("ATM WITHDRAWAL : SOMEWHERE", 95, 241, 120),
      it9("6,000.00", 358, 241, 36.5),
      it9("0.00", 456, 241, 18.5),
      it9("312,592.00", 522, 241, 44),
    ];
    const rows = body(pdfPagesToCells([page(items)]));
    expect(rows).toEqual([
      ["07-03-2017", "IMPS TRANSFER FROM ID: 1", "", "0.00", "247.00", "318,592.00"],
      ["21-03-2017", "ATM WITHDRAWAL : SOMEWHERE", "", "6,000.00", "0.00", "312,592.00"],
    ]);
  });
});
