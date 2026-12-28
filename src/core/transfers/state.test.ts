// Where a row stands as a side of a transfer (`transferState`), and what stands on a row the user changes (`afterLegChanged`).
// Synthetic data only.
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import type { Db } from "@/core/db/drizzle";
import { transferLinks, type Transaction } from "@/core/db/schema";
import { testDb } from "@/core/db/testing";
import { perform } from "@/core/decisions";
import { txnDelete, txnUpdate } from "@/core/decisions/actions/transactions";
import { D, ZERO } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { dataHealth } from "@/core/reconcile";
import { confirmTransfer, HANDOVER_LINK_NOTE, isKeptLink, linkMadeBy, listTransferLinks, mirrorTransfer, PLACED_BY_YOU_NOTE, replaceMirrorsWithRows, transferState, type TransferMemories } from "./index";

const DAY = "2026-06-30";
const none: TransferMemories = { kept: new Set(), notIn: new Map() };

describe("transferState", () => {
  it("who made a link: the app's by how sure it was or its note, a created side from before that was kept by nobody's word", () => {
    expect(linkMadeBy({ confidence: "high", note: null }, false)).toBe("app");
    expect(linkMadeBy({ confidence: "manual", note: null }, false)).toBe("you");
    expect(linkMadeBy({ confidence: "manual", note: HANDOVER_LINK_NOTE }, false)).toBe("app");
    expect(linkMadeBy({ confidence: "manual", note: null }, true)).toBe("unknown");
    expect(linkMadeBy({ confidence: "manual", note: PLACED_BY_YOU_NOTE }, true)).toBe("you");
  });
  it("one answer for a row", () => {
    const link = { confidence: "high", note: null };
    expect(transferState({ identity: "a", names: [], link: { link, pair: "a|b", created: true, doubt: ["x"] } }, { ...none, kept: new Set(["a|b"]) })).toEqual({ k: "linked", by: "app", other: "created", kept: true, doubt: ["x"] });
    expect(transferState({ identity: "a", names: ["z"], score: 0.7 }, none)).toEqual({ k: "suggested", score: 0.7 });
    expect(transferState({ identity: "a", names: ["y", "z"], unplaced: true }, none)).toEqual({ k: "unplaced" });
    expect(transferState({ identity: "a", names: ["y", "z"] }, { ...none, notIn: new Map([["a", new Set(["z"])]]) })).toEqual({ k: "plain", names: ["y", "z"] });
    expect(transferState({ identity: "a", names: ["y", "z"] }, { ...none, notIn: new Map([["a", new Set(["y", "z"])]]) })).toEqual({ k: "dismissed" });
    expect(transferState({ identity: "a", names: [] }, none)).toEqual({ k: "plain", names: [] });
  });
});

async function setup() {
  const t = await testDb();
  const account = (institution: string, type: "bank" | "broker") => repo.createAccount(t.db, { name: "Main", institution, type, currency: "INR", country: "IN" });
  const bank = await account("HDFC Bank", "bank");
  const axis = await account("Axis Bank", "bank");
  const broker = await account("Zerodha", "broker");
  const add = (accountId: string, type: Transaction["type"], amount: number, narration: string, date = "2026-02-10") =>
    repo.createTransaction(t.db, { accountId, instrumentId: null, type, tradeDate: date, quantity: null, price: null, amount: D(amount), fees: ZERO, taxes: ZERO, currency: "INR", narration });
  return { ...t, bank, axis, broker, add };
}
const linkOf = async (db: Db, id: string) => (await listTransferLinks(db)).find((l) => l.out.id === id || l.in.id === id);
const unmatched = async (db: Db) => (await dataHealth(db, DAY)).filter((i) => i.kind === "unmatched_transfer");

describe("Reconcile asks once about an unmatched transfer", () => {
  it("rejected, or said to have gone to none of them: not asked again", async () => {
    const { db, close, bank, axis, add } = await setup();
    const out = await add(bank.id, "WITHDRAWAL", 90000, "NEFT TO AXIS BANK SAMPLE");
    // the account's own rows show the day, so no other side is offered
    const inn = await add(axis.id, "DEPOSIT", 90000, "NEFT FROM HDFC BANK SAMPLE");
    expect((await unmatched(db)).map((i) => [i.transactionId, i.namedAccountIds]).sort()).toEqual([[out.id, [axis.id]], [inn.id, [bank.id]]].sort());
    await perform(db, "transfer.reject", { fromTxnId: out.id, toTxnId: inn.id });
    expect(await unmatched(db)).toEqual([]);
    const lone = await add(axis.id, "WITHDRAWAL", 70000, "NEFT TO HDFC BANK SAMPLE");
    const [issue] = (await unmatched(db)).filter((i) => i.transactionId === lone.id);
    if (issue) await perform(db, "transfer.decline", { legId: lone.id, accountIds: issue.namedAccountIds! });
    expect(await unmatched(db)).toEqual([]);
    close();
  });
});

describe("a link by hand over a link the app took over from a created side", () => {
  it("gives way to the user's", async () => {
    const { db, close, bank, axis, broker, add } = await setup();
    const out = await add(bank.id, "WITHDRAWAL", 5000, "NEFT SAMPLE");
    await mirrorTransfer(db, out.id, broker.id, { madeBy: "app" });
    const real = await add(broker.id, "DEPOSIT", 5000, "FUNDS ADDED");
    expect(await replaceMirrorsWithRows(db, broker.id, [real])).toBe(1);
    const right = await add(axis.id, "DEPOSIT", 5000, "NEFT SAMPLE");
    await perform(db, "transfer.confirm", { fromTxnId: out.id, toTxnId: right.id });
    const link = (await linkOf(db, out.id))!;
    expect([link.in.id, linkMadeBy(link.link, false)]).toEqual([right.id, "you"]);
    close();
  });
});

describe("a changed row and what stands on it", () => {
  it("a link the user kept is judged again when the money changes, not when a note does", async () => {
    const { db, close, bank, axis, add } = await setup();
    const out = await add(bank.id, "WITHDRAWAL", 5000, "NEFT SAMPLE");
    const inn = await add(axis.id, "DEPOSIT", 5000, "NEFT SAMPLE");
    const link = await confirmTransfer(db, { fromTxnId: out.id, toTxnId: inn.id, madeBy: "you", reviewed: true });
    await perform(db, "txn.update", { id: inn.id, patch: { notes: "seen" } });
    expect(await isKeptLink(db, link)).toBe(true);
    await perform(db, "txn.update", { id: inn.id, patch: { amount: D(4000) } });
    expect(await isKeptLink(db, link)).toBe(false);
    expect(await linkOf(db, out.id)).toBeDefined();
    // moved into the account the money left: nothing moved between accounts
    await perform(db, "txn.update", { id: inn.id, patch: { accountId: bank.id } });
    expect(await linkOf(db, out.id)).toBeUndefined();
    close();
  });

  it("a created side the user wrote on keeps what they wrote", async () => {
    const { db, close, bank, broker, add } = await setup();
    const out = await add(bank.id, "WITHDRAWAL", 5000, "NEFT TO ZERODHA SAMPLE");
    await mirrorTransfer(db, out.id, broker.id, { madeBy: "app" });
    await perform(db, "txn.update", { id: (await linkOf(db, out.id))!.in.id, patch: { notes: "for the SIP" } });
    await perform(db, "txn.update", { id: out.id, patch: { amount: D(5500), tradeDate: "2026-02-12" } });
    const side = (await linkOf(db, out.id))!.in;
    expect([side.accountId, side.tradeDate, side.amount.toFixed(), side.notes]).toEqual([broker.id, "2026-02-12", "5500", "for the SIP"]);
    expect((await repo.allTransactions(db)).length).toBe(2);
    close();
  });

  it("a decision made before the other side followed replays as it was made", async () => {
    const { db, close, bank, broker, add } = await setup();
    const out = await add(bank.id, "WITHDRAWAL", 5000, "NEFT TO ZERODHA SAMPLE");
    await mirrorTransfer(db, out.id, broker.id, { madeBy: "app" });
    const ctx = { replay: true, today: DAY } as Parameters<typeof txnUpdate.apply>[2];
    const { otherSide: _u, ...oldUpdate } = await txnUpdate.prepare!(db, { id: out.id, patch: { amount: D(6000) } });
    await txnUpdate.apply(db, oldUpdate, ctx);
    expect((await linkOf(db, out.id))!.in.amount.toFixed()).toBe("5000");
    const { otherSide: _d, ...oldDelete } = await txnDelete.prepare!(db, { id: out.id });
    await txnDelete.apply(db, oldDelete, ctx);
    expect((await repo.allTransactions(db)).map((t) => [t.accountId, t.amount.toFixed()])).toEqual([[broker.id, "5000"]]);
    expect(await db.select().from(transferLinks).where(eq(transferLinks.outTxnId, out.id))).toEqual([]);
    close();
  });
});
