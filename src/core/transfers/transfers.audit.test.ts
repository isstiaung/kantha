// AUDIT, transfers. Each test states what should happen and Synthetic data only.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { testDb } from "@/core/db/testing";
import { D, ZERO } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { openItems } from "@/core/settle";
import { autoConfirm, doubtfulTransferLinks, linkInKindPurchases, listTransferLinks, suggestMirrors } from "./index";

type Db = Awaited<ReturnType<typeof testDb>>["db"];
const base = { quantity: null, price: null, fees: ZERO, taxes: ZERO, currency: "INR", instrumentId: null } as const;
const at = (day: string) => vi.setSystemTime(new Date(`${day}T12:00:00`));
beforeAll(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  at("2026-12-21");
});
afterAll(() => {
  vi.useRealTimers();
});

describe("AUDIT Confirm all: two candidates that tie", () => {
  // one debit of 25,000 to "Axis"; a credit of 25,000 from an HDFC account in each of two Axis accounts the same day (one is
  // the transfer, the other somebody else's payment from their own HDFC account)
  async function setup(db: Db, firstCredit: "A" | "B") {
    const h = await repo.createAccount(db, { name: "Savings", institution: "HDFC Bank", type: "bank", currency: "INR", country: "IN" });
    const a = await repo.createAccount(db, { name: "Savings A", institution: "Axis Bank", type: "bank", currency: "INR", country: "IN" });
    const b = await repo.createAccount(db, { name: "Savings B", institution: "Axis Bank", type: "bank", currency: "INR", country: "IN" });
    await repo.createTransaction(db, { ...base, accountId: h.id, type: "WITHDRAWAL", tradeDate: "2026-01-05", amount: D(25000), narration: "NEFT DR-UTIB0000123-SELF-AXIS BANK", sourceRowHash: "out" });
    const credit = (acc: typeof a, ref: string) => repo.createTransaction(db, { ...base, accountId: acc.id, type: "DEPOSIT", tradeDate: "2026-01-05", amount: D(25000), narration: `NEFT/HDFCN${ref}/SELF/HDFC BANK`, sourceRowHash: `in${ref}` });
    if (firstCredit === "A") {
      await credit(a, "5200011111");
      await credit(b, "5200022222");
    } else {
      await credit(b, "5200022222");
      await credit(a, "5200011111");
    }
    return { a, b };
  }

  it("neither is linked by the app: which of two equal candidates is the other side is the user's to say", async () => {
    const { db, close } = await testDb();
    await setup(db, "A");
    const r = await autoConfirm(db);
    expect(r.linked.map((l) => l.suggestion.score)).toEqual([]);
    close();
  });

  it("whatever it does, it does not depend on which credit was stored first", async () => {
    const one = await testDb();
    const s1 = await setup(one.db, "A");
    await autoConfirm(one.db);
    const linkedTo1 = (await listTransferLinks(one.db)).map((l) => (l.in.accountId === s1.a.id ? "A" : "B"));
    const two = await testDb();
    const s2 = await setup(two.db, "B");
    await autoConfirm(two.db);
    const linkedTo2 = (await listTransferLinks(two.db)).map((l) => (l.in.accountId === s2.a.id ? "A" : "B"));
    expect(linkedTo1).toEqual(linkedTo2);
    one.close();
    two.close();
  });
});

describe("AUDIT the app's own link listed as doubtful", () => {
  it("a bond paid for on the 10th that arrives on the 14th at its price is not 'may not be between your accounts'", async () => {
    const { db, close } = await testDb();
    const bank = await repo.createAccount(db, { name: "Savings", institution: "HDFC Bank", type: "bank", currency: "INR", country: "IN" });
    const bonds = await repo.createAccount(db, { name: "Bonds", institution: "SampleWealth", type: "bond_platform", currency: "INR", country: "IN" });
    const bond = await repo.createInstrument(db, { kind: "bond", name: "Sample NCD", symbol: "INE000X07011", isin: "INE000X07011", currency: "INR", assetClass: "debt", geography: "india" });
    const bankBatch = await repo.createImportBatch(db, { source: "generic", accountId: bank.id, filename: "bank.csv", sha256: "a".repeat(64), storedPath: null, rowCount: 1, params: {} });
    const platBatch = await repo.createImportBatch(db, { source: "stable_bonds_report", accountId: bonds.id, filename: "report.xlsx", sha256: "b".repeat(64), storedPath: null, rowCount: 1, params: {} });
    await repo.createTransaction(db, { ...base, accountId: bank.id, type: "WITHDRAWAL", tradeDate: "2026-03-10", amount: D("50360.40"), narration: "UPI-SAMPLEWEALTH-CF.SAMPLE@BANK", importBatchId: bankBatch.id, sourceRowHash: "h1" });
    await repo.createTransaction(db, { ...base, accountId: bonds.id, instrumentId: bond.id, type: "DEPOSIT", tradeDate: "2026-03-14", quantity: D(5), amount: D("50050.00"), narration: "Bond bought on the platform", importBatchId: platBatch.id, sourceRowHash: "h2" });
    expect(await linkInKindPurchases(db)).toBe(1);
    expect((await doubtfulTransferLinks(db)).map((d) => d.reasons.join("; "))).toEqual([]);
    expect((await openItems(db, "2026-12-21")).filter((i) => i.id === "doubt:transfer-links").map((i) => i.title)).toEqual([]);
    close();
  });
});

describe("AUDIT coverage depends on the day a file was imported, not on the file", () => {
  // a broker's funds statement for the financial year (title: from 1 Apr 2026 to 31 Mar 2027), downloaded 10 Nov, rows to 5 Nov;
  // the bank shows 40,000 sent to the broker on 1 Dec. The same two files, imported on two different days
  async function build(importDay: string) {
    const { db, close } = await testDb();
    at(importDay);
    const h = await repo.createAccount(db, { name: "Savings", institution: "HDFC Bank", type: "bank", currency: "INR", country: "IN" });
    const z = await repo.createAccount(db, { name: "Kite", institution: "Zerodha", type: "broker", currency: "INR", country: "IN" });
    const led = await repo.createImportBatch(db, { source: "zerodha_ledger", accountId: z.id, filename: "ledger-2026-27.xlsx", sha256: "led", storedPath: null, rowCount: 1, params: { period: { from: "2026-04-01", to: "2027-03-31", scope: "equity" }, fileDay: "2026-11-10" } });
    // the same file each time: its own date (on disk, recorded at import) is 10 Nov, whenever it is imported
    await repo.createTransaction(db, { ...base, accountId: z.id, type: "DEPOSIT", tradeDate: "2026-11-05", amount: D(1000), narration: "Funds added", importBatchId: led.id, sourceRowHash: "z1" });
    const hb = await repo.createImportBatch(db, { source: "generic_csv", accountId: h.id, filename: "hdfc.csv", sha256: "hb", storedPath: null, rowCount: 1, params: {} });
    await repo.createTransaction(db, { ...base, accountId: h.id, type: "WITHDRAWAL", tradeDate: "2026-12-01", amount: D(40000), narration: "NEFT DR-YESB0000001-ZERODHA BROKING LTD-NETBANK", importBatchId: hb.id, sourceRowHash: "h1" });
    at("2026-12-21");
    const mirrors = (await suggestMirrors(db)).map((m) => m.leg.amount.toFixed(0));
    close();
    return mirrors;
  }

  it("the 1 Dec payment gets its other side in the broker whether the files went in on 10 Nov or again on 21 Dec (a rebuild)", async () => {
    const first = await build("2026-11-10");
    const rebuilt = await build("2026-12-21");
    expect(first).toEqual(["40000"]);
    expect(rebuilt).toEqual(first);
  });
});

describe("AUDIT a created other side replaced by the account's own row is then listed as doubtful", () => {
  it("the bank's payment of Friday and the broker ledger's credit of Monday, linked by the app's own handover, are not 'may not be between your accounts'", async () => {
    const { db, close } = await testDb();
    const { mirrorAll, replaceMirrorsWithRows } = await import("./index");
    const h = await repo.createAccount(db, { name: "Savings", institution: "HDFC Bank", type: "bank", currency: "INR", country: "IN" });
    const z = await repo.createAccount(db, { name: "Kite", institution: "Zerodha", type: "broker", currency: "INR", country: "IN" });
    const hb = await repo.createImportBatch(db, { source: "generic_csv", accountId: h.id, filename: "hdfc.csv", sha256: "hb", storedPath: null, rowCount: 1, params: {} });
    await repo.createTransaction(db, { ...base, accountId: h.id, type: "WITHDRAWAL", tradeDate: "2026-06-05", amount: D(40000), narration: "NEFT DR-YESB0000001-ZERODHA BROKING LTD-NETBANK", importBatchId: hb.id, sourceRowHash: "h1" });
    expect(await mirrorAll(db)).toBe(1);
    // the broker's funds statement arrives: its own line for the money, dated the next working day
    const led = await repo.createImportBatch(db, { source: "zerodha_ledger", accountId: z.id, filename: "ledger.xlsx", sha256: "led", storedPath: null, rowCount: 1, params: { period: { from: "2026-04-01", to: "2026-06-30" } } });
    const real = await repo.createTransaction(db, { ...base, accountId: z.id, type: "DEPOSIT", tradeDate: "2026-06-08", amount: D(40000), narration: "Funds added using NEFT with reference number 000111222333", importBatchId: led.id, sourceRowHash: "z1" });
    expect(await replaceMirrorsWithRows(db, z.id, [real])).toBe(1);
    expect((await listTransferLinks(db)).map((l) => l.in.id)).toEqual([real.id]);
    expect((await doubtfulTransferLinks(db)).map((d) => d.reasons.join("; "))).toEqual([]);
    close();
  });
});
