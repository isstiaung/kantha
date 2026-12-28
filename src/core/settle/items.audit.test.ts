// AUDIT, the To settle list. Each test states what the list should say and
// Synthetic accounts and rows; no real names.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { testDb } from "@/core/db/testing";
import type { Db } from "@/core/db/drizzle";
import type { Account } from "@/core/db/schema";
import { D, ZERO } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { openItems, settleList } from "./index";
import { sourcesOverview } from "./sources";
import type { OpenItem } from "./types";

const at = (day: string) => vi.setSystemTime(new Date(`${day}T12:00:00`));
beforeAll(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
});
afterAll(() => {
  vi.useRealTimers();
});

function cash(db: Db, a: Account, date: string, type: "DEPOSIT" | "WITHDRAWAL", amount: string, narration: string, importBatchId?: string) {
  return repo.createTransaction(db, { accountId: a.id, instrumentId: null, type, tradeDate: date, quantity: null, price: null, amount: D(amount), fees: ZERO, taxes: ZERO, currency: "INR", narration, ...(importBatchId ? { importBatchId } : {}) });
}
const byId = (items: readonly OpenItem[], prefix: string) => items.filter((i) => i.id.startsWith(prefix));
const sourceRow = async (db: Db, asOf: string, id: string) => (await sourcesOverview(db, asOf, { withOpenItems: false })).groups.flatMap((g) => g.sources).find((s) => s.id === id)!;

describe("AUDIT false comfort: 'statements end' trusts a period printed past the download day", () => {
  it("a bank statement downloaded on 16 Mar printing 'period 1 Jan to 31 Dec' leaves the account behind by 21 Dec", async () => {
    const { db, close } = await testDb();
    at("2026-03-16");
    const a = await repo.createAccount(db, { name: "Savings", institution: "Axis Bank", type: "bank", currency: "INR", country: "IN" });
    const year = await repo.createImportBatch(db, { source: "generic_csv", accountId: a.id, filename: "year.xlsx", sha256: "year", storedPath: null, rowCount: 1, params: { covers: { from: "2026-01-01", to: "2026-12-31" } } });
    await cash(db, a, "2026-03-05", "DEPOSIT", "750", "x", year.id);
    at("2026-12-21");
    // 280 days with no statement: the account is behind
    expect(byId(await openItems(db, "2026-12-21"), "gap:behind:")).toHaveLength(1);
    close();
  });
});

describe("AUDIT false alarm: 'statements end … N days ago' after 45 days, whatever the document's own cadence", () => {
  it("a PPF passbook to 31 Mar is not behind on 15 Jun: its next statement is out after the next 31 Mar (the Sources page says Up to date)", async () => {
    const { db, close } = await testDb();
    at("2026-04-20");
    const a = await repo.createAccount(db, { name: "PPF", institution: "Canara Bank", type: "ppf", currency: "INR", country: "IN" });
    const b = await repo.createImportBatch(db, { source: "generic_csv", accountId: a.id, filename: "ppf.csv", sha256: "ppf", storedPath: null, rowCount: 2, params: {} });
    await cash(db, a, "2025-04-05", "DEPOSIT", "150000", "BY TRANSFER", b.id);
    await cash(db, a, "2026-03-31", "DEPOSIT", "10650", "INTEREST", b.id);
    await repo.addCheckpoint(db, { accountId: a.id, date: "2026-03-31", kind: "balance", value: D(160650), currency: "INR", source: "statement", importBatchId: b.id });
    at("2026-06-15");
    const due = (await sourceRow(db, "2026-06-15", "ppf-canara")).due!;
    expect(due.status).toBe("up_to_date");
    // the two screens agree: nothing is out to import, so nothing is "missing from the ledger and from net worth"
    expect(byId(await openItems(db, "2026-06-15"), "gap:behind:").map((i) => i.title)).toEqual([]);
    close();
  });
});

describe("AUDIT headline: '₹Y value unverified' counts a broker holding twice", () => {
  it("one holding carried at cost in a broker account is ₹1,000 unverified, not ₹2,000", async () => {
    const { db, close } = await testDb();
    at("2026-12-21");
    const z = await repo.createAccount(db, { name: "Kite", institution: "Zerodha", type: "broker", currency: "INR", country: "IN" });
    const share = await repo.createInstrument(db, { kind: "equity", name: "Sample Unlisted Ltd", symbol: "SAMPLEUNL", isin: "INE000A01010", currency: "INR", assetClass: "equity", geography: "india" });
    const tb = await repo.createImportBatch(db, { source: "zerodha_tradebook", accountId: z.id, filename: "tradebook.csv", sha256: "tb", storedPath: null, rowCount: 2, params: { span: { from: "2026-12-10", to: "2026-12-10" } } });
    await cash(db, z, "2026-12-10", "DEPOSIT", "1000", "funds added", tb.id);
    await repo.createTransaction(db, { accountId: z.id, instrumentId: share.id, type: "BUY", tradeDate: "2026-12-10", quantity: D(10), price: D(100), amount: D(1000), fees: ZERO, taxes: ZERO, currency: "INR", narration: "buy", importBatchId: tb.id });
    const list = await settleList(db, "2026-12-21");
    const unverified = list.open.filter((i) => i.atStake?.measure === "unverified");
    // the same ₹1,000 holding, under "no price" and again under "holdings not confirmed"
    expect(unverified.map((i) => i.id.split(":").slice(0, 2).join(":")).sort()).toEqual(["doubt:holdings", "doubt:noprice"]);
    expect(list.totals.unverifiedInr.toFixed(2)).toBe("1000.00");
    close();
  });
});

describe("AUDIT headline: '₹X off or unrecorded' counts one payment twice, and says an account is missing that exists", () => {
  it("a payment naming a platform's two accounts is listed once (which account?), not also as 'sent to …, which has no account here'", async () => {
    const { db, close } = await testDb();
    at("2026-12-21");
    const h = await repo.createAccount(db, { name: "Savings", institution: "HDFC Bank", type: "bank", currency: "INR", country: "IN" });
    await repo.createAccount(db, { name: "Bonds", institution: "Stable Money", type: "bond_platform", currency: "INR", country: "IN" });
    await repo.createAccount(db, { name: "FDs", institution: "Stable Money", type: "fd_platform", currency: "INR", country: "IN" });
    const b = await repo.createImportBatch(db, { source: "generic_csv", accountId: h.id, filename: "hdfc.csv", sha256: "h", storedPath: null, rowCount: 1, params: { period: { from: "2026-12-01", to: "2026-12-21" } } });
    await cash(db, h, "2026-12-05", "WITHDRAWAL", "50000", "NEFT DR-YESB0000001-STABLE MONEY-NETBANK", b.id);
    const list = await settleList(db, "2026-12-21");
    const measured = list.open.filter((i) => i.atStake && i.atStake.measure !== "unverified");
    expect.soft(measured.map((i) => i.title).filter((t) => /has no account here/.test(t))).toEqual([]);
    expect.soft(list.totals.measuredInr.toFixed(2)).toBe("50000.00");
    close();
  });
});

describe("AUDIT false alarm: 'no statement from X to Y' between files that print neither a period nor a balance", () => {
  it("a platform's quarterly files with a quiet spring: the months between a file's last row and the next file's first are not a hole", async () => {
    const { db, close } = await testDb();
    at("2026-07-05");
    const x = await repo.createAccount(db, { name: "Bonds", institution: "Stable Money", type: "bond_platform", currency: "INR", country: "IN" });
    const q1 = await repo.createImportBatch(db, { source: "generic_csv", accountId: x.id, filename: "2026-Q1.csv", sha256: "q1", storedPath: null, rowCount: 2, params: { span: { from: "2026-01-05", to: "2026-02-10" } } });
    const q2 = await repo.createImportBatch(db, { source: "generic_csv", accountId: x.id, filename: "2026-Q2.csv", sha256: "q2", storedPath: null, rowCount: 2, params: { span: { from: "2026-05-20", to: "2026-06-25" } } });
    await cash(db, x, "2026-01-05", "DEPOSIT", "10000", "deposit", q1.id);
    await cash(db, x, "2026-02-10", "WITHDRAWAL", "2000", "withdraw", q1.id);
    await cash(db, x, "2026-05-20", "DEPOSIT", "5000", "deposit", q2.id);
    await cash(db, x, "2026-06-25", "WITHDRAWAL", "1000", "withdraw", q2.id);
    // both quarters' files are in, whole: nothing says a file is missing
    expect(byId(await openItems(db, "2026-07-05"), "gap:hole:").map((i) => i.title)).toEqual([]);
    close();
  });
});

describe("AUDIT false alarm: 'no statement imported, so nothing checks its rows' for an account the Sources page calls in", () => {
  it("a deposit entered from its receipt at a deposit company (no statement exists to import) is not an open item for ever", async () => {
    const { db, close } = await testDb();
    at("2026-12-21");
    const s = await repo.createAccount(db, { name: "FDs", institution: "Shriram Finance", type: "fd_platform", currency: "INR", country: "IN" });
    const fd = await repo.createInstrument(db, { kind: "fd", name: "Sample FD", symbol: "FD-SAMPLE-1", currency: "INR", assetClass: "debt", geography: "india", manualValued: true, priceSource: "accrual", identifiers: { fi_kind: "fd", principal: "120000", rate: "7.6", start: "2025-04-08", maturity: "2027-04-08", compounding: "quarterly", payout: "cumulative", face: "120000" } });
    await repo.createTransaction(db, { accountId: s.id, instrumentId: fd.id, type: "OPENING_BALANCE", tradeDate: "2025-04-08", quantity: D(1), price: D(120000), amount: D(120000), fees: ZERO, taxes: ZERO, currency: "INR", narration: "FD booked" });
    expect((await sourceRow(db, "2026-12-21", "shriram-finance")).status).toBe("by_hand");
    expect(byId(await openItems(db, "2026-12-21"), "gap:none:").map((i) => i.title)).toEqual([]);
    close();
  });
});
