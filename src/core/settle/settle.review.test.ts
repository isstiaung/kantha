// Review: when a plan source counts as imported.
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { D, ZERO } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { openItems } from "./index";

describe("the import plan: a source is in only when its own statement is", () => {
  it("an account that holds only rows the app wrote (created counterparts of bank transfers) does not mark Wint Wealth imported", async () => {
    const { db, close } = await testDb();
    const hdfc = await repo.createAccount(db, { name: "Savings", institution: "HDFC Bank", type: "bank", currency: "INR", country: "IN" });
    const wint = await repo.createAccount(db, { name: "Bonds", institution: "Wint Wealth", type: "bond_platform", currency: "INR", country: "IN" });
    // the bank's payments to Wint, and their other side created on the Transfers page ("Missing the other side")
    await repo.createTransaction(db, { accountId: hdfc.id, instrumentId: null, type: "WITHDRAWAL", tradeDate: "2025-03-10", quantity: null, price: null, amount: D(100000), fees: ZERO, taxes: ZERO, currency: "INR", narration: "NEFT DR-YESB0000001-WINT CAPITAL PRIVATE LIMITED-BONDS" });
    await repo.createTransaction(db, { accountId: wint.id, instrumentId: null, type: "DEPOSIT", tradeDate: "2025-03-10", quantity: null, price: null, amount: D(100000), fees: ZERO, taxes: ZERO, currency: "INR", narration: "Other side of: NEFT DR-…-WINT CAPITAL", raw: { mirrorOf: "x" } });
    const items = await openItems(db, "2026-10-30");
    // the bonds the ₹1L bought are not in the ledger until Wint's statement is imported: that must stay on the list
    expect(items.some((i) => i.id === "plan:wint" || (i.kind === "plan" && /wint/i.test(i.title)))).toBe(true);
    close();
  });
});

describe("the list's memory and Reconcile's as-of date", () => {
  it("looking at Reconcile as of an earlier date does not settle today's items or drop what the user accepted", async () => {
    const { acceptItem, settleList } = await import("./index");
    const { commitImport } = await import("@/core/importers/commit");
    const { db, close } = await testDb();
    await repo.createAccount(db, { name: "Savings", institution: "HDFC Bank", type: "bank", currency: "INR", country: "IN" });
    const broker = await repo.createAccount(db, { name: "Demat", institution: "Zerodha", type: "broker", currency: "INR", country: "IN" });
    const inst = await repo.createInstrument(db, { name: "ALPHA LIMITED", symbol: "ALPHA", isin: "INE000A01011", kind: "equity", currency: "INR", assetClass: "equity", geography: "india" });
    // a dividend the broker reported in January that no bank credit ever matched: overdue once its 60 days are past
    await commitImport(db, { source: "zerodha_taxpnl", accountId: broker.id, currency: "INR", filename: "tp.xlsx", sha256: "tp", storedPath: null, params: { period: { from: "2025-04-01", to: "2026-03-31" } }, fresh: [], checkpoint: null,
      reportedIncome: [{ kind: "DIVIDEND", date: "2026-01-05", instrumentId: inst.id, symbol: "ALPHA", isin: "INE000A01011", quantity: D(10), perUnit: D(50), amount: D(500), currency: "INR" }] });
    const today = await settleList(db, "2026-10-30");
    const overdue = today.open.find((i) => i.id.includes("income") || /dividend|income/i.test(i.title));
    expect(overdue).toBeDefined();
    await acceptItem(db, overdue!, "paid into an account I closed in 2026", "2026-10-30");
    // the user sets Reconcile's date to 1 Feb 2026 to look at that month (the dividend was not overdue yet)
    await settleList(db, "2026-02-01");
    // back to today: the acceptance and its reason are still there
    const again = await settleList(db, "2026-10-30");
    expect(again.accepted.map((a) => a.item.id)).toContain(overdue!.id);
    close();
  });
});

describe("an accepted doubt valued at market", () => {
  it("stays accepted when only the market price moves (assumed gold purity, accepted with a reason)", async () => {
    const { acceptItem, settleList } = await import("./index");
    const { db, close } = await testDb();
    const locker = await repo.createAccount(db, { name: "Locker", institution: "Bank Locker", type: "physical", currency: "INR", country: "IN" });
    const coin = await repo.createInstrument(db, { name: "Gold coin", symbol: null, isin: null, kind: "gold_physical", currency: "INR", assetClass: "gold", geography: "india" });
    await repo.createTransaction(db, { accountId: locker.id, instrumentId: coin.id, type: "BUY", tradeDate: "2025-03-10", quantity: D(10), price: D(8800), amount: D(88000), fees: ZERO, taxes: ZERO, currency: "INR", narration: "10 g coin" });
    await repo.upsertPrices(db, [{ instrumentId: coin.id, date: "2026-10-29", price: D(12000), currency: "INR", source: "gold:india" }]);
    const first = await settleList(db, "2026-10-29");
    const purity = [...first.open, ...first.plan].find((i) => /purity/i.test(i.title));
    expect(purity).toBeDefined();
    await acceptItem(db, purity!, "they are 24k coins", "2026-10-29");
    // the next day's refresh moves gold by 0.5%
    await repo.upsertPrices(db, [{ instrumentId: coin.id, date: "2026-10-30", price: D(12060), currency: "INR", source: "gold:india" }]);
    const next = await settleList(db, "2026-10-30");
    expect(next.accepted.map((a) => a.item.id)).toContain(purity!.id);
    close();
  });
});
