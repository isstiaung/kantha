import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { applyMapping, suggestMapping } from "../generic/mapping";
import { loadGrid } from "../loadGrid";
import { extractPdfPages, PdfPasswordError } from "./extract";
import { pdfPagesToCells } from "./table";

const dir = join(process.cwd(), "fixtures", "hdfc");
const plain = new Uint8Array(readFileSync(join(dir, "hdfc_savings_like.pdf")));
const encrypted = new Uint8Array(readFileSync(join(dir, "hdfc_savings_like_encrypted.pdf")));
const expected = JSON.parse(readFileSync(join(dir, "hdfc_savings_like.expected.json"), "utf8")) as {
  password: string;
  openingBalance: number;
  rows: { date: string; narration: string; ref: string; withdrawal: string | null; deposit: string | null; balance: string }[];
};

describe("pdf extract", () => {
  it("returns positioned items per page in top-down coordinates", async () => {
    const pages = await extractPdfPages(plain);
    expect(pages.length).toBeGreaterThanOrEqual(2);
    const first = pages[0]!;
    expect(first.width).toBeCloseTo(595.28, 0);
    const bank = first.items.find((i) => i.str.startsWith("HDFC-LIKE"));
    expect(bank).toBeDefined();
    expect(bank!.y).toBeLessThan(40); // near the top
    expect(bank!.fontSize).toBeCloseTo(9, 0);
  });

  it("asks for a password on an encrypted file and rejects a wrong one", async () => {
    await expect(extractPdfPages(encrypted)).rejects.toMatchObject({ name: "PdfPasswordError", reason: "needed" });
    await expect(extractPdfPages(encrypted, { password: "nope" })).rejects.toMatchObject({ name: "PdfPasswordError", reason: "incorrect" });
    const pages = await extractPdfPages(encrypted, { password: expected.password });
    expect(pages.length).toBeGreaterThanOrEqual(2);
    expect(new PdfPasswordError("needed")).toBeInstanceOf(Error);
  });

  it("does not consume the caller's buffer", async () => {
    const copy = new Uint8Array(plain);
    await extractPdfPages(copy);
    expect(copy.byteLength).toBe(plain.byteLength);
    expect(copy[0]).toBe(0x25);
  });
});

describe("pdf table → cells", () => {
  it("finds the header, drops repeated page headers/footers, folds wrapped narrations", async () => {
    const pages = await extractPdfPages(plain);
    const t = pdfPagesToCells(pages);
    expect(t.warnings).toEqual([]);
    expect(t.headerRow).toBeDefined();
    const header = t.cells[t.headerRow!]!;
    expect(header).toEqual(["Date", "Narration", "Chq./Ref.No.", "Value Dt", "Withdrawal Amt.", "Deposit Amt.", "Closing Balance"]);

    const body = t.cells.slice(t.headerRow! + 1);
    // Every body row is a transaction: no leftover continuation lines, no summary block, no page footers.
    expect(body.length).toBe(expected.rows.length);
    body.forEach((row, i) => {
      const e = expected.rows[i]!;
      expect(row[0], `row ${i} date`).toBe(e.date);
      expect(row[1], `row ${i} narration`).toBe(e.narration);
      expect(row[2], `row ${i} ref`).toBe(e.ref);
    });
    const flat = t.cells.flat().join(" ");
    expect(flat).not.toMatch(/STATEMENT SUMMARY/);
    expect(flat).not.toMatch(/Page 2/);
    expect(flat).not.toMatch(/computer generated/);
    // preamble is preserved above the header
    expect(t.cells.slice(0, t.headerRow!).flat().join(" ")).toMatch(/Account No : 50100XXXXXX1234/);
  });

  it("passes through a PDF without a table as text lines", () => {
    const t = pdfPagesToCells([
      {
        pageNumber: 1,
        width: 600,
        height: 800,
        items: [
          { str: "Hello", x: 10, y: 50, width: 30, fontSize: 10 },
          { str: "world", x: 45, y: 50, width: 30, fontSize: 10 },
          { str: "Second line", x: 10, y: 70, width: 60, fontSize: 10 },
        ],
      },
    ]);
    expect(t.headerRow).toBeUndefined();
    expect(t.cells).toEqual([["Hello world"], ["Second line"]]);
    expect(t.warnings[0]).toMatch(/No table header/);
  });

  it("attaches a wrapped first line to the row below when the date is vertically centred (HDFC layout)", () => {
    const fs = 7;
    const header = [
      { str: "Date", x: 28, y: 100, width: 18, fontSize: fs },
      { str: "Narration", x: 74, y: 100, width: 36, fontSize: fs },
      { str: "Withdrawal Amount", x: 404, y: 100, width: 60, fontSize: fs },
      { str: "Deposit Amount", x: 468, y: 100, width: 50, fontSize: fs },
      { str: "Closing Balance", x: 528, y: 100, width: 55, fontSize: fs },
    ];
    const row = (y: number, date: string, narr: string, w: string, d: string, bal: string) => [
      { str: date, x: 28, y, width: 40, fontSize: fs },
      { str: narr, x: 74, y, width: 180, fontSize: fs },
      { str: w, x: 430, y, width: 30, fontSize: fs },
      { str: d, x: 490, y, width: 25, fontSize: fs },
      { str: bal, x: 540, y, width: 40, fontSize: fs },
    ];
    const items = [
      ...header,
      ...row(112, "09/05/2016", "SINGLE LINE ROW ONE", "100.00", "0.00", "900.00"),
      // two-line narration: text lines at 122 and 132, date/amounts centred at 127
      { str: "DEBIT CARD ANNUAL FEE-MAY-2016 240516-MI", x: 74, y: 122, width: 180, fontSize: fs },
      ...row(127, "26/05/2016", "", "590.00", "0.00", "310.00"),
      { str: "R1600000000001", x: 74, y: 132, width: 60, fontSize: fs },
      ...row(144, "14/06/2016", "POS GOOGLE *TEMPORAR", "1.00", "0.00", "309.00"),
    ];
    const t = pdfPagesToCells([{ pageNumber: 1, width: 600, height: 800, items }]);
    const body = t.cells.slice(t.headerRow! + 1);
    // the first line reaches the column's full width, so it was cut mid-word: "MI" + "R2100…" is the reference number
    expect(body.map((r) => r[1])).toEqual(["SINGLE LINE ROW ONE", "DEBIT CARD ANNUAL FEE-MAY-2016 240516-MIR1600000000001", "POS GOOGLE *TEMPORAR"]);
    expect(body.map((r) => r[0])).toEqual(["09/05/2016", "26/05/2016", "14/06/2016"]);
    expect(body[1]![2]).toBe("590.00");
  });

  it("absorbs two-line headers and assigns right-aligned amounts to their column", () => {
    const items = [
      // header line 1 and 2 (wrapped words)
      { str: "Date", x: 20, y: 100, width: 20, fontSize: 8 },
      { str: "Description", x: 80, y: 100, width: 50, fontSize: 8 },
      { str: "Withdrawal", x: 300, y: 100, width: 45, fontSize: 8 },
      { str: "Deposit", x: 380, y: 100, width: 35, fontSize: 8 },
      { str: "Balance", x: 460, y: 100, width: 35, fontSize: 8 },
      { str: "Amt.", x: 300, y: 110, width: 18, fontSize: 8 },
      { str: "Amt.", x: 380, y: 110, width: 18, fontSize: 8 },
      // data row, amounts right-aligned near the right edge of their column
      { str: "01/04/2021", x: 20, y: 125, width: 45, fontSize: 8 },
      { str: "SALARY", x: 80, y: 125, width: 30, fontSize: 8 },
      { str: "1,00,000.00", x: 395, y: 125, width: 45, fontSize: 8 },
      { str: "2,50,000.00", x: 465, y: 125, width: 45, fontSize: 8 },
    ];
    const t = pdfPagesToCells([{ pageNumber: 1, width: 600, height: 800, items }]);
    expect(t.headerRow).toBe(0);
    expect(t.cells[0]).toEqual(["Date", "Description", "Withdrawal Amt.", "Deposit Amt.", "Balance"]);
    expect(t.cells[1]).toEqual(["01/04/2021", "SALARY", "", "1,00,000.00", "2,50,000.00"]);
  });
});

describe("loadGrid + generic mapping on the PDF", () => {
  it("auto-maps the HDFC-like PDF and reproduces every transaction and balance", async () => {
    const { grid, kind, warnings } = await loadGrid(plain, "hdfc_savings_like.pdf");
    expect(kind).toBe("pdf");
    expect(warnings).toEqual([]);
    const mapping = suggestMapping(grid, { accountType: "bank", currency: "INR" });
    expect(mapping.date).toBe("Date");
    expect(mapping.dateFormat).toBe("DD/MM/YY");
    expect(mapping.amount).toEqual({ mode: "debit_credit", debit: "Withdrawal Amt.", credit: "Deposit Amt." });
    expect(mapping.balance).toBe("Closing Balance");
    expect(mapping.narration).toBe("Narration");

    const { rows, errors } = applyMapping(grid, mapping, { accountType: "bank" });
    expect(errors).toEqual([]);
    expect(rows.length).toBe(expected.rows.length);
    rows.forEach((r, i) => {
      const e = expected.rows[i]!;
      const [dd, mm, yy] = e.date.split("/");
      expect(r.tradeDate).toBe(`20${yy}-${mm}-${dd}`);
      expect(r.type).toBe(e.withdrawal !== null ? "WITHDRAWAL" : "DEPOSIT");
      expect(r.amount.toFixed(2)).toBe(e.withdrawal ?? e.deposit);
      expect(r.balance?.toFixed(2)).toBe(e.balance);
      expect(r.narration).toBe(e.narration);
    });
  });

  it("honours an explicit header row and password through loadGrid", async () => {
    await expect(loadGrid(encrypted, "x.pdf")).rejects.toBeInstanceOf(PdfPasswordError);
    const { grid } = await loadGrid(encrypted, "x.pdf", { password: expected.password });
    expect(grid.headers[0]).toBe("Date");
    expect(grid.rows.length).toBe(expected.rows.length);
  });
});

describe("extraction cache", () => {
  it("parses the same bytes once and forgets a failed password", async () => {
    const a = extractPdfPages(plain);
    expect(extractPdfPages(plain)).toBe(a);
    expect(extractPdfPages(new Uint8Array(plain))).not.toBe(a);
    await expect(extractPdfPages(encrypted, { password: "wrong" })).rejects.toBeInstanceOf(PdfPasswordError);
    await expect(extractPdfPages(encrypted, { password: expected.password })).resolves.toHaveLength((await a).length);
  });
});
