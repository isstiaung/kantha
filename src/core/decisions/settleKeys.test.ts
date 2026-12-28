// To settle decisions on replay: the list day they read, and keys of items built from row ids. Synthetic data.
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { D, ZERO } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { openItems } from "@/core/settle";
import { loadAccepted } from "@/core/settle/state";
import { ACTIONS } from "./actions";
import { listDay } from "./actions/settle";
import { settleKeys } from "./refs";

type Db = Awaited<ReturnType<typeof testDb>>["db"];

async function twoAlikeRows(db: Db) {
  const bank = await repo.createAccount(db, { name: "Savings", institution: "Sample Bank", type: "bank", currency: "INR", country: "IN" });
  const row = (narration: string) => repo.createTransaction(db, { accountId: bank.id, instrumentId: null, type: "DEPOSIT", tradeDate: "2025-03-01", quantity: null, price: null, amount: D(500), fees: ZERO, taxes: ZERO, currency: "INR", narration });
  // created in the opposite order on the second database: their ids, and their creation order, differ
  return { bank, row };
}

describe("To settle keys built from row ids", () => {
  it("name the row by its full ref: two rows alike in account, date, type and amount keep apart, and the key survives a rebuild", async () => {
    const one = await testDb();
    const a1 = await twoAlikeRows(one.db);
    const x1 = await a1.row("NEFT FROM SAMPLE ONE");
    const y1 = await a1.row("NEFT FROM SAMPLE TWO");
    const k1 = await settleKeys(one.db);
    expect(k1(`unexplained:${x1.id}`)).not.toBe(k1(`unexplained:${y1.id}`));
    // the old key ran them together; it is still read
    expect(k1.legacy(`unexplained:${x1.id}`)).toBe(k1.legacy(`unexplained:${y1.id}`));
    expect(k1(`unexplained:${x1.id}`)).toContain("NEFT FROM SAMPLE ONE");
    // an id inside a longer segment is rewritten too, and other ids as the snapshot keys them
    expect(k1(`pair-${x1.id}-${a1.bank.id}`)).toContain("NEFT FROM SAMPLE ONE");
    expect(k1(`pair-${x1.id}-${a1.bank.id}`)).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-/);

    const two = await testDb();
    const a2 = await twoAlikeRows(two.db);
    const y2 = await a2.row("NEFT FROM SAMPLE TWO");
    const x2 = await a2.row("NEFT FROM SAMPLE ONE");
    const k2 = await settleKeys(two.db);
    expect(k2(`unexplained:${x2.id}`)).toBe(k1(`unexplained:${x1.id}`));
    expect(k2(`unexplained:${y2.id}`)).toBe(k1(`unexplained:${y1.id}`));
    one.close();
    two.close();
  });

  it("rows alike in everything are told apart by their place among them", async () => {
    const { db, close } = await testDb();
    const a = await twoAlikeRows(db);
    const p = await a.row("SAME");
    const q = await a.row("SAME");
    const k = await settleKeys(db);
    expect(k(`x:${p.id}`)).not.toBe(k(`x:${q.id}`));
    close();
  });
});

describe("To settle decisions read the list of their day", () => {
  it("the As-of shown that day is that day's list; an earlier As-of stays, and an item its list no longer has is found in the day's own", async () => {
    expect(listDay("2026-11-04", "2026-11-04")).toBe("2026-11-04");
    expect(listDay("2026-06-30", "2026-11-04")).toBe("2026-06-30");

    const { db, close } = await testDb();
    const broker = await repo.createAccount(db, { name: "Kite", institution: "Sample Broker", type: "broker", currency: "INR", country: "IN" });
    const bond = await repo.createInstrument(db, { kind: "bond", name: "Sample NCD", symbol: "SAMPLENCD", currency: "INR", assetClass: "debt", geography: "india" });
    await repo.createTransaction(db, { accountId: broker.id, instrumentId: bond.id, type: "OPENING_BALANCE", tradeDate: "2026-01-01", quantity: D(1), price: D(1000), amount: D(1000), fees: ZERO, taxes: ZERO, currency: "INR" });
    const item = (await openItems(db, "2026-11-04")).find((i) => i.id === `doubt:noprice:${bond.id}`)!;
    expect(item).toBeDefined();
    // not on the list of 2025-06-30: nothing was held then
    expect((await openItems(db, "2025-06-30")).some((i) => i.id === item.id)).toBe(false);
    const accept = ACTIONS["settle.accept"];
    const payload = await accept.prepare!(db, { item, reason: "valued by hand elsewhere", asOf: "2025-06-30" });
    await accept.apply(db, JSON.parse(JSON.stringify(payload)), { recordedAt: "2026-11-04T10:00:00.000Z", today: "2026-11-04", replay: true });
    expect((await loadAccepted(db))[item.id]).toMatchObject({ reason: "valued by hand elsewhere", acceptedAt: "2025-06-30" });
    close();
  });
});
