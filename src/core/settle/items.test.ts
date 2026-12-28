// The open items built from the data, ranked, accepted and settled. Synthetic accounts and rows; no real names.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { testDb } from "@/core/db/testing";
import type { Db } from "@/core/db/drizzle";
import type { Account } from "@/core/db/schema";
import { D, ZERO } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { acceptItem, applySuggestion, openItems, rankOpen, settleList } from "./index";
import type { OpenItem } from "./types";

const ASOF = "2026-10-29";

// the list is recorded only when it is today's: the clock is pinned to ASOF, so these tests do not change at midnight
beforeAll(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(`${ASOF}T12:00:00`));
});
afterAll(() => {
  vi.useRealTimers();
});

async function bank(db: Db, institution = "HDFC Bank", name = "Savings"): Promise<Account> {
  return repo.createAccount(db, { name, institution, type: "bank", currency: "INR", country: "IN" });
}
async function batch(db: Db, accountId: string, from: string, to: string) {
  return repo.createImportBatch(db, { source: "generic_csv", accountId, filename: `stmt-${from}.csv`, sha256: `${accountId}${from}`, storedPath: null, rowCount: 1, params: { period: { from, to } } });
}
function cash(db: Db, a: Account, date: string, type: "DEPOSIT" | "WITHDRAWAL", amount: string, narration: string, importBatchId?: string) {
  return repo.createTransaction(db, { accountId: a.id, instrumentId: null, type, tradeDate: date, quantity: null, price: null, amount: D(amount), fees: ZERO, taxes: ZERO, currency: "INR", narration, ...(importBatchId ? { importBatchId } : {}) });
}
const byId = (items: readonly OpenItem[], prefix: string) => items.filter((i) => i.id.startsWith(prefix));

describe("open items", () => {
  it("a balance that disagrees: the difference, and the statement that itemises it from the last balance that agreed", async () => {
    const { db, close } = await testDb();
    const a = await bank(db);
    const b = await batch(db, a.id, "2026-07-01", "2026-10-28");
    await cash(db, a, "2026-07-01", "DEPOSIT", "100000", "OPENING", b.id);
    await repo.addCheckpoint(db, { accountId: a.id, date: "2026-07-31", kind: "balance", value: D(100000), currency: "INR", source: "statement" });
    await cash(db, a, "2026-08-10", "WITHDRAWAL", "5000", "ATM", b.id);
    // the statement printed 93,169.55: 1,830.45 of charges the ledger lacks
    await repo.addCheckpoint(db, { accountId: a.id, date: "2026-10-28", kind: "balance", value: D("93169.55"), currency: "INR", source: "statement" });
    const items = byId(await openItems(db, ASOF), "mismatch:");
    expect(items).toHaveLength(1);
    expect(items[0]!.title).toBe("HDFC Bank · Savings: the balance is ₹1,830.45 more than the statement shows on 28 Oct 2026");
    expect(items[0]!.atStake!.inr!.toFixed(2)).toBe("1830.45");
    expect(items[0]!.settlers[0]).toMatchObject({ guideId: "bank-statement-hdfc", from: "2026-07-31", to: "2026-10-28" });
    close();
  });

  it("a part-redeemed bond with no price: carried at cost, with terms suggested; applying them prices it and the item goes", async () => {
    const { db, close } = await testDb();
    const broker = await repo.createAccount(db, { name: "Demat", institution: "Zerodha", type: "broker", currency: "INR", country: "IN" });
    const h = await bank(db);
    const bond = await repo.createInstrument(db, { kind: "bond", name: "1050SAMPL28", symbol: "1050SAMPL28", isin: "INE000B07012", currency: "INR", assetClass: "debt", geography: "india" });
    const row = (accountId: string, date: string, type: "DEPOSIT" | "INTEREST" | "MATURITY", amount: string, quantity?: string) =>
      repo.createTransaction(db, { accountId, instrumentId: bond.id, type, tradeDate: date, quantity: quantity ? D(quantity) : null, price: quantity ? D(100000) : null, amount: D(amount), fees: ZERO, taxes: ZERO, currency: "INR" });
    await row(broker.id, "2025-03-18", "DEPOSIT", "200000", "2");
    for (const [d, amt] of [["2025-04-25", "1783.56"], ["2025-05-26", "1726.03"], ["2025-06-25", "1783.56"]] as const) await row(h.id, d, "INTEREST", amt);
    await row(broker.id, "2026-06-25", "MATURITY", "100000", "1");
    await row(h.id, "2026-07-27", "INTEREST", "863.01");
    const items = byId(await openItems(db, ASOF), `doubt:noprice:${bond.id}`);
    expect(items).toHaveLength(1);
    expect(items[0]!.suggestion!.action).toMatchObject({ type: "bond_terms", instrumentId: bond.id });
    expect(items[0]!.atStake!.inr!.toFixed(0)).toBe("100000");
    await applySuggestion(db, items[0]!.suggestion!);
    const after = await openItems(db, ASOF);
    expect(byId(after, `doubt:noprice:${bond.id}`)).toEqual([]);
    // the assumed maturity is still an open question, now about its terms
    expect(byId(after, `doubt:terms:${bond.id}`)[0]!.title).toMatch(/assumed terms \(maturity date\)/);
    close();
  });

  it("money sent to an institution with no account: a gap with the amount, and the plan entry carries it", async () => {
    const { db, close } = await testDb();
    const a = await bank(db);
    await cash(db, a, "2023-11-08", "WITHDRAWAL", "75000", "NEFT DR-UTIB0000123-SHRIRAM FINANCE LIMITED-NETBANK");
    await cash(db, a, "2023-12-04", "WITHDRAWAL", "500", "UPI-SHRIRAM K-shriram.k@okaxis-PAYMENT FOR DINNER");
    const items = await openItems(db, ASOF);
    const gap = items.find((i) => i.id.startsWith("gap:untracked:"))!;
    expect(gap.title).toMatch(/^₹75,000 sent to Shriram/);
    expect(gap.atStake!.inr!.toFixed()).toBe("75000");
    const plan = items.find((i) => i.kind === "plan" && i.sourceId === gap.sourceId)!;
    expect(plan.atStake!.inr!.toFixed()).toBe("75000");
    close();
  });

  it("still to import lists only sources there is an account for: one with rows is in, one nothing points to is not asked for", async () => {
    const { db, close } = await testDb();
    const a = await bank(db);
    await cash(db, a, "2026-01-01", "DEPOSIT", "1", "x");
    expect((await openItems(db, ASOF)).filter((i) => i.kind === "plan")).toEqual([]);
    await repo.createAccount(db, { name: "Bonds", institution: "Wint Wealth", type: "bond_platform", currency: "INR", country: "IN" });
    const plan = (await openItems(db, ASOF)).filter((i) => i.kind === "plan");
    expect(plan.map((p) => p.id)).toEqual(["plan:wint-wealth"]);
    // the account is there: no "if you have no account here"
    expect(plan[0]!.detail).not.toMatch(/no account here/);
    close();
  });

  it("ranks by INR at stake, accepted items leave the open list, and a settled one is listed", async () => {
    const { db, close } = await testDb();
    const mk = (id: string, inr: string | null, measure: "off" | "unrecorded" | "unverified" = "unrecorded"): OpenItem => ({ id, kind: "gap", title: id, detail: "", atStake: inr === null ? null : { amount: D(inr), currency: "INR", inr: D(inr), measure }, settlers: [], route: "/import" });
    expect(rankOpen([mk("small", "10"), mk("none", null), mk("big", "1000")]).map((i) => i.id)).toEqual(["big", "small", "none"]);
    // a measured ₹1,830 difference ranks above ₹25L of value resting on an unverified basis
    expect(rankOpen([mk("unverified", "2500000", "unverified"), mk("none", null), mk("off", "1830.45", "off")]).map((i) => i.id)).toEqual(["off", "unverified", "none"]);

    const a = await bank(db);
    await cash(db, a, "2024-05-14", "WITHDRAWAL", "60000", "NEFT DR-UTIB0000123-WINTWEALTH-NETBANK");
    const first = await settleList(db, ASOF);
    const gap = first.open.find((i) => i.id.startsWith("gap:untracked:"))!;
    await acceptItem(db, gap, "paid for someone else", ASOF);
    const second = await settleList(db, ASOF);
    expect(second.open.some((i) => i.id === gap.id)).toBe(false);
    expect(second.accepted.map((x) => x.item.id)).toContain(gap.id);
    // the payment is relabelled as internal elsewhere: the item is no longer produced, so it settled
    const row = (await repo.allTransactions(db)).find((t) => /WINTWEALTH/.test(t.narration ?? ""))!;
    await repo.updateTransaction(db, row.id, { flowClass: "internal" });
    const third = await settleList(db, ASOF);
    expect(third.settled.map((s) => s.id)).toContain(gap.id);
    expect(third.accepted.map((x) => x.item.id)).not.toContain(gap.id);
    close();
  });

  it("a month with no statement where the balance changed: a gap carrying the opening adjustment that bridges it", async () => {
    const { db, close } = await testDb();
    const a = await bank(db, "Axis Bank");
    const jan = await repo.createImportBatch(db, { source: "generic_csv", accountId: a.id, filename: "jan.csv", sha256: "jan", storedPath: null, rowCount: 1, params: {} });
    const mar = await repo.createImportBatch(db, { source: "generic_csv", accountId: a.id, filename: "mar.csv", sha256: "mar", storedPath: null, rowCount: 2, params: {} });
    await cash(db, a, "2026-01-05", "DEPOSIT", "1000", "SALARY", jan.id);
    await repo.addCheckpoint(db, { accountId: a.id, date: "2026-01-31", kind: "balance", value: D(1000), currency: "INR", source: "statement", importBatchId: jan.id });
    // March opens at 1,500: 500 moved in February, which no statement shows
    await repo.createTransaction(db, { accountId: a.id, instrumentId: null, type: "OPENING_BALANCE", tradeDate: "2026-03-01", quantity: null, price: null, amount: D(500), fees: ZERO, taxes: ZERO, currency: "INR", narration: "Opening balance implied by the statement", importBatchId: mar.id, raw: { impliedBalance: "1500" } });
    await cash(db, a, "2026-03-10", "WITHDRAWAL", "100", "ATM", mar.id);
    await repo.addCheckpoint(db, { accountId: a.id, date: "2026-03-31", kind: "balance", value: D(1400), currency: "INR", source: "statement", importBatchId: mar.id });
    const holes = byId(await openItems(db, "2026-04-15"), `gap:hole:${a.id}`);
    expect(holes).toHaveLength(1);
    expect(holes[0]!.title).toMatch(/^Axis Bank · Savings: no statement from 1 Feb 2026 to/);
    expect(holes[0]!.atStake!.inr!.toFixed()).toBe("500");
    expect(holes[0]!.settlers[0]!.guideId).toBe("bank-statement-axis");
    close();
  });

  it("payments to a card with no account: listed without an amount at stake, since what is missing is what is owed on it", async () => {
    const { db, close } = await testDb();
    const a = await bank(db);
    await cash(db, a, "2026-05-02", "WITHDRAWAL", "45000", "BILLPAY AMERICAN EXPRESS BANKING CORP CARD PAYMENT");
    const card = (await openItems(db, ASOF)).find((i) => i.id.startsWith("gap:untracked:") && /American Express|Amex/i.test(i.title));
    expect(card).toBeDefined();
    expect(card!.atStake).toBeNull();
    expect(card!.detail).toMatch(/whatever is owed on it now is missing from net worth/);
    close();
  });

  it("a fund the depository no longer holds: a mismatch settled by the fund house's statement and the broker's fund trades", async () => {
    const { db, close } = await testDb();
    const z = await repo.createAccount(db, { name: "Kite-Coin", institution: "Zerodha", type: "broker", currency: "INR", country: "IN" });
    const fund = await repo.createInstrument(db, { kind: "mf", name: "SAMPLE INCOME OPPORTUNITIES FUND", currency: "INR", assetClass: "debt", geography: "india" });
    await repo.createTransaction(db, { accountId: z.id, instrumentId: fund.id, type: "BUY", tradeDate: "2019-08-26", quantity: D("820.4"), price: D("24.378"), amount: D(20000), fees: ZERO, taxes: ZERO, currency: "INR" });
    await repo.upsertPrices(db, [{ instrumentId: fund.id, date: "2024-01-12", price: D("26.5"), currency: "INR", source: "amfi" }]);
    await repo.addCheckpoint(db, { accountId: z.id, date: "2026-09-30", kind: "holding", instrumentId: fund.id, quantity: ZERO, currency: "INR", source: "nsdl_cdsl_cas" });
    const items = await openItems(db, ASOF);
    const m = items.find((i) => i.kind === "mismatch" && i.instrumentId === fund.id)!;
    expect(m.settlers.map((x) => x.guideId)).toEqual(["cams-cas", "zerodha-tradebook-mf"]);
    // the units off are worth their last price: 820.4 × 26.5
    expect(m.atStake).toMatchObject({ currency: "INR", measure: "off" });
    expect(m.atStake!.amount.toFixed(2)).toBe("21740.60");
    // the older doubts about it (feed ended, unconfirmed) are the same question: not listed twice
    expect(items.filter((i) => i.kind === "doubt" && i.instrumentId === fund.id)).toEqual([]);
    close();
  });
});

