// HDFC's account statement masks UPI handles with asterisks and wraps a narration at a fixed width, so a
// wrapped line can begin with "******" or be as short as "RED". Neither ends the table nor belongs to the date column.
import { describe, expect, it } from "vitest";
import type { PdfTextItem } from "./extract";
import { pdfPagesToCells } from "./table";
import { headerSignatures, matchBuiltinPreset } from "../presets";
import type { Grid } from "../types";

const fs = 7;
const w = (s: string): number => Math.round(s.length * 4.1);
const t = (str: string, x: number, y: number): PdfTextItem => ({ str, x, y, width: w(str), fontSize: fs });
const page = (items: PdfTextItem[], pageNumber: number) => ({ pageNumber, width: 630, height: 842, items });

const HEADER = (y: number) => [t("Date", 40, y), t("Narration", 144, y), t("Chq./Ref.No.", 284, y), t("Value Dt", 362, y), t("Withdrawal Amt.", 405, y), t("Deposit Amt.", 491, y), t("Closing Balance", 564, y)];
/** Lines are evenly spaced, as the statement prints them: a row's last wrapped line is as near the next row as its own. */
const PITCH = 17.2;
/** One row as the statement prints it: date and amounts on the first line, the narration wrapped under it. */
function row(y: number, date: string, narr: string[], out: string, inn: string, bal: string): PdfTextItem[] {
  const items = [t(date, 34, y), t(narr[0]!, 68, y), t("0000600000000001", 293, y), t(date, 362, y), t(bal, 591, y)];
  if (out) items.push(t(out, 448, y));
  if (inn) items.push(t(inn, 526, y));
  narr.slice(1).forEach((line, i) => items.push(t(line, 68, y + PITCH * (i + 1))));
  return items;
}
/** The bank cuts a narration every 40 characters, mid-word or not. */
const cut = (narr: string): string[] => narr.match(/.{1,40}/g)!;
const N = {
  fastag: "UPI-SAMPLETAG STORE ONE-*******AB01@SMPLB-SMPL0000001-600000000001-PAYMENT ON BILL",
  metro: "UPI-SAMPLE RAIL TRAVEL C-*********************.ABC@SMPLBANK-SMPL0000002-600000000002-PAYMENT TO SAMPLER",
  someone: "UPI-SOMEONE-******0042@SMPLPY-SMPL0000003-600000000003-UPI",
  shop: "UPI-A SHOP WITH A NAME-*********CD07@SMPLB0SAMPLEX-600000000004-UPI",
  neft: "NEFT CR-SMPL0000004-SAMPLE TRADERS AND GENERAL SUPPLY STORES OF EXAMPLE-A HOLDER NAME-SMPH600000000005",
  another: "UPI-ANOTHER SHOP NAME-**************@SPB***BUPI-SMPL0SPBUPI-600000000006-600000000006-UPI",
  last: "UPI-LAST SHOP ON THE PAGE-***************12@SPB-SMPL0SPBUPI-600000000007-UPI",
};
/** Rows one under another from `top`, each taking as many lines as its narration has. */
function rows(top: number, list: [string, string[], string, string, string][]): PdfTextItem[] {
  let y = top;
  const out: PdfTextItem[] = [];
  for (const [date, narr, o, i, bal] of list) {
    out.push(...row(y, date, narr, o, i, bal));
    y += PITCH * narr.length;
  }
  return out;
}
/** The block every page opens with: only the page number changes. */
const TOP = (n: number) => [
  t(`Page No .: ${n}`, 292, 25), t("Statement of account", 514, 25),
  t("Account Branch : A BRANCH", 340, 59), t("City", 340, 94), t(": A CITY", 397, 94),
  t("OD Limit", 340, 120), t(": 0", 397, 120), t("Currency : INR", 431, 120),
  t("A/C Open Date", 340, 154), t(": 07/06/2016", 397, 154),
  t("Statement From : 01/02/2024", 34, 222), t("To : 29/02/2024", 158, 222),
];
const FOOTER = [t("HDFC-LIKE BANK LIMITED", 28, 792), t("*Closing balance includes funds earmarked for hold and uncleared funds", 28, 801), t("this statement.", 28, 817)];

const p1 = page(
  [
    ...TOP(1),
    ...HEADER(240),
    ...rows(257.9, [
      ["05/02/24", cut(N.fastag), "850.00", "", "71,055.30"],
      ["05/02/24", cut(N.metro), "340.00", "", "70,715.30"],
      ["05/02/24", cut(N.someone), "218.46", "", "70,496.84"],
      ["06/02/24", cut(N.shop), "25.00", "", "70,471.84"],
      // its last line opens page 2
      ["11/02/24", cut(N.neft).slice(0, 2), "", "915.00", "71,386.84"],
    ]),
    ...FOOTER,
  ],
  1,
);
// the second page repeats no table header
const p2 = page(
  [
    ...TOP(2),
    // the page opens with the short tail of a row from the page before
    t(cut(N.neft)[2]!, 68, 238),
    ...rows(255.2, [["12/02/24", cut(N.another), "61.84", "", "71,325.00"], ["12/02/24", cut(N.last), "0.00", "", "71,325.00"]]),
    ...FOOTER,
  ],
  2,
);

// the last page holds only the summary and the generation stamp
const p3 = page(
  [
    ...TOP(3),
    t("STATEMENT SUMMARY :-", 68, 255),
    t("Opening Balance", 132, 265), t("Dr Count", 290, 265), t("Cr Count", 361, 265), t("Debits", 425, 265), t("Credits", 501, 265), t("Closing Bal", 572, 265),
    t("71,905.30", 144, 277), t("5", 302, 277), t("1", 373, 277), t("1,495.30", 415, 277), t("915.00", 493, 277), t("71,325.00", 574, 277),
    t("Generated On: 04-MAR-2024 10:15:00", 77, 335), t("Requesting Branch Code: 0001", 441, 335),
    t("This is a computer generated statement and does", 475, 470), t("not require signature.", 475, 487),
    ...FOOTER,
  ],
  3,
);

describe("full pages: the footer sits one line under the last row", () => {
  // each page's table runs to y = 771 and the footer block begins at 792, within a wrapped line's reach of it
  const top = 771 - PITCH * 5;
  const one = cut(N.fastag); // three lines
  const two = cut(N.someone); // two lines
  const f1 = page([...TOP(1), ...HEADER(240), ...rows(top, [["21/05/23", one, "600.00", "", "900.00"], ["22/05/23", [...cut(N.neft).slice(0, 2), "x"].slice(0, 2), "", "100.00", "1,000.00"]]), ...FOOTER], 1);
  // page 1 ends on the first two lines of a row; its third opens page 2. Page 2 ends on a row's short tail.
  const f2 = page([...TOP(2), t(cut(N.neft)[2]!, 68, 238), ...rows(771 - PITCH * 4, [["23/05/23", two, "10.00", "", "990.00"], ["24/05/23", one, "90.00", "", "900.00"]]), ...FOOTER], 2);
  const f3 = page([...TOP(3), t("STATEMENT SUMMARY :-", 68, 255), ...FOOTER], 3);
  const r = pdfPagesToCells([f1, f2, f3], { preferHeaders: headerSignatures("bank") });
  const body = r.cells.slice(r.headerRow! + 1);

  it("keeps the footer out of the last row's narration and gives the page-top tail to the row above", () => {
    expect(body.map((c) => c[1])).toEqual([N.fastag, N.neft, N.someone, N.fastag]);
    expect(body.map((c) => c[0])).toEqual(["21/05/23", "22/05/23", "23/05/23", "24/05/23"]);
  });
});

describe("a statement that masks UPI handles with asterisks", () => {
  const r = pdfPagesToCells([p1, p2, p3], { preferHeaders: headerSignatures("bank") });
  const body = r.cells.slice(r.headerRow! + 1);

  it("reads every row: a wrapped line that begins with asterisks does not end the table", () => {
    expect(body.map((c) => c[0])).toEqual(["05/02/24", "05/02/24", "05/02/24", "06/02/24", "11/02/24", "12/02/24", "12/02/24"]);
    expect(body.map((c) => c.at(-1))).toEqual(["71,055.30", "70,715.30", "70,496.84", "70,471.84", "71,386.84", "71,325.00", "71,325.00"]);
  });

  it("puts every wrapped line back on its own row, whole: short tails, tails over a page break, lines that begin inside a mask", () => {
    // the shapes this is about: a three-letter tail, a line of nothing but a mask's tail, one asterisk left over
    expect(cut(N.fastag).at(-1)).toBe("LL");
    expect(cut(N.metro)[1]).toMatch(/^\*{6}\.ABC/);
    expect(cut(N.another)[1]).toMatch(/^\*{3}BUPI/);
    expect(cut(N.last)[1]).toMatch(/^\*12@SPB/);
    expect(cut(N.neft)[2]).toMatch(/^ NAME-/);
    expect(body.map((c) => c[1])).toEqual([N.fastag, N.metro, N.someone, N.shop, N.neft, N.another, N.last]);
  });

  it("still ends at the statement summary, and reads the bank's own header", () => {
    expect(r.cells[r.headerRow!]).toEqual(["Date", "Narration", "Chq./Ref.No.", "Value Dt", "Withdrawal Amt.", "Deposit Amt.", "Closing Balance"]);
    expect(matchBuiltinPreset({ headers: r.cells[r.headerRow!]! } as Grid, { accountType: "bank" })?.id).toBe("hdfc_savings");
    expect(r.cells.slice(r.headerRow! + 1).flat().join(" ")).not.toMatch(/Dr Count|71,905\.30|Generated|signature|Page No/);
    // nothing but the narration picks up wrapped text
    for (const c of body) expect([c[0], c[3], c[4], c[5], c[6]].join("|")).toMatch(/^\d\d\/\d\d\/\d\d\|\d\d\/\d\d\/\d\d\|[\d,.]*\|[\d,.]*\|[\d,.]+$/);
  });
});


describe("what the rules above must leave alone (found by re-reading the statements already imported)", () => {
  // a card table that wraps a date's year under it, in a statement whose first page prints a bare number above the table
  const head = (y: number) => [t("Date", 30, y), t("Transaction Details", 90, y), t("Withdrawal", 330, y), t("Deposit", 410, y), t("Balance", 490, y)];
  const line = (y: number, date: string, narr: string, out: string, bal: string) => [t(date, 30, y), t(narr, 90, y), t(out, 345, y), t(bal, 485, y), t("19", 30, y + 12)];
  const a = page([t("Customer statement", 30, 30), t("7", 300, 30), ...head(100), ...line(120, "07-02-20", "Purchase at a shop", "31.00", "969.00"), ...line(150, "08-02-20", "Purchase at a cafe", "4.60", "964.40")], 1);
  const b = page([t("Customer statement", 30, 30), t("8", 300, 30), ...head(100), ...line(120, "17-02-20", "Purchase at a store", "12.10", "952.30"), ...line(150, "18-02-20", "Purchase online", "45.00", "907.30")], 2);

  it("a bare number on a later page is not page furniture because another bare number stood above the table on page 1", () => {
    const r = pdfPagesToCells([a, b]);
    expect(r.cells.slice(r.headerRow! + 1).map((c) => c[0])).toEqual(["07-02-20 19", "08-02-20 19", "17-02-20 19", "18-02-20 19"]);
  });

  it("a line that opens a page outside the narration column is not taken as the tail of the row before", () => {
    // page 2 repeats no header; it opens with a note under the money columns, then a row with a wrapped narration
    const p1 = page([...TOP(1), ...HEADER(240), ...rows(257.9, [["21/05/23", cut(N.fastag), "600.00", "", "900.00"]]), ...FOOTER], 1);
    const p2 = page([...TOP(2), t("CR", 448, 238), ...rows(255.2, [["22/05/23", cut(N.someone), "10.00", "", "890.00"]]), ...FOOTER], 2);
    const r = pdfPagesToCells([p1, p2], { preferHeaders: headerSignatures("bank") });
    const body = r.cells.slice(r.headerRow! + 1);
    expect(body[0]).toEqual(["21/05/23", N.fastag, "0000600000000001", "21/05/23", "600.00", "", "900.00"]);
  });
});

describe("a fixed-width piece the cell is too narrow for is wrapped again at its space", () => {
  // the bank cuts at 40 characters; the second piece ("MITED-SAMPLEFIRSTNAMELONGER SAMPLESURNAMEX") does not fit the cell, so the PDF breaks
  // it at its space, and the piece after it begins mid-word under a short line
  const payer = "NEFT CR-SMPL0000001-SAMPLEONE SERVICES LIMITED-SAMPLEFIRSTNAMELONGER SAMPLESURNAMEX-SMPLG60000000008";
  const pieces = cut(payer);
  const [first, second] = [pieces[1]!.slice(0, pieces[1]!.indexOf(" ")), pieces[1]!.slice(pieces[1]!.indexOf(" ") + 1)];
  const lines = [pieces[0]!, first, second, ...pieces.slice(2)];

  it("the pieces are what the test means them to be", () => {
    expect(pieces[1]).toHaveLength(40);
    expect(pieces[1]).toContain(" ");
    expect(lines).toHaveLength(4);
  });

  it("the line after the re-wrapped piece is glued on: the two lines and their space are the 40 characters", () => {
    const p = page([...TOP(1), ...HEADER(240), ...rows(257.9, [["12/11/26", lines, "", "38,275.00", "38,375.00"], ["12/11/26", cut(N.someone), "85.00", "", "38,290.00"], ["13/11/26", cut(N.fastag), "600.00", "", "37,690.00"]]), ...FOOTER], 1);
    const r = pdfPagesToCells([p], { preferHeaders: headerSignatures("bank") });
    const body = r.cells.slice(r.headerRow! + 1);
    expect(body.map((c) => c[1])).toEqual([payer, N.someone, N.fastag]);
  });

  it("a short line that is a whole soft-wrapped thought keeps its space", () => {
    // 25 + 1 + 13 = 39, not the width: the next line is a new word
    const soft = ["NEFT CR-SMPL0000001-SAMPLEONE SERVICES LI", "MITED-SAMPLEFIRSTNAMELONG", "SAMPLESURNAME", "REF PAYMENT"];
    const p = page([...TOP(1), ...HEADER(240), ...rows(257.9, [["12/11/26", soft, "", "38,275.00", "38,375.00"], ["12/11/26", cut(N.someone), "85.00", "", "38,290.00"], ["13/11/26", cut(N.fastag), "600.00", "", "37,690.00"]]), ...FOOTER], 1);
    const r = pdfPagesToCells([p], { preferHeaders: headerSignatures("bank") });
    expect(r.cells[r.headerRow! + 1]![1]).toBe("NEFT CR-SMPL0000001-SAMPLEONE SERVICES LIMITED-SAMPLEFIRSTNAMELONG SAMPLESURNAME REF PAYMENT");
  });
});
