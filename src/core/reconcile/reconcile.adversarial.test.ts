// Adversarial probes for src/core/reconcile.
// Each test began as a defect that was found and fixed, and keeps it from coming back.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { testDb } from "@/core/db/testing";
import type { Db } from "@/core/db/drizzle";
import type { Account } from "@/core/db/schema";
import { D } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { sourceIdsFor } from "@/core/market/resolve";
import { dataHealth, reconcileAccounts } from "./index";

let db: Db;
let close: () => void;

beforeEach(async () => {
  const t = await testDb();
  db = t.db;
  close = t.close;
});
afterEach(() => close());

function acct(name: string, institution: string, type: Account["type"], currency = "INR") {
  return repo.createAccount(db, { name, institution, type, currency, country: "IN" });
}
function txn(account: Account, type: repo.TransactionInput["type"], tradeDate: string, amount: number | string, extra: Partial<repo.TransactionInput> = {}) {
  return repo.createTransaction(db, { accountId: account.id, type, tradeDate, amount: D(amount), fees: D(0), taxes: D(0), currency: account.currency, ...extra });
}

describe("credit-card checkpoints are 'amount owed'", () => {
  it("a card in credit (negative amount owed) reconciles instead of failing by twice the balance", async () => {
    const amex = await acct("Platinum", "Amex", "credit_card");
    await txn(amex, "CARD_SPEND", "2024-03-01", 1000);
    await txn(amex, "CARD_PAYMENT", "2024-03-10", 1500); // overpaid: ledger cash = +500 (credit balance)
    // Statement: amount owed = -500 (a credit balance), the convention for card checkpoints.
    await repo.addCheckpoint(db, { accountId: amex.id, date: "2024-03-10", kind: "balance", value: D(-500), currency: "INR", source: "card" });

    const r = await reconcileAccounts(db, "2024-12-31");
    const card = r.find((x) => x.account.id === amex.id)!;
    // reconcileBalance only negates the engine figure when statement >= 0, so engine stays +500,
    // statement is -500 and the line fails with diff 1000.
    expect(card.lines[0]!.diff!.toFixed()).toBe("0");
    expect(card.status).toBe("ok");
  });
});

describe("dataHealth 'no_price_source'", () => {
  it("does not flag an instrument the refresh can price through source auto-resolution", async () => {
    const zerodha = await acct("Demat", "Zerodha", "broker");
    // No pinned price_source, but Yahoo derives INFY.NS from symbol+exchange — the refresh prices it fine.
    const infy = await repo.createInstrument(db, { kind: "equity", name: "Infosys", symbol: "INFY", exchange: "NSE", currency: "INR", assetClass: "equity", geography: "india" });
    expect(sourceIdsFor(infy)).toEqual(["yahoo"]);
    await txn(zerodha, "BUY", "2024-01-08", 15000, { instrumentId: infy.id, quantity: D(10), price: D(1500) });
    await repo.upsertPrices(db, [{ instrumentId: infy.id, date: "2024-02-28", price: D(1600), currency: "INR", source: "yahoo" }]);

    const issues = await dataHealth(db, "2024-03-01");
    const wrong = issues.filter((i) => i.kind === "no_price_source" && i.instrumentId === infy.id);
    // The issue text says "Prices cannot be refreshed; set a source" — false for this instrument.
    expect(wrong).toEqual([]);
  });
});

describe("dataHealth 'assumed_purity'", () => {
  it("says when physical gold is valued as 24 carat only because its purity is not set", async () => {
    const locker = await acct("Physical Gold", "Bank Locker", "physical");
    const mk = (name: string, identifiers: Record<string, string>) => repo.createInstrument(db, { kind: "gold_physical", name, currency: "INR", assetClass: "gold", geography: "india", identifiers });
    const jewellery = await mk("Jewellery", {});
    const coins = await mk("Coins", { gold: "24k" });
    for (const i of [jewellery, coins]) {
      await txn(locker, "BUY", "2024-11-20", 70000, { instrumentId: i.id, quantity: D(10), price: D(7000) });
      await repo.upsertPrices(db, [{ instrumentId: i.id, date: "2024-11-29", price: D(7100), currency: "INR", source: "gold:india" }]);
    }
    const lines = (await dataHealth(db, "2024-11-30")).filter((i) => i.kind === "assumed_purity");
    expect(lines.map((i) => [i.instrumentId, i.severity])).toEqual([[jewellery.id, "info"]]);
  });
});
