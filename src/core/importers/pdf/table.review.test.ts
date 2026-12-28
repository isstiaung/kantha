// pdfPagesToCells edge cases across layouts.
import { describe, expect, it } from "vitest";
import type { PdfTextItem } from "./extract";
import { pdfPagesToCells } from "./table";

const fs = 8;
const t = (str: string, x: number, y: number, width: number, fontSize = fs): PdfTextItem => ({ str, x, y, width, fontSize });
const page = (items: PdfTextItem[], pageNumber: number) => ({ pageNumber, width: 595, height: 842, items });
const body = (r: ReturnType<typeof pdfPagesToCells>) => r.cells.slice(r.headerRow! + 1);
const dated = (r: ReturnType<typeof pdfPagesToCells>) => body(r).filter((row) => /^\d\d\/\d\d\/\d{4}$/.test(row[0]!)).map((row) => row[0]);

const HEADER = (y: number) => [t("Date", 30, y, 18), t("Narration", 90, y, 40), t("Withdrawal", 330, y, 45), t("Deposit", 410, y, 32), t("Balance", 490, y, 32)];
const ROW = (y: number, date: string, narr: string, w: string, d: string, bal: string) => [t(date, 30, y, 40), t(narr, 90, y, 120), ...(w ? [t(w, 345, y, 30)] : []), ...(d ? [t(d, 412, y, 30)] : []), t(bal, 485, y, 37)];

describe("continuation page without a repeated header that also starts a summary block", () => {
  it("keeps the table rows above the summary's own header line", () => {
    const p1 = page([...HEADER(100), ...ROW(115, "01/03/2024", "UPI ONE", "100.00", "", "900.00"), ...ROW(130, "02/03/2024", "UPI TWO", "100.00", "", "800.00")], 1);
    // page 2 repeats no table header (HDFC style); the summary block's header has "Date" and money words
    const p2 = page(
      [
        ...ROW(60, "03/03/2024", "UPI THREE", "100.00", "", "700.00"),
        ...ROW(75, "04/03/2024", "SALARY", "", "5,000.00", "5,700.00"),
        t("STATEMENT SUMMARY", 30, 100, 90),
        t("Statement Date", 30, 115, 60), t("Opening Balance", 150, 115, 60), t("Debits", 330, 115, 30), t("Credits", 410, 115, 30), t("Closing Balance", 480, 115, 60),
        t("31/03/2024", 30, 130, 40), t("1,000.00", 150, 130, 35), t("300.00", 345, 130, 30), t("5,000.00", 412, 130, 30), t("5,700.00", 485, 130, 37),
      ],
      2,
    );
    const r = pdfPagesToCells([p1, p2]);
    expect(dated(r)).toEqual(["01/03/2024", "02/03/2024", "03/03/2024", "04/03/2024"]);
  });
});

describe("header word splitting on another bank's two-word headers", () => {
  it("does not cut 'Posting Date' or 'Available Balance' apart because some preset has a 'Date' or 'Balance' column", async () => {
    const { headerSignatures } = await import("../presets");
    const items = [
      t("Posting Date", 30, 100, 50), t("Description", 110, 100, 48), t("Debit", 330, 100, 22), t("Credit", 410, 100, 25), t("Available Balance", 470, 100, 70),
      t("01/03/2024", 30, 115, 40), t("UPI ONE", 110, 115, 40), t("100.00", 322, 115, 30), t("900.00", 503, 115, 37),
      t("02/03/2024", 30, 130, 40), t("SALARY", 110, 130, 40), t("5,000.00", 405, 130, 30), t("5,900.00", 503, 130, 37),
    ];
    // what ImportPage passes for a bank account: every bank preset's signature
    const r = pdfPagesToCells([page(items, 1)], { preferHeaders: headerSignatures("bank") });
    expect(r.cells[r.headerRow!]).toEqual(["Posting Date", "Description", "Debit", "Credit", "Available Balance"]);
    expect(body(r)[0]).toEqual(["01/03/2024", "UPI ONE", "100.00", "", "900.00"]);
  });
});

describe("first complete table vs the statement's own multi-page table", () => {
  it("a short summary table that ends in 'Total' above the real table does not displace it", () => {
    const small = [t("Date", 30, 60, 18), t("Description", 90, 60, 45), t("Amount", 490, 60, 30), t("15/02/2024", 30, 72, 40), t("PAYMENT RECEIVED - THANK YOU", 90, 72, 120), t("1,000.00", 485, 72, 37), t("Total", 30, 84, 20), t("1,000.00", 485, 84, 37)];
    const p1 = page([...small, ...HEADER(110), ...ROW(125, "01/03/2024", "UPI ONE", "100.00", "", "900.00"), ...ROW(140, "02/03/2024", "UPI TWO", "100.00", "", "800.00")], 1);
    const p2 = page([...HEADER(40), ...ROW(55, "03/03/2024", "UPI THREE", "100.00", "", "700.00"), ...ROW(70, "04/03/2024", "UPI FOUR", "100.00", "", "600.00")], 2);
    const r = pdfPagesToCells([p1, p2]);
    expect(r.cells[r.headerRow!]).toEqual(["Date", "Narration", "Withdrawal", "Deposit", "Balance"]);
    expect(dated(r)).toEqual(["01/03/2024", "02/03/2024", "03/03/2024", "04/03/2024"]);
  });
});

describe("centred first row right under the header", () => {
  it("the first row's top narration line is not absorbed into the header", () => {
    const s = 7;
    const hdr = [t("Date", 28, 100, 18, s), t("Narration", 74, 100, 36, s), t("Withdrawal Amount", 404, 100, 60, s), t("Deposit Amount", 468, 100, 50, s), t("Closing Balance", 528, 100, 55, s)];
    const items = [
      ...hdr,
      // two-line narration centred on the date line, as HDFC prints it: text at 110 and 120, date/amounts at 115
      t("DEBIT CARD ANNUAL FEE-NOV-2017 211117-MI", 74, 110, 180, s),
      t("24/11/2017", 28, 115, 40, s), t("590.00", 430, 115, 30, s), t("0.00", 490, 115, 25, s), t("310.00", 540, 115, 40, s),
      t("R2100000000001", 74, 120, 60, s),
      t("05/12/2017", 28, 132, 40, s), t("POS GOOGLE *TEMPORAR", 74, 132, 180, s), t("1.00", 430, 132, 30, s), t("0.00", 490, 132, 25, s), t("309.00", 540, 132, 40, s),
    ];
    const r = pdfPagesToCells([page(items, 1)]);
    expect(r.cells[r.headerRow!]).toEqual(["Date", "Narration", "Withdrawal Amount", "Deposit Amount", "Closing Balance"]);
    expect(body(r)[0]![1]).toMatch(/^DEBIT CARD ANNUAL FEE/);
  });
});
