// A commit that fails after its rows replaced a created counterpart puts the counterpart and
// its link back with the rest of its compensation. Synthetic data only.
import { describe, expect, it, vi } from "vitest";
import { testDb } from "@/core/db/testing";
import { D, ZERO } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { mirrorTransfer } from "@/core/transfers";
import { commitImport } from "./commit";
import { hashRows } from "./hash";
import type { CanonicalRow } from "./types";

const fail = { drop: false };
vi.mock("@/core/transfers", async (orig) => {
  const real = await orig<typeof import("@/core/transfers")>();
  return {
    ...real,
    dropMirrorsDisprovedByRows: async (...args: Parameters<typeof real.dropMirrorsDisprovedByRows>) => {
      if (fail.drop) throw new Error("bridge lost");
      return real.dropMirrorsDisprovedByRows(...args);
    },
  };
});

describe("a commit that fails after replacing a created counterpart", () => {
  it("puts the counterpart and its link back", async () => {
    const { db, close } = await testDb();
    const bank = await repo.createAccount(db, { name: "Savings", institution: "Sample Bank", type: "bank", currency: "INR", country: "IN" });
    const broker = await repo.createAccount(db, { name: "Demat", institution: "Sample Broker", type: "broker", currency: "INR", country: "IN" });
    const leg = await repo.createTransaction(db, { accountId: bank.id, instrumentId: null, type: "WITHDRAWAL", tradeDate: "2024-01-05", quantity: null, price: null, amount: D(5000), fees: ZERO, taxes: ZERO, currency: "INR", narration: "NEFT-SAMPLE BROKER-FUNDS" });
    const link = await mirrorTransfer(db, leg.id, broker.id, { madeBy: "app" });
    const before = { rows: await repo.allTransactions(db), links: await repo.listTransferLinksForTransactions(db, [leg.id]) };
    expect(before.links).toEqual([link]);

    const row: CanonicalRow = { tradeDate: "2024-01-05", type: "DEPOSIT", amount: D(5000), fees: ZERO, taxes: ZERO, currency: "INR", narration: "Funds added", rowIndex: 0, raw: {} };
    const [hash] = await hashRows("sample_csv", broker.id, [row]);
    fail.drop = true;
    await expect(commitImport(db, { source: "sample_csv", accountId: broker.id, currency: "INR", filename: "ledger.csv", sha256: "s", storedPath: null, params: {}, fresh: [{ row, hash: hash! }], checkpoint: null })).rejects.toThrow("bridge lost");
    fail.drop = false;

    expect(await repo.listImportBatches(db)).toEqual([]);
    expect(await repo.allTransactions(db)).toEqual(before.rows);
    expect(await repo.listTransferLinksForTransactions(db, [leg.id])).toEqual(before.links);
    close();
  });
});
