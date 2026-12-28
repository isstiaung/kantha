// Review: the folder run now runs the app's own steps once at the end, but each line's
// afterStatements (and every price fetch's afterPricesFetched) still replays the waiting decisions as their files return. A
// decision the user made about something the app's steps produced (an unlinked app link, a deleted other side, a kept link)
// therefore replays before that thing exists. Synthetic data; the sequence below is runFolderPlan's, line by line.

import { describe, expect, it } from "vitest";
import type { Db } from "@/core/db/drizzle";
import { testDb } from "@/core/db/testing";
import { afterImportCommitted, loadSetup, parseSetup, perform, serialiseSetup } from "@/core/decisions";
import { setupStatus } from "@/core/decisions/journal";
import { withLedgerLock } from "@/core/ledgerLock";
import { D, ZERO } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { listTransferLinks } from "@/core/transfers";
import { afterImport } from "./afterImport";
import { commitImport } from "./commit";
import type { HashedRow } from "./hash";
import { afterStatements } from "./statementImport";
import type { CanonicalRow } from "./types";

type Line = [date: string, type: CanonicalRow["type"], amount: string, narration: string];

async function statement(db: Db, accountId: string, file: string, lines: Line[]): Promise<void> {
  let balance = ZERO;
  const fresh: HashedRow[] = lines.map(([date, type, amount, narration], i) => {
    balance = type === "WITHDRAWAL" ? balance.minus(amount) : balance.plus(amount);
    return { row: { tradeDate: date, type, amount: D(amount), fees: ZERO, taxes: ZERO, currency: "INR", narration, balance, rowIndex: i, raw: {} }, hash: `${file}-${i}` };
  });
  const last = lines.at(-1)!;
  await commitImport(db, { source: "generic", accountId, currency: "INR", filename: `${file}.csv`, sha256: Buffer.from(file).toString("hex").padEnd(64, "0"), storedPath: null, params: {}, fresh, checkpoint: { date: last[0], balance } });
}

const HDFC: Line[] = [["2024-01-02", "DEPOSIT", "500000", "SALARY SAMPLE EMPLOYER"], ["2024-02-10", "WITHDRAWAL", "40000", "NEFT TO AXIS BANK SELF ACCOUNT"]];
const AXIS: Line[] = [["2024-01-05", "DEPOSIT", "1000", "INTEREST"], ["2024-02-10", "DEPOSIT", "40000", "NEFT FROM HDFC BANK SELF ACCOUNT"]];

async function accounts(db: Db) {
  const hdfc = await repo.createAccount(db, { name: "Savings", institution: "HDFC Bank", type: "bank", currency: "INR", country: "IN" });
  const axis = await repo.createAccount(db, { name: "Savings", institution: "Axis Bank", type: "bank", currency: "INR", country: "IN" });
  return { hdfc, axis };
}

describe("a folder run replays decisions before its own steps have made what they are about", () => {
  it("an unlink of a link the app made replays as the folder import runs it: the pair stays unlinked", async () => {
    // in the app: two statements imported one by one, the app linked the pair, the user unlinked it (transfer.unlink)
    const before = await testDb();
    const b = await accounts(before.db);
    await statement(before.db, b.hdfc.id, "hdfc", HDFC);
    await statement(before.db, b.axis.id, "axis", AXIS);
    await afterImport(before.db, { accountId: b.axis.id });
    const link = (await listTransferLinks(before.db)).find((l) => l.out.accountId === b.hdfc.id)!;
    expect(link.link.confidence).toBe("high");
    await perform(before.db, "transfer.unlink", { linkId: link.link.id });
    const setup = await serialiseSetup(before.db);

    // the rebuild: setup loaded, then the folder run's sequence: commit + afterStatements (auto off) per line, then the app's steps
    // once, then the replay again (runFolderPlan, folder.ts)
    const after = await testDb();
    const a = await accounts(after.db);
    await withLedgerLock(after.db, () => loadSetup(after.db, parseSetup(setup)));
    await statement(after.db, a.hdfc.id, "hdfc", HDFC);
    await afterStatements(after.db, a.hdfc, { committed: true, auto: false });
    await statement(after.db, a.axis.id, "axis", AXIS);
    // FINDING: afterStatements ends with afterImportCommitted whatever `auto` says, so transfer.unlink replays here, finds no
    // link (Confirm all has not run yet) and fails; the decline is never recorded
    await afterStatements(after.db, a.axis, { committed: true, auto: false });
    await afterImport(after.db, { accountId: a.axis.id });
    await afterImportCommitted(after.db);
    expect((await setupStatus(after.db)).failed.map((f) => `${f.what}: ${f.message}`)).toEqual([]);
    // ...and then Confirm all, at the end of the run, links the pair the user had unlinked
    expect((await listTransferLinks(after.db)).filter((l) => l.out.accountId === a.hdfc.id)).toEqual([]);
  });
});
