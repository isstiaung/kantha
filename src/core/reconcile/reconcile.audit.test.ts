// AUDIT, Reconcile and data health. Each test states what should be shown and
// Synthetic accounts and rows; no real names.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { testDb } from "@/core/db/testing";
import { D, ZERO } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { openItems } from "@/core/settle";
import { dataHealth, reconcileAccounts } from "./index";

beforeAll(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-21T12:00:00"));
});
afterAll(() => {
  vi.useRealTimers();
});

describe("AUDIT false comfort: a value entered by hand years ago", () => {
  it("a hand-valued holding whose only value is from January 2024 is listed as a stale manual value, not passed in silence", async () => {
    const { db, close } = await testDb();
    const w = await repo.createAccount(db, { name: "Shares", institution: "Sample Startup Inc", type: "broker", currency: "USD", country: "US" });
    const pos = await repo.createInstrument(db, { kind: "equity", name: "Sample unlisted shares", symbol: "SAMPLEPOS", currency: "USD", assetClass: "equity", geography: "us", manualValued: true });
    await repo.upsertFxRates(db, [{ base: "USD", quote: "INR", date: "2024-01-01", rate: D(83), source: "test" }, { base: "USD", quote: "INR", date: "2026-12-18", rate: D(85), source: "test" }]);
    await repo.createTransaction(db, { accountId: w.id, instrumentId: pos.id, type: "OPENING_BALANCE", tradeDate: "2024-01-01", quantity: D(1), price: D(5000), amount: D(5000), fees: ZERO, taxes: ZERO, currency: "USD", narration: "position" });
    await repo.addValuation(db, { accountId: w.id, instrumentId: pos.id, date: "2024-01-05", value: D(5000), currency: "USD" });
    const health = (await dataHealth(db, "2026-12-21")).filter((i) => i.instrumentId === pos.id);
    const items = (await openItems(db, "2026-12-21")).filter((i) => i.instrumentId === pos.id);
    // 1,081 days old: something must say so, on the health list or on To settle
    expect([...health.map((i) => i.kind), ...items.map((i) => i.id.split(":").slice(0, 2).join(":"))]).not.toEqual([]);
    close();
  });
});

describe("AUDIT false alarm: a depository statement dated on a market holiday", () => {
  it("a purchase on Monday 30 Mar 2026 settles on 1 Apr (31 Mar is a market holiday): the statement as on 31 Mar has not seen it, and that is no mismatch", async () => {
    const { db, close } = await testDb();
    const z = await repo.createAccount(db, { name: "Kite", institution: "Zerodha", type: "broker", currency: "INR", country: "IN" });
    const share = await repo.createInstrument(db, { kind: "equity", name: "Sample Ltd", symbol: "SAMPLE", isin: "INE000A01010", currency: "INR", assetClass: "equity", geography: "india" });
    const buy = (date: string, qty: number) => repo.createTransaction(db, { accountId: z.id, instrumentId: share.id, type: "BUY", tradeDate: date, quantity: D(qty), price: D(100), amount: D(qty * 100), fees: ZERO, taxes: ZERO, currency: "INR", narration: "buy" });
    await repo.createTransaction(db, { accountId: z.id, instrumentId: null, type: "DEPOSIT", tradeDate: "2026-03-01", quantity: null, price: null, amount: D(2000), fees: ZERO, taxes: ZERO, currency: "INR", narration: "funds" });
    await buy("2026-03-10", 10);
    await buy("2026-03-30", 5);
    await repo.addCheckpoint(db, { accountId: z.id, date: "2026-03-31", kind: "holding", instrumentId: share.id, quantity: D(10), currency: "INR", source: "nsdl_cdsl_cas" });
    const line = (await reconcileAccounts(db, "2026-04-15")).find((r) => r.account.id === z.id)!.lines.find((l) => l.instrumentId === share.id)!;
    expect({ status: line.status, diff: line.diff?.toFixed() }).toEqual({ status: "ok", diff: "0" });
    close();
  });
});

describe("AUDIT a total that adds two currencies", () => {
  it("doubtful links of 1,000 SGD and 50,000 INR are not '(51000.00)'", async () => {
    const { db, close } = await testDb();
    const mk = (institution: string, name: string, currency: string) => repo.createAccount(db, { name, institution, type: "bank", currency, country: "IN" });
    const [h, c, d1, d2] = [await mk("HDFC Bank", "Savings", "INR"), await mk("Canara Bank", "Savings", "INR"), await mk("DBS Bank", "SGD one", "SGD"), await mk("Sample Bank", "SGD two", "SGD")];
    const batch = async (accountId: string, sha: string) => (await repo.createImportBatch(db, { source: "generic_csv", accountId, filename: `${sha}.csv`, sha256: sha, storedPath: null, rowCount: 1, params: {} })).id;
    const row = async (accountId: string, type: "WITHDRAWAL" | "DEPOSIT", amount: number, currency: string, narration: string, sha: string) =>
      repo.createTransaction(db, { accountId, instrumentId: null, type, tradeDate: "2026-06-01", quantity: null, price: null, amount: D(amount), fees: ZERO, taxes: ZERO, currency, narration, importBatchId: await batch(accountId, sha), sourceRowHash: sha });
    const { confirmTransfer } = await import("@/core/transfers");
    const [o1, i1] = [await row(h.id, "WITHDRAWAL", 50000, "INR", "CHQ PAID 000123", "a"), await row(c.id, "DEPOSIT", 50000, "INR", "BY CLG 000456", "b")];
    const [o2, i2] = [await row(d1.id, "WITHDRAWAL", 1000, "SGD", "CHQ PAID 000789", "c"), await row(d2.id, "DEPOSIT", 1000, "SGD", "BY CLG 000321", "d")];
    await confirmTransfer(db, { fromTxnId: o1.id, toTxnId: i1.id, madeBy: "app" });
    await confirmTransfer(db, { fromTxnId: o2.id, toTxnId: i2.id, madeBy: "app" });
    const [issue] = (await dataHealth(db, "2026-12-21")).filter((i) => i.kind === "doubtful_transfers");
    expect(issue?.title ?? "").not.toMatch(/\(51000\.00\)/);
    close();
  });
});
