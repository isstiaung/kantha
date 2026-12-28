// The rebuild check against data added after its As-of date. Synthetic data only.
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import type { Db } from "@/core/db/drizzle";
import { D } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { buildSnapshot } from "./build";
import { diffSnapshots } from "./diff";

const AS_OF = "2024-12-31";
const brief = (a: Awaited<ReturnType<typeof buildSnapshot>>, b: Awaited<ReturnType<typeof buildSnapshot>>) => diffSnapshots(a, b).map((d) => `${d.section} | ${d.key} | ${d.field ?? "*"} | ${d.change}`);

/** A bank statement: its batch, its rows and its closing balance. */
async function statement(db: Db, accountId: string, name: string, rows: [string, "DEPOSIT" | "WITHDRAWAL", string][], close: [string, string]) {
  const b = await repo.createImportBatch(db, { source: "generic", accountId, filename: `${name}.csv`, sha256: `sha-${name}`, storedPath: null, rowCount: rows.length, params: {} });
  for (const [date, type, amount] of rows) await repo.createTransaction(db, { accountId, type, tradeDate: date, amount: D(amount), fees: D(0), taxes: D(0), currency: "INR", narration: `${type} ${amount}`, importBatchId: b.id });
  await repo.addCheckpoint(db, { accountId, date: close[0], kind: "balance", value: D(close[1]), currency: "INR", source: "generic" });
}

describe("a statement imported after the snapshot's date (rows and balances after it are left out)", () => {
  it("To settle as of the date is the same: the next month's statement does not settle an item of the past", async () => {
    const { db, close } = await testDb();
    try {
      const bank = await repo.createAccount(db, { name: "Savings", institution: "Sample Bank", type: "bank", currency: "INR", country: "IN" });
      await statement(db, bank.id, "2024-h1", [["2024-01-01", "DEPOSIT", "1000"], ["2024-03-01", "WITHDRAWAL", "200"]], ["2024-06-30", "800"]);
      const before = await buildSnapshot(db, AS_OF);
      // the rebuild brings January's statement too
      await statement(db, bank.id, "2025-01", [["2025-01-10", "DEPOSIT", "50"]], ["2025-01-31", "850"]);
      const after = await buildSnapshot(db, AS_OF);
      expect(brief(before, after)).toEqual([]);
    } finally {
      close();
    }
  });
});

describe("two accounts sharing institution, name, type and currency", () => {
  it("keep their keys when one of them gets rows after the snapshot's date", async () => {
    const { db, close } = await testDb();
    try {
      const own = await repo.createAccount(db, { name: "Savings", institution: "Sample Bank", type: "bank", currency: "INR", country: "IN" });
      const joint = await repo.createAccount(db, { name: "Savings", institution: "Sample Bank", type: "bank", currency: "INR", country: "IN" });
      const row = (accountId: string, date: string, amount: string) => repo.createTransaction(db, { accountId, type: "DEPOSIT", tradeDate: date, amount: D(amount), fees: D(0), taxes: D(0), currency: "INR" });
      for (const d of ["2024-01-05", "2024-02-05", "2024-03-05"]) await row(own.id, d, "100");
      for (const d of ["2024-01-05", "2024-02-05"]) await row(joint.id, d, "7");
      const before = await buildSnapshot(db, AS_OF);
      // the joint account's next statement, after the date
      for (const d of ["2025-01-05", "2025-02-05"]) await row(joint.id, d, "7");
      const after = await buildSnapshot(db, AS_OF);
      expect(brief(before, after)).toEqual([]);
    } finally {
      close();
    }
  });
});

describe("a To settle item keyed by a fund event (ids are rewritten to stable keys)", () => {
  it("names the payout by its fund, account and date, not an unknown id", async () => {
    const { saveFundEvent } = await import("@/core/fundevents");
    const { db, close } = await testDb();
    try {
      const folio = await repo.createAccount(db, { name: "Folios", institution: "Sample Registrar", type: "mf_folio_set", currency: "INR", country: "IN" });
      const fund = await repo.createInstrument(db, { kind: "mf", name: "Acme Income Fund", isin: "INF000A01AA1", currency: "INR", assetClass: "debt", geography: "india" });
      await repo.createTransaction(db, { accountId: folio.id, type: "DEPOSIT", tradeDate: "2018-11-14", amount: D(1000), fees: D(0), taxes: D(0), currency: "INR" });
      await repo.createTransaction(db, { accountId: folio.id, instrumentId: fund.id, type: "BUY", tradeDate: "2018-11-14", quantity: D(100), price: D(10), amount: D(1000), fees: D(0), taxes: D(0), currency: "INR" });
      await saveFundEvent(db, { kind: "payout_extinguish", instrumentId: fund.id, accountId: folio.id, date: "2022-05-17", note: null, params: { units: "60", amount: "700", final: false, paidBy: ["ACME"], paidTo: { kind: "untracked" } } });
      const s = await buildSnapshot(db, AS_OF);
      const keys = Object.keys(s.sections.settle!).filter((k) => k.startsWith("gap:payout:"));
      expect(keys).toHaveLength(1);
      expect(keys[0]).not.toContain("(unknown id)");
    } finally {
      close();
    }
  });
});
