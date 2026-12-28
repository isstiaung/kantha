// A statement of every holding of an account; what the ledger holds beyond it was not held, and the import records it
// at zero so Reconcile shows it. The rest: a share matched by the name spelled as its symbol, and a part-redeemed bond
// compared with the depository's count of its units.
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { D, ZERO } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { reconcileAccounts } from "@/core/reconcile";
import { resolveInstrument } from "@/core/importers/resolve";
import { absentFromSnapshot } from "./snapshot";

describe("a complete holdings statement", () => {
  it("what the account holds that day and the statement does not list: a wound-up fund", async () => {
    const { db, close } = await testDb();
    const z = await repo.createAccount(db, { name: "Demat", institution: "Zerodha", type: "broker", currency: "INR", country: "IN" });
    const fund = await repo.createInstrument(db, { kind: "mf", name: "SAMPLE CREDIT FUND", currency: "INR", assetClass: "debt", geography: "india" });
    const share = await repo.createInstrument(db, { kind: "equity", name: "SAMPLE", symbol: "SAMPLE", isin: "INE000A01011", currency: "INR", assetClass: "equity", geography: "india" });
    const sold = await repo.createInstrument(db, { kind: "equity", name: "GONE", symbol: "GONE", currency: "INR", assetClass: "equity", geography: "india" });
    const buy = (instrumentId: string, date: string, qty: string) => repo.createTransaction(db, { accountId: z.id, instrumentId, type: "BUY", tradeDate: date, quantity: D(qty), price: D(10), amount: D(qty).times(10), fees: ZERO, taxes: ZERO, currency: "INR" });
    await buy(fund.id, "2020-07-01", "1250.5");
    await buy(share.id, "2021-02-01", "100");
    await buy(sold.id, "2021-02-01", "5");
    await repo.createTransaction(db, { accountId: z.id, instrumentId: sold.id, type: "SELL", tradeDate: "2022-05-02", quantity: D(5), price: D(12), amount: D(60), fees: ZERO, taxes: ZERO, currency: "INR" });
    const absent = absentFromSnapshot(await repo.allTransactions(db), z.id, "2026-09-30", new Set([share.id]));
    expect(absent.map((a) => [a.instrumentId, a.quantity.toFixed()])).toEqual([[fund.id, "1250.5"]]);
    // recorded at zero, Reconcile shows the difference
    await repo.addCheckpoint(db, { accountId: z.id, date: "2026-09-30", kind: "holding", instrumentId: share.id, quantity: D(100), currency: "INR", source: "nsdl_cdsl_cas" });
    await repo.addCheckpoint(db, { accountId: z.id, date: "2026-09-30", kind: "holding", instrumentId: fund.id, quantity: ZERO, currency: "INR", source: "nsdl_cdsl_cas" });
    const lines = (await reconcileAccounts(db, "2026-10-29")).find((r) => r.account.id === z.id)!.lines;
    expect(lines.find((l) => l.instrumentId === fund.id)).toMatchObject({ status: "fail" });
    expect(lines.find((l) => l.instrumentId === fund.id)!.diff!.toFixed()).toBe("1250.5");
    expect(lines.find((l) => l.instrumentId === share.id)).toMatchObject({ status: "ok" });
    close();
  });

  it("a part-redeemed bond: the depository still counts the units the ledger booked as redeemed at face", async () => {
    const { db, close } = await testDb();
    const z = await repo.createAccount(db, { name: "Demat", institution: "Zerodha", type: "broker", currency: "INR", country: "IN" });
    const bond = await repo.createInstrument(db, { kind: "bond", name: "1120NSPL26", symbol: "1120NSPL26", isin: "INE000B07015", currency: "INR", assetClass: "debt", geography: "india" });
    await repo.createTransaction(db, { accountId: z.id, instrumentId: bond.id, type: "DEPOSIT", tradeDate: "2024-10-09", quantity: D(1), price: D(100000), amount: D(100000), fees: ZERO, taxes: ZERO, currency: "INR" });
    await repo.createTransaction(db, { accountId: z.id, instrumentId: bond.id, type: "MATURITY", tradeDate: "2026-07-08", quantity: D("0.5"), price: D(100000), amount: D(50000), fees: ZERO, taxes: ZERO, currency: "INR", raw: { redemption: "partial" } });
    await repo.addCheckpoint(db, { accountId: z.id, date: "2026-09-30", kind: "holding", instrumentId: bond.id, quantity: D(1), value: D(49600), currency: "INR", source: "nsdl_cdsl_cas" });
    const line = (await reconcileAccounts(db, "2026-10-29")).find((r) => r.account.id === z.id)!.lines.find((l) => l.instrumentId === bond.id)!;
    expect([line.status, line.engine!.toFixed()]).toEqual(["ok", "1"]);
    expect(line.note).toMatch(/counted back/);
    close();
  });

  it("a share known as SAMPLEPOWER without an ISIN is the statement's SAMPLE POWER LIMITED, and learns its ISIN", async () => {
    const { db, close } = await testDb();
    const known = await repo.createInstrument(db, { kind: "equity", name: "SAMPLEPOWER", symbol: "SAMPLEPOWER", currency: "INR", assetClass: "equity", geography: "india" });
    const hit = await resolveInstrument(db, { isin: "INE000P01021", name: "SAMPLE POWER LIMITED" }, { kind: "equity", currency: "INR", assetClass: "equity", geography: "india" });
    expect(hit.id).toBe(known.id);
    expect(hit.isin).toBe("INE000P01021");
    // a share that has an ISIN of its own is a different security
    const other = await repo.createInstrument(db, { kind: "equity", name: "SAMPLESTEEL", symbol: "SAMPLESTEEL", isin: "INE000Q01011", currency: "INR", assetClass: "equity", geography: "india" });
    const fresh = await resolveInstrument(db, { isin: "INE999X01011", name: "SAMPLE STEEL LIMITED" }, { kind: "equity", currency: "INR", assetClass: "equity", geography: "india" });
    expect(fresh.id).not.toBe(other.id);
    close();
  });

  it("Reconcile leaves the statement date's own trades out (they settle the next day), and counts no units back after the final redemption", async () => {
    const { db, close } = await testDb();
    const z = await repo.createAccount(db, { name: "Demat", institution: "Zerodha", type: "broker", currency: "INR", country: "IN" });
    const x = await repo.createInstrument(db, { kind: "equity", name: "SAMPLECO", symbol: "SAMPLECO", isin: "INE000S01019", currency: "INR", assetClass: "equity", geography: "india" });
    const trade = (type: "BUY" | "SELL", date: string, qty: number) => repo.createTransaction(db, { accountId: z.id, instrumentId: x.id, type, tradeDate: date, quantity: D(qty), price: D(100), amount: D(qty * 100), fees: ZERO, taxes: ZERO, currency: "INR" });
    await trade("BUY", "2026-01-05", 50);
    await trade("SELL", "2026-09-30", 20);
    // the statement as on 30 Sep still shows 50: the sale settles on 1 Oct
    await repo.addCheckpoint(db, { accountId: z.id, date: "2026-09-30", kind: "holding", instrumentId: x.id, quantity: D(50), currency: "INR", source: "nsdl_cdsl_cas" });
    const bond = await repo.createInstrument(db, { kind: "bond", name: "1120NSPL26", symbol: "1120NSPL26", isin: "INE000B07015", currency: "INR", assetClass: "debt", geography: "india" });
    await repo.createTransaction(db, { accountId: z.id, instrumentId: bond.id, type: "DEPOSIT", tradeDate: "2024-10-09", quantity: D(1), price: D(100000), amount: D(100000), fees: ZERO, taxes: ZERO, currency: "INR" });
    await repo.createTransaction(db, { accountId: z.id, instrumentId: bond.id, type: "MATURITY", tradeDate: "2026-07-08", quantity: D("0.5"), price: D(100000), amount: D(50000), fees: ZERO, taxes: ZERO, currency: "INR", raw: { redemption: "partial" } });
    await repo.createTransaction(db, { accountId: z.id, instrumentId: bond.id, type: "MATURITY", tradeDate: "2026-09-08", quantity: D("0.5"), price: D(100000), amount: D(50000), fees: ZERO, taxes: ZERO, currency: "INR", raw: { redemption: "full" } });
    await repo.addCheckpoint(db, { accountId: z.id, date: "2026-09-30", kind: "holding", instrumentId: bond.id, quantity: ZERO, currency: "INR", source: "nsdl_cdsl_cas" });
    const lines = (await reconcileAccounts(db, "2026-10-29")).find((r) => r.account.id === z.id)!.lines;
    expect(lines.find((l) => l.instrumentId === x.id)).toMatchObject({ status: "ok" });
    expect(lines.find((l) => l.instrumentId === bond.id)).toMatchObject({ status: "ok" });
    close();
  });

  it("a bond redeemed against the issuer's payment shortly before the statement date, still listed by the depository: it matches", async () => {
    const { db, close } = await testDb();
    const z = await repo.createAccount(db, { name: "Demat", institution: "Zerodha", type: "broker", currency: "INR", country: "IN" });
    const bond = await repo.createInstrument(db, { kind: "bond", name: "1200SFL26", symbol: "1200SFL26", isin: "INE000N07011", currency: "INR", assetClass: "debt", geography: "india" });
    await repo.createTransaction(db, { accountId: z.id, instrumentId: bond.id, type: "BUY", tradeDate: "2024-03-31", quantity: D(7), price: D(10000), amount: D(70000), fees: ZERO, taxes: ZERO, currency: "INR" });
    await repo.createTransaction(db, { accountId: z.id, instrumentId: bond.id, type: "MATURITY", tradeDate: "2026-09-08", quantity: D(7), price: D(10000), amount: D(70000), fees: ZERO, taxes: ZERO, currency: "INR", raw: { redemption: "full" } });
    await repo.addCheckpoint(db, { accountId: z.id, date: "2026-09-30", kind: "holding", instrumentId: bond.id, quantity: D(7), value: D("69350"), currency: "INR", source: "nsdl_cdsl_cas" });
    const line = (await reconcileAccounts(db, "2026-10-29")).find((r) => r.account.id === z.id)!.lines.find((l) => l.instrumentId === bond.id)!;
    expect(line.status).toBe("ok");
    expect(line.note).toMatch(/^redeemed on 8 Sep 2026 for ₹70,000; the depository had not yet removed the units/);
    // long after the redemption it would be a real difference
    await repo.addCheckpoint(db, { accountId: z.id, date: "2026-12-31", kind: "holding", instrumentId: bond.id, quantity: D(7), currency: "INR", source: "nsdl_cdsl_cas" });
    const later = (await reconcileAccounts(db, "2027-01-15")).find((r) => r.account.id === z.id)!.lines.find((l) => l.instrumentId === bond.id)!;
    expect(later.status).toBe("fail");
    // unless the principal is seen in the bank: then it is over however long the depository takes
    const m = (await repo.allTransactions(db)).find((t) => t.type === "MATURITY")!;
    await repo.updateTransaction(db, m.id, { raw: { redemption: "full", redeems: "the-bank-credit", standsOn: "the-bank-credit" } });
    const paid = (await reconcileAccounts(db, "2027-01-15")).find((r) => r.account.id === z.id)!.lines.find((l) => l.instrumentId === bond.id)!;
    expect(paid.status).toBe("ok");
    // not for ever: half a year on, a statement that still lists the units contradicts the redemption
    await repo.addCheckpoint(db, { accountId: z.id, date: "2027-06-30", kind: "holding", instrumentId: bond.id, quantity: D(7), currency: "INR", source: "nsdl_cdsl_cas" });
    const stale = (await reconcileAccounts(db, "2027-07-15")).find((r) => r.account.id === z.id)!.lines.find((l) => l.instrumentId === bond.id)!;
    expect(stale.status).toBe("fail");
    close();
  });
});

