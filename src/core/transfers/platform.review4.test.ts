// Fourth review: payments to a platform for a holding, and payments that came back. Synthetic data only.
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { perform } from "@/core/decisions/journal";
import { afterImport } from "@/core/importers/afterImport";
import { D, ZERO } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { classifyReversals, doubtfulTransferLinks, linkInKindPurchases, listTransferLinks } from "./index";

type Db = Awaited<ReturnType<typeof testDb>>["db"];
const base = { quantity: null, price: null, fees: ZERO, taxes: ZERO, currency: "INR", instrumentId: null } as const;

async function setup(db: Db, both = false) {
  const bank = await repo.createAccount(db, { name: "Savings", institution: "HDFC Bank", type: "bank", currency: "INR", country: "IN" });
  const bonds = await repo.createAccount(db, { name: "Bonds", institution: "SampleWealth", type: "bond_platform", currency: "INR", country: "IN" });
  if (both) await repo.createAccount(db, { name: "FD", institution: "SampleWealth", type: "fd_platform", currency: "INR", country: "IN" });
  const bond = await repo.createInstrument(db, { kind: "bond", name: "Sample NCD", symbol: "INE000X07011", isin: "INE000X07011", currency: "INR", assetClass: "debt", geography: "india" });
  // statements, as imported: the bank's lists cash, the platform's report does not (cashMovements: false)
  const bankBatch = await repo.createImportBatch(db, { source: "generic", accountId: bank.id, filename: "bank.csv", sha256: "a".repeat(64), storedPath: null, rowCount: 1, params: {} });
  const platBatch = await repo.createImportBatch(db, { source: "stable_bonds_report", accountId: bonds.id, filename: "report.xlsx", sha256: "b".repeat(64), storedPath: null, rowCount: 1, params: {} });
  return { bank, bonds, bond, bankBatch, platBatch };
}
const mirrorsIn = async (db: Db, accountId: string) => (await repo.allTransactions(db)).filter((t) => t.accountId === accountId && !!(t.raw as Record<string, unknown> | null)?.mirrorOf);

describe("review: a payment to a platform for a holding", () => {
  it("one platform account, a bond bought between coupons (within 1%): the payment is linked to the holding, no cash is created beside it", async () => {
    const { db, close } = await testDb();
    const { bank, bonds, bond, bankBatch, platBatch } = await setup(db);
    const pay = await repo.createTransaction(db, { ...base, accountId: bank.id, type: "WITHDRAWAL", tradeDate: "2024-11-08", amount: D("60415.20"), narration: "UPI-SAMPLEWEALTH-CF.SAMPLE@BANK", importBatchId: bankBatch.id, sourceRowHash: "h1" });
    const arrival = await repo.createTransaction(db, { ...base, accountId: bonds.id, instrumentId: bond.id, type: "DEPOSIT", tradeDate: "2024-11-12", quantity: D(6), amount: D("60180.00"), narration: "Bond bought on the platform", importBatchId: platBatch.id, sourceRowHash: "h2" });
    await afterImport(db, { accountId: bank.id });
    // no created cash in the platform account beside the holding (it would count the money twice)
    expect((await mirrorsIn(db, bonds.id)).map((t) => t.amount.toFixed(2))).toEqual([]);
    const links = await listTransferLinks(db);
    expect(links.map((l) => [l.out.id, l.in.id])).toEqual([[pay.id, arrival.id]]);
    close();
  });

  it("a purchase the app linked is not listed as a doubtful link that can only be unlinked", async () => {
    const { db, close } = await testDb();
    const { bank, bonds, bond, bankBatch, platBatch } = await setup(db, true);
    await repo.createTransaction(db, { ...base, accountId: bank.id, type: "WITHDRAWAL", tradeDate: "2024-08-21", amount: D("30210.75"), narration: "UPI-SAMPLEWEALTH-CF.SAMPLE@BANK", importBatchId: bankBatch.id, sourceRowHash: "h1" });
    await repo.createTransaction(db, { ...base, accountId: bonds.id, instrumentId: bond.id, type: "DEPOSIT", tradeDate: "2024-08-21", quantity: D(3), amount: D("30210.75"), narration: "Bond bought on the platform", importBatchId: platBatch.id, sourceRowHash: "h2" });
    expect(await linkInKindPurchases(db)).toBe(1);
    const doubtful = await doubtfulTransferLinks(db);
    expect(doubtful.map((d) => ({ keepable: d.keepable, reasons: d.reasons }))).toEqual([]);
    close();
  });

  it("a purchase link the user unlinked stays unlinked at the next import", async () => {
    const { db, close } = await testDb();
    const { bank, bonds, bond, bankBatch, platBatch } = await setup(db, true);
    await repo.createTransaction(db, { ...base, accountId: bank.id, type: "WITHDRAWAL", tradeDate: "2024-09-17", amount: D("71055.10"), narration: "UPI-SAMPLEWEALTH-CF.SAMPLE@BANK", importBatchId: bankBatch.id, sourceRowHash: "h1" });
    await repo.createTransaction(db, { ...base, accountId: bonds.id, instrumentId: bond.id, type: "DEPOSIT", tradeDate: "2024-09-17", quantity: D(7), amount: D("71055.10"), narration: "Bond bought on the platform", importBatchId: platBatch.id, sourceRowHash: "h2" });
    expect(await linkInKindPurchases(db)).toBe(1);
    const [link] = await listTransferLinks(db);
    await perform(db, "transfer.unlink", { linkId: link!.link.id });
    expect(await listTransferLinks(db)).toHaveLength(0);
    await afterImport(db, { accountId: bank.id });
    expect(await listTransferLinks(db)).toHaveLength(0);
    close();
  });
});

describe("review: a payment that came back", () => {
  it("money sent to a person and sent back by them (the narrations share only their phone-number handle) is not a failed payment", async () => {
    const { db, close } = await testDb();
    const { bank } = await setup(db);
    const out = await repo.createTransaction(db, { ...base, accountId: bank.id, type: "WITHDRAWAL", tradeDate: "2025-03-01", amount: D("5000"), narration: "UPI-SAMPLE PERSON-9000000001@YBL-YESB0000001-506011112222-TRIP" });
    const back = await repo.createTransaction(db, { ...base, accountId: bank.id, type: "DEPOSIT", tradeDate: "2025-03-03", amount: D("5000"), narration: "UPI-SAMPLE PERSON-9000000001@YBL-YESB0000001-506233334444-TRIP SHARE" });
    expect(await classifyReversals(db)).toBe(0);
    expect([(await repo.getTransaction(db, out.id))!.flowClass, (await repo.getTransaction(db, back.id))!.flowClass]).toEqual([null, null]);
    close();
  });

  it("a failed payment whose reversal arrives with the next statement leaves no created cash in the platform", async () => {
    const { db, close } = await testDb();
    const { bank, bonds, bankBatch } = await setup(db);
    await repo.createTransaction(db, { ...base, accountId: bank.id, type: "WITHDRAWAL", tradeDate: "2024-12-27", amount: D("18655.90"), narration: "UPI/P2M/436212345678/SampleWealth/BANK", importBatchId: bankBatch.id, sourceRowHash: "h1" });
    await afterImport(db, { accountId: bank.id });
    const batch2 = await repo.createImportBatch(db, { source: "generic", accountId: bank.id, filename: "bank2.csv", sha256: "c".repeat(64), storedPath: null, rowCount: 1, params: {} });
    await repo.createTransaction(db, { ...base, accountId: bank.id, type: "DEPOSIT", tradeDate: "2024-12-28", amount: D("18655.90"), narration: "UPI/P2M/436212345678/987654321012/281224/BANK", importBatchId: batch2.id, sourceRowHash: "h2" });
    await afterImport(db, { accountId: bank.id });
    expect((await mirrorsIn(db, bonds.id)).map((t) => t.amount.toFixed(2))).toEqual([]);
    close();
  });
});
