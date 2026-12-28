// Adversarial review: reported income → bank credit. Synthetic data only.
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { D } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { commitImport } from "@/core/importers/commit";
import type { HashedRow } from "@/core/importers/hash";
import type { CanonicalRow } from "@/core/importers/types";
import { suggestIncomeMatches } from "./index";

function credit(i: number, date: string, amount: string, narration: string, type: CanonicalRow["type"] = "DEPOSIT"): HashedRow {
  return { row: { tradeDate: date, type, amount: D(amount), fees: D(0), taxes: D(0), currency: "INR", narration, rowIndex: i, raw: {} }, hash: `bp-${i}-${date}-${amount}` };
}

describe("two group companies whose names differ only by a noise word ('motors', 'steel')", () => {
  it("each dividend goes to the credit that prints its own company's name, not the nearer one printing the sister company's", async () => {
    const { db, close } = await testDb();
    const bank = await repo.createAccount(db, { name: "Savings", institution: "HDFC", type: "bank", currency: "INR", country: "IN" });
    const broker = await repo.createAccount(db, { name: "Demat", institution: "Zerodha", type: "broker", currency: "INR", country: "IN" });
    const motors = await repo.createInstrument(db, { name: "GAMMA MOTORS LIMITED", symbol: "GAMMAMOTOR", isin: "INE000G01011", kind: "equity", currency: "INR", assetClass: "equity", geography: "india" });
    const steel = await repo.createInstrument(db, { name: "GAMMA STEEL LIMITED", symbol: "GAMMASTEEL", isin: "INE000G01029", kind: "equity", currency: "INR", assetClass: "equity", geography: "india" });
    await commitImport(db, { source: "generic", accountId: bank.id, currency: "INR", filename: "bank.csv", sha256: "b", storedPath: null, params: {}, checkpoint: null, fresh: [
      credit(0, "2024-07-10", "600", "ACH C- GAMMA MOTORS LIMITED-DIV"),
      credit(1, "2024-07-12", "600", "ACH C- GAMMA STEEL LIMITED-DIV"),
    ] });
    await commitImport(db, {
      source: "zerodha_taxpnl", accountId: broker.id, currency: "INR", filename: "taxpnl.xlsx", sha256: "t", storedPath: null, params: { parser: "zerodha_taxpnl", period: { from: "2024-04-01", to: "2025-03-31" } }, fresh: [], checkpoint: null,
      reportedIncome: [
        { kind: "DIVIDEND", date: "2024-06-01", instrumentId: motors.id, symbol: "GAMMAMOTOR", isin: "INE000G01011", amount: D(600), currency: "INR" },
        { kind: "DIVIDEND", date: "2024-06-20", instrumentId: steel.id, symbol: "GAMMASTEEL", isin: "INE000G01029", amount: D(600), currency: "INR" },
      ],
    });
    const m = new Map((await suggestIncomeMatches(db)).map((x) => [x.reported.symbol, x.txn.narration]));
    expect(m.get("GAMMAMOTOR")).toBe("ACH C- GAMMA MOTORS LIMITED-DIV");
    expect(m.get("GAMMASTEEL")).toBe("ACH C- GAMMA STEEL LIMITED-DIV");
    close();
  });
});

describe("weaker readings (TDS, rupee rounding) of interest need a payer's or an issuer's credit, and governments pay in full", () => {
  async function run(isin: string, narration: string, amount: string) {
    const { db, close } = await testDb();
    const bank = await repo.createAccount(db, { name: "Savings", institution: "HDFC", type: "bank", currency: "INR", country: "IN" });
    const broker = await repo.createAccount(db, { name: "Demat", institution: "Zerodha", type: "broker", currency: "INR", country: "IN" });
    const bond = await repo.createInstrument(db, { name: "Sample Bond", symbol: "SMPLBOND", isin, kind: "bond", currency: "INR", assetClass: "debt", geography: "india" });
    await commitImport(db, { source: "generic", accountId: bank.id, currency: "INR", filename: "bank.csv", sha256: "b", storedPath: null, params: {}, checkpoint: null, fresh: [credit(0, "2024-07-10", amount, narration)] });
    await commitImport(db, {
      source: "zerodha_taxpnl", accountId: broker.id, currency: "INR", filename: "taxpnl.xlsx", sha256: "t", storedPath: null, params: { parser: "zerodha_taxpnl", period: { from: "2024-04-01", to: "2025-03-31" } }, fresh: [], checkpoint: null,
      reportedIncome: [{ kind: "INTEREST", date: "2024-07-01", instrumentId: bond.id, symbol: "SMPLBOND", isin, amount: D("1000"), currency: "INR" }],
    });
    const m = await suggestIncomeMatches(db);
    close();
    return m.map((x) => x.taxes.toFixed());
  }
  it("a friend's NEFT of 900 is not a coupon of 1,000 net of TDS", async () => {
    expect(await run("INE000X07011", "NEFT CR-SBIN0000001-A FRIEND-RENT", "900")).toEqual([]);
  });
  it("a friend's NEFT of 999 is not a coupon of 1,000 cut to the rupee", async () => {
    expect(await run("INE000X07011", "NEFT CR-SBIN0000001-A FRIEND-RENT", "999")).toEqual([]);
  });
  it("the issuer's own NEFT, net of TDS, is still the coupon", async () => {
    expect(await run("INE000X07011", "NEFT CR-ICIC0000001-SAMPLE FINANCE LIMITED-HOLDER", "900")).toEqual(["100"]);
  });
  it("a state government bond (IN + state code) pays in full: no TDS reading", async () => {
    expect(await run("IN2220230011", "NEFT CR-RBIS0000001-STATE DEVELOPMENT LOAN INT", "900")).toEqual([]);
  });
});
