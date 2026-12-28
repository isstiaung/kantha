// Adversarial probes for src/core/export.
// Each test began as a defect that was found and fixed, and keeps it from coming back.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { testDb } from "@/core/db/testing";
import type { Db } from "@/core/db/drizzle";
import { transactions } from "@/core/db/schema";
import { D } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { netWorthPdf, rowsToCsv, sanitizePdfText } from "./index";

let db: Db;
let close: () => void;

beforeEach(async () => {
  const t = await testDb();
  db = t.db;
  close = t.close;
});
afterEach(() => close());

describe("net-worth PDF text sanitisation", () => {
  it("never hands pdf-lib a code point Helvetica/WinAnsi cannot encode (0x7F, 0x81, 0x8D, 0x8F, 0x90, 0x9D)", () => {
    // sanitizePdfText keeps everything <= 0xFF, but WinAnsi has holes in the C1 range and DEL.
    for (const bad of ["\u007f", "\u0081", "\u008d", "\u008f", "\u0090", "\u009d"]) {
      expect(sanitizePdfText(`Infosys${bad}Ltd`)).not.toContain(bad);
    }
  });

  it("still renders when an instrument name carries a stray C1 control character (e.g. from a garbled PDF import)", async () => {
    const broker = await repo.createAccount(db, { name: "Demat", institution: "Zerodha", type: "broker", currency: "INR", country: "IN" });
    const inst = await repo.createInstrument(db, { kind: "equity", name: "Infosys\u0081 Ltd", symbol: "INFY", currency: "INR", assetClass: "equity", geography: "india" });
    await repo.createTransaction(db, { accountId: broker.id, instrumentId: inst.id, type: "BUY", tradeDate: "2024-01-08", quantity: D(10), price: D(1500), amount: D(15000), fees: D(0), taxes: D(0), currency: "INR" });
    await repo.upsertPrices(db, [{ instrumentId: inst.id, date: "2024-01-31", price: D(1600), currency: "INR", source: "test" }]);
    await expect(netWorthPdf(db, "2024-01-31", new Date("2024-02-01T00:00:00Z"))).resolves.toBeInstanceOf(Uint8Array);
  });
});

describe("CSV bundle and spreadsheet formula injection", () => {
  it("neutralises a narration that starts with '=' so Excel/Numbers do not evaluate it on open", () => {
    // A statement narration (attacker-controlled text from a bank/UPI counterparty) that is a formula.
    const narration = "=1+1";
    const csv = rowsToCsv(transactions, [{ id: "t1", accountId: "a", type: "WITHDRAWAL", tradeDate: "2024-01-01", amount: D(1), fees: D(0), taxes: D(0), currency: "INR", narration, createdAt: "x" }]);
    const line = csv.split("\r\n")[1]!;
    // papaparse's escapeFormulae prefixes the cell with an apostrophe (and may quote it).
    expect(line).not.toContain(`,${narration},`);
    expect(line).toMatch(/,"?'=1\+1"?,/);
  });
});
