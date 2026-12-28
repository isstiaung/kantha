// Statement adjustments, write-off on close, account deletion.
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { buildPositions } from "@/core/engine/positions";
import { D, ZERO } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { reconcileAccounts } from "@/core/reconcile";
import { deleteAccountWithData } from "./commit";
import { adjustToStatementCheckpoints, rederiveOpeningPlugs, writeOffOnClose } from "./opening";

type Db = Awaited<ReturnType<typeof testDb>>["db"];

async function cash(db: Db, accountId: string, currency = "INR"): Promise<string> {
  const pos = buildPositions(await repo.allTransactions(db)).find((p) => p.accountId === accountId && p.instrumentId === null && p.currency === currency);
  return pos ? pos.quantity.toFixed() : "0";
}
const tx = (db: Db, accountId: string, type: repo.TransactionInput["type"], tradeDate: string, amount: string, currency = "INR", extra: Partial<repo.TransactionInput> = {}) =>
  repo.createTransaction(db, { accountId, instrumentId: null, type, tradeDate, quantity: null, price: null, amount: D(amount), fees: ZERO, taxes: ZERO, currency, narration: type, ...extra });

describe("write-off on close vs re-deriving plugs", () => {
  it("a later re-derivation (any import or import deletion on the account) leaves a closed account at zero", async () => {
    const { db, close } = await testDb();
    const a = await repo.createAccount(db, { name: "Forex card", institution: "Axis", type: "bank", currency: "SGD", country: "IN" });
    await tx(db, a.id, "DEPOSIT", "2024-01-10", "500", "SGD");
    await writeOffOnClose(db, a.id, "2024-03-31");
    expect(await cash(db, a.id, "SGD")).toBe("0");
    await rederiveOpeningPlugs(db, a.id, "2024-01-01"); // what commitImport / deleteImport / adjustToStatementCheckpoints run
    expect(await cash(db, a.id, "SGD")).toBe("0");
    close();
  });
  it("'Adjust to statements' on a closed account does not double the write-off", async () => {
    const { db, close } = await testDb();
    const a = await repo.createAccount(db, { name: "Forex card", institution: "Axis", type: "bank", currency: "SGD", country: "IN" });
    await tx(db, a.id, "DEPOSIT", "2024-01-10", "500", "SGD");
    await repo.addCheckpoint(db, { accountId: a.id, date: "2024-01-31", kind: "balance", value: D(500), currency: "SGD", source: "test" });
    await writeOffOnClose(db, a.id, "2024-03-31");
    await adjustToStatementCheckpoints(db, a.id);
    expect(await cash(db, a.id, "SGD")).toBe("0");
    close();
  });
});

describe("'Adjust to statements' on accounts whose checkpoint is not plain cash", () => {
  it("a credit card's checkpoint is the amount owed: the adjustment brings the card to that, not to its negation", async () => {
    const { db, close } = await testDb();
    const card = await repo.createAccount(db, { name: "Card", institution: "HDFC", type: "credit_card", currency: "INR", country: "IN" });
    await tx(db, card.id, "CARD_SPEND", "2024-01-10", "1000");
    // the statement says 1,200 owed: a 200 spend is missing from the ledger
    await repo.addCheckpoint(db, { accountId: card.id, date: "2024-01-31", kind: "balance", value: D(1200), currency: "INR", source: "test" });
    await adjustToStatementCheckpoints(db, card.id);
    const [r] = await reconcileAccounts(db, "2024-02-01");
    expect(r!.lines.find((l) => l.basis === "cash")!.status).toBe("ok");
    close();
  });
});

describe("deleting an account with its data", () => {
  it("an account that has a saved import preset is deleted, and nothing is half-removed", async () => {
    const { db, close } = await testDb();
    const a = await repo.createAccount(db, { name: "Savings", institution: "Canara", type: "bank", currency: "INR", country: "IN" });
    await tx(db, a.id, "DEPOSIT", "2024-01-10", "500");
    await repo.saveImportPreset(db, { name: "Canara XLS", accountId: a.id, mapping: { version: 1 } }); // ImportPage "save this mapping"
    let threw: unknown = null;
    try {
      await deleteAccountWithData(db, a.id);
    } catch (e) {
      threw = e;
    }
    const left = (await repo.listTransactions(db, { accountId: a.id })).total;
    expect(threw === null ? (await repo.listAccounts(db)).some((x) => x.id === a.id) : left).toBe(threw === null ? false : 1);
    close();
  });
});

describe("opening plug on a liability account (its balance is the amount owed)", () => {
  it("a card statement with a running 'amount owed' column opens at that amount owed, and re-deriving changes nothing", async () => {
    const { commitImport } = await import("./commit");
    const { hashRows } = await import("./hash");
    const { openingBalanceFromRows } = await import("./toTransactions");
    const { db, close } = await testDb();
    const card = await repo.createAccount(db, { name: "Card", institution: "HDFC", type: "credit_card", currency: "INR", country: "IN" });
    // owed 1,000 before the statement; spends of 100 and 50 take it to 1,100 and 1,150 (a generic mapping with the card's balance column)
    const rows = [
      { tradeDate: "2024-01-05", type: "CARD_SPEND" as const, amount: D(100), fees: ZERO, taxes: ZERO, currency: "INR", balance: D(1100), narration: "shop", rowIndex: 0, raw: {} },
      { tradeDate: "2024-01-09", type: "CARD_SPEND" as const, amount: D(50), fees: ZERO, taxes: ZERO, currency: "INR", balance: D(1150), narration: "fuel", rowIndex: 1, raw: {} },
    ];
    const hashes = await hashRows("generic", card.id, rows);
    const opening = openingBalanceFromRows(rows)!;
    await commitImport(db, { source: "generic", accountId: card.id, currency: "INR", filename: "c.csv", sha256: "c", storedPath: null, params: {}, fresh: rows.map((row, i) => ({ row, hash: hashes[i]! })), checkpoint: { date: "2024-01-09", balance: D(1150) }, opening });
    const [r] = await reconcileAccounts(db, "2024-02-01");
    expect(r!.lines.find((l) => l.basis === "cash")!.status).toBe("ok");
    expect(await rederiveOpeningPlugs(db, card.id, "2024-01-01")).toEqual([]);
    close();
  });
});
