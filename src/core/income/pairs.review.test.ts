// Replay order in reported-income matching. Synthetic data only.
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { reportedIncome } from "@/core/db/schema";
import { D, ZERO } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { suggestIncomeMatches } from "./index";

/** Two companies' equal dividends on one day, one bank credit that names neither; the lines get the ids given. */
async function world(idAlpha: string, idBeta: string): Promise<string[]> {
  const { db, close } = await testDb();
  try {
    const demat = await repo.createAccount(db, { name: "Demat", institution: "Zerodha", type: "broker", currency: "INR", country: "IN" });
    const bank = await repo.createAccount(db, { name: "Savings", institution: "Sample Bank", type: "bank", currency: "INR", country: "IN" });
    const alpha = await repo.createInstrument(db, { kind: "equity", name: "Alpha Industries", symbol: "ALPHAIND", isin: "INE000A01011", currency: "INR", assetClass: "equity", geography: "india" });
    const beta = await repo.createInstrument(db, { kind: "equity", name: "Beta Chemicals", symbol: "BETACHEM", isin: "INE000B01012", currency: "INR", assetClass: "equity", geography: "india" });
    const line = (id: string, instrumentId: string, symbol: string, isin: string) => ({
      id, accountId: demat.id, instrumentId, importBatchId: null, kind: "DIVIDEND" as const, date: "2024-07-01", quantity: D(100), perUnit: D(5), amount: D(500),
      currency: "INR", symbol, isin, source: "zerodha_taxpnl", matchedTxnId: null, matchedPriorType: null, createdAt: "2026-10-29T10:00:00.000Z",
    });
    await db.insert(reportedIncome).values([line(idAlpha, alpha.id, "ALPHAIND", "INE000A01011"), line(idBeta, beta.id, "BETACHEM", "INE000B01012")]);
    await repo.createTransaction(db, { accountId: bank.id, instrumentId: null, type: "DEPOSIT", tradeDate: "2024-07-05", quantity: null, price: null, amount: D(500), fees: ZERO, taxes: ZERO, currency: "INR", narration: "ACH CR DIV 000123" });
    const byId = new Map([[alpha.id, "ALPHAIND"], [beta.id, "BETACHEM"]]);
    return (await suggestIncomeMatches(db)).map((m) => byId.get(m.reported.instrumentId!)!);
  } finally {
    close();
  }
}

describe("matching reported income replays the same way", () => {
  it("the company a credit naming neither is matched to does not depend on the lines' ids, new on every import", async () => {
    const first = await world("00000000-0000-4000-8000-000000000001", "ffffffff-ffff-4fff-8fff-ffffffffffff");
    const rebuilt = await world("ffffffff-ffff-4fff-8fff-ffffffffffff", "00000000-0000-4000-8000-000000000001");
    expect(first).toHaveLength(1);
    expect(rebuilt).toEqual(first);
  });
});
