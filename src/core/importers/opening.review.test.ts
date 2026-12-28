// Deleting an import batch (Settings → Delete) vs opening plugs and transfer links.
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { buildPositions } from "@/core/engine/positions";
import { D, ZERO } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { confirmTransfer } from "@/core/transfers";
import { commitImport, deleteImport } from "./commit";
import { hashRows } from "./hash";
import { openingBalanceFromRows } from "./toTransactions";
import type { CanonicalRow } from "./types";

type Db = Awaited<ReturnType<typeof testDb>>["db"];
type Line = [date: string, type: CanonicalRow["type"], amount: string, balance: string, narration: string];

function rows(lines: Line[]): CanonicalRow[] {
  return lines.map(([tradeDate, type, amount, balance, narration], i) => ({ tradeDate, type, amount: D(amount), fees: ZERO, taxes: ZERO, currency: "INR", balance: D(balance), narration, rowIndex: i, raw: {} }));
}

async function importStatement(db: Db, accountId: string, lines: Line[], filename: string) {
  const rs = rows(lines);
  const hashes = await hashRows("generic", accountId, rs);
  const existing = await repo.existingHashes(db, hashes);
  const fresh = rs.map((row, i) => ({ row, hash: hashes[i]! })).filter((h) => !existing.has(h.hash));
  const implied = openingBalanceFromRows(rs)!;
  const prior = await repo.listTransactions(db, { accountId, to: implied.firstRowDate }, { limit: 1, offset: 0 });
  const opening = prior.total === 0 && !implied.balance.isZero() ? implied : null;
  return commitImport(db, { source: "generic", accountId, currency: "INR", filename, sha256: filename, storedPath: null, params: {}, fresh, checkpoint: null, opening });
}

async function cash(db: Db, accountId: string): Promise<string> {
  const pos = buildPositions(await repo.allTransactions(db)).find((p) => p.accountId === accountId && p.instrumentId === null);
  return pos ? pos.quantity.toFixed() : "0";
}

/** What SettingsPage's "Delete" on an import row runs. */
async function deleteBatch(db: Db, id: string) {
  await deleteImport(db, id);
}

const LATER: Line[] = [
  ["2024-01-05", "WITHDRAWAL", "500", "9500", "upi"],
  ["2024-01-20", "DEPOSIT", "2000", "11500", "salary"],
];
const EARLIER_JOINING: Line[] = [
  ["2023-11-02", "DEPOSIT", "7000", "7000", "first credit"],
  ["2023-12-15", "DEPOSIT", "3000", "10000", "salary"],
];

describe("deleting the earlier statement's import after the plugs joined up", () => {
  it("the later statement keeps the balance it implies", async () => {
    const { db, close } = await testDb();
    const a = await repo.createAccount(db, { name: "Savings", institution: "Axis", type: "bank", currency: "INR", country: "IN" });
    await importStatement(db, a.id, LATER, "2024.pdf");
    const earlier = await importStatement(db, a.id, EARLIER_JOINING, "2023.pdf"); // removes the 2024 plug: the statements join
    expect(await cash(db, a.id)).toBe("11500");
    await deleteBatch(db, earlier.batchId); // wrong file / re-import after a parser fix
    // the 2024 statement alone still ends at 11,500; with its plug gone the ledger says 1,500
    expect(await cash(db, a.id)).toBe("11500");
    close();
  });
});

describe("deleting an import whose rows are linked as a transfer", () => {
  it("either removes the links or refuses before deleting anything", async () => {
    const { db, close } = await testDb();
    const a = await repo.createAccount(db, { name: "Savings", institution: "Axis", type: "bank", currency: "INR", country: "IN" });
    const b = await repo.createAccount(db, { name: "Broker", institution: "Zerodha", type: "broker", currency: "INR", country: "IN" });
    const r = await commitImport(db, {
      source: "generic", accountId: a.id, currency: "INR", filename: "s.csv", sha256: "s", storedPath: null, params: {},
      fresh: (await hashRows("generic", a.id, rows([["2024-01-05", "WITHDRAWAL", "500", "9500", "to broker"]]))).map((hash, i) => ({ row: rows([["2024-01-05", "WITHDRAWAL", "500", "9500", "to broker"]])[i]!, hash })),
      checkpoint: { date: "2024-01-05", balance: D(9500) },
    });
    const out = (await repo.listTransactions(db, { accountId: a.id })).rows[0]!;
    const into = await repo.createTransaction(db, { accountId: b.id, instrumentId: null, type: "DEPOSIT", tradeDate: "2024-01-05", quantity: null, price: null, amount: D(500), fees: ZERO, taxes: ZERO, currency: "INR", narration: "funds" });
    await confirmTransfer(db, { fromTxnId: out.id, toTxnId: into.id, madeBy: "you" });
    let threw = false;
    try {
      await deleteBatch(db, r.batchId);
    } catch {
      threw = true;
    }
    const cps = (await repo.allCheckpoints(db)).filter((c) => c.importBatchId === r.batchId);
    const txns = (await repo.listTransactions(db, { accountId: a.id })).rows;
    // all-or-nothing: if the delete failed, the batch's checkpoint must still be there
    if (threw) expect(cps.length).toBe(1);
    else expect(txns).toEqual([]);
    close();
  });
});
