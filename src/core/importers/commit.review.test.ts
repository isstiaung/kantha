// Review: a commit that fails part-way must leave the ledger as it found it.
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { D } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { commitImport } from "./commit";

describe("commitImport rollback", () => {
  it("does not delete a balance adjustment the failed batch had adopted", async () => {
    const { db, close } = await testDb();
    const a = await repo.createAccount(db, { name: "Savings", institution: "Sample Bank", type: "bank", currency: "INR", country: "IN" });
    // the user accepted "Adjust to statements": a plug on the statement's checkpoint day, detached from any batch
    const plug = await repo.createTransaction(db, {
      accountId: a.id, type: "OPENING_BALANCE", tradeDate: "2024-03-31", amount: D(500), fees: D(0), taxes: D(0), currency: "INR",
      narration: "Balance adjustment", raw: { adjustment: "statement_gap" },
    });
    // a re-download carrying that day's checkpoint; something after the adjustment step fails (here: reported income on an unknown instrument)
    await expect(
      commitImport(db, {
        source: "generic", accountId: a.id, currency: "INR", filename: "s.csv", sha256: "x", storedPath: null, params: {},
        fresh: [], checkpoint: { date: "2024-03-31", balance: D(1000) },
        reportedIncome: [{ kind: "DIVIDEND", date: "2024-03-10", instrumentId: "no-such-instrument", amount: D(10), currency: "INR" }],
      }),
    ).rejects.toThrow();
    expect(await repo.getTransaction(db, plug.id)).toBeTruthy();
    close();
  });
});
