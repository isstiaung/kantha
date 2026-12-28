// Saving a row with nothing changed is not an error.
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { D, ZERO } from "@/core/model/decimal";
import * as repo from "@/core/repo";

describe("updating a row with an empty patch", () => {
  it("leaves the row as it was and does not throw", async () => {
    const { db, close } = await testDb();
    const a = await repo.createAccount(db, { name: "Savings", institution: "Sample Bank", type: "bank", currency: "INR", country: "IN" });
    const t = await repo.createTransaction(db, { accountId: a.id, instrumentId: null, type: "DEPOSIT", tradeDate: "2025-01-02", quantity: null, price: null, amount: D(100), fees: ZERO, taxes: ZERO, currency: "INR", narration: "x" });
    const same = await repo.updateTransaction(db, t.id, {});
    expect(same.amount.toFixed(2)).toBe("100.00");
    close();
  });
});
