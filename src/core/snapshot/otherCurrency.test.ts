// The rebuild check's balance line for an account that is valued, not counted in cash (fund folios, a provident fund): a printed
// balance in one currency is compared with the positions valued in that currency. A position valued in another has no figure in
// it, so the ledger side is unknown, as Reconcile shows it, never the remaining positions passed off as the whole. Synthetic data.
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { D, ZERO } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { buildSnapshot } from "./build";

async function balanceLine(withInr: boolean) {
  const { db, close } = await testDb();
  const a = await repo.createAccount(db, { name: "Folios", institution: "Sample Funds", type: "mf_folio_set", currency: "USD", country: "IN" });
  const share = await repo.createInstrument(db, { kind: "equity", name: "Sample Inc", symbol: "SMPL", currency: "USD", assetClass: "equity", geography: "us" });
  const row = { accountId: a.id, fees: ZERO, taxes: ZERO, narration: null, importBatchId: null };
  await repo.createTransaction(db, { ...row, instrumentId: share.id, type: "DEPOSIT", tradeDate: "2024-01-10", quantity: D(2), price: D(100), amount: D(200), currency: "USD" });
  if (withInr) {
    const fund = await repo.createInstrument(db, { kind: "mf", name: "Sample Fund", isin: "INF000X01099", currency: "INR", assetClass: "equity", geography: "india" });
    await repo.createTransaction(db, { ...row, instrumentId: fund.id, type: "DEPOSIT", tradeDate: "2024-01-10", quantity: D(10), price: D(50), amount: D(500), currency: "INR" });
    await repo.upsertPrices(db, [{ instrumentId: fund.id, date: "2024-06-28", price: D(60), currency: "INR", source: "test" }]);
  }
  await repo.upsertPrices(db, [{ instrumentId: share.id, date: "2024-06-28", price: D(150), currency: "USD", source: "test" }]);
  await repo.upsertFxRates(db, [{ base: "USD", quote: "INR", date: "2024-06-28", rate: D(83), source: "test" }]);
  await repo.addCheckpoint(db, { accountId: a.id, date: "2024-06-30", kind: "balance", value: D(300), currency: "USD", source: "generic" });
  const s = await buildSnapshot(db, "2024-06-30");
  close();
  return Object.values(s.sections.balances as Record<string, Record<string, unknown>>)[0]!;
}

describe("the rebuild check's balance line in a currency other than INR", () => {
  it("adds the positions valued in that currency", async () => {
    expect(await balanceLine(false)).toMatchObject({ printed: "300", ledger: "300", difference: "0" });
  });
  it("is unknown when a position is valued in another currency", async () => {
    expect(await balanceLine(true)).toMatchObject({ printed: "300", ledger: null, difference: null });
  });
});
