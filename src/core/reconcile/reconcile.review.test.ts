// False positives of the unmatched-transfer flag.
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { D } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { dataHealth } from "./index";

describe("own-account transfer detection: bank codes inside counterparty details", () => {
  it("a salary or friend's payment from someone who banks at HDFC, credited to Axis, is not a transfer between own accounts", async () => {
    const { db, close } = await testDb();
    await repo.createAccount(db, { name: "Savings", institution: "HDFC Bank", type: "bank", currency: "INR", country: "IN" });
    const axis = await repo.createAccount(db, { name: "Savings", institution: "Axis Bank", type: "bank", currency: "INR", country: "IN" });
    const mk = (narration: string) => repo.createTransaction(db, { accountId: axis.id, instrumentId: null, type: "DEPOSIT", tradeDate: "2025-01-10", quantity: null, price: null, amount: D(250000), fees: D(0), taxes: D(0), currency: "INR", narration });
    // the payer's IFSC (HDFC0…) and the IMPS bank code (/HDFC/) name the payer's bank, not an account of ours
    await mk("NEFT/HDFCN52025011012345/ACME TECHNOLOGIES PVT LTD/HDFC0000001/SALARY JAN");
    await mk("IMPS/P2A/501012345678/A N OTHER/HDFC/XXXXXX0001/rent");
    const issues = (await dataHealth(db, "2025-02-01")).filter((i) => i.kind === "unmatched_transfer");
    expect(issues).toEqual([]);
    close();
  });
});
