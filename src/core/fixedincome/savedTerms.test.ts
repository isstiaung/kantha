// Terms the user saves are confirmed, changed or not: the "(assumed)" marks go, and with them the doubt on To settle.
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { perform } from "@/core/decisions";
import { runMaintenance } from "@/core/maintenance";
import * as repo from "@/core/repo";
import { createFixedIncomeHolding } from "./book";
import { markAssumed, parseTerms, termsOf, withTerms } from "./terms";

const base = parseTerms({ kind: "fd", principal: "12600", rate: "6.2", startDate: "2026-04-20", maturityDate: "2028-04-20", compounding: "quarterly", payout: "cumulative", issuer: "Sample Bank", unit: "deposit", termMonths: "24" })!;
const assumedTerms = markAssumed(markAssumed(base, "maturityDate", true), "termMonths", true);

async function deposit() {
  const { db, close } = await testDb();
  const bank = await repo.createAccount(db, { name: "Savings", institution: "Sample Bank", type: "bank", currency: "INR", country: "IN" });
  const { instrument } = await createFixedIncomeHolding(db, { accountId: bank.id, name: "Sample FD", terms: assumedTerms, booking: "opening_balance" });
  return { db, close, instrument };
}

describe("saving a deposit's terms", () => {
  it("confirms every term shown, also one left as the app had assumed it", async () => {
    const { db, close, instrument } = await deposit();
    expect(termsOf(instrument)!.assumed).toEqual(["maturityDate", "termMonths"]);
    // the form sends back the marks of the fields the user did not change (the assumed maturity date was right)
    await perform(db, "fixedIncome.update", { instrumentId: instrument.id, name: instrument.name, isin: null, terms: assumedTerms, notes: null });
    expect(termsOf((await repo.getInstrument(db, instrument.id))!)!.assumed).toBeUndefined();
    close();
  });

  it("a database whose saved terms kept their marks loses them at the next open, and only for deposits the user saved", async () => {
    const { db, close, instrument } = await deposit();
    const { instrument: untouched } = await createFixedIncomeHolding(db, { accountId: (await repo.listAccounts(db))[0]!.id, name: "Other FD", terms: { ...assumedTerms, principal: assumedTerms.principal.plus(1) }, booking: "opening_balance" });
    await perform(db, "fixedIncome.update", { instrumentId: instrument.id, name: instrument.name, isin: null, terms: assumedTerms, notes: null });
    // as an older version left it: the marks written back after the save
    await repo.updateInstrument(db, instrument.id, { identifiers: withTerms((await repo.getInstrument(db, instrument.id))!.identifiers, assumedTerms) });
    await runMaintenance(db);
    expect(termsOf((await repo.getInstrument(db, instrument.id))!)!.assumed).toBeUndefined();
    expect(termsOf((await repo.getInstrument(db, untouched.id))!)!.assumed).toEqual(["maturityDate", "termMonths"]);
    close();
  });
});
