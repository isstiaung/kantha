// Review 3 of a statement balance entered by hand. Synthetic data.
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { buildPositions } from "@/core/engine/positions";
import { D, ZERO } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { dropMirrorsDisprovedByStatements, mirrorAll } from "@/core/transfers";
import { perform } from "./journal";

type Db = Awaited<ReturnType<typeof testDb>>["db"];
const cashOf = async (db: Db, accountId: string, on?: string) => {
  const rows = (await repo.allTransactions(db)).filter((t) => on === undefined || t.tradeDate <= on);
  return buildPositions(rows).find((p) => p.accountId === accountId && p.instrumentId === null)?.quantity.toFixed() ?? "0";
};
const pay = (db: Db, accountId: string, date: string, amount: string, narration = "PAYMENT TO SAMPLE EXPRESS CARD") =>
  repo.createTransaction(db, { accountId, instrumentId: null, type: "WITHDRAWAL", tradeDate: date, quantity: null, price: null, amount: D(amount), fees: ZERO, taxes: ZERO, currency: "INR", narration });
const mirrorsIn = async (db: Db, accountId: string) => (await repo.allTransactions(db)).filter((t) => t.accountId === accountId && (t.raw as Record<string, unknown> | null)?.mirrorOf).map((t) => t.tradeDate).sort();

describe("a statement balance entered by hand, review 3", () => {
  it("an earlier balance entered second: the payment between the two gets its other side and the card still reaches both balances", async () => {
    const { db, close } = await testDb();
    const bank = await perform(db, "account.create", { name: "Savings", institution: "HDFC Bank", type: "bank", currency: "INR", country: "IN" });
    const card = await perform(db, "account.create", { name: "Card", institution: "Sample Express", type: "credit_card", currency: "INR", country: "IN" });
    await pay(db, bank.id, "2024-03-10", "40000");
    await pay(db, bank.id, "2025-06-10", "30000");
    await mirrorAll(db);
    await perform(db, "account.statementBalance", { id: card.id, date: "2025-05-20", balance: "50000", trackFrom: true });
    await perform(db, "account.statementBalance", { id: card.id, date: "2024-01-01", balance: "10000", trackFrom: true });
    await mirrorAll(db);
    expect(await mirrorsIn(db, card.id)).toEqual(["2024-03-10", "2025-06-10"]);
    expect(await cashOf(db, card.id, "2024-01-01")).toBe("-10000");
    expect(await cashOf(db, card.id, "2025-05-20")).toBe("-50000");
    expect(await cashOf(db, card.id)).toBe("-20000");
    close();
  });

  it("the user's own choice of account for a payment before the tracked day is kept (or refused), not silently undone on the next open", async () => {
    const { db, close } = await testDb();
    const bank = await perform(db, "account.create", { name: "Savings", institution: "HDFC Bank", type: "bank", currency: "INR", country: "IN" });
    const card = await perform(db, "account.create", { name: "Card", institution: "Sample Express", type: "credit_card", currency: "INR", country: "IN" });
    const leg = await pay(db, bank.id, "2024-03-10", "40000");
    await perform(db, "account.statementBalance", { id: card.id, date: "2025-05-20", balance: "50000", trackFrom: true });
    let refused = false;
    try {
      await perform(db, "transfer.mirror", { legId: leg.id, toAccountId: card.id });
    } catch {
      refused = true;
    }
    await dropMirrorsDisprovedByStatements(db); // every open
    expect(refused || (await mirrorsIn(db, card.id)).length === 1).toBe(true);
    close();
  });

  it("a balance entered on an account that already has years of created other sides does not take them away", async () => {
    const { db, close } = await testDb();
    const bank = await perform(db, "account.create", { name: "Savings", institution: "HDFC Bank", type: "bank", currency: "INR", country: "IN" });
    const broker = await perform(db, "account.create", { name: "Demat", institution: "Sample Express", type: "broker", currency: "INR", country: "IN" });
    await pay(db, bank.id, "2024-03-10", "40000");
    await mirrorAll(db);
    expect(await cashOf(db, broker.id, "2024-12-31")).toBe("40000");
    await perform(db, "account.statementBalance", { id: broker.id, date: "2026-11-01", balance: "40000" });
    // the account held 40,000 through 2024 and 2025: entering today's balance (which agrees) must not rewrite that
    expect(await cashOf(db, broker.id, "2024-12-31")).toBe("40000");
    close();
  });

  it("a payment naming two accounts of one institution, one of them tracked from later, is still not guessed into the other", async () => {
    const { db, close } = await testDb();
    const bank = await perform(db, "account.create", { name: "Savings", institution: "HDFC Bank", type: "bank", currency: "INR", country: "IN" });
    const a = await perform(db, "account.create", { name: "Card A", institution: "Sample Express", type: "credit_card", currency: "INR", country: "IN" });
    const b = await perform(db, "account.create", { name: "Card B", institution: "Sample Express", type: "credit_card", currency: "INR", country: "IN" });
    await pay(db, bank.id, "2024-03-10", "40000");
    await mirrorAll(db);
    expect([...(await mirrorsIn(db, a.id)), ...(await mirrorsIn(db, b.id))]).toEqual([]);
    await perform(db, "account.statementBalance", { id: a.id, date: "2025-05-20", balance: "50000", trackFrom: true });
    await mirrorAll(db);
    // the payment may have been to card A (before it was tracked: spending). It must not become a 40,000 credit on card B
    expect(await mirrorsIn(db, b.id)).toEqual([]);
    expect(await cashOf(db, b.id)).toBe("0");
    close();
  });
});
