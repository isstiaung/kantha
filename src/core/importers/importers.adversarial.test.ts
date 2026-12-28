// Adversarial probes for the import pipeline and parsers.
// Each test began as a defect that was found and fixed, and keeps it from coming back.
import * as XLSX from "xlsx";
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { D } from "@/core/model/decimal";
import type { Grid } from "./types";
import type { ParseResult } from "./bespoke/types";
import { applyMapping } from "./generic/mapping";
import { parseDate } from "./generic/parse";
import { parseFile } from "./generic/parseFile";
import { findBuiltinPreset, matchBuiltinPreset, toColumnMapping } from "./presets/builtin";
import { zerodhaLedger } from "./zerodha/ledger";
import { parseLines } from "./cas/camsKfintech";
import { nsdlCdslCas } from "./cas/nsdlCdsl";
import { defaultsForParser, resolveInstrument, resolveInstruments } from "./resolve";
import { fixtureBytes } from "./bespoke/testing";

const bytes = (s: string) => new TextEncoder().encode(s);
const INFLOW = new Set(["DEPOSIT", "INTEREST", "DIVIDEND", "COUPON", "CARD_PAYMENT"]);
const OUTFLOW = new Set(["WITHDRAWAL", "FEE", "TAX", "CARD_SPEND"]);

describe("presets: matchBuiltinPreset ignores the account type", () => {
  it("hands a bank account's Date/Description/Amount CSV to the Amex card preset and flips every sign", () => {
    const grid: Grid = {
      headerRow: 0,
      headers: ["Date", "Description", "Amount", "Balance"],
      rows: [
        ["01/04/2024", "SALARY ACME PVT LTD", "50000.00", "60000.00"],
        ["02/04/2024", "UPI GROCERY MART", "-1250.00", "58750.00"],
      ],
    };
    const p = matchBuiltinPreset(grid, { accountType: "bank" });
    // A card preset must never be proposed for a bank account (with no match the column heuristic takes over).
    expect(p === null || p.accountType === "bank", `matched ${p?.id}`).toBe(true);
  });
});

describe("presets: direction-blind type rules flip the cash sign", () => {
  const bankGrid: Grid = {
    headerRow: 0,
    headers: ["Date", "Narration", "Chq./Ref.No.", "Value Dt", "Withdrawal Amt.", "Deposit Amt.", "Closing Balance"],
    rows: [
      ["01/04/24", "REFUND OF SMS CHARGES", "", "01/04/24", "", "59.00", "1,059.00"],
      ["02/04/24", "TDS REFUND FY23-24", "", "02/04/24", "", "5,000.00", "6,059.00"],
      ["03/04/24", "DIVIDEND INFOSYS LTD FY24 INTERIM", "", "03/04/24", "", "1,800.00", "7,859.00"],
    ],
  };

  it("books bank credits that mention CHARGES/TDS as FEE/TAX (cash goes DOWN on a credit)", () => {
    const preset = findBuiltinPreset("hdfc_savings")!;
    const { rows, errors } = applyMapping(bankGrid, toColumnMapping(preset, bankGrid, "INR"), { accountType: "bank" });
    expect(errors).toEqual([]);
    for (const r of rows) {
      // every row is a credit: whatever the type, the engine must add cash
      expect(INFLOW.has(r.type), `${r.narration} → ${r.type}`).toBe(true);
    }
  });

  it("books card debits that mention CASHBACK/REVERSAL/CRED as CARD_PAYMENT (cash goes UP on a spend)", () => {
    const cardGrid: Grid = {
      headerRow: 0,
      headers: ["Date", "Transaction Description", "Amount (in Rs.)"],
      rows: [
        ["22/05/2024", "CASHBACK REVERSAL", "250.00"],
        ["23/05/2024", "CRED STORE BANGALORE", "1,999.00"],
        ["24/05/2024", "AMAZON PAY INDIA MUMBAI", "6,499.00"],
      ],
    };
    const preset = findBuiltinPreset("hdfc_card")!;
    const { rows, errors } = applyMapping(cardGrid, toColumnMapping(preset, cardGrid, "INR"), { accountType: "credit_card" });
    expect(errors).toEqual([]);
    for (const r of rows) {
      // no Cr marker: every row is a spend, so the type must debit the card
      expect(OUTFLOW.has(r.type), `${r.narration} → ${r.type}`).toBe(true);
    }
  });
});

describe("zerodha ledger: classification order", () => {
  it("types 'Dividend received from INFY' as a DEPOSIT because the transfer regex runs first", async () => {
    const csv = [
      "particulars,posting_date,cost_center,voucher_type,debit,credit,net_balance",
      "Opening Balance,2024-01-01,,,0,0,0",
      "Funds added using UPI,2024-01-05,,Bank Receipts,0,50000,50000",
      "Dividend received from INFY,2024-02-10,,Journal Entry,0,500,50500",
    ].join("\n");
    const r = await zerodhaLedger.parse({ filename: "ledger.csv", bytes: bytes(csv) }, { accountCurrency: "INR" });
    const div = r.rows.find((x) => /Dividend/.test(x.narration ?? ""))!;
    expect(div).toBeDefined();
    expect(div.type).toBe("DIVIDEND");
    expect(div.instrumentRef).toEqual({ symbol: "INFY" });
  });
});

describe("cams/kfintech CAS: rejected and wrapped lines", () => {
  const mk = (text: string, i: number) => ({ page: 1, y: i * 10, text, items: [] });
  const fresh = (): ParseResult => ({ rows: [], warnings: [], checkpoints: [], instrumentsSeen: [] });

  it("books a rejected purchase (negative amount and units) as a second BUY, silently doubling the position", () => {
    const lines = [
      "Consolidated Account Statement",
      "01-Jan-2024 To 30-Jun-2024",
      "Folio No: 111 / 0 PAN: XXXXX0000X",
      "100XYZ-INF999Z09999-Some Fund - Growth (Advisor: DIRECT) Registrar : CAMS",
      "Opening Unit Balance: 0.000",
      "05-Jan-2024 Systematic Investment (1) - Instalment 1 of 36 4,999.75 39.123 127.7890 39.123",
      "05-Jan-2024 *** Stamp Duty *** 0.25",
      "09-Jan-2024 Purchase - Rejected (4,999.75) (39.123) 127.7890 0.000",
      "Closing Unit Balance: 0.000 NAV on 30-Jun-2024: INR 130.0000 Valuation on 30-Jun-2024: INR 0.00",
    ].map(mk);
    const result = fresh();
    parseLines(lines, "INR", result);
    let net = D(0);
    for (const r of result.rows) {
      if (r.type === "BUY") net = net.plus(r.quantity ?? 0);
      if (r.type === "SELL") net = net.minus(r.quantity ?? 0);
    }
    // The statement closes at 0.000 units and the parser's own running total agrees, so no warning is raised…
    expect(result.warnings.filter((w) => /closing units/.test(w))).toEqual([]);
    // …yet the emitted rows net to +39.123 units and −9,999.50 cash: the rejection was booked as another purchase.
    expect(net.toFixed(3)).toBe("0.000");
  });

  it("folds a repeated page-header line into the previous transaction's narration (hash changes with pagination)", () => {
    const lines = [
      "Consolidated Account Statement",
      "01-Jan-2024 To 30-Jun-2024",
      "Folio No: 111 / 0 PAN: XXXXX0000X",
      "100XYZ-INF999Z09999-Some Fund - Growth (Advisor: DIRECT) Registrar : CAMS",
      "Opening Unit Balance: 0.000",
      "05-Jan-2024 Purchase 1,000.00 10.000 100.0000 10.000",
      // page break: the next page repeats the statement title before the table continues
      "Consolidated Account Statement",
      "05-Feb-2024 Purchase 1,000.00 10.000 100.0000 20.000",
      "Closing Unit Balance: 20.000 NAV on 30-Jun-2024: INR 101.0000 Valuation on 30-Jun-2024: INR 2,020.00",
    ].map(mk);
    const result = fresh();
    parseLines(lines, "INR", result);
    expect(result.rows.map((r) => r.narration)).toEqual(["Purchase (folio 111/0, INF999Z09999)", "Purchase (folio 111/0, INF999Z09999)"]);
  });
});

describe("resolve: symbol match ignores instrument kind", () => {
  it("attaches EquityList option grants to the INDmoney equity that shares the ticker and currency", async () => {
    const { db, close } = await testDb();
    const equity = await resolveInstrument(db, { symbol: "SMPL", name: "Sample Corp" }, defaultsForParser("indmoney_us_stocks"), { source: "indmoney" });
    expect(equity.kind).toBe("equity");
    const grant = await resolveInstrument(
      db,
      { symbol: "SMPL", name: "Sample Corp" },
      defaultsForParser("equitylist_grants", { currency: "USD" }),
      { source: "equitylist" },
    );
    expect(grant.id).not.toBe(equity.id);
    expect(grant.kind).toBe("option_grant");
    close();
  });

  it("creates NSDL CAS mutual-fund folio holdings as ETFs", async () => {
    const { db, close } = await testDb();
    const r = await nsdlCdslCas.parse({ filename: "nsdl.pdf", bytes: fixtureBytes("cas", "nsdl_cas_like.pdf") }, { accountCurrency: "INR" });
    const folio = r.checkpoints.find((c) => c.instrumentRef?.isin === "INF123A01234")!;
    expect(folio.note).toMatch(/^folio/);
    const resolved = await resolveInstruments(db, r.instrumentsSeen, "nsdl_cdsl_cas");
    const inst = [...resolved.values()].find((i) => i.isin === "INF123A01234")!;
    expect(inst.kind).toBe("mf");
    close();
  });
});

describe("resolve: name match ignores an ISIN conflict", () => {
  it("links a reference carrying ISIN X to the existing row of the same name that carries ISIN Y", async () => {
    const { db, close } = await testDb();
    const d = defaultsForParser("cams_cas");
    const a = await resolveInstrument(db, { isin: "INF999Z09999", name: "Some Fund - Direct Plan - Growth" }, d, { source: "cas" });
    // Same name, different ISIN: a different security (or a re-issued one), never the same row.
    const b = await resolveInstrument(db, { isin: "INF111A01111", name: "Some Fund - Direct Plan - Growth" }, d, { source: "cas" });
    expect(b.id).not.toBe(a.id);
    expect(b.isin).toBe("INF111A01111");
    expect(a.isin).toBe("INF999Z09999");
    // the ISIN path is untouched
    expect((await resolveInstrument(db, { isin: "INF999Z09999" }, d, { source: "cas" })).id).toBe(a.id);
    close();
  });
});

describe("parseFile: true Excel date cells", () => {
  it("renders an unformatted date cell as m/d/yy and then reads it as DD/MM/YY (day and month swapped)", () => {
    const ws = XLSX.utils.aoa_to_sheet([
      ["Date", "Narration", "Debit", "Credit", "Balance"],
      [new Date(2024, 2, 12, 12), "UPI-GROCERY", "100.00", "", "900.00"],
    ]);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, "Sheet1");
    const xlsx = new Uint8Array(XLSX.write(wb, { type: "array", bookType: "xlsx" }) as ArrayBuffer);
    const grid = parseFile(xlsx, "statement.xlsx");
    const cell = grid.rows[0]![0]!;
    expect(parseDate(cell, "auto"), `cell text "${cell}"`).toBe("2024-03-12");
  });
});

describe("zerodha ledger: opening balance", () => {
  it("skips a non-zero Opening Balance line without warning that the ledger does not start from zero", async () => {
    const csv = [
      "particulars,posting_date,cost_center,voucher_type,debit,credit,net_balance",
      "Opening Balance,2024-04-01,,,0,0,12345.50",
      "Funds added using UPI,2024-04-05,,Bank Receipts,0,5000,17345.50",
    ].join("\n");
    const r = await zerodhaLedger.parse({ filename: "ledger.csv", bytes: bytes(csv) }, { accountCurrency: "INR" });
    expect(r.rows.map((x) => x.type)).toEqual(["DEPOSIT"]);
    // The CAS parser warns on a non-zero opening unit balance; the ledger must do the same for cash,
    // otherwise the 12,345.50 is only discovered as a reconciliation mismatch much later.
    expect(r.warnings.some((w) => /opening balance/i.test(w) && /₹12,345\.50/.test(w))).toBe(true);
  });
});
