// Review 5: a card's first statements beside the bank's.
// Synthetic data.
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { parseFile } from "@/core/importers/generic/parseFile";
import { findBuiltinPreset } from "@/core/importers/presets/builtin";
import { afterStatements, commitStatement, readStatement } from "@/core/importers/statementImport";
import { D, ZERO } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { perform } from "@/core/decisions";

const REFUNDS = ["Date,Description,Amount", "01/06/2025,SAMPLE STORE,9000.00", "12/06/2025,SAMPLE STORE REFUND,-1500.00", "14/06/2025,CASHBACK CREDIT,-2000.00"].join("\n");

describe("review 5: a card's credits that are not payments", () => {
  it("a refund or cashback on the card is not the other side of an unrelated bank payment of the same amount", async () => {
    const { db, close } = await testDb();
    const bank = await perform(db, "account.create", { name: "Savings", institution: "HDFC Bank", type: "bank", currency: "INR", country: "IN" });
    const card = await perform(db, "account.create", { name: "Card", institution: "Sample Express", type: "credit_card", currency: "INR", country: "IN" });
    const row = { accountId: bank.id, instrumentId: null, type: "WITHDRAWAL" as const, quantity: null, price: null, fees: ZERO, taxes: ZERO, currency: "INR" };
    await repo.createTransaction(db, { ...row, tradeDate: "2025-06-12", amount: D(1500), narration: "UPI-SAMPLE MART-samplemart@bank-000000000001" });
    await repo.createTransaction(db, { ...row, tradeDate: "2025-06-14", amount: D(2000), narration: "NEFT DR-SAMPLE LANDLORD-RENT" });
    const bytes = new TextEncoder().encode(REFUNDS);
    const preset = findBuiltinPreset("amex_card")!;
    const account = (await repo.getAccount(db, card.id))!;
    const read = await readStatement({ filename: "card2.csv", bytes, sha256: "d".padEnd(64, "0"), grid: parseFile(bytes, "card2.csv") }, { kind: "preset", id: preset.id, label: preset.label, preset }, account);
    const out = await commitStatement(db, account, read);
    await afterStatements(db, account, { committed: out.commit !== null });
    const bankRows = (await repo.allTransactions(db)).filter((t) => t.accountId === bank.id);
    expect(bankRows.map((t) => `${t.tradeDate} ${t.flowClass}`).sort()).toEqual(["2025-06-12 null", "2025-06-14 null"]);
    close();
  });
});
