// Second review: the money rows of an account whose trades are settled outside, named `cashless:<trade's import hash>`
// under the unique index on source_row_hash. Synthetic rows only.
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { transferLinks } from "@/core/db/schema";
import { commitImport, deleteImport } from "@/core/importers/commit";
import type { HashedRow } from "@/core/importers/hash";
import { D, ZERO } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { keepTransferLink } from "@/core/transfers";
import { balanceCashlessAccounts } from "./cashless";
import { linkFolioMoneyWithBank } from "./settlement";

async function setup() {
  const { db, close } = await testDb();
  const folios = await repo.createAccount(db, { name: "Folios", institution: "CAMS KFintech", type: "mf_folio_set", currency: "INR", country: "IN" });
  const bank = await repo.createAccount(db, { name: "Savings", institution: "Sample Bank", type: "bank", currency: "INR", country: "IN" });
  const fund = await repo.createInstrument(db, { kind: "mf", name: "Sample Mid Cap Fund - Growth", currency: "INR", assetClass: "equity", geography: "india" });
  const moneyRows = async () => (await repo.allTransactions(db)).filter((x) => typeof (x.raw as Record<string, unknown> | null)?.cashless === "string").map((x) => [x.tradeDate, x.amount.toFixed(2), x.sourceRowHash]).sort();
  return { db, close, folios, bank, fund, moneyRows };
}

describe("review 2: a money row's identity under the unique index", () => {
  it("two trades whose import hashes change places (a re-hash of stored rows does it in two passes) do not stop the account being balanced", async () => {
    const { db, close, folios, fund, moneyRows } = await setup();
    const buy = (date: string, amount: string, hash: string) =>
      repo.createTransaction(db, { accountId: folios.id, instrumentId: fund.id, type: "BUY", tradeDate: date, quantity: D(10), price: D(100), amount: D(amount), fees: ZERO, taxes: ZERO, currency: "INR", sourceRowHash: hash });
    const [a, b] = [await buy("2024-01-02", "1000", "h1"), await buy("2024-01-03", "2000", "h2")];
    await balanceCashlessAccounts(db);
    // as rehashStoredRows writes a plan in which one row's new hash is another's old one
    await repo.updateTransaction(db, a.id, { sourceRowHash: `rehash:${a.id}` });
    await repo.updateTransaction(db, b.id, { sourceRowHash: `rehash:${b.id}` });
    await repo.updateTransaction(db, a.id, { sourceRowHash: "h2" });
    await repo.updateTransaction(db, b.id, { sourceRowHash: "h1" });
    // the money rows are renamed one at a time: the first rename meets the other row's old name and the unique index refuses
    // it, so the maintenance step that runs this on every open fails from then on
    await expect(balanceCashlessAccounts(db)).resolves.toBeTypeOf("number");
    expect(await moneyRows()).toEqual([
      ["2024-01-02", "1000.00", "cashless:h2"],
      ["2024-01-03", "2000.00", "cashless:h1"],
    ]);
    close();
  });
});

describe("review 2: checked and found sound (these pass)", () => {
  it("a statement deleted and imported again, its bank link kept by the user: one money row a trade, the same name, the link made again and still kept", async () => {
    const { db, close, folios, bank, fund, moneyRows } = await setup();
    const row: HashedRow = { row: { tradeDate: "2017-08-22", type: "BUY", amount: D(9900), quantity: D(330), price: D("30"), fees: D(100), taxes: ZERO, currency: "INR", narration: "Purchase", instrumentRef: { name: "Sample Mid Cap Fund - Growth" }, rowIndex: 0, raw: {} }, hash: "cas-row-0" };
    const importIt = async () => (await commitImport(db, { source: "cams_cas", accountId: folios.id, currency: "INR", filename: "cas.pdf", sha256: "c1", storedPath: null, params: {}, checkpoint: null, fresh: [row], instrumentIdFor: () => fund.id })).batchId;
    await repo.createTransaction(db, { accountId: bank.id, instrumentId: null, type: "WITHDRAWAL", tradeDate: "2017-08-21", quantity: null, price: null, amount: D(10000), fees: ZERO, taxes: ZERO, currency: "INR", narration: "O/MF-SAMPLE MF -0001", sourceRowHash: "bank-row-0" });
    const first = await importIt();
    await balanceCashlessAccounts(db);
    expect(await linkFolioMoneyWithBank(db)).toHaveLength(1);
    await keepTransferLink(db, (await db.select().from(transferLinks))[0]!.id);
    await deleteImport(db, first);
    expect(await moneyRows()).toEqual([]);
    expect(await db.select().from(transferLinks)).toEqual([]);
    await importIt();
    expect(await balanceCashlessAccounts(db)).toBe(1);
    expect(await moneyRows()).toEqual([["2017-08-22", "10000.00", "cashless:cas-row-0"]]);
    expect(await linkFolioMoneyWithBank(db)).toHaveLength(1);
    // kept by identity: the next run leaves it alone and makes nothing again
    expect(await linkFolioMoneyWithBank(db)).toEqual([]);
    expect(await balanceCashlessAccounts(db)).toBe(0);
    expect(await db.select().from(transferLinks)).toHaveLength(1);
    close();
  });

  it("a trade entered by hand (no import hash) gets a money row with no name, and a second one beside it does not collide", async () => {
    const { db, close, folios, fund, moneyRows } = await setup();
    for (const date of ["2024-01-02", "2024-01-03"]) await repo.createTransaction(db, { accountId: folios.id, instrumentId: fund.id, type: "BUY", tradeDate: date, quantity: D(10), price: D(100), amount: D(1000), fees: ZERO, taxes: ZERO, currency: "INR" });
    expect(await balanceCashlessAccounts(db)).toBe(2);
    expect(await moneyRows()).toEqual([
      ["2024-01-02", "1000.00", null],
      ["2024-01-03", "1000.00", null],
    ]);
    expect(await balanceCashlessAccounts(db)).toBe(0);
    close();
  });
});
