// Review follow-up: deleteImport and the surviving leg of a transfer.
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { D, ZERO } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { confirmTransfer } from "@/core/transfers";
import { commitImport, deleteImport } from "./commit";
import { hashRows } from "./hash";
import type { CanonicalRow } from "./types";

describe("deleteImport and transfer links", () => {
  it("the other account's leg goes back to unclassified, as unlinkTransfer leaves it", async () => {
    const { db, close } = await testDb();
    const a = await repo.createAccount(db, { name: "Savings", institution: "Axis", type: "bank", currency: "INR", country: "IN" });
    const b = await repo.createAccount(db, { name: "Broker", institution: "Zerodha", type: "broker", currency: "INR", country: "IN" });
    const row: CanonicalRow = { tradeDate: "2024-01-05", type: "WITHDRAWAL", amount: D(500), fees: ZERO, taxes: ZERO, currency: "INR", balance: D(9500), narration: "to broker", rowIndex: 0, raw: {} };
    const [hash] = await hashRows("generic", a.id, [row]);
    const r = await commitImport(db, { source: "generic", accountId: a.id, currency: "INR", filename: "s.csv", sha256: "s", storedPath: null, params: {}, fresh: [{ row, hash: hash! }], checkpoint: null });
    const out = (await repo.listTransactions(db, { accountId: a.id })).rows[0]!;
    const into = await repo.createTransaction(db, { accountId: b.id, instrumentId: null, type: "DEPOSIT", tradeDate: "2024-01-05", quantity: null, price: null, amount: D(500), fees: ZERO, taxes: ZERO, currency: "INR", narration: "funds" });
    await confirmTransfer(db, { fromTxnId: out.id, toTxnId: into.id, madeBy: "you" });
    await deleteImport(db, r.batchId);
    expect((await repo.getTransaction(db, into.id))!.flowClass).toBeNull();
    close();
  });
});
