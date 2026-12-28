// Transfer links and the memories beside them (rejected, kept, declined).
// Each test states an invariant of the link machine (docs/STATE-MACHINES.md). Synthetic data.

import { describe, expect, it } from "vitest";
import type { Db } from "@/core/db/drizzle";
import { testDb } from "@/core/db/testing";
import { perform } from "@/core/decisions";
import { afterImport } from "@/core/importers/afterImport";
import { commitImport, deleteImport } from "@/core/importers/commit";
import type { HashedRow } from "@/core/importers/hash";
import type { CanonicalRow } from "@/core/importers/types";
import { D, ZERO } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { listTransferLinks, rejectSuggestion, suggestTransfers } from "./index";

const AS_OF = "2024-12-31";
type Line = [date: string, type: CanonicalRow["type"], amount: string, narration: string];

async function statement(db: Db, accountId: string, file: string, lines: Line[]): Promise<string> {
  let balance = ZERO;
  const fresh: HashedRow[] = lines.map(([date, type, amount, narration], i) => {
    balance = type === "WITHDRAWAL" ? balance.minus(amount) : balance.plus(amount);
    return { row: { tradeDate: date, type, amount: D(amount), fees: ZERO, taxes: ZERO, currency: "INR", narration, balance, rowIndex: i, raw: {} }, hash: `${file}-${i}` };
  });
  const last = lines.at(-1)!;
  const r = await commitImport(db, { source: "generic", accountId, currency: "INR", filename: `${file}.csv`, sha256: Buffer.from(file).toString("hex").padEnd(64, "0"), storedPath: null, params: {}, fresh, checkpoint: { date: last[0], balance } });
  return r.batchId;
}

const HDFC: Line[] = [
  ["2024-01-02", "DEPOSIT", "500000", "SALARY SAMPLE EMPLOYER"],
  ["2024-02-10", "WITHDRAWAL", "40000", "NEFT TO AXIS BANK SELF ACCOUNT"],
  ["2024-05-15", "WITHDRAWAL", "25000", "NEFT TO ZERODHA BROKING"],
];
const AXIS: Line[] = [
  ["2024-01-05", "DEPOSIT", "1000", "INTEREST"],
  ["2024-02-10", "DEPOSIT", "40000", "NEFT FROM HDFC BANK SELF ACCOUNT"],
];

async function setup(db: Db) {
  const hdfc = await repo.createAccount(db, { name: "Savings", institution: "HDFC Bank", type: "bank", currency: "INR", country: "IN" });
  const axis = await repo.createAccount(db, { name: "Savings", institution: "Axis Bank", type: "bank", currency: "INR", country: "IN" });
  const zerodha = await repo.createAccount(db, { name: "Equity", institution: "Zerodha", type: "broker", currency: "INR", country: "IN" });
  await statement(db, hdfc.id, "hdfc", HDFC);
  const axisBatch = await statement(db, axis.id, "axis", AXIS);
  return { hdfc, axis, zerodha, axisBatch };
}

describe("transfer links: rejected / kept / declined survive the rows they name being re-imported", () => {
  it("a pair the user rejected stays rejected after its statement is deleted and imported again", async () => {
    const { db } = await testDb();
    const { hdfc, axis, axisBatch } = await setup(db);
    const pair = (await suggestTransfers(db)).find((s) => s.from.accountId === hdfc.id && s.to.accountId === axis.id)!;
    await rejectSuggestion(db, pair.from.id, pair.to.id);
    expect((await suggestTransfers(db)).some((s) => s.from.id === pair.from.id)).toBe(false);
    // Import → Delete, then the same file again: the rows come back under new ids (the hash is the same)
    await deleteImport(db, axisBatch);
    await statement(db, axis.id, "axis", AXIS);
    // FINDING: transfers.rejected (and .kept, .declined) are keyed by row id, so the rejection no longer matches, and the
    // next import's Confirm all links the pair the user said is not a transfer
    expect((await suggestTransfers(db)).some((s) => s.from.id === pair.from.id)).toBe(false);
    await afterImport(db, { accountId: axis.id, asOf: AS_OF });
    expect((await listTransferLinks(db)).filter((l) => l.out.id === pair.from.id)).toEqual([]);
  });

  it("unlinking a created counterpart's link removes the counterpart: a mirror row never stands without its link", async () => {
    const { db } = await testDb();
    const { zerodha } = await setup(db);
    await afterImport(db, { accountId: zerodha.id, asOf: AS_OF });
    const link = (await listTransferLinks(db)).find((l) => l.in.accountId === zerodha.id)!;
    expect((link.in.raw as Record<string, unknown>).mirrorOf).toBeTruthy();
    // Transfers → Unlink is offered on every link, created counterparts included
    await perform(db, "transfer.unlink", { linkId: link.link.id });
    // FINDING: the mirror row stays, unlinked: money in the broker that is the other side of nothing (it is not suggested
    // again, and suggestMirrors sees it as the counterpart, so no new one is made either)
    const orphans = (await repo.allTransactions(db)).filter((t) => t.accountId === zerodha.id && (t.raw as Record<string, unknown> | null)?.mirrorOf);
    expect(orphans).toEqual([]);
  });
});
