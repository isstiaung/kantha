// The amount search finds an amount as the page shows it, and leaves a reference alone. Invented data.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import type { Db } from "@/core/db/drizzle";
import { D } from "@/core/model/decimal";
import * as repo from "./index";

let db: Db;
let close: () => void;
beforeEach(async () => {
  const t = await testDb();
  db = t.db;
  close = t.close;
});
afterEach(() => close());

async function account() {
  return repo.createAccount(db, { name: "Demat", institution: "Sample Broker", type: "broker", currency: "INR", country: "IN" });
}
const found = async (search: string) => (await repo.listTransactions(db, { search })).rows.map((r) => r.narration).sort();

describe("amount search, as amounts are shown", () => {
  it("an amount is found as the page shows it: one kept with more decimals than paise is shown rounded to paise", async () => {
    const a = await account();
    // 12.345 units at 45.6789: a fund purchase's amount as a tradebook reader keeps it (quantity times price)
    await repo.createTransaction(db, { accountId: a.id, type: "BUY", tradeDate: "2024-05-10", amount: D("12.345").times("45.6789"), fees: D(0), taxes: D(0), currency: "INR", narration: "FUND UNITS" });
    // the Transactions table shows 563.91 for it
    expect(D("12.345").times("45.6789").toDecimalPlaces(2).toFixed(2)).toBe("563.91");
    expect(await found("563.91")).toEqual(["FUND UNITS"]);
  });

  it("an amount shown as whole rupees after rounding is found by those rupees", async () => {
    const a = await account();
    await repo.createTransaction(db, { accountId: a.id, type: "BUY", tradeDate: "2024-05-10", amount: D("563.9960205"), fees: D(0), taxes: D(0), currency: "INR", narration: "ROUNDS UP" });
    // shown as 564.00
    expect(await found("564")).toEqual(["ROUNDS UP"]);
    expect(await found("564.00")).toEqual(["ROUNDS UP"]);
  });

  it("digits that are no amount (a reference with spaces, a number with leading zeros) are not read as one", async () => {
    const a = await account();
    await repo.createTransaction(db, { accountId: a.id, type: "WITHDRAWAL", tradeDate: "2024-05-10", amount: D("123.40"), fees: D(0), taxes: D(0), currency: "INR", narration: "TEA STALL" });
    await repo.createTransaction(db, { accountId: a.id, type: "WITHDRAWAL", tradeDate: "2024-05-11", amount: D("9"), fees: D(0), taxes: D(0), currency: "INR", narration: "CHQ 000123 PAID" });
    // a cheque number typed as the bank prints it
    expect(await found("000123")).toEqual(["CHQ 000123 PAID"]);
    // two numbers with a space between them are not one amount
    expect(await found("1 23")).toEqual([]);
  });
});
