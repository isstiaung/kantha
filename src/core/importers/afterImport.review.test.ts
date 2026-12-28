// Review: the app's own Confirm all / Create all / Add all after each import (afterImport.ts)
// against what the user decided by hand, and against replay. Each test states the behaviour the user would
// expect. Synthetic data only.

import { describe, expect, it } from "vitest";
import type { Db } from "@/core/db/drizzle";
import { testDb } from "@/core/db/testing";
import { loadSetup, parseSetup, perform, serialiseSetup } from "@/core/decisions";
import { adoptDefaults, adoptRequest, depositsToAdd, renewalPartner } from "@/core/fixedincome/adoptForm";
import { ignoredDeposits, scanDepositsDetailed } from "@/core/fixedincome/scan";
import { termsOf } from "@/core/fixedincome/terms";
import { D, ZERO } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { listTransferLinks } from "@/core/transfers";
import { afterImport } from "./afterImport";
import { commitImport } from "./commit";
import type { HashedRow } from "./hash";
import type { CanonicalRow } from "./types";

const AS_OF = "2024-12-31";
const HDFC: repo.AccountInput = { name: "Savings", institution: "HDFC Bank", type: "bank", currency: "INR", country: "IN" };
const AXIS: repo.AccountInput = { name: "Savings", institution: "Axis Bank", type: "bank", currency: "INR", country: "IN" };
const ZERODHA: repo.AccountInput = { name: "Equity", institution: "Zerodha", type: "broker", currency: "INR", country: "IN" };

type Line = [date: string, type: CanonicalRow["type"], amount: string, narration: string];

/** One statement file: its rows and its closing balance, committed as the import page commits it. */
async function statement(db: Db, accountId: string, file: string, lines: Line[]): Promise<void> {
  let balance = ZERO;
  const fresh: HashedRow[] = lines.map(([date, type, amount, narration], i) => {
    balance = type === "WITHDRAWAL" ? balance.minus(amount) : balance.plus(amount);
    return { row: { tradeDate: date, type, amount: D(amount), fees: ZERO, taxes: ZERO, currency: "INR", narration, balance, rowIndex: i, raw: {} }, hash: `${file}-${i}` };
  });
  const last = lines.at(-1)!;
  await commitImport(db, { source: "generic", accountId, currency: "INR", filename: `${file}.csv`, sha256: Buffer.from(file).toString("hex").padEnd(64, "0"), storedPath: null, params: {}, fresh, checkpoint: { date: last[0], balance } });
}

const HDFC_LINES: Line[] = [
  ["2024-01-02", "DEPOSIT", "500000", "SALARY SAMPLE EMPLOYER"],
  ["2024-02-10", "WITHDRAWAL", "40000", "NEFT TO AXIS BANK SELF ACCOUNT"],
  ["2024-03-01", "WITHDRAWAL", "100000", "FD BOOKED THROUGH NET - 111122223"],
  ["2024-05-15", "WITHDRAWAL", "25000", "NEFT TO ZERODHA BROKING"],
  ["2024-09-01", "DEPOSIT", "103250.50", "FD MATURED - 111122223"],
];
const AXIS_LINES: Line[] = [
  ["2024-01-05", "DEPOSIT", "1000", "INTEREST"],
  ["2024-02-10", "DEPOSIT", "40000", "NEFT FROM HDFC BANK SELF ACCOUNT"],
  ["2024-10-01", "DEPOSIT", "10", "INTEREST"],
];

async function setup(db: Db, hdfcLines: Line[] = HDFC_LINES) {
  const hdfc = await repo.createAccount(db, HDFC);
  const axis = await repo.createAccount(db, AXIS);
  const zerodha = await repo.createAccount(db, ZERODHA);
  await statement(db, hdfc.id, "hdfc", hdfcLines);
  await statement(db, axis.id, "axis", AXIS_LINES);
  return { hdfc, axis, zerodha };
}

async function depositCandidate(db: Db, reference: string) {
  const candidates = scanDepositsDetailed(await repo.allTransactions(db), await repo.listInstruments(db)).candidates;
  const c = depositsToAdd(candidates, await ignoredDeposits(db)).find((x) => x.reference.endsWith(reference));
  if (!c) throw new Error(`no candidate …${reference}`);
  return { c, partner: renewalPartner(candidates, c) };
}

describe("what the user decided by hand stays decided through the app's own steps", () => {
  it("a link the user undid is not linked again by the next import's Confirm all", async () => {
    const { db } = await testDb();
    const { hdfc, axis } = await setup(db);
    await afterImport(db, { accountId: axis.id, asOf: AS_OF });
    const between = (await listTransferLinks(db)).find((l) => l.out.accountId === hdfc.id && l.in.accountId === axis.id);
    expect(between?.link.confidence).toBe("high");
    // the user looked at it and said no: Transfers → Unlink (journalled as transfer.unlink)
    await perform(db, "transfer.unlink", { linkId: between!.link.id });
    expect((await listTransferLinks(db)).filter((l) => l.out.id === between!.out.id)).toEqual([]);
    // the next statement imported runs Confirm all again
    await afterImport(db, { accountId: hdfc.id, asOf: AS_OF });
    // FINDING: the pair is linked again (unlinkTransfer does not reject the pair; autoConfirm only skips rejected pairs)
    expect((await listTransferLinks(db)).filter((l) => l.out.id === between!.out.id)).toEqual([]);
  });

  it("a created other side the user deleted is not created again by the next import's Create all", async () => {
    const { db } = await testDb();
    const { hdfc, zerodha } = await setup(db);
    await afterImport(db, { accountId: hdfc.id, asOf: AS_OF });
    const mirror = (await repo.allTransactions(db)).find((t) => t.accountId === zerodha.id)!;
    expect(mirror.narration).toBe("Other side of: NEFT TO ZERODHA BROKING");
    // the user deleted it: the money did not go to this account (journalled as txn.delete)
    // FINDING (first): Transactions → Delete on a linked row fails with "FOREIGN KEY constraint failed" (transfer_links
    // references it; txn.delete does not unlink first, though clearAppLinks in transfers.ts shows how)
    await perform(db, "txn.delete", { id: mirror.id });
    await afterImport(db, { accountId: hdfc.id, asOf: AS_OF });
    // FINDING: the mirror is back
    expect((await repo.allTransactions(db)).filter((t) => t.accountId === zerodha.id)).toEqual([]);
  });

  it("'create the other side' by hand into another account than the app's choice puts it there", async () => {
    const { db } = await testDb();
    const { hdfc, zerodha } = await setup(db);
    const groww = await repo.createAccount(db, { name: "Stocks", institution: "Groww", type: "broker", currency: "INR", country: "IN" });
    await afterImport(db, { accountId: hdfc.id, asOf: AS_OF });
    const topUp = (await repo.allTransactions(db)).find((t) => t.narration === "NEFT TO ZERODHA BROKING")!;
    expect((await repo.allTransactions(db)).filter((t) => t.accountId === zerodha.id)).toHaveLength(1);
    // an older journal: the user had created the other side in Groww (the narration misled the app's guess)
    // FINDING: throws "This transaction is already part of a transfer link" instead of moving the created side
    await perform(db, "transfer.mirror", { legId: topUp.id, toAccountId: groww.id });
    const link = (await listTransferLinks(db)).find((l) => l.out.id === topUp.id)!;
    expect(link.in.accountId).toBe(groww.id);
    expect((await repo.allTransactions(db)).filter((t) => t.accountId === zerodha.id)).toEqual([]);
  });

  it("a deposit the user added by hand with its own rate replays over the app's Add all", async () => {
    // the older app: the user added the open deposit with the bank's rate and maturity typed in (journalled as deposit.add)
    const OPEN: Line[] = [...HDFC_LINES, ["2024-06-01", "WITHDRAWAL", "100000", "FD BOOKED THROUGH NET - 777788889"], ["2024-12-20", "DEPOSIT", "5", "INTEREST"]];
    const before = await testDb();
    await setup(before.db, OPEN);
    const { c, partner } = await depositCandidate(before.db, "788889");
    const form = adoptDefaults(c, partner, "HDFC Bank", AS_OF);
    await perform(before.db, "deposit.add", adoptRequest(form, { ...form, rate: "7.5", rateTouched: true, maturityDate: "2030-06-01", maturityTouched: true }));
    const setupText = await serialiseSetup(before.db);
    const typed = (await repo.listInstruments(before.db)).find((i) => i.name.endsWith("788889"))!;
    expect(termsOf(typed)).toMatchObject({ rate: D("7.5"), maturityDate: "2030-06-01" });

    // the rebuild: the statements come back, the app's Add all runs after the import, then the saved decisions
    const after = await testDb();
    await setup(after.db, OPEN);
    await afterImport(after.db, { accountId: (await repo.listAccounts(after.db)).find((a) => a.institution === "HDFC Bank")!.id, asOf: AS_OF });
    const r = await loadSetup(after.db, parseSetup(setupText));
    // FINDING: deposit.add fails ("already linked to a holding"); the deposit keeps the app's assumed 7% and a one-year maturity
    expect(r.outcomes.filter((o) => o.status === "failed").map((o) => `${o.what}: ${o.message ?? ""}`)).toEqual([]);
    const rebuilt = (await repo.listInstruments(after.db)).find((i) => i.name.endsWith("788889"))!;
    expect(termsOf(rebuilt)).toMatchObject({ rate: D("7.5"), maturityDate: "2030-06-01" });
  });
});

describe("the app's own steps are replayable from the files alone", () => {
  it("Add all after an import gives the same deposit whatever day the import runs on", async () => {
    // an open deposit whose one-year default has passed on one day and not the other; the statement runs on past both
    const OPEN: Line[] = [["2024-03-01", "WITHDRAWAL", "100000", "FD BOOKED THROUGH NET - 555566667"], ["2025-06-30", "DEPOSIT", "5", "INTEREST"]];
    const run = async (asOf: string) => {
      const { db } = await testDb();
      const hdfc = await repo.createAccount(db, HDFC);
      await statement(db, hdfc.id, "hdfc", OPEN);
      const r = await afterImport(db, { accountId: hdfc.id, asOf });
      const inst = (await repo.listInstruments(db)).find((i) => i.name.endsWith("566667"));
      const rows = (await repo.allTransactions(db)).map((t) => `${t.tradeDate} ${t.type} ${t.amount.toFixed()} ${t.instrumentId ? "inst" : ""}`).sort();
      return { deposits: r.deposits, terms: inst ? termsOf(inst) : null, rows };
    };
    // FINDING: afterStatements passes today() as asOf; adoptDefaults' autoRenew (and adoptDeposit's own roll-over rule) read it,
    // so a rebuild weeks later books a renewal the original import did not (or the other way round)
    expect(await run("2025-02-15")).toEqual(await run("2025-04-15"));
  });
});
