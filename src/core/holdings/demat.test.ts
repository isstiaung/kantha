// A platform account sharing a broker's demat. Its bonds are not reconstructed again at the broker, the depository's
// holdings count them, and the order of the imports does not matter. Synthetic data only.
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import type { Db } from "@/core/db/drizzle";
import { D, ZERO } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { commitImport } from "@/core/importers/commit";
import { reconcileAccounts } from "@/core/reconcile";
import { RECONSTRUCTION_SOURCE } from "@/core/importers/derived";
import { reconstructAfterLedgerChange, reconstructHoldings } from "./reconstruct";

const DEMAT = "1200000000000001";
const ISIN = "INE000T07012";

async function world(linked: boolean) {
  const { db, close } = await testDb();
  const broker = await repo.createAccount(db, { name: "Demat", institution: "Broker", type: "broker", currency: "INR", country: "IN", identifiers: linked ? { demat: DEMAT } : {} });
  const platform = await repo.createAccount(db, { name: "Bonds", institution: "Bond Platform", type: "bond_platform", currency: "INR", country: "IN", identifiers: { demat: DEMAT } });
  const bond = await repo.createInstrument(db, { kind: "bond", name: "Sample Finserv 12% NCD", symbol: "1200SFL28", isin: ISIN, currency: "INR", assetClass: "debt", geography: "india" });
  // the broker's tax report: monthly interest on 7 units the broker's ledger never bought (they came through the platform)
  await commitImport(db, {
    source: "zerodha_taxpnl", accountId: broker.id, currency: "INR", filename: "taxpnl.xlsx", sha256: "tp", storedPath: null,
    params: { period: { from: "2024-04-01", to: "2025-03-31" } }, checkpoint: null, fresh: [],
    reportedIncome: ["2024-07-10", "2024-08-09"].map((date) => ({ kind: "INTEREST" as const, date, instrumentId: bond.id, isin: ISIN, quantity: D(7), perUnit: D("98.63"), amount: D("690.41"), currency: "INR" })),
  });
  await reconstructHoldings(db, broker.id, "2026-10-30");
  return { db, close, broker, platform, bond };
}

const reconstructedQty = async (db: Db, accountId: string, instrumentId: string) => {
  const batches = new Set((await repo.listImportBatches(db)).filter((b) => b.source === RECONSTRUCTION_SOURCE && b.accountId === accountId).map((b) => b.id));
  return (await repo.allTransactions(db)).filter((t) => t.importBatchId !== null && batches.has(t.importBatchId) && t.instrumentId === instrumentId).reduce((q, t) => q.plus(t.quantity ?? ZERO), ZERO).toFixed();
};

const buyOnPlatform = (db: Db, accountId: string, instrumentId: string) =>
  repo.createTransaction(db, { accountId, instrumentId, type: "DEPOSIT", tradeDate: "2024-05-15", quantity: D(7), price: D("9912.40"), amount: D("69386.80"), fees: ZERO, taxes: ZERO, currency: "INR", narration: "Bought on the platform" });

describe("a platform account sharing the broker's demat", () => {
  it("holds the bonds once: the broker stops reconstructing what the platform account holds", async () => {
    const { db, close, broker, platform, bond } = await world(true);
    expect(await reconstructedQty(db, broker.id, bond.id)).toBe("7");
    await buyOnPlatform(db, platform.id, bond.id);
    await reconstructAfterLedgerChange(db, platform.id, "2026-10-30");
    expect(await reconstructedQty(db, broker.id, bond.id)).toBe("0");
    close();
  });

  it("is only a link when both accounts name the same demat", async () => {
    const { db, close, broker, platform, bond } = await world(false);
    await buyOnPlatform(db, platform.id, bond.id);
    await reconstructAfterLedgerChange(db, platform.id, "2026-10-30");
    expect(await reconstructedQty(db, broker.id, bond.id)).toBe("7");
    close();
  });

  it("checks the depository's holding against both accounts together", async () => {
    const { db, close, broker, platform, bond } = await world(true);
    await buyOnPlatform(db, platform.id, bond.id);
    await reconstructAfterLedgerChange(db, platform.id, "2026-10-30");
    await repo.addCheckpoint(db, { accountId: broker.id, date: "2024-12-31", kind: "holding", instrumentId: bond.id, quantity: D(7), value: null, currency: "INR", source: "nsdl_cdsl_cas" });
    const line = (await reconcileAccounts(db, "2026-10-30")).find((a) => a.account.id === broker.id)!.lines.find((l) => l.instrumentId === bond.id)!;
    expect(line.engine?.toFixed()).toBe("7");
    expect(line.status).toBe("ok");
    close();
  });
});
