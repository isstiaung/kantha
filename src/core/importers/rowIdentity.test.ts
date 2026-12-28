// A row that prints the account's running balance is the same row as a stored one with the same account, date, direction,
// amount and balance, whatever its narration's spacing; a database imported before keeps deduping once
// its rows are rehashed. Synthetic data only.
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { D, ZERO } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { commitImport } from "./commit";
import { hashRows, legacyHashRows, narratedHashRow, partitionByHash } from "./hash";
import { rehashStoredRows } from "./rehash";
import type { CanonicalRow } from "./types";

const row = (narration: string, rowIndex = 0): CanonicalRow => ({
  tradeDate: "2024-01-05",
  type: "WITHDRAWAL",
  amount: D(100),
  fees: ZERO,
  taxes: ZERO,
  currency: "INR",
  narration,
  balance: D(900),
  rowIndex,
  raw: { Date: "05/01/24", Narration: narration, "Withdrawal Amt.": "100.00", "Closing Balance": "900.00" },
});

describe("rows stored with their narration in the hash", () => {
  it("are rehashed by the one-off maintenance, so a second download worded differently adds nothing; rehashing again changes nothing", async () => {
    const { db, close } = await testDb();
    const a = await repo.createAccount(db, { institution: "HDFC Bank", name: "Savings", type: "bank", currency: "INR", country: "IN" });
    const stored = row("UPI-SAMPLE STORES-STORE@BANK-REF000111");
    // as an earlier version stored it: the narration in the hash
    await commitImport(db, { source: "generic", accountId: a.id, currency: "INR", filename: "first.csv", sha256: "f1", storedPath: null, params: { mapping: { balance: "Closing Balance" } }, fresh: [{ row: stored, hash: await narratedHashRow("generic", a.id, stored, 0) }], checkpoint: null });
    const second = [row("UPI-SAMPLE STORES-STORE@BANK-REF 000111")];
    const freshOf = async () => partitionByHash(second, await hashRows("generic", a.id, second), await repo.existingHashes(db, [...(await hashRows("generic", a.id, second)), ...(await legacyHashRows("generic", a.id, second)).flat()]), await legacyHashRows("generic", a.id, second)).fresh;
    // before the rehash the second download's row looks new
    expect(await freshOf()).toHaveLength(1);
    expect(await rehashStoredRows(db)).toEqual({ rehashed: 1, unrecognised: 0 });
    expect(await freshOf()).toEqual([]);
    // the file it came from is still found too
    const own = [stored];
    expect(partitionByHash(own, await hashRows("generic", a.id, own), await repo.existingHashes(db, await hashRows("generic", a.id, own))).fresh).toEqual([]);
    expect(await rehashStoredRows(db)).toEqual({ rehashed: 0, unrecognised: 0 });
    close();
  });
});
