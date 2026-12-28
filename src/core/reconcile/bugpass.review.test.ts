// Adversarial review: reconcile. Synthetic data only.
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { D, ZERO } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { reconcileAccounts } from "./index";

describe("a depository statement that no longer lists a holding the ledger still has", () => {
  it("is not an 'ok' account: the units the ledger holds and the statement omits are a difference", async () => {
    const { db, close } = await testDb();
    const z = await repo.createAccount(db, { name: "Demat", institution: "Zerodha", type: "broker", currency: "INR", country: "IN" });
    const infy = await repo.createInstrument(db, { kind: "equity", name: "Alpha Ltd", symbol: "ALPHA", currency: "INR", assetClass: "equity", geography: "india" });
    const tcs = await repo.createInstrument(db, { kind: "equity", name: "Beta Ltd", symbol: "BETA", currency: "INR", assetClass: "equity", geography: "india" });
    const buy = (instrumentId: string, q: number) => repo.createTransaction(db, { accountId: z.id, instrumentId, type: "BUY", tradeDate: "2024-01-02", quantity: D(q), price: D(100), amount: D(q * 100), fees: ZERO, taxes: ZERO, currency: "INR" });
    await buy(infy.id, 10);
    await buy(tcs.id, 50); // sold elsewhere / a sale the ledger lacks: the CAS no longer lists it
    // the month's CAS lists only what is in the demat
    await repo.addCheckpoint(db, { accountId: z.id, date: "2024-03-31", kind: "holding", instrumentId: infy.id, quantity: D(10), currency: "INR", source: "nsdl_cdsl_cas" });
    const [r] = await reconcileAccounts(db, "2024-04-30");
    // 50 units of Beta the ledger holds and the depository does not: nothing reports them
    expect(r!.lines.some((l) => l.instrumentId === tcs.id)).toBe(true);
    expect(r!.status).not.toBe("ok");
    close();
  });
});

describe("T+1 on a depository statement dated a weekend", () => {
  it("a purchase on the last trading day (Friday) settles on Monday, so a CAS as on Saturday the 30th has not seen it", async () => {
    const { db, close } = await testDb();
    const z = await repo.createAccount(db, { name: "Demat", institution: "Zerodha", type: "broker", currency: "INR", country: "IN" });
    const a = await repo.createInstrument(db, { kind: "equity", name: "Alpha Ltd", symbol: "ALPHA", currency: "INR", assetClass: "equity", geography: "india" });
    const buy = (d: string, q: number) => repo.createTransaction(db, { accountId: z.id, instrumentId: a.id, type: "BUY", tradeDate: d, quantity: D(q), price: D(100), amount: D(q * 100), fees: ZERO, taxes: ZERO, currency: "INR" });
    await buy("2023-09-01", 5);
    await buy("2023-09-29", 10); // Friday, the month's last trading day
    await repo.addCheckpoint(db, { accountId: z.id, date: "2023-09-30", kind: "holding", instrumentId: a.id, quantity: D(5), currency: "INR", source: "nsdl_cdsl_cas" });
    const [r] = await reconcileAccounts(db, "2023-10-31");
    expect(r!.lines.find((l) => l.instrumentId === a.id)!.status).toBe("ok");
    close();
  });
});

describe("two checkpoints of one account on one date (a statement imported twice in different versions)", () => {
  it("the line compares against the same one whatever order they were written in", async () => {
    const statementFor = async (order: string[]) => {
      const { db, close } = await testDb();
      const bank = await repo.createAccount(db, { name: "Savings", institution: "HDFC Bank", type: "bank", currency: "INR", country: "IN" });
      for (const v of order) await repo.addCheckpoint(db, { accountId: bank.id, date: "2024-03-31", kind: "balance", value: D(v), currency: "INR", source: "generic" });
      const [r] = await reconcileAccounts(db, "2024-04-30");
      close();
      return r!.lines.find((l) => l.kind === "balance")!.statement.toFixed();
    };
    expect(await statementFor(["100", "200"])).toBe(await statementFor(["200", "100"]));
  });
});

describe("a depository statement leaves out a holding bought on its last trading day (T+1)", () => {
  it("is not a difference: the purchase settles after the statement date", async () => {
    const { db, close } = await testDb();
    const z = await repo.createAccount(db, { name: "Demat", institution: "Zerodha", type: "broker", currency: "INR", country: "IN" });
    const a = await repo.createInstrument(db, { kind: "equity", name: "Alpha Ltd", symbol: "ALPHA", currency: "INR", assetClass: "equity", geography: "india" });
    const b = await repo.createInstrument(db, { kind: "equity", name: "Beta Ltd", symbol: "BETA", currency: "INR", assetClass: "equity", geography: "india" });
    await repo.createTransaction(db, { accountId: z.id, instrumentId: a.id, type: "BUY", tradeDate: "2023-09-01", quantity: D(5), price: D(100), amount: D(500), fees: ZERO, taxes: ZERO, currency: "INR" });
    await repo.createTransaction(db, { accountId: z.id, instrumentId: b.id, type: "BUY", tradeDate: "2023-09-29", quantity: D(5), price: D(100), amount: D(500), fees: ZERO, taxes: ZERO, currency: "INR" });
    await repo.addCheckpoint(db, { accountId: z.id, date: "2023-09-30", kind: "holding", instrumentId: a.id, quantity: D(5), currency: "INR", source: "nsdl_cdsl_cas" });
    const [r] = await reconcileAccounts(db, "2023-10-31");
    expect(r!.status).toBe("ok");
    close();
  });
});
