// State-machine audit: an accepted To-settle item. accepted → settled happens on the first read that
// does not produce the item, and the acceptance is dropped with it; the item coming back is open again, reason lost.

import { describe, expect, it } from "vitest";
import type { Db } from "@/core/db/drizzle";
import { testDb } from "@/core/db/testing";
import { commitImport, deleteImport } from "@/core/importers/commit";
import type { HashedRow } from "@/core/importers/hash";
import type { CanonicalRow } from "@/core/importers/types";
import { D, ZERO } from "@/core/model/decimal";
import { today } from "@/core/model/dates";
import * as repo from "@/core/repo";
import { settleList } from "./index";
import { acceptItem, loadAccepted } from "./state";

type Line = [date: string, type: CanonicalRow["type"], amount: string, narration: string];

async function statement(db: Db, accountId: string, file: string, lines: Line[]): Promise<string> {
  let balance = ZERO;
  const fresh: HashedRow[] = lines.map(([date, type, amount, narration], i) => {
    balance = type === "WITHDRAWAL" ? balance.minus(amount) : balance.plus(amount);
    return { row: { tradeDate: date, type, amount: D(amount), fees: ZERO, taxes: ZERO, currency: "INR", narration, balance, rowIndex: i, raw: {} }, hash: `${file}-${i}` };
  });
  const last = lines.at(-1)!;
  return (await commitImport(db, { source: "generic", accountId, currency: "INR", filename: `${file}.csv`, sha256: Buffer.from(file).toString("hex").padEnd(64, "0"), storedPath: null, params: {}, fresh, checkpoint: { date: last[0], balance } })).batchId;
}

const AXIS: Line[] = [["2024-02-10", "DEPOSIT", "40000", "NEFT FROM HDFC BANK SELF ACCOUNT"]];

describe("an accepted item that goes away for one read", () => {
  it("keeps its acceptance when it is produced again (a deleted and re-imported statement; a dashboard read mid-import)", async () => {
    const { db } = await testDb();
    const hdfc = await repo.createAccount(db, { name: "Savings", institution: "HDFC Bank", type: "bank", currency: "INR", country: "IN" });
    const axis = await repo.createAccount(db, { name: "Savings", institution: "Axis Bank", type: "bank", currency: "INR", country: "IN" });
    await statement(db, hdfc.id, "hdfc", [["2024-01-02", "DEPOSIT", "500000", "SALARY"], ["2024-02-10", "WITHDRAWAL", "40000", "NEFT TO AXIS BANK SELF ACCOUNT"]]);
    const axisBatch = await statement(db, axis.id, "axis", AXIS);
    const first = await settleList(db);
    const item = first.open.find((i) => i.id === "gap:transfer-pairs")!;
    expect(item).toBeDefined();
    await acceptItem(db, item, "both sides are mine; linking waits for the Axis statement of March", today());
    expect((await settleList(db)).accepted.map((a) => a.item.id)).toEqual(["gap:transfer-pairs"]);

    // the Axis import is deleted (by mistake) and a page reads To settle before it is imported again
    await deleteImport(db, axisBatch);
    await settleList(db);
    await statement(db, axis.id, "axis", AXIS);
    const again = await settleList(db);
    // FINDING: recordSeen (settle/state.ts) drops the acceptance on the first read that does not produce the item, with no
    // grace period, and runs on a read path outside the ledger lock, so a refetch during an import sees the same gap
    expect(Object.keys(await loadAccepted(db))).toEqual(["gap:transfer-pairs"]);
    expect(again.accepted.map((a) => a.item.id)).toEqual(["gap:transfer-pairs"]);
  });
});
