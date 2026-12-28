// Review of adjustments that follow later rows: followLedger re-sizes every cash plug dated on/after a hand row's date,
// and a replayed instrument.create adopts the nth alike. Synthetic data.

import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { perform, replayWaiting } from "@/core/decisions";
import { D, ZERO } from "@/core/model/decimal";
import * as repo from "@/core/repo";

type Db = Awaited<ReturnType<typeof testDb>>["db"];

const row = (accountId: string, type: repo.TransactionInput["type"], tradeDate: string, amount: string, raw: Record<string, unknown> | null = null): repo.TransactionInput => ({
  accountId,
  instrumentId: null,
  type,
  tradeDate,
  quantity: null,
  price: null,
  amount: D(amount),
  fees: ZERO,
  taxes: ZERO,
  currency: "INR",
  narration: type,
  raw,
});

async function bank(db: Db) {
  return repo.createAccount(db, { name: "Savings", institution: "Sample Bank", type: "bank", currency: "INR", country: "IN" });
}

describe("hand changes to opening-balance rows (followLedger)", () => {
  it("an edit to the app's opening plug sticks", async () => {
    const { db, close } = await testDb();
    const a = await bank(db);
    // the app's own plug before the first statement row: raw says what the statement implied
    const plug = await repo.createTransaction(db, row(a.id, "OPENING_BALANCE", "2024-01-01", "5000", { impliedBalance: "5000", firstRowDate: "2024-01-02" }));
    await repo.createTransaction(db, row(a.id, "DEPOSIT", "2024-01-02", "100"));
    // Transactions page → edit the row's amount (TransactionsPage.tsx:39)
    await perform(db, "txn.update", { id: plug.id, patch: { amount: D(6000) } });
    // FINDING: followLedger re-derives from the row's own date; the plug is sized back to raw.impliedBalance (5000) at once
    expect((await repo.getTransaction(db, plug.id))!.amount.toFixed()).toBe("6000");
    close();
  });

  it("an opening-balance row entered by hand keeps the amount typed", async () => {
    const { db, close } = await testDb();
    const a = await bank(db);
    await repo.createTransaction(db, row(a.id, "DEPOSIT", "2024-01-05", "5000"));
    // a cash opening row by hand, no raw tag: asPlug reads impliedBalance = amount
    const t = await perform(db, "txn.create", { ...row(a.id, "OPENING_BALANCE", "2024-02-01", "1000"), raw: undefined } as never);
    // FINDING: the new row is itself among the plugs re-derived (dated on/after its own date): 1000 − 5000 → −4000
    expect((await repo.getTransaction(db, t.id))!.amount.toFixed()).toBe("1000");
    close();
  });
});

describe("a replayed instrument.create adopting the import's instrument", () => {
  const base = { kind: "equity", name: "Sample Industries", exchange: "NSE", currency: "INR", assetClass: "equity", subClass: null, geography: "india", liquidity: "liquid", identifiers: {}, priceSource: null, manualValued: false, notes: null } as const;

  async function replayCreate(db: Db, payload: Record<string, unknown>) {
    await repo.appendDecision(db, { kind: "instrument.create", payload, requires: [], recordedAt: "2026-01-01T00:00:00Z", status: "waiting" });
    return replayWaiting(db);
  }

  it("the import made it by symbol with no ISIN; the user's has the ISIN: one instrument", async () => {
    const { db, close } = await testDb();
    // resolve.ts:276 makes an equity from a symbol alone (a bank narration, a tradebook without ISINs)
    await repo.createInstrument(db, { ...base, symbol: "SAMPLE", isin: null });
    await replayCreate(db, { ...base, symbol: "SAMPLE", isin: "INE000A01001" });
    // FINDING: sameInstrument keys the existing one as "equity:sample" and the payload as its ISIN: never alike, so a second is made
    expect((await repo.listInstruments(db)).map((i) => i.symbol)).toEqual(["SAMPLE"]);
    close();
  });

  it("the import made it with the ISIN; the user typed the symbol only: one instrument", async () => {
    const { db, close } = await testDb();
    await repo.createInstrument(db, { ...base, symbol: "SAMPLE", isin: "INE000A01001" });
    await replayCreate(db, { ...base, symbol: "SAMPLE", isin: null });
    expect((await repo.listInstruments(db)).map((i) => i.symbol)).toEqual(["SAMPLE"]);
    close();
  });

  it("adopted through an alias for its earlier ISIN, the instrument keeps its current one", async () => {
    const { db, close } = await testDb();
    // the CAS moved the security to a new ISIN and kept the old as an alias (resolve.ts:219)
    const i = await repo.createInstrument(db, { ...base, kind: "mf", symbol: null, isin: "INF000A01NEW", identifiers: { isinSeen: "2024-06-30" } });
    await repo.saveAlias(db, "cas", "INF000A01OLD", i.id);
    // the user's hand instrument, made before the move, carries the old ISIN
    await replayCreate(db, { ...base, kind: "mf", symbol: null, isin: "INF000A01OLD" });
    const all = await repo.listInstruments(db);
    expect(all).toHaveLength(1);
    // FINDING: adoptedFields patches isin with the payload's: the later evidence is undone
    expect(all[0]!.isin).toBe("INF000A01NEW");
    close();
  });
});
