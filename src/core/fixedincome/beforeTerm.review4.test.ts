// REVIEW 4. The path before the term is "an estimate of days nobody printed a value for": this shows what it
// does on a day the bank did print one. Synthetic data only.
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { D, ZERO } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { rebuildAccrualPrices } from "./book";
import { parseTerms, serialiseTerms } from "./terms";

describe("review4: a deposit known by its current term, with a value the bank printed before the term", () => {
  it("is worth the printed value on the printed day, not the smooth path's guess", async () => {
    const { db, close } = await testDb();
    const terms = parseTerms({ kind: "fd", principal: "24300", rate: "6.7", startDate: "2024-08-28", maturityDate: "2025-08-28", compounding: "quarterly", payout: "cumulative", issuer: "Sample Bank", unit: "deposit" })!;
    const bank = await repo.createAccount(db, { name: "Savings", institution: "Sample Bank", type: "bank", currency: "INR", country: "IN" });
    const fd = await repo.createInstrument(db, { kind: "fd", name: "Sample FD", symbol: "FD-1", currency: "INR", assetClass: "debt", geography: "india", identifiers: serialiseTerms(terms), priceSource: "accrual", manualValued: true });
    await repo.createTransaction(db, { accountId: bank.id, instrumentId: fd.id, type: "BUY", tradeDate: "2019-08-28", quantity: D(1), price: D(15000), amount: D(15000), fees: ZERO, taxes: ZERO, currency: "INR" });
    // an old statement of the bank lists the deposit at 19,600 on 28 Feb 2022
    await repo.addCheckpoint(db, { accountId: bank.id, date: "2022-02-28", kind: "holding", instrumentId: fd.id, value: D(19600), currency: "INR", source: "sample_statement" });
    await rebuildAccrualPrices(db, fd, "2024-12-02");
    const on = (await repo.pricesFor(db, fd.id)).find((p) => p.date === "2022-02-28");
    // as built: 15000 x (24300/15000)^(915/1827) = 19,099.45, 500.55 under the bank's own figure for that day
    expect(on?.price.toFixed(2)).toBe("19600.00");
    close();
  });
});
