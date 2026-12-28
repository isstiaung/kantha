// Audit: where the folder plan sends a file, and what an instrument is made as. Synthetic data only.
//
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import * as repo from "@/core/repo";
import { planFolder, RunPasswords } from "./folder";
import { resolveInstruments } from "./resolve";

const enc = (lines: string[]) => new TextEncoder().encode(lines.join("\n"));
const plan = async (db: Parameters<typeof planFolder>[0], files: Record<string, Uint8Array>) => {
  const io = { read: async (p: string) => files[p]!, passwords: new RunPasswords(async () => null) };
  return (await planFolder(db, Object.keys(files).map((p) => ({ path: p, relPath: p })), io)).lines;
};
const where = (l: Awaited<ReturnType<typeof plan>>[number]) => (l.target.kind === "existing" || l.target.kind === "new" ? `${l.target.kind}: ${l.target.account.institution} · ${l.target.account.name} (${l.target.account.type})` : l.target.kind);

describe("audit: a table with only Date, Description and Amount columns", () => {
  it("is not taken for an American Express card statement and imported into a new card account: nothing in it says whose it is", async () => {
    const { db, close } = await testDb();
    // a wallet's or a small bank's export: money in positive, money out negative, a running balance
    const files = { "other/export.csv": enc(["Date,Description,Amount,Balance", "01/11/2026,SALARY,50000.00,50000.00", "03/11/2026,RENT,-20000.00,30000.00", "05/11/2026,GROCERIES,-1500.00,28500.00"]) };
    const [line] = await plan(db, files);
    // what must not come of it: reader amex_card, a new "Amex" credit-card account, status "new" (one click imports it, the salary a card spend)
    expect([line!.file.reader?.id ?? null, where(line!), line!.status]).not.toEqual(["amex_card", expect.stringContaining("credit_card"), "new"]);
    close();
  }, 30_000);
});

describe("audit: two accounts of one bank, neither with its number recorded yet", () => {
  it("a statement printing an account number is not put into whichever of them sorts first", async () => {
    const { db, close } = await testDb();
    // made by hand, or imported into on the Import page (which records no account number): Joint holds …2222, Salary holds …1111
    await repo.createAccount(db, { institution: "HDFC Bank", name: "Joint", type: "bank", currency: "INR", country: "IN" });
    await repo.createAccount(db, { institution: "HDFC Bank", name: "Salary", type: "bank", currency: "INR", country: "IN" });
    const files = { "hdfc/salary-2024-01.csv": enc(["HDFC Bank Ltd.", "Account No: XXXXXXXX1111", "", "Date,Narration,Withdrawal Amt.,Deposit Amt.,Closing Balance", "01/01/24,SALARY,,500.00,1500.00"]) };
    const [line] = await plan(db, files);
    // the header of folder.ts: "else the one account of its institution and type". With two, the plan must ask, not pick
    expect(line!.target.kind === "existing" ? `${line!.target.account.name}: ${line!.target.by}` : line!.target.kind).toBe("none");
    close();
  }, 30_000);
});

describe("audit: what a fund held in demat is made as", () => {
  const ISIN = "INF000A01AA1";
  const kindAfter = async (order: ("cas" | "tradebook")[]) => {
    const { db, close } = await testDb();
    for (const which of order) {
      if (which === "cas") await resolveInstruments(db, [{ isin: ISIN, name: "SAMPLE FLEXI CAP FUND - DIRECT PLAN - GROWTH" }], "nsdl_cdsl_cas", { seenOn: "2026-11-30" });
      else await resolveInstruments(db, [{ isin: ISIN, symbol: "SAMPLE FLEXI CAP FUND - DIRECT PLAN" }], "zerodha_tradebook", { hintFor: () => ({ segment: "MF" }), seenOn: "2026-11-12" });
    }
    const all = await repo.listInstruments(db);
    close();
    return all.map((i) => i.kind);
  };

  it("is the same whichever of the depository statement and the broker's fund tradebook is imported first", async () => {
    const tradebookFirst = await kindAfter(["tradebook", "cas"]);
    const casFirst = await kindAfter(["cas", "tradebook"]);
    expect(tradebookFirst).toEqual(["mf"]);
    expect(casFirst).toEqual(tradebookFirst);
  });
});
