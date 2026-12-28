// A bank payment to a bond or deposit platform whose holding arrived there for it is linked to that arrival: moved, not
// spent. Synthetic data.
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { D, ZERO } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { doubtfulTransferLinks, isKeptLink, keepTransferLink, linkInKindPurchases, listTransferLinks } from "./index";

type Db = Awaited<ReturnType<typeof testDb>>["db"];
const pay = (db: Db, accountId: string, date: string, amount: string, narration = "UPI-SAMPLEWEALTH-CF.SAMPLE@BANK") =>
  repo.createTransaction(db, { accountId, instrumentId: null, type: "WITHDRAWAL", tradeDate: date, quantity: null, price: null, amount: D(amount), fees: ZERO, taxes: ZERO, currency: "INR", narration });
const arrive = (db: Db, accountId: string, instrumentId: string, date: string, amount: string, units: number) =>
  repo.createTransaction(db, { accountId, instrumentId, type: "OPENING_BALANCE", tradeDate: date, quantity: D(units), price: null, amount: D(amount), fees: ZERO, taxes: ZERO, currency: "INR", narration: "Bond bought on the platform" });

async function setup(db: Db) {
  const bank = await repo.createAccount(db, { name: "Savings", institution: "HDFC Bank", type: "bank", currency: "INR", country: "IN" });
  const bonds = await repo.createAccount(db, { name: "Bonds", institution: "SampleWealth", type: "bond_platform", currency: "INR", country: "IN" });
  const fd = await repo.createAccount(db, { name: "FD", institution: "SampleWealth", type: "fd_platform", currency: "INR", country: "IN" });
  const bond = await repo.createInstrument(db, { kind: "bond", name: "Sample NCD", symbol: "INE000X07011", isin: "INE000X07011", currency: "INR", assetClass: "debt", geography: "india" });
  return { bank, bonds, fd, bond };
}

describe("a purchase on a bond or deposit platform", () => {
  it("links the payment to the holding that arrived for it, the same amount or within 1% (accrued interest); both are internal", async () => {
    const { db, close } = await testDb();
    const { bank, bonds, bond } = await setup(db);
    const p1 = await pay(db, bank.id, "2023-10-04", "25310.75");
    await arrive(db, bonds.id, bond.id, "2023-10-04", "25310.75", 2);
    const p2 = await pay(db, bank.id, "2024-01-12", "71420.30");
    await arrive(db, bonds.id, bond.id, "2024-01-16", "71050.00", 7);
    expect(await linkInKindPurchases(db)).toBe(2);
    const legs = (await listTransferLinks(db)).map((l) => l.out.id).sort();
    expect(legs).toEqual([p1.id, p2.id].sort());
    expect((await repo.getTransaction(db, p1.id))!.flowClass).toBe("internal");
    close();
  });

  it("names both the platform's accounts: the account the holding arrived in is the one", async () => {
    const { db, close } = await testDb();
    const { bank, fd, bond } = await setup(db);
    await pay(db, bank.id, "2025-03-02", "45000");
    const a = await arrive(db, fd.id, bond.id, "2025-03-03", "45000", 1);
    expect(await linkInKindPurchases(db)).toBe(1);
    expect((await listTransferLinks(db))[0]!.in.id).toBe(a.id);
    close();
  });

  it("of two equal payments, the one reversed the same day bought nothing: the other is the purchase", async () => {
    const { db, close } = await testDb();
    const { bank, bonds, bond } = await setup(db);
    // listed first, and reversed: the credit back carries its reference
    await pay(db, bank.id, "2024-06-18", "33275.50", "UPI/P2M/417012345678/SampleWealth/BANK");
    await repo.createTransaction(db, { accountId: bank.id, instrumentId: null, type: "DEPOSIT", tradeDate: "2024-06-18", quantity: null, price: null, amount: D("33275.50"), fees: ZERO, taxes: ZERO, currency: "INR", narration: "UPI/P2M/417012345678/987654321012/180624/BANK" });
    const second = await pay(db, bank.id, "2024-06-18", "33275.50", "UPI-SAMPLEWEALTH-CF.SAMPLE@BANK-417012349999");
    await arrive(db, bonds.id, bond.id, "2024-06-20", "33275.50", 3);
    expect(await linkInKindPurchases(db)).toBe(1);
    expect((await listTransferLinks(db))[0]!.out.id).toBe(second.id);
    close();
  });

  it("two arrivals equally near: not the app's to choose; beyond 1% or the window: no link", async () => {
    const { db, close } = await testDb();
    const { bank, bonds, bond } = await setup(db);
    await pay(db, bank.id, "2025-03-01", "10000");
    await arrive(db, bonds.id, bond.id, "2025-03-02", "10000", 1);
    await arrive(db, bonds.id, bond.id, "2025-03-02", "10000", 1);
    await pay(db, bank.id, "2025-05-01", "20000");
    await arrive(db, bonds.id, bond.id, "2025-05-02", "20500", 2);
    await pay(db, bank.id, "2025-06-01", "30000");
    await arrive(db, bonds.id, bond.id, "2025-07-01", "30000", 3);
    expect(await linkInKindPurchases(db)).toBe(0);
    close();
  });
});

describe("a failed payment reversed into its account", () => {
  it("both rows are internal when the credit carries the payment's reference; a same-amount credit without it is left", async () => {
    const { db, close } = await testDb();
    const { bank } = await setup(db);
    const out = await pay(db, bank.id, "2023-05-15", "12480", "UPI/P2M/313512345678/EXAMPLE STORE/BANK");
    const back = await repo.createTransaction(db, { accountId: bank.id, instrumentId: null, type: "DEPOSIT", tradeDate: "2023-05-15", quantity: null, price: null, amount: D("12480"), fees: ZERO, taxes: ZERO, currency: "INR", narration: "UPI/P2M/313512345678/987654321012/150523/BANK" });
    const out2 = await pay(db, bank.id, "2023-08-01", "30000", "UPI/P2M/321399998888/SHOP/BANK");
    const salary = await repo.createTransaction(db, { accountId: bank.id, instrumentId: null, type: "DEPOSIT", tradeDate: "2023-08-02", quantity: null, price: null, amount: D("30000"), fees: ZERO, taxes: ZERO, currency: "INR", narration: "NEFT CR-EMPLOYER-SALARY" });
    const { classifyReversals } = await import("./index");
    expect(await classifyReversals(db)).toBe(1);
    const flow = async (id: string) => (await repo.getTransaction(db, id))!.flowClass;
    expect([await flow(out.id), await flow(back.id), await flow(out2.id), await flow(salary.id)]).toEqual(["internal", "internal", null, null]);
    close();
  });

  it("reads the platform's name printed as two words", async () => {
    const { db, close } = await testDb();
    const { bank, bonds, bond } = await setup(db);
    await pay(db, bank.id, "2025-10-14", "64918.4", "UPI-SAMPLE WEALTH-SOMEBROKER.CF@BANK-PAY");
    await arrive(db, bonds.id, bond.id, "2025-10-14", "64918.4", 6);
    expect(await linkInKindPurchases(db)).toBe(1);
    close();
  });

  it("a payment naming only the gateway is linked by an amount that is the same to the paisa, and by nothing less", async () => {
    const { db, close } = await testDb();
    const { bank, bonds, bond } = await setup(db);
    await pay(db, bank.id, "2024-02-22", "27466.35", "ACH D- SOMEGATEWAY PAYMENTS-1");
    await arrive(db, bonds.id, bond.id, "2024-02-22", "27466.35", 3);
    // a round sum could be anything
    await pay(db, bank.id, "2025-05-02", "50000", "ACH D- SOMEGATEWAY PAYMENTS-2");
    await arrive(db, bonds.id, bond.id, "2025-05-02", "50000", 5);
    // two payments of the amount: no telling
    await pay(db, bank.id, "2025-07-01", "20111.5", "ACH D- SOMEGATEWAY PAYMENTS-3");
    await pay(db, bank.id, "2025-07-02", "20111.5", "ACH D- SOMEGATEWAY PAYMENTS-4");
    await arrive(db, bonds.id, bond.id, "2025-07-01", "20111.5", 2);
    expect(await linkInKindPurchases(db)).toBe(1);
    const links = await listTransferLinks(db);
    expect(links.map((l) => l.out.tradeDate)).toEqual(["2024-02-22"]);
    // a link made by its sum alone is not doubted for naming nobody, and the owner can keep it
    expect(await doubtfulTransferLinks(db)).toEqual([]);
    await keepTransferLink(db, links[0]!.link.id);
    expect(await isKeptLink(db, links[0]!.link)).toBe(true);
    close();
  });
});
