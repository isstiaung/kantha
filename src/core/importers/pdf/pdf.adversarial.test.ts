// Adversarial probes for the geometry-based PDF table layer.
// Each test began as a defect that was found and fixed, and keeps it from coming back.
import { describe, expect, it } from "vitest";
import type { PdfPage, PdfTextItem } from "./extract";
import { pdfPagesToCells } from "./table";

/** One text run; width defaults to ~4.2pt per character at 8pt Helvetica. */
function it8(str: string, x: number, y: number, width = str.length * 4.2): PdfTextItem {
  return { str, x, y, width, fontSize: 8 };
}
function page(pageNumber: number, items: PdfTextItem[]): PdfPage {
  return { pageNumber, width: 600, height: 800, items };
}
/** Five-column bank layout: Date | Description | Withdrawal | Deposit | Balance. */
function header(y: number): PdfTextItem[] {
  return [it8("Date", 20, y), it8("Description", 80, y), it8("Withdrawal", 300, y), it8("Deposit", 380, y), it8("Balance", 460, y)];
}
function row(y: number, date: string, narr: string, w: string | null, d: string | null, bal: string): PdfTextItem[] {
  const out = [it8(date, 20, y), it8(narr, 80, y)];
  if (w) out.push(it8(w, 345 - w.length * 4.2, y));
  if (d) out.push(it8(d, 425 - d.length * 4.2, y));
  out.push(it8(bal, 505 - bal.length * 4.2, y));
  return out;
}
const cont = (y: number, text: string) => it8(text, 80, y);

describe("pdf table: wrapped narration that starts a new page", () => {
  it("absorbs the continuation line into the repeated header and loses it", () => {
    const p1 = page(1, [
      ...header(100),
      ...row(112, "01/04/2021", "UPI-SAMPLE PAYEE PAYMENT", "120.50", null, "1,000.00"),
      ...row(124, "02/04/2021", "SALARY", null, "50,000.00", "51,000.00"),
      ...row(136, "03/04/2021", "NEFT DR-UTIB0000123-A N", "500.00", null, "50,500.00"),
    ]);
    const p2 = page(2, [
      ...header(100),
      cont(112, "OTHER-TRANSFER TO AXIS"), // first body line of page 2 continues row 3
      ...row(124, "04/04/2021", "ATM WDL", "1,000.00", null, "49,500.00"),
    ]);
    const t = pdfPagesToCells([p1, p2]);
    expect(t.warnings).toEqual([]);
    const body = t.cells.slice(t.headerRow! + 1);
    expect(body).toHaveLength(4);
    expect(body[2]![1]).toMatch(/OTHER-TRANSFER TO AXIS$/);
  });
});

describe("pdf table: hard-wrap rule on the third wrapped line", () => {
  it("glues the third line of a soft-wrapped narration because the folded cell is already longer than the wrap length", () => {
    const hard1 = "ABCDEFGHIJKLMNOPQRSTUVWXYZABCDEFGHIJKLMNOPQR"; // 44 chars: the statement's wrap length
    const items = [
      ...header(100),
      ...row(112, "01/04/2021", hard1, "10.00", null, "990.00"),
      cont(124, "STUV"),
      ...row(136, "02/04/2021", "PAYMENT TO SOME MERCHANT NAME", null, "5.00", "995.00"), // 29 chars, cut at a space
      cont(148, "FOR THE MONTH OF APRIL TWO"), // 26 chars, cut at a space
      cont(160, "THOUSAND"),
    ];
    const t = pdfPagesToCells([page(1, items)]);
    const body = t.cells.slice(t.headerRow! + 1);
    expect(body).toHaveLength(2);
    expect(body[0]![1]).toBe(hard1 + "STUV");
    expect(body[1]![1]).toBe("PAYMENT TO SOME MERCHANT NAME FOR THE MONTH OF APRIL TWO THOUSAND");
  });
});

describe("pdf table: stop pattern on a wrapped narration line", () => {
  it("ends the page at a continuation line that happens to start with TOTAL, dropping every later row silently", () => {
    const items = [
      ...header(100),
      ...row(112, "01/04/2021", "UPI-PAYMENT TO", "100.00", null, "900.00"),
      cont(124, "TOTAL GAS STATION SAMPLEPUR"),
      ...row(136, "02/04/2021", "SALARY", null, "1,000.00", "1,900.00"),
      ...row(148, "03/04/2021", "ATM WDL", "500.00", null, "1,400.00"),
    ];
    const t = pdfPagesToCells([page(1, items)]);
    const body = t.cells.slice(t.headerRow! + 1);
    expect(body.map((r) => r[0])).toEqual(["01/04/2021", "02/04/2021", "03/04/2021"]);
    expect(body[0]![1]).toBe("UPI-PAYMENT TO TOTAL GAS STATION SAMPLEPUR");
  });
});

describe("pdf table: card statement with a summary block above the transaction table", () => {
  it("anchors the columns on the summary header (same score, higher on the page) and mis-buckets every transaction", () => {
    const items = [
      // summary block
      it8("Statement Date", 20, 100),
      it8("Payment Due Date", 150, 100),
      it8("Total Dues", 300, 100),
      it8("Minimum Amount Due", 450, 100),
      it8("14/03/2022", 20, 112),
      it8("03/04/2022", 150, 112),
      it8("26,677.50", 300, 112),
      it8("2,000.00", 450, 112),
      // transaction table
      it8("Date", 20, 160),
      it8("Transaction Description", 100, 160),
      it8("Amount (in Rs.)", 400, 160),
      it8("16/02/2022", 20, 172),
      it8("AMAZON PAY INDIA MUMBAI", 100, 172),
      it8("6,499.00", 440, 172),
      it8("19/02/2022", 20, 184),
      it8("SWIGGY SAMPLEPUR", 100, 184),
      it8("780.50", 440, 184),
    ];
    const t = pdfPagesToCells([page(1, items)]);
    expect(t.cells[t.headerRow!]).toEqual(["Date", "Transaction Description", "Amount (in Rs.)"]);
    const body = t.cells.slice(t.headerRow! + 1).filter((r) => r.some((c) => c !== ""));
    expect(body.map((r) => r[0])).toEqual(["16/02/2022", "19/02/2022"]);
  });
});
