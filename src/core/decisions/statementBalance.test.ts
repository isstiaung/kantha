// A statement balance entered by hand. A card started from its latest statement's amount owed: payments to it before that
// day stay spending (no other side is created there, and one already created goes); what is owed from then on is a liability; a
// payment after it reduces it; the same day entered again replaces the balance; it replays from a setup. Synthetic data.
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { buildPositions } from "@/core/engine/positions";
import { D, ZERO } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { mirrorAll } from "@/core/transfers";
import { loadSetup, parseSetup, serialiseSetup } from "./file";
import { perform } from "./journal";

type Db = Awaited<ReturnType<typeof testDb>>["db"];
const cashOf = async (db: Db, accountId: string, on?: string) => {
  const rows = (await repo.allTransactions(db)).filter((t) => on === undefined || t.tradeDate <= on);
  return buildPositions(rows).find((p) => p.accountId === accountId && p.instrumentId === null)?.quantity.toFixed() ?? "0";
};
const pay = (db: Db, accountId: string, date: string, amount: string) =>
  repo.createTransaction(db, { accountId, instrumentId: null, type: "WITHDRAWAL", tradeDate: date, quantity: null, price: null, amount: D(amount), fees: ZERO, taxes: ZERO, currency: "INR", narration: "PAYMENT TO SAMPLE EXPRESS CARD" });

async function setup(db: Db) {
  const bank = await perform(db, "account.create", { name: "Savings", institution: "HDFC Bank", type: "bank", currency: "INR", country: "IN" });
  const card = await perform(db, "account.create", { name: "Card", institution: "Sample Express", type: "credit_card", currency: "INR", country: "IN" });
  await pay(db, bank.id, "2024-03-10", "40000");
  await pay(db, bank.id, "2025-06-10", "30000");
  return { bank, card };
}

describe("a statement balance entered by hand", () => {
  it("starts a card from its latest statement: earlier payments stay spending, the amount owed is a liability, a later payment reduces it", async () => {
    const { db, close } = await testDb();
    const { card, bank } = await setup(db);
    await perform(db, "account.statementBalance", { id: card.id, date: "2025-05-20", balance: "50000", trackFrom: true });
    await mirrorAll(db);
    const mirrors = (await repo.allTransactions(db)).filter((t) => t.accountId === card.id && (t.raw as Record<string, unknown> | null)?.mirrorOf);
    // only the payment after the statement has its other side on the card
    expect(mirrors.map((t) => t.tradeDate)).toEqual(["2025-06-10"]);
    expect(await cashOf(db, card.id, "2025-05-20")).toBe("-50000");
    expect(await cashOf(db, card.id)).toBe("-20000");
    expect(await cashOf(db, bank.id)).toBe("-70000");
    close();
  });

  it("an other side created before the card was tracked goes when its first balance is entered", async () => {
    const { db, close } = await testDb();
    const { card } = await setup(db);
    await mirrorAll(db);
    expect((await repo.allTransactions(db)).filter((t) => t.accountId === card.id).length).toBe(2);
    await perform(db, "account.statementBalance", { id: card.id, date: "2025-05-20", balance: "50000", trackFrom: true });
    const left = (await repo.allTransactions(db)).filter((t) => t.accountId === card.id && (t.raw as Record<string, unknown> | null)?.mirrorOf);
    expect(left.map((t) => t.tradeDate)).toEqual(["2025-06-10"]);
    expect(await cashOf(db, card.id)).toBe("-20000");
    close();
  });

  it("the same day entered again replaces the balance; it replays from a setup", async () => {
    const one = await testDb();
    const { card } = await setup(one.db);
    await perform(one.db, "account.statementBalance", { id: card.id, date: "2025-05-20", balance: "50000", trackFrom: true });
    await perform(one.db, "account.statementBalance", { id: card.id, date: "2025-05-20", balance: "45000", trackFrom: true });
    await mirrorAll(one.db);
    expect(await cashOf(one.db, card.id, "2025-05-20")).toBe("-45000");
    const two = await testDb();
    await loadSetup(two.db, parseSetup(await serialiseSetup(one.db)));
    const card2 = (await repo.listAccounts(two.db)).find((a) => a.type === "credit_card")!;
    expect(await cashOf(two.db, card2.id, "2025-05-20")).toBe("-45000");
    one.close();
    two.close();
  });
});
