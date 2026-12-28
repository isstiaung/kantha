// A balance a statement prints stands at a place in its day: a download taken part-way through a day starts or ends among
// that day's rows, and the ledger is compared with it there. Synthetic data only.
import { describe, expect, it } from "vitest";
import type { Db } from "@/core/db/drizzle";
import { testDb } from "@/core/db/testing";
import * as repo from "@/core/repo";
import { deleteImport } from "./commit";
import { fixtureBytes } from "./bespoke/testing";
import { parseFile } from "./generic/parseFile";
import { BUILTIN_PRESETS } from "./presets/builtin";
import { afterStatements, commitStatement, readStatement } from "./statementImport";
import { nsdlCdslCas } from "./cas/nsdlCdsl";
import { allLines, pdfPagesFor } from "./bespoke/helpers";
import { isUnreadNote, planFolder, RunPasswords } from "./folder";

type Line = [day: string, narration: string, out: string, inn: string, balance: string];
const csv = (lines: Line[]) => new TextEncoder().encode(["HDFC Bank Ltd.", "Account No: XXXXXXXX1111", "", "Date,Narration,Withdrawal Amt.,Deposit Amt.,Closing Balance", ...lines.map((l) => l.join(","))].join("\n"));

async function importOne(db: Db, name: string, lines: Line[]) {
  const account = (await repo.listAccounts(db))[0]!;
  const preset = BUILTIN_PRESETS.find((p) => p.id === "hdfc_savings")!;
  const bytes = csv(lines);
  const read = await readStatement({ filename: name, bytes, sha256: name, grid: parseFile(bytes, name) }, { kind: "preset", id: preset.id, label: preset.label, preset }, account);
  const committed = (await commitStatement(db, account, read)).commit !== null;
  await afterStatements(db, account, { committed, pick: { files: [{ name, rows: [] }], committed } });
}

async function plugs(runs: [string, Line[]][]) {
  const { db, close } = await testDb();
  const a = await repo.createAccount(db, { institution: "HDFC Bank", name: "Savings", type: "bank", currency: "INR", country: "IN", identifiers: { last4: "1111" } });
  for (const [n, l] of runs) await importOne(db, n, l);
  const rows = (await repo.allTransactions(db)).filter((t) => t.accountId === a.id && t.type === "OPENING_BALANCE").map((t) => `${t.tradeDate} ${t.amount.toFixed(2)}`).sort();
  const batches = (await repo.listImportBatches(db)).map((b) => `${b.filename} ${b.rowCount}`).sort();
  close();
  return { rows, batches };
}

describe("a printed balance is reached at its place in its day", () => {
  // the first download lost a credit of 100 on 10 Jan and ends part-way through 20 Jan; the next prints the rest of that day
  const EARLY: Line[] = [["05/01/24", "SALARY", "", "500.00", "1500.00"], ["20/01/24", "RENT", "200.00", "", "1400.00"]];
  const NEXT: Line[] = [["20/01/24", "RENT", "200.00", "", "1400.00"], ["20/01/24", "ATM", "100.00", "", "1300.00"], ["03/02/24", "REFUND", "", "50.00", "1350.00"]];

  it("a lost row before a download that ends part-way through a day: one plug for it, in either order", async () => {
    // the next download starts at 1600 before its first row (rent of 200 leaves 1400); the ledger holds 1500 then
    for (const runs of [[["early.csv", EARLY], ["next.csv", NEXT]], [["next.csv", NEXT], ["early.csv", EARLY]]] as [string, Line[]][][]) {
      expect((await plugs(runs)).rows).toEqual(["2024-01-04 1000.00", "2024-01-19 100.00"]);
    }
  }, 60_000);

  // a download starting part-way through 20 Jan: its first row is the ATM withdrawal printed after the rent
  const JAN: Line[] = [["05/01/24", "SALARY", "", "500.00", "1500.00"], ["20/01/24", "RENT", "200.00", "", "1300.00"]];
  const FROM_ATM: Line[] = [["20/01/24", "ATM", "100.00", "", "1200.00"], ["03/02/24", "REFUND", "", "50.00", "1250.00"]];

  it("a download that starts part-way through a day the ledger holds the start of: no plug before it, in either order", async () => {
    for (const runs of [[["jan.csv", JAN], ["from-atm.csv", FROM_ATM]], [["from-atm.csv", FROM_ATM], ["jan.csv", JAN]]] as [string, Line[]][][]) {
      expect((await plugs(runs)).rows).toEqual(["2024-01-04 1000.00"]);
    }
  }, 60_000);

  // the first download lost a credit of 100 on 20 Jan between the rent and the fee, and ends part-way through that day; the next
  // starts at the fee
  const LOST_MIDDAY: Line[] = [["05/01/24", "SALARY", "", "500.00", "1500.00"], ["20/01/24", "RENT", "200.00", "", "1300.00"], ["20/01/24", "FEE", "10.00", "", "1390.00"]];
  const FROM_FEE: Line[] = [["20/01/24", "FEE", "10.00", "", "1390.00"], ["20/01/24", "ATM", "100.00", "", "1290.00"], ["03/02/24", "REFUND", "", "50.00", "1340.00"]];

  it("a row lost part-way through a day: an adjustment that day alone, and with a download starting after it, its start plug, in either order", async () => {
    expect((await plugs([["lost.csv", LOST_MIDDAY]])).rows).toEqual(["2024-01-04 1000.00", "2024-01-20 100.00"]);
    for (const runs of [[["lost.csv", LOST_MIDDAY], ["from-fee.csv", FROM_FEE]], [["from-fee.csv", FROM_FEE], ["lost.csv", LOST_MIDDAY]]] as [string, Line[]][][]) {
      expect((await plugs(runs)).rows).toEqual(["2024-01-04 1000.00", "2024-01-19 100.00"]);
    }
  }, 60_000);

  it("a download whose rows are all on the ledger already: its start is held with the import holding its rows, and goes with it", async () => {
    const FEB: Line[] = [["03/02/24", "SHOP", "100.00", "", "1200.00"], ["18/02/24", "NEFT IN", "", "300.00", "1600.00"], ["25/02/24", "ATM", "50.00", "", "1550.00"]];
    const LATE: Line[] = [["18/02/24", "NEFT IN", "", "300.00", "1600.00"], ["25/02/24", "ATM", "50.00", "", "1550.00"]];
    const { db, close } = await testDb();
    const a = await repo.createAccount(db, { institution: "HDFC Bank", name: "Savings", type: "bank", currency: "INR", country: "IN", identifiers: { last4: "1111" } });
    for (const [n, l] of [["feb.csv", FEB], ["late.csv", LATE], ["late-again.csv", LATE]] as [string, Line[]][]) await importOne(db, n, l);
    const plugsNow = async () => (await repo.allTransactions(db)).filter((t) => t.accountId === a.id && t.type === "OPENING_BALANCE").map((t) => `${t.tradeDate} ${t.amount.toFixed(2)}`).sort();
    // nothing new in the later download: the import list gains nothing
    expect((await repo.listImportBatches(db)).map((b) => `${b.filename} ${b.rowCount}`)).toEqual(["feb.csv 3"]);
    // February's table lost 100 between its first two rows: the later download's start plugs it
    expect(await plugsNow()).toEqual(["2024-02-02 1300.00", "2024-02-17 100.00"]);
    // February's import deleted, the rows the later download stood on are gone, and its start with them
    await deleteImport(db, (await repo.listImportBatches(db))[0]!.id);
    expect(await plugsNow()).toEqual([]);
    close();
  }, 60_000);

  it("a held start goes when any import holding its statement's rows is deleted, whichever its plug was written under", async () => {
    const A: Line[] = [["03/02/24", "SHOP", "100.00", "", "1200.00"], ["18/02/24", "NEFT IN", "", "300.00", "1600.00"]];
    const B: Line[] = [["25/02/24", "ATM", "50.00", "", "1550.00"]];
    const LATE: Line[] = [["18/02/24", "NEFT IN", "", "300.00", "1600.00"], ["25/02/24", "ATM", "50.00", "", "1550.00"]];
    for (const [gone, left] of [["a.csv", ["2024-02-24 1600.00"]], ["b.csv", ["2024-02-02 1300.00", "2024-02-18 100.00"]]] as [string, string[]][]) {
      const { db, close } = await testDb();
      const a = await repo.createAccount(db, { institution: "HDFC Bank", name: "Savings", type: "bank", currency: "INR", country: "IN", identifiers: { last4: "1111" } });
      for (const [n, l] of [["a.csv", A], ["b.csv", B], ["late.csv", LATE]] as [string, Line[]][]) await importOne(db, n, l);
      const plugsNow = async () => (await repo.allTransactions(db)).filter((t) => t.accountId === a.id && t.type === "OPENING_BALANCE").map((t) => `${t.tradeDate} ${t.amount.toFixed(2)}`).sort();
      // the later download's start (1300 before 18 Feb) plugs the 100 February's first table lost
      expect(await plugsNow()).toEqual(["2024-02-02 1300.00", "2024-02-17 100.00"]);
      await deleteImport(db, (await repo.listImportBatches(db)).find((b) => b.filename === gone)!.id);
      // what the other import alone leaves
      expect({ gone, plugs: await plugsNow() }).toEqual({ gone, plugs: left });
      close();
    }
  }, 60_000);
});

describe("NSDL CAS read line by line (fixtures/cas/nsdl_cas_like.pdf): the fallback reader's note is no line left out", () => {
  const bytes = fixtureBytes("cas", "nsdl_cas_like.pdf");

  it("every line of the file carrying an ISIN is a holding read, and no note says a line was not read", async () => {
    const lines = allLines(await pdfPagesFor({ filename: "nsdl.pdf", bytes }));
    const isinLines = lines.filter((l) => /\bIN[A-Z0-9]{10}\b/.test(l.text));
    const r = await nsdlCdslCas.parse({ filename: "nsdl.pdf", bytes }, { accountCurrency: "INR" });
    expect(r.checkpoints).toHaveLength(isinLines.length);
    expect(new Set(r.checkpoints.map((c) => c.instrumentRef!.isin))).toEqual(new Set(isinLines.map((l) => l.text.match(/\b(IN[A-Z0-9]{10})\b/)![1])));
    expect(r.warnings.filter(isUnreadNote)).toEqual([]);
  });

  it("scanned in a folder, it is not one to import by hand", async () => {
    const { db, close } = await testDb();
    const io = { read: async () => bytes, passwords: new RunPasswords(async () => null), fileDay: async () => null };
    const plan = await planFolder(db, [{ path: "cas/nsdl.pdf", relPath: "cas/nsdl.pdf" }], io);
    expect(plan.lines.length).toBeGreaterThan(0);
    for (const l of plan.lines) {
      // what makes a file one to import by hand: lines its reader says it could not read
      expect(l.file.unread ?? []).toEqual([]);
      expect(l.status).not.toBe("by_hand");
    }
    close();
  }, 60_000);

  it("a line naming a holding with no quantity read is said, and is a line not read; reading line by line is not", () => {
    expect(isUnreadNote('A line with INE000A01010 shows no quantity this reader could read; skipped: "INE000A01010 SAMPLE LTD"')).toBe(true);
    expect(isUnreadNote("No ISIN holdings lines recognised in this statement: its holdings were not read")).toBe(true);
    expect(isUnreadNote("This statement's layout was not recognised: holdings were read line by line. Check each quantity before importing.")).toBe(false);
  });
});
