// An index the portfolio is compared with holds nothing: its price history is wanted from the ledger's first day, so "ALL" on
// Returns has the index's price on its first day. A held instrument still starts a week before its own first row. Synthetic.
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { D, ZERO } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { wantedHistoryStart } from "./refresh";

describe("where an instrument's price history is wanted from", () => {
  it("an index from the ledger's first day; a holding from its own first row", async () => {
    const { db, close } = await testDb();
    const a = await repo.createAccount(db, { name: "Savings", institution: "Sample Bank", type: "bank", currency: "INR", country: "IN" });
    await repo.createTransaction(db, { accountId: a.id, instrumentId: null, type: "DEPOSIT", tradeDate: "2013-08-21", quantity: null, price: null, amount: D(1000), fees: ZERO, taxes: ZERO, currency: "INR" });
    const index = await repo.createInstrument(db, { kind: "index", name: "Sample Index", symbol: "^SMPL", currency: "INR", assetClass: "equity", geography: "india" });
    const held = await repo.createInstrument(db, { kind: "equity", name: "Sample Share", symbol: "SMPL", currency: "INR", assetClass: "equity", geography: "india" });
    await repo.createTransaction(db, { accountId: a.id, instrumentId: held.id, type: "BUY", tradeDate: "2020-03-10", quantity: D(1), price: D(100), amount: D(100), fees: ZERO, taxes: ZERO, currency: "INR" });
    expect(await wantedHistoryStart(db, index.id)).toBe("2013-08-14");
    expect(await wantedHistoryStart(db, held.id)).toBe("2020-03-03");
    close();
  });
});
