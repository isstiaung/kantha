// A payout deposit's valued series stands on the bank credits typed as its interest. When those credits go (their
// import, their account, the row itself), the series is written again at once, as a fresh rebuild would write it.
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { perform } from "@/core/decisions/journal";
import { D, ZERO } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { createFixedIncomeHolding, rebuildAccrualPrices } from "./book";
import { attributeInterestPaidToBank } from "./payouts";
import type { FixedIncomeTerms } from "./terms";

const FINANCE = "NEFT CR-OTHR0000045-SAMPLE FINANCE LTD-";
const terms: FixedIncomeTerms = {
  kind: "fd",
  principal: D(108000),
  rate: D("8.1"),
  startDate: "2021-01-03",
  maturityDate: "2023-11-16",
  compounding: "quarterly",
  payout: "monthly",
  issuer: "Sample Finance Ltd",
  platform: "Orchid Deposits",
};

const series = async (db: Awaited<ReturnType<typeof testDb>>["db"], id: string) =>
  (await repo.pricesFor(db, id)).filter((p) => p.source === "accrual").map((p) => `${p.date} ${p.price.toFixed(4)}`).join("|");

describe("a payout deposit valued again when its bank credits go", () => {
  it("deleting the bank import that held its credits leaves the series a fresh rebuild writes", async () => {
    const { db, close } = await testDb();
    const platform = await repo.createAccount(db, { name: "FD", institution: "Orchid Deposits", type: "fd_platform", currency: "INR", country: "IN" });
    const bank = await repo.createAccount(db, { name: "Savings", institution: "Sample Bank", type: "bank", currency: "INR", country: "IN" });
    const { instrument } = await createFixedIncomeHolding(db, { accountId: platform.id, name: "Deposit N", terms, booking: "opening_balance" });
    const batch = await repo.createImportBatch(db, { source: "generic", accountId: bank.id, filename: "bank.csv", sha256: "b1", storedPath: null, rowCount: 4, params: {} });
    for (const date of ["2021-02-16", "2021-03-17", "2021-04-16", "2021-05-18"])
      await repo.createTransaction(db, { accountId: bank.id, instrumentId: null, type: "DEPOSIT", tradeDate: date, quantity: null, price: null, amount: D(729), fees: ZERO, taxes: ZERO, currency: "INR", narration: FINANCE, importBatchId: batch.id });
    await attributeInterestPaidToBank(db);
    const withCredits = await series(db, instrument.id);
    expect((await repo.allTransactions(db)).filter((t) => t.instrumentId === instrument.id && t.type === "INTEREST").length).toBe(4);

    await perform(db, "import.delete", { batchId: batch.id });
    const afterDelete = await series(db, instrument.id);
    await rebuildAccrualPrices(db, (await repo.getInstrument(db, instrument.id))!);
    const fresh = await series(db, instrument.id);
    expect(afterDelete).toBe(fresh);
    expect(withCredits).not.toBe(fresh);
    close();
  });
});
