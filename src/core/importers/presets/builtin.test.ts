import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it, expect } from "vitest";
import { fromAddOn } from "@/addons/install";
import type { AccountType, TransactionType } from "@/core/model/enums";
import { applyMapping } from "../generic/mapping";
import { parseFile } from "../generic/parseFile";
import { loadGrid } from "../loadGrid";
import type { Grid } from "../types";
import { BANK_TYPE_RULES, BUILTIN_PRESETS, findBuiltinPreset, matchBuiltinPreset, normaliseHeader, toColumnMapping } from "./builtin";

/** The app's own layouts: an add-on's have their fixtures with it. */
const OWN = BUILTIN_PRESETS.filter((p) => !fromAddOn(p));
const fixturesDir = join(process.cwd(), "fixtures");
const bytes = (rel: string) => new Uint8Array(readFileSync(join(fixturesDir, rel)));
const gridOf = (rel: string) => parseFile(bytes(rel), rel.split("/").pop()!);

interface Case {
  preset: string;
  accountType: AccountType;
  currency: string;
  expected: [TransactionType, string, string][]; // type, amount, tradeDate
}

const CASES: Record<string, Case> = {
  "presets/hdfc_savings_pdf.csv": {
    preset: "hdfc_savings_pdf",
    accountType: "bank",
    currency: "INR",
    expected: [
      ["WITHDRAWAL", "1250", "2024-04-01"],
      ["DEPOSIT", "10000", "2024-04-05"],
      ["INTEREST", "1234.56", "2024-04-12"],
      ["TAX", "123.45", "2024-04-15"],
      ["FEE", "17.7", "2024-04-20"],
      ["DIVIDEND", "1800", "2024-04-22"],
    ],
  },
  "presets/axis_savings_pdf.csv": {
    preset: "axis_savings_pdf",
    accountType: "bank",
    currency: "INR",
    expected: [
      ["INTEREST", "2746", "2020-01-01"],
      ["DEPOSIT", "23475", "2020-01-06"],
      ["WITHDRAWAL", "1750", "2020-01-09"],
      ["WITHDRAWAL", "2416.19", "2020-01-13"],
      ["DEPOSIT", "3140", "2020-01-21"],
    ],
  },
  "presets/hdfc_savings.csv": {
    preset: "hdfc_savings",
    accountType: "bank",
    currency: "INR",
    expected: [
      ["WITHDRAWAL", "1250", "2024-04-01"],
      ["DEPOSIT", "10000", "2024-04-05"],
      ["INTEREST", "1234.56", "2024-04-12"],
      ["TAX", "123.45", "2024-04-15"],
      ["FEE", "17.7", "2024-04-20"],
      ["DIVIDEND", "1800", "2024-04-22"],
    ],
  },
  "presets/axis_savings.csv": {
    preset: "axis_savings",
    accountType: "bank",
    currency: "INR",
    expected: [
      ["WITHDRAWAL", "450", "2024-05-02"],
      ["DEPOSIT", "120000", "2024-05-06"],
      ["INTEREST", "1112", "2024-05-20"],
      ["FEE", "118", "2024-05-24"],
      ["TAX", "111.2", "2024-05-28"],
    ],
  },
  "presets/axis_savings_typed.csv": {
    preset: "axis_savings_typed",
    accountType: "bank",
    currency: "INR",
    expected: [
      ["DEPOSIT", "2500", "2024-06-03"],
      ["WITHDRAWAL", "12345.67", "2024-06-10"],
      ["INTEREST", "912", "2024-06-20"],
      ["FEE", "590", "2024-06-25"],
    ],
  },
  "presets/canara_savings.csv": {
    preset: "canara_savings",
    accountType: "bank",
    currency: "INR",
    expected: [
      ["DEPOSIT", "5000", "2024-04-01"],
      ["WITHDRAWAL", "25000", "2024-04-03"],
      ["INTEREST", "412", "2024-06-30"],
      ["FEE", "17.7", "2024-07-02"],
    ],
  },
  "presets/boi_savings.csv": {
    preset: "boi_savings",
    accountType: "bank",
    currency: "INR",
    expected: [
      ["DEPOSIT", "110000", "2024-07-01"],
      ["WITHDRAWAL", "3200", "2024-07-05"],
      ["WITHDRAWAL", "30000", "2024-07-15"],
      ["INTEREST", "1540", "2024-09-30"],
      ["TAX", "154", "2024-09-30"],
    ],
  },
  "presets/jupiter_federal.csv": {
    preset: "jupiter_federal",
    accountType: "bank",
    currency: "INR",
    expected: [
      ["DEPOSIT", "25000", "2024-01-02"],
      ["WITHDRAWAL", "640.5", "2024-01-05"],
      ["WITHDRAWAL", "10000", "2024-01-09"],
      ["INTEREST", "210", "2024-03-31"],
      ["WITHDRAWAL", "5000", "2024-04-02"],
      ["WITHDRAWAL", "21569.5", "2024-12-11"],
      ["DEPOSIT", "8000", "2024-12-20"],
    ],
  },
  "presets/dbs_sg.csv": {
    preset: "dbs_sg",
    accountType: "bank",
    currency: "SGD",
    expected: [
      ["DEPOSIT", "1000", "2024-03-12"],
      ["WITHDRAWAL", "45.8", "2024-03-15"],
      ["INTEREST", "0.95", "2024-03-28"],
      ["WITHDRAWAL", "500", "2024-03-29"],
    ],
  },
  "presets/hdfc_card.csv": {
    preset: "hdfc_card",
    accountType: "credit_card",
    currency: "INR",
    expected: [
      ["CARD_SPEND", "6499", "2024-05-22"],
      ["CARD_PAYMENT", "25000", "2024-05-28"],
      ["CARD_PAYMENT", "10.3", "2024-06-03"],
      ["CARD_PAYMENT", "250", "2024-06-10"],
      ["FEE", "36", "2024-06-15"],
      ["FEE", "200", "2024-06-15"],
    ],
  },
  "presets/axis_card.csv": {
    preset: "axis_card",
    accountType: "credit_card",
    currency: "INR",
    expected: [
      ["CARD_SPEND", "780.5", "2024-06-02"],
      ["CARD_SPEND", "18750", "2024-06-05"],
      ["CARD_PAYMENT", "19530.5", "2024-06-12"],
      ["FEE", "500", "2024-06-18"],
      ["CARD_PAYMENT", "500", "2024-06-19"],
    ],
  },
  "presets/icici_amazon_card.csv": {
    preset: "icici_amazon_card",
    accountType: "credit_card",
    currency: "INR",
    expected: [
      ["CARD_SPEND", "2999", "2024-06-01"],
      ["CARD_SPEND", "412", "2024-06-07"],
      ["CARD_PAYMENT", "3411", "2024-06-15"],
      ["FEE", "36", "2024-06-20"],
    ],
  },
  "presets/sbi_card.csv": {
    preset: "sbi_card",
    accountType: "credit_card",
    currency: "INR",
    expected: [
      ["CARD_SPEND", "1850", "2024-06-03"],
      ["CARD_PAYMENT", "1850", "2024-06-09"],
      ["FEE", "25", "2024-06-14"],
      ["CARD_PAYMENT", "25", "2024-06-14"],
    ],
  },
  "presets/amex_card.csv": {
    preset: "amex_card",
    accountType: "credit_card",
    currency: "INR",
    expected: [
      ["CARD_PAYMENT", "25000", "2024-05-28"],
      ["CARD_SPEND", "412", "2024-06-12"],
      ["FEE", "5900", "2024-06-16"],
      ["FEE", "1062", "2024-06-16"],
    ],
  },
};

describe("builtin presets", () => {
  it("every preset has a unique id, a signature drawn from its own mapping columns, and compilable regexes", () => {
    const ids = BUILTIN_PRESETS.map((p) => p.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const p of BUILTIN_PRESETS) {
      const m = p.mapping;
      const cols = new Set<string>([m.date, m.balance ?? "", m.narration ?? ""]);
      if (m.amount.mode === "debit_credit") cols.add(m.amount.debit).add(m.amount.credit);
      else if (m.amount.mode === "signed") cols.add(m.amount.column);
      else cols.add(m.amount.column).add(m.amount.typeColumn);
      // Every mapped column must be guaranteed present by the signature, else applyMapping would fail after a match.
      for (const c of cols) if (c) expect(p.headerSignature.map(normaliseHeader), `${p.id} column ${c}`).toContain(normaliseHeader(c));
      for (const r of m.typeRules ?? []) expect(() => new RegExp(r.pattern, r.flags ?? "i")).not.toThrow();
      if (m.skipRowPattern) expect(() => new RegExp(m.skipRowPattern!, "i")).not.toThrow();
    }
    expect(OWN.filter((p) => p.confidence === "known").map((p) => p.id)).toEqual(["hdfc_savings_pdf", "hdfc_savings", "axis_savings", "axis_savings_pdf", "canara_savings", "jupiter_federal"]);
  });

  it("every fixture matches exactly its own preset and every preset has a fixture", () => {
    const covered = new Set<string>();
    for (const [file, c] of Object.entries(CASES)) {
      const grid = gridOf(file);
      const p = matchBuiltinPreset(grid);
      expect(p?.id, file).toBe(c.preset);
      expect(p?.accountType).toBe(c.accountType);
      covered.add(c.preset);
    }
    expect([...covered].sort()).toEqual(OWN.map((p) => p.id).sort());
  });

  for (const [file, c] of Object.entries(CASES)) {
    it(`${file}: applyMapping yields the expected types, amounts and dates`, () => {
      const grid = gridOf(file);
      const preset = findBuiltinPreset(c.preset)!;
      const mapping = toColumnMapping(preset, grid, c.currency);
      expect(mapping.headerRow).toBe(grid.headerRow);
      expect(mapping.currency).toBe(c.currency);
      const { rows, errors } = applyMapping(grid, mapping, { accountType: c.accountType });
      expect(errors, JSON.stringify(errors)).toEqual([]);
      expect(rows.map((r) => [r.type, r.amount.toFixed(), r.tradeDate])).toEqual(c.expected);
      expect(rows.every((r) => r.currency === c.currency)).toBe(true);
      expect(rows.every((r) => r.narration !== undefined)).toBe(true);
    });
  }

  it("the HDFC PDF fixture (via loadGrid) and the generic CSV fixtures match the right presets", async () => {
    const pdf = await loadGrid(bytes("hdfc/hdfc_savings_like.pdf"), "hdfc_savings_like.pdf");
    expect(pdf.kind).toBe("pdf");
    const p = matchBuiltinPreset(pdf.grid);
    expect(p?.id).toBe("hdfc_savings");
    const { rows, errors } = applyMapping(pdf.grid, toColumnMapping(p!, pdf.grid, "INR"), { accountType: "bank" });
    expect(errors).toEqual([]);
    expect(rows.length).toBeGreaterThan(10);
    expect(rows.find((r) => /^INT\.PD/.test(r.narration ?? ""))?.type).toBe("INTEREST");
    expect(rows[0]?.balance).toBeDefined();

    expect(matchBuiltinPreset(gridOf("generic/hdfc_like.csv"))?.id).toBe("hdfc_savings");
    expect(matchBuiltinPreset(gridOf("generic/axis_like.csv"))?.id).toBe("axis_savings_typed");
    expect(matchBuiltinPreset(gridOf("generic/card_like.csv"))?.id).toBe("hdfc_card");
  });

  it("matches case-, space- and dot-insensitively and rebinds columns to the grid's spelling", () => {
    const grid: Grid = {
      headerRow: 0,
      headers: ["DATE", "NARRATION", "Chq/Ref No", "WITHDRAWAL AMT", "DEPOSIT  AMT.", "CLOSING BALANCE"],
      rows: [["01/04/24", "UPI-TEST", "", "100.00", "", "900.00"]],
    };
    const p = matchBuiltinPreset(grid);
    expect(p?.id).toBe("hdfc_savings");
    const m = toColumnMapping(p!, grid, "INR");
    expect(m.date).toBe("DATE");
    expect(m.amount).toEqual({ mode: "debit_credit", debit: "WITHDRAWAL AMT", credit: "DEPOSIT  AMT." });
    expect(m.balance).toBe("CLOSING BALANCE");
    const { rows, errors } = applyMapping(grid, m, { accountType: "bank" });
    expect(errors).toEqual([]);
    expect(rows[0]).toMatchObject({ type: "WITHDRAWAL" });
    expect(rows[0]?.amount.toFixed()).toBe("100");
  });

  it("returns null for an unknown layout and prefers the longer signature / requested account type", () => {
    expect(matchBuiltinPreset({ headerRow: 0, headers: ["Foo", "Bar"], rows: [] })).toBeNull();
    // Amex's three headers are a subset of this grid, but hdfc_card's three are too: same length, so account type decides.
    const both: Grid = { headerRow: 0, headers: ["Date", "Description", "Amount", "Transaction Description", "Amount (in Rs.)"], rows: [] };
    expect(matchBuiltinPreset(both)?.id).toBe("hdfc_card"); // definition order
    expect(matchBuiltinPreset(both, { accountType: "credit_card" })?.id).toBe("hdfc_card");
    // A longer signature beats a shorter one regardless of order.
    const sbiPlusAmex: Grid = { headerRow: 0, headers: ["Date", "Description", "Amount", "Transaction Description", "Amount (Rs.)", "Debit/Credit"], rows: [] };
    expect(matchBuiltinPreset(sbiPlusAmex)?.id).toBe("sbi_card");
  });
});

describe("a tax paid to the government is not a fee of the account", () => {
  const typeOf = (narration: string) => {
    for (const r of BANK_TYPE_RULES) if (r.direction !== "credit" && new RegExp(r.pattern, r.flags ?? "i").test(narration)) return r.type;
    return null;
  };
  it("reads GST and income-tax challans as withdrawals, and a bank's GST on its own charges as a fee", () => {
    expect(typeOf("UPI-GST COLLECTION-GSTSAMPLEPAYMENT@SOMEBANK-ABCD0DC0099-1-CPIN00000000000001")).toBe("WITHDRAWAL");
    // paid by net banking: the line has the challan's identification number and no word "payment"
    expect(typeOf("GST/BANK REFERENCE NO: R0000000001/CIN NO: ABCD00000000000001")).toBe("WITHDRAWAL");
    expect(typeOf("IB BILLPAY DR-ITDTAX-INCOME TAX ADVANCE TAX 2025-26")).toBe("WITHDRAWAL");
    expect(typeOf("TIN-NSDL E-PAYMENT CHALLAN 280")).toBe("WITHDRAWAL");
    expect(typeOf("GST ON SMS CHARGES")).toBe("FEE");
    expect(typeOf("DEBIT CARD ANNUAL FEE")).toBe("FEE");
  });
});
describe("a transfer that names the other side is a payment to them, never the bank's charge", () => {
  const types = (accountType: AccountType, narrations: string[]) => {
    const grid: Grid = { headerRow: 0, headers: ["Date", "Narration", "Withdrawal Amount", "Deposit Amount", "Closing Balance"], rows: narrations.map((n) => ["01/04/2024", n, "250.00", "", ""]) };
    const { rows, errors } = applyMapping(grid, toColumnMapping(findBuiltinPreset("hdfc_savings_pdf")!, grid, "INR"), { accountType });
    expect(errors).toEqual([]);
    return rows.map((r) => r.type);
  };
  it("what the payer typed with a UPI, IMPS or NEFT payment does not make it a fee", () => {
    expect(
      types("bank", [
        "UPI-9000000001-SAMPLECABS@SOMEBANK-000000000001-CHARGE",
        "UPI-SAMPLE CABS-SAMPLECABS@SOMEBANK-ABCD0000001-000000000002-CHARGE",
        "UPI/P2M/000000000003/SAMPLE CABS/CHARGE/SOME BANK",
        "IMPS-000000000004-R SHARMA-ABCD-XXXXXXX0001-AUDIT FEES",
        "NEFT DR-ABCD0000001-R SHARMA-NETBANK, MUM-N000000000005-PROFESSIONAL FEES",
        "UPI-R SHARMA-9000000001@YBL-ABCD0000001-000000000006-GST AND SERVICE CHARGE",
      ]),
    ).toEqual(["WITHDRAWAL", "WITHDRAWAL", "WITHDRAWAL", "WITHDRAWAL", "WITHDRAWAL", "WITHDRAWAL"]);
  });
  it("the bank's own lines stay fees, whatever rail they mention; so does a transfer with only the charge's words where a name goes", () => {
    expect(
      types("bank", [
        "IMPS P2P TXN CHRG 000000000001-MIR0000000001",
        "ATM / IMPS TRANSACTION CHARGE",
        "NEFT CHGS INCL ST & CESS 000000000002",
        "INST-ALERT CHG INC GST APR-JUN 2025-MIR0000000002",
        "DEBIT CARD ANNUAL FEE-MAY-25 000000XXXXXX0001-MIR0000000003",
        "NEFT-CHARGES-000000000003",
      ]),
    ).toEqual(["FEE", "FEE", "FEE", "FEE", "FEE", "FEE"]);
  });
  it("the rules that are not about fees still read a transfer: a tax challan paid by UPI, TDS typed with a payment", () => {
    expect(types("bank", ["UPI-GST COLLECTION-GSTSAMPLEPAYMENT@SOMEBANK-ABCD0DC0099-1-CPIN00000000000001", "UPI-R SHARMA-9000000001@YBL-ABCD0000001-000000000001-TDS AND FEES"])).toEqual(["WITHDRAWAL", "TAX"]);
  });
});
