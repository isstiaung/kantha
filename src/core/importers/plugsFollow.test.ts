// A statement gap's adjustment and a closing write-off are sized against the rows on the account; a row the app
// or the user adds or removes afterwards (a created other side, its removal, a row entered by hand) sizes them again, so the
// account still reaches each statement's balance. And a replayed instrument.create adopts the instrument an import already made.
// Synthetic data.
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { perform, replayWaiting } from "@/core/decisions";
import { buildPositions } from "@/core/engine/positions";
import { D, ZERO } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { listTransferLinks, mirrorTransfer } from "@/core/transfers";
import { settleRedemptionsPaidToBank } from "@/core/holdings/settlement";
import { adjustToStatementCheckpoints, writeOffOnClose } from "./opening";

type Db = Awaited<ReturnType<typeof testDb>>["db"];

async function cashOn(db: Db, accountId: string, on: string): Promise<string> {
  const rows = (await repo.allTransactions(db)).filter((t) => t.tradeDate <= on);
  const pos = buildPositions(rows).find((p) => p.accountId === accountId && p.instrumentId === null && p.currency === "INR");
  return pos ? pos.quantity.toFixed() : "0";
}
const tx = (db: Db, accountId: string, type: repo.TransactionInput["type"], tradeDate: string, amount: string, narration: string = type) =>
  repo.createTransaction(db, { accountId, instrumentId: null, type, tradeDate, quantity: null, price: null, amount: D(amount), fees: ZERO, taxes: ZERO, currency: "INR", narration });

async function gapAccount(db: Db) {
  const hdfc = await repo.createAccount(db, { name: "Savings", institution: "HDFC Bank", type: "bank", currency: "INR", country: "IN" });
  const axis = await repo.createAccount(db, { name: "Savings", institution: "Axis Bank", type: "bank", currency: "INR", country: "IN" });
  // HDFC's statements: January (ends at 10,000), then June (ends at 70,000): what happened in between is a gap
  await tx(db, hdfc.id, "DEPOSIT", "2024-01-05", "10000");
  await repo.addCheckpoint(db, { accountId: hdfc.id, date: "2024-01-31", kind: "balance", value: D(10000), currency: "INR", source: "test" });
  await tx(db, hdfc.id, "DEPOSIT", "2024-06-10", "5000");
  await repo.addCheckpoint(db, { accountId: hdfc.id, date: "2024-06-30", kind: "balance", value: D(70000), currency: "INR", source: "test" });
  const adjusted = await adjustToStatementCheckpoints(db, hdfc.id);
  expect(adjusted.map((a) => a.amount.toFixed())).toEqual(["55000"]);
  // Axis shows money sent to HDFC on 15 April, inside HDFC's gap
  const leg = await tx(db, axis.id, "WITHDRAWAL", "2024-04-15", "30000", "NEFT TO HDFC BANK SELF");
  return { hdfc, axis, leg };
}

describe("a created other side inside a statement gap", () => {
  it("sizes the gap's adjustment again: the account still reaches the statement's balance", async () => {
    const { db, close } = await testDb();
    const { hdfc, leg } = await gapAccount(db);
    await mirrorTransfer(db, leg.id, hdfc.id, { madeBy: "app" });
    expect(await cashOn(db, hdfc.id, "2024-06-30")).toBe("70000");
    close();
  });

  it("removed again (unlinked by hand), the adjustment grows back", async () => {
    const { db, close } = await testDb();
    const { hdfc, leg } = await gapAccount(db);
    await mirrorTransfer(db, leg.id, hdfc.id, { madeBy: "app" });
    const [link] = await listTransferLinks(db);
    await perform(db, "transfer.unlink", { linkId: link!.link.id });
    expect((await repo.allTransactions(db)).filter((t) => t.accountId === hdfc.id && (t.raw as Record<string, unknown> | null)?.mirrorOf)).toEqual([]);
    expect(await cashOn(db, hdfc.id, "2024-06-30")).toBe("70000");
    close();
  });

  it("a row entered by hand in the gap is absorbed the same way", async () => {
    const { db, close } = await testDb();
    const { hdfc } = await gapAccount(db);
    await perform(db, "txn.create", { accountId: hdfc.id, instrumentId: null, type: "WITHDRAWAL", tradeDate: "2024-03-01", quantity: null, price: null, amount: D(2000), fees: ZERO, taxes: ZERO, currency: "INR", narration: "ATM" });
    expect(await cashOn(db, hdfc.id, "2024-06-30")).toBe("70000");
    close();
  });

  it("a closed account keeps ending at zero when a created other side lands before its closing", async () => {
    const { db, close } = await testDb();
    const card = await repo.createAccount(db, { name: "Forex", institution: "Axis Bank", type: "bank", currency: "INR", country: "IN" });
    const bank = await repo.createAccount(db, { name: "Savings", institution: "HDFC Bank", type: "bank", currency: "INR", country: "IN" });
    await tx(db, card.id, "DEPOSIT", "2024-01-10", "500");
    await writeOffOnClose(db, card.id, "2024-03-31");
    const leg = await tx(db, bank.id, "WITHDRAWAL", "2024-02-01", "300", "LOAD AXIS FOREX");
    await mirrorTransfer(db, leg.id, card.id, { madeBy: "app" });
    expect(await cashOn(db, card.id, "2024-12-31")).toBe("0");
    close();
  });

  it("...and when it lands after the write-off's day (the leftover moved out after closing): the write-off is taken again after it", async () => {
    const { db, close } = await testDb();
    const card = await repo.createAccount(db, { name: "Forex", institution: "Axis Bank", type: "bank", currency: "INR", country: "IN", status: "closed", closedAt: "2024-03-31" });
    const bank = await repo.createAccount(db, { name: "Savings", institution: "HDFC Bank", type: "bank", currency: "INR", country: "IN" });
    await tx(db, card.id, "DEPOSIT", "2024-01-10", "500");
    await writeOffOnClose(db, card.id, "2024-03-31");
    const leg = await tx(db, bank.id, "DEPOSIT", "2024-05-01", "200", "ENCASHED AXIS FOREX");
    await mirrorTransfer(db, leg.id, card.id, { madeBy: "app" });
    expect(await cashOn(db, card.id, "2024-12-31")).toBe("0");
    close();
  });
});

describe("a fund redemption paid straight to the bank, booked after a gap adjustment", () => {
  it("sizes the adjustment again: the broker still reaches its statement's balance", async () => {
    const { db, close } = await testDb();
    const broker = await repo.createAccount(db, { name: "Kite-Coin", institution: "Zerodha", type: "broker", currency: "INR", country: "IN" });
    const bank = await repo.createAccount(db, { name: "Savings", institution: "HDFC Bank", type: "bank", currency: "INR", country: "IN" });
    const fund = await repo.createInstrument(db, { kind: "mf", name: "SAMPLE FUND - DIRECT PLAN", currency: "INR", assetClass: "equity", geography: "india" });
    const row = (accountId: string, type: "BUY" | "SELL" | "DEPOSIT", date: string, amount: string, extra: Partial<repo.TransactionInput> = {}) =>
      repo.createTransaction(db, { accountId, instrumentId: null, type, tradeDate: date, quantity: null, price: null, amount: D(amount), fees: ZERO, taxes: ZERO, currency: "INR", ...extra });
    await row(broker.id, "BUY", "2024-01-10", "50000", { instrumentId: fund.id, quantity: D(1000), price: D(50) });
    await row(broker.id, "SELL", "2024-07-04", "56000", { instrumentId: fund.id, quantity: D(1000), price: D(56) });
    await row(bank.id, "DEPOSIT", "2024-07-08", "56000", { narration: "0000123456789-0123456789" });
    // the broker's year-end statement: the proceeds went to the bank, so it shows −50,000
    await repo.addCheckpoint(db, { accountId: broker.id, date: "2024-12-31", kind: "balance", value: D(-50000), currency: "INR", source: "test" });
    await adjustToStatementCheckpoints(db, broker.id);
    expect((await settleRedemptionsPaidToBank(db)).linked).toBe(1);
    expect(await cashOn(db, broker.id, "2024-12-31")).toBe("-50000");
    close();
  });
});

describe("a replayed instrument.create when an import already made the instrument", () => {
  const input = { kind: "etf", name: "Sample Gold ETF", symbol: "SGOLD", isin: "INF000S01234", exchange: "NSE", currency: "INR", assetClass: "gold", subClass: null, geography: "india", liquidity: "liquid", identifiers: { note: "by hand" }, priceSource: "yahoo", manualValued: false, notes: "mine" } as const;

  it("adopts it and gives it the user's fields: one instrument, not two", async () => {
    const { db, close } = await testDb();
    const a = await testDb();
    // in the app: made by hand first; then the setup is saved
    await perform(a.db, "instrument.create", input);
    const decision = (await repo.listDecisions(a.db))[0]!;
    a.close();
    // the rebuild: the import made it by ISIN before the decision replays
    await repo.createInstrument(db, { ...input, name: "SAMPLE GOLD ETF - GROWTH", symbol: null, priceSource: null, notes: null, identifiers: { isinSeen: "2024-01-31" } });
    await repo.appendDecision(db, { kind: decision.kind, payload: decision.payload, requires: [], recordedAt: decision.recordedAt, status: "waiting" });
    await replayWaiting(db);
    const all = await repo.listInstruments(db);
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({ name: "Sample Gold ETF", symbol: "SGOLD", priceSource: "yahoo", notes: "mine", identifiers: { isinSeen: "2024-01-31", note: "by hand" } });
    close();
  });

  it("two made alike on purpose stay two", async () => {
    const { db, close } = await testDb();
    await repo.createInstrument(db, { ...input });
    for (let i = 0; i < 2; i++) await repo.appendDecision(db, { kind: "instrument.create", payload: { ...input }, requires: [], recordedAt: `2026-01-0${i + 1}T00:00:00Z`, status: "waiting" });
    await replayWaiting(db);
    expect(await repo.listInstruments(db)).toHaveLength(2);
    close();
  });
});
