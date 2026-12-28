// After an import the app runs what the user used to click: Confirm all ≥ 0.9, Create all, and Add all for the deposits whose
// dialog submits unedited. What it leaves is listed on To settle; running it again changes nothing. Synthetic data only.

import { describe, expect, it } from "vitest";
import type { Db } from "@/core/db/drizzle";
import { testDb } from "@/core/db/testing";
import { perform } from "@/core/decisions";
import { termsOf } from "@/core/fixedincome/terms";
import { D, ZERO } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { openItems } from "@/core/settle/items";
import { buildSnapshot, diffSnapshots } from "@/core/snapshot";
import { listTransferLinks, suggestTransfers } from "@/core/transfers";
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
  await commitImport(db, { source: "generic", accountId, currency: "INR", filename: `${file}.csv`, sha256: file.padEnd(64, "0"), storedPath: null, params: {}, fresh, checkpoint: { date: last[0], balance } });
}

async function setup(db: Db) {
  const hdfc = await repo.createAccount(db, HDFC);
  const axis = await repo.createAccount(db, AXIS);
  const zerodha = await repo.createAccount(db, ZERODHA);
  await statement(db, hdfc.id, "hdfc", [
    ["2024-01-02", "DEPOSIT", "500000", "SALARY SAMPLE EMPLOYER"],
    ["2024-02-10", "WITHDRAWAL", "40000", "NEFT TO AXIS BANK SELF ACCOUNT"],
    ["2024-03-01", "WITHDRAWAL", "100000", "FD BOOKED THROUGH NET - 111122223"],
    ["2024-03-05", "WITHDRAWAL", "100000", "FD BOOKED THROUGH NET - 444455556"],
    ["2024-05-15", "WITHDRAWAL", "25000", "NEFT TO ZERODHA BROKING"],
    ["2024-08-01", "WITHDRAWAL", "7000", "IMPS 4321"],
    ["2024-09-01", "DEPOSIT", "103250.50", "FD MATURED - 111122223"],
    // six months at 17%: the implied rate is outside the dialog's 0–30%
    ["2024-09-05", "DEPOSIT", "117000", "FD MATURED - 444455556"],
  ]);
  await statement(db, axis.id, "axis", [
    ["2024-01-05", "DEPOSIT", "1000", "INTEREST"],
    ["2024-02-10", "DEPOSIT", "40000", "NEFT FROM HDFC BANK SELF ACCOUNT"],
    ["2024-08-03", "DEPOSIT", "7000", "CREDIT"],
    ["2024-10-01", "DEPOSIT", "10", "INTEREST"],
  ]);
  return { hdfc, axis, zerodha };
}

describe("after an import (the app's own Confirm all, Create all, Add all)", () => {
  it("links the transfer between two bank statements with no click, creates the other side, adds what its values fill", async () => {
    const { db, close } = await testDb();
    const { hdfc, axis, zerodha } = await setup(db);
    const r = await afterImport(db, { accountId: axis.id, asOf: AS_OF });
    expect(r).toMatchObject({ ran: true, linked: 1, created: 1, deposits: 1, pairsLeft: 1 });
    expect(r.lines[0]).toBe("Linked 1 transfer. Created the other side of 1 transfer. Added 1 FD or RD.");

    const links = await listTransferLinks(db);
    const between = links.find((l) => l.out.accountId === hdfc.id && l.in.accountId === axis.id)!;
    expect([between.out.narration, between.in.narration, between.link.confidence]).toEqual(["NEFT TO AXIS BANK SELF ACCOUNT", "NEFT FROM HDFC BANK SELF ACCOUNT", "high"]);
    // the other side of the broker top-up, whose statement is not imported
    expect(links.find((l) => l.in.accountId === zerodha.id)?.in.narration).toBe("Other side of: NEFT TO ZERODHA BROKING");
    // the deposit whose dialog submits unedited is added; the one whose implied rate the dialog refuses stays for the user
    expect((await repo.listInstruments(db)).filter((i) => i.kind === "fd").map((i) => i.name)).toEqual(["HDFC Bank FD …122223"]);
    expect(r.depositsLeft).toEqual([{ name: "HDFC Bank FD …455556", reason: expect.stringMatching(/^its interest rate [\d.]+% is not between 0% and 30%$/) }]);

    // what it left is on To settle: the loose pair and the deposit
    const items = await openItems(db, AS_OF);
    expect(items.find((i) => i.id === "gap:transfer-pairs")?.title).toBe("1 possible transfer between your accounts to link, or to say is not a transfer");
    const deposits = items.find((i) => i.id === `gap:deposits:${hdfc.id}`)!;
    expect(deposits.title).toBe("HDFC Bank · Savings: 1 FD found in its statements, not added yet");
    expect(deposits.detail).toContain("…455556");
    expect(deposits.route).toBe("/fixed-income");
    close();
  });

  it("running it again, or the clicked Confirm all, Create all and Add all an older journal holds, changes nothing", async () => {
    const { db, close } = await testDb();
    const { axis } = await setup(db);
    await afterImport(db, { accountId: axis.id, asOf: AS_OF });
    const before = await buildSnapshot(db, AS_OF);
    const rows = (await repo.allTransactions(db)).length;
    const links = (await listTransferLinks(db)).length;

    const again = await afterImport(db, { accountId: axis.id, asOf: AS_OF });
    expect(again).toMatchObject({ linked: 0, created: 0, deposits: 0, pairsLeft: 1 });
    const opts = { maxDays: 3, fxTolerancePct: 1.5 };
    expect((await perform(db, "transfers.autoConfirm", { ...opts, minScore: 0.9 })).linked).toEqual([]);
    expect(await perform(db, "transfers.mirrorAll", opts)).toBe(0);
    expect(await perform(db, "deposits.addAll", {})).toMatchObject({ deposits: 0, holdings: 0 });

    expect((await repo.allTransactions(db)).length).toBe(rows);
    expect((await listTransferLinks(db)).length).toBe(links);
    expect(diffSnapshots(before, await buildSnapshot(db, AS_OF))).toEqual([]);
    close();
  });

  it("a pair confirmed by hand takes the place of the app's link of one of its rows; a mirror asked for again is the same one", async () => {
    const { db, close } = await testDb();
    const { hdfc, axis, zerodha } = await setup(db);
    await afterImport(db, { accountId: axis.id, asOf: AS_OF });
    // a second Axis credit the user says is the real other side of the HDFC transfer
    const credit = await perform(db, "txn.create", { accountId: axis.id, instrumentId: null, type: "DEPOSIT", tradeDate: "2024-02-11", quantity: null, price: null, amount: D(40000), fees: ZERO, taxes: ZERO, currency: "INR", narration: "NEFT CR HDFC", notes: null });
    const out = (await repo.allTransactions(db)).find((t) => t.narration === "NEFT TO AXIS BANK SELF ACCOUNT")!;
    await perform(db, "transfer.confirm", { fromTxnId: out.id, toTxnId: credit.id });
    expect((await listTransferLinks(db)).filter((l) => l.out.id === out.id).map((l) => l.in.narration)).toEqual(["NEFT CR HDFC"]);
    // the broker top-up already has its created other side: asking for it again gives the same link, no second row
    const topUp = (await repo.allTransactions(db)).find((t) => t.narration === "NEFT TO ZERODHA BROKING")!;
    const rows = (await repo.allTransactions(db)).length;
    await perform(db, "transfer.mirror", { legId: topUp.id, toAccountId: zerodha.id });
    expect((await repo.allTransactions(db)).length).toBe(rows);
    // and the Zerodha row entered by hand later is that side: it takes the created row's place
    await perform(db, "txn.create", { accountId: zerodha.id, instrumentId: null, type: "DEPOSIT", tradeDate: "2024-05-15", quantity: null, price: null, amount: D(25000), fees: ZERO, taxes: ZERO, currency: "INR", narration: "Funds added", notes: null });
    expect((await repo.allTransactions(db)).filter((t) => t.accountId === zerodha.id).map((t) => t.narration)).toEqual(["Funds added"]);
    expect((await listTransferLinks(db)).find((l) => l.out.id === topUp.id)?.in.narration).toBe("Funds added");
    expect(hdfc.id).toBeTruthy();
    close();
  });

  it("an unlinked pair confirmed by hand again is linked; a deleted other side created by hand again is created", async () => {
    const { db, close } = await testDb();
    const { axis, zerodha } = await setup(db);
    await afterImport(db, { accountId: axis.id });
    const between = (await listTransferLinks(db)).find((l) => l.in.accountId === axis.id)!;
    await perform(db, "transfer.unlink", { linkId: between.link.id });
    // not suggested again, so not listed as left to review
    expect((await suggestTransfers(db)).some((s) => s.from.id === between.out.id && s.to.id === between.in.id)).toBe(false);
    await perform(db, "transfer.confirm", { fromTxnId: between.out.id, toTxnId: between.in.id });
    expect((await listTransferLinks(db)).some((l) => l.out.id === between.out.id && l.in.id === between.in.id)).toBe(true);

    const mirror = (await repo.allTransactions(db)).find((t) => t.accountId === zerodha.id)!;
    const legId = (mirror.raw as { mirrorOf: string }).mirrorOf;
    await perform(db, "txn.delete", { id: mirror.id });
    await afterImport(db, { accountId: axis.id });
    expect((await repo.allTransactions(db)).filter((t) => t.accountId === zerodha.id)).toEqual([]);
    await perform(db, "transfer.mirror", { legId, toAccountId: zerodha.id });
    expect((await repo.allTransactions(db)).filter((t) => t.accountId === zerodha.id).map((t) => t.narration)).toEqual(["Other side of: NEFT TO ZERODHA BROKING"]);
    close();
  });

  it("a deposit the app added, ignored by hand, is taken out again: the bank's rows are as imported", async () => {
    const { db, close } = await testDb();
    const { axis } = await setup(db);
    const imported = (await repo.allTransactions(db)).map((t) => `${t.id} ${t.type} ${t.instrumentId ?? ""}`).sort();
    expect((await afterImport(db, { accountId: axis.id })).deposits).toBe(1);
    expect((await repo.listInstruments(db)).some((i) => i.name.endsWith("122223"))).toBe(true);
    await perform(db, "deposit.ignore", { reference: "111122223" });
    expect((await repo.listInstruments(db)).some((i) => i.name.endsWith("122223"))).toBe(false);
    const ids = new Set(imported.map((x) => x.split(" ")[0]));
    // the transfer links and created rows stay; the deposit's rows are back as imported
    expect((await repo.allTransactions(db)).filter((t) => ids.has(t.id)).map((t) => `${t.id} ${t.type} ${t.instrumentId ?? ""}`).sort()).toEqual(imported);
    // and not added again by the next import's Add all
    expect((await afterImport(db, { accountId: axis.id })).deposits).toBe(0);
    close();
  });

  it("a deposit edited by hand after the app added it is the user's: a replayed Add does not take it back", async () => {
    const { db, close } = await testDb();
    const { axis } = await setup(db);
    await afterImport(db, { accountId: axis.id });
    const fd = (await repo.listInstruments(db)).find((i) => i.name.endsWith("122223"))!;
    await perform(db, "fixedIncome.update", { instrumentId: fd.id, name: "My FD", isin: null, terms: termsOf(fd)!, notes: null });
    await expect(perform(db, "deposit.ignore", { reference: "111122223" })).resolves.toBeUndefined();
    expect((await repo.listInstruments(db)).find((i) => i.id === fd.id)?.name).toBe("My FD");
    close();
  });

  it("does nothing with the setting off; every pair stays suggested and listed", async () => {
    const { db, close } = await testDb();
    const { axis } = await setup(db);
    await perform(db, "settings.save", { autoAfterImport: false });
    expect(await afterImport(db, { accountId: axis.id, asOf: AS_OF })).toMatchObject({ ran: false, linked: 0, created: 0, deposits: 0, lines: [] });
    expect(await listTransferLinks(db)).toEqual([]);
    expect((await suggestTransfers(db)).length).toBe(2);
    expect((await openItems(db, AS_OF)).find((i) => i.id === "gap:transfer-pairs")?.title).toBe("2 possible transfers between your accounts to link, or to say are not transfers");
    close();
  });
});
