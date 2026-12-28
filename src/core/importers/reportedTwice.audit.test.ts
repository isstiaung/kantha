// Audit: what happens to the parts of an import that are not rows when the same statement, or one overlapping it,
// comes in again; and what a failure between the steps of one commit leaves behind. Invented data
// only.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import * as repo from "@/core/repo";
import { parserById } from "./bespoke/registry";
import { commitStatement, readStatement, type Reader } from "./statementImport";
import { zerodhaLedger } from "./zerodha/ledger";

describe("audit: a registrar statement downloaded a second time (other bytes, the same lines)", () => {
  it("does not report its payouts twice: one reported line a payout, to be matched to one bank credit", async () => {
    const { db, close } = await testDb();
    const folios = await repo.createAccount(db, { name: "Folios", institution: "CAMS KFintech", type: "mf_folio_set", currency: "INR", country: "IN" });
    const parser = parserById("cams_cas")!;
    const reader: Reader = { kind: "parser", id: parser.id, label: parser.label, parser };
    const bytes = new Uint8Array(readFileSync(join(process.cwd(), "fixtures/cas/cams_cas_like.pdf")));
    await commitStatement(db, folios, await readStatement({ filename: "cas-november.pdf", bytes, sha256: "a".repeat(64) }, reader, folios));
    const once = (await repo.listReportedIncome(db, { accountId: folios.id })).map((r) => `${r.date} ${r.kind} ${r.amount.toFixed(2)}`);
    expect(once.length).toBeGreaterThan(0);
    const rows = (await repo.allTransactions(db)).length;
    // the registrar mails the statement again, or it is downloaded for a longer period that holds the same payout
    await commitStatement(db, folios, await readStatement({ filename: "cas-november (1).pdf", bytes, sha256: "b".repeat(64) }, reader, folios));
    expect((await repo.allTransactions(db)).length).toBe(rows);
    expect((await repo.listReportedIncome(db, { accountId: folios.id })).map((r) => `${r.date} ${r.kind} ${r.amount.toFixed(2)}`)).toEqual(once);
    close();
  }, 60_000);
});

describe("audit: a report that replaces an earlier import, and the commit then fails", () => {
  const ledger = (rows: string[], closing: string) =>
    new TextEncoder().encode(["Client ID,XX0000", "Ledger for Equity from 2026-04-01 to 2026-12-21", "Particulars,Posting Date,Cost Center,Voucher Type,Debit,Credit,Net Balance", "Opening Balance,,,,,,0.0000", ...rows, `Closing Balance,,,,,,${closing}`].join("\n"));
  const may = "Funds added using UPI,2026-05-04,NSE-EQ,Bank Receipts,0,1000,1000";
  const dec = "Funds added using UPI,2026-12-15,NSE-EQ,Bank Receipts,0,500,1500";

  it("leaves the earlier import in place: the period is not left with neither file's rows", async () => {
    const { db, close } = await testDb();
    const broker = await repo.createAccount(db, { name: "Demat", institution: "Zerodha", type: "broker", currency: "INR", country: "IN" });
    const reader: Reader = { kind: "parser", id: zerodhaLedger.id, label: zerodhaLedger.label, parser: zerodhaLedger };
    await commitStatement(db, broker, await readStatement({ filename: "ledger.csv", bytes: ledger([may], "1000"), sha256: "a".repeat(64) }, reader, broker));
    expect((await repo.allTransactions(db)).length).toBe(1);
    // the same period downloaded again with a later row; keeping the file's copy fails (the disk is full, the folder is gone)
    const again = await readStatement({ filename: "ledger (1).csv", bytes: ledger([may, dec], "1500"), sha256: "b".repeat(64) }, reader, broker);
    await expect(
      commitStatement(db, broker, again, {
        archive: async () => {
          throw new Error("could not copy the file");
        },
      }),
    ).rejects.toThrow("could not copy the file");
    // nothing of the new file went in, so the old one must still be there
    expect((await repo.listImportBatches(db)).map((b) => b.filename)).toEqual(["ledger.csv"]);
    expect((await repo.allTransactions(db)).map((t) => `${t.tradeDate} ${t.type} ${t.amount.toFixed(2)}`)).toEqual(["2026-05-04 DEPOSIT 1000.00"]);
    close();
  }, 60_000);
});
