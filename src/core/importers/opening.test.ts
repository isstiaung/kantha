import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { buildPositions } from "@/core/engine/positions";
import { D, ZERO } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { commitImport } from "./commit";
import { hashRows } from "./hash";
import { openingPlugsFrom, rederiveOpeningPlugs } from "./opening";
import { openingBalanceFromRows } from "./toTransactions";
import type { CanonicalRow } from "./types";

type Line = [date: string, type: CanonicalRow["type"], amount: string, balance: string, narration: string];

function rows(lines: Line[]): CanonicalRow[] {
  return lines.map(([tradeDate, type, amount, balance, narration], i) => ({ tradeDate, type, amount: D(amount), fees: ZERO, taxes: ZERO, currency: "INR", balance: D(balance), narration, rowIndex: i, raw: {} }));
}

/** Imports a statement the way statementImport does: hashed rows, and the opening the statement implies, recorded whatever precedes it. */
async function importStatement(db: Awaited<ReturnType<typeof testDb>>["db"], accountId: string, lines: Line[], filename: string) {
  const rs = rows(lines);
  const hashes = await hashRows("generic", accountId, rs);
  const existing = await repo.existingHashes(db, hashes);
  const fresh = rs.map((row, i) => ({ row, hash: hashes[i]! })).filter((h) => !existing.has(h.hash));
  const opening = openingBalanceFromRows(rs)!;
  return commitImport(db, { source: "generic", accountId, currency: "INR", filename, sha256: filename, storedPath: null, params: {}, fresh, checkpoint: null, opening });
}

async function cash(db: Awaited<ReturnType<typeof testDb>>["db"], accountId: string): Promise<string> {
  const txns = await repo.allTransactions(db);
  const pos = buildPositions(txns).find((p) => p.accountId === accountId && p.instrumentId === null);
  return pos ? pos.quantity.toFixed() : "0";
}

async function newAccount(db: Awaited<ReturnType<typeof testDb>>["db"]) {
  return repo.createAccount(db, { name: "Savings", institution: "Axis", type: "bank", currency: "INR", country: "IN" });
}

// A 2024 statement (what a portal's window gives first) and the 2023 months that precede it.
const LATER: Line[] = [
  ["2024-01-05", "WITHDRAWAL", "500", "9500", "upi"],
  ["2024-01-20", "DEPOSIT", "2000", "11500", "salary"],
];
const EARLIER_JOINING: Line[] = [
  ["2023-11-02", "DEPOSIT", "7000", "7000", "first credit"],
  ["2023-12-15", "DEPOSIT", "3000", "10000", "salary"],
];

describe("opening-balance plug", () => {
  it("records the balance a statement implies before its first row, once", async () => {
    const { db, close } = await testDb();
    const a = await newAccount(db);
    const r = await importStatement(db, a.id, LATER, "2024.pdf");
    expect(r.openingRecorded).toBe(true);
    expect(r.inserted).toBe(3);
    const plugs = await openingPlugsFrom(db, a.id, "2000-01-01");
    expect(plugs).toHaveLength(1);
    expect(plugs[0]).toMatchObject({ date: "2024-01-04", firstRowDate: "2024-01-05" });
    expect(plugs[0]!.amount.toFixed()).toBe("10000");
    expect(plugs[0]!.impliedBalance.toFixed()).toBe("10000");
    expect(await cash(db, a.id)).toBe("11500");
    // the same statement again: every row is a duplicate and the plug is not re-added
    const again = await importStatement(db, a.id, LATER, "2024-again.pdf");
    expect(again.inserted).toBe(0);
    expect(again.openingRecorded).toBe(false);
    expect(await openingPlugsFrom(db, a.id, "2000-01-01")).toHaveLength(1);
    close();
  });

  it("removes the plug when an older statement arrives later and joins up (it is not kept at zero)", async () => {
    const { db, close } = await testDb();
    const a = await newAccount(db);
    await importStatement(db, a.id, LATER, "2024.pdf");
    const r = await importStatement(db, a.id, EARLIER_JOINING, "2023.pdf");
    expect(r.openingRecorded).toBe(false); // the account starts from zero
    expect(r.openingChanges).toHaveLength(1);
    expect(r.openingChanges[0]).toMatchObject({ date: "2024-01-04" });
    expect(r.openingChanges[0]!.after.toFixed()).toBe("0");
    expect(r.openingChanges[0]!.ledger.toFixed()).toBe("10000");
    expect(await openingPlugsFrom(db, a.id, "2000-01-01")).toEqual([]);
    expect(await cash(db, a.id)).toBe("11500");
    // and deleting the older statement brings the later one's plug back: its start is recorded with its import
    const older = (await repo.listImportBatches(db)).find((b) => b.filename === "2023.pdf")!;
    const { deleteImport } = await import("./commit");
    await deleteImport(db, older.id);
    expect((await openingPlugsFrom(db, a.id, "2000-01-01")).map((p) => [p.date, p.amount.toFixed()])).toEqual([["2024-01-04", "10000"]]);
    expect(await cash(db, a.id)).toBe("11500");
    close();
  });

  it("keeps the plug as the labelled difference when a gap remains", async () => {
    const { db, close } = await testDb();
    const a = await newAccount(db);
    await importStatement(db, a.id, LATER, "2024.pdf");
    // October 2023 only: November–December are still missing, and the account did not start from zero here either
    const r = await importStatement(db, a.id, [["2023-10-03", "DEPOSIT", "1000", "4000", "credit"]], "2023-10.pdf");
    expect(r.openingRecorded).toBe(true); // 3000 before 2023-10-03
    expect(r.openingChanges).toHaveLength(1);
    const c = r.openingChanges[0]!;
    expect(c.after?.toFixed()).toBe("6000"); // statement shows 10000 before 2024-01-05; the ledger reaches 4000
    expect(c.ledger.toFixed()).toBe("4000");
    const plugs = await openingPlugsFrom(db, a.id, "2000-01-01");
    expect(plugs.map((p) => [p.date, p.amount.toFixed()])).toEqual([
      ["2023-10-02", "3000"],
      ["2024-01-04", "6000"],
    ]);
    const row = (await repo.listTransactions(db, { accountId: a.id, type: "OPENING_BALANCE", from: "2024-01-01" })).rows[0]!;
    expect(row.narration).toContain("statement shows 10000.00");
    expect(row.narration).toContain("earlier rows reach 4000.00");
    expect(await cash(db, a.id)).toBe("11500");
    // the missing months arrive: both plugs now resolve, the first one disappears entirely
    const r2 = await importStatement(db, a.id, [["2023-11-02", "DEPOSIT", "3000", "7000", "x"], ["2023-12-15", "DEPOSIT", "3000", "10000", "y"]], "2023-11-12.pdf");
    expect(r2.openingChanges.map((x) => [x.date, x.after.toFixed()])).toEqual([["2024-01-04", "0"]]);
    expect(await cash(db, a.id)).toBe("11500");
    close();
  });

  it("monthly statements imported newest-first end with one plug before the oldest, or none", async () => {
    const { db, close } = await testDb();
    const a = await newAccount(db);
    const months: [string, Line[]][] = [
      ["03", [["2024-03-10", "WITHDRAWAL", "100", "1200", "c"]]],
      ["02", [["2024-02-10", "DEPOSIT", "300", "1300", "b"]]],
      ["01", [["2024-01-10", "DEPOSIT", "1000", "1000", "a"]]],
    ];
    for (const [m, lines] of months) await importStatement(db, a.id, lines, `2024-${m}.pdf`);
    expect((await openingPlugsFrom(db, a.id, "2000-01-01")).every((p) => p.amount.isZero())).toBe(true);
    expect(await cash(db, a.id)).toBe("1200");
    close();
  });

  it("leaves a plug alone when the new rows come after it", async () => {
    const { db, close } = await testDb();
    const a = await newAccount(db);
    await importStatement(db, a.id, LATER, "2024.pdf");
    const r = await importStatement(db, a.id, [["2024-02-01", "DEPOSIT", "10", "11510", "z"]], "2024-02.pdf");
    expect(r.openingChanges).toEqual([]);
    expect(r.openingRecorded).toBe(false);
    expect((await openingPlugsFrom(db, a.id, "2000-01-01"))[0]!.amount.toFixed()).toBe("10000");
    close();
  });

  it("re-deriving with nothing new changes nothing", async () => {
    const { db, close } = await testDb();
    const a = await newAccount(db);
    await importStatement(db, a.id, LATER, "2024.pdf");
    expect(await rederiveOpeningPlugs(db, a.id, "2000-01-01")).toEqual([]);
    close();
  });
});

describe("adjusting to statement checkpoints and closing an account", () => {
  it("plugs each month-end the ledger cannot reach, in order, and nothing where it already agrees", async () => {
    const { adjustToStatementCheckpoints, writeOffOnClose } = await import("./opening");
    const { db, close } = await testDb();
    const a = await repo.createAccount(db, { name: "Forex card", institution: "Axis", type: "bank", currency: "INR", country: "IN" });
    // June: rows that reach 837.45 and a month-end checkpoint that agrees
    await importStatement(db, a.id, [["2021-06-07", "WITHDRAWAL", "36", "2417.8", "purchase"], ["2021-06-30", "WITHDRAWAL", "1580.35", "837.45", "atm"]], "jun.pdf");
    await repo.addCheckpoint(db, { accountId: a.id, date: "2021-06-30", kind: "balance", value: D("837.45"), currency: "INR", source: "axis_relationship" });
    // July: the bank printed no table, only the month-end balance; August: one row, its own balance already assuming July's spend
    await repo.addCheckpoint(db, { accountId: a.id, date: "2021-07-31", kind: "balance", value: D("512.2"), currency: "INR", source: "axis_relationship" });
    await repo.createTransaction(db, { accountId: a.id, instrumentId: null, type: "WITHDRAWAL", tradeDate: "2021-08-09", quantity: null, price: null, amount: D("11.40"), fees: ZERO, taxes: ZERO, currency: "INR", narration: "purchase" });
    await repo.addCheckpoint(db, { accountId: a.id, date: "2021-08-31", kind: "balance", value: D("288.15"), currency: "INR", source: "axis_relationship" });
    const adj = await adjustToStatementCheckpoints(db, a.id);
    expect(adj.map((x) => [x.date, x.amount.toFixed()])).toEqual([
      ["2021-07-31", "-325.25"],
      ["2021-08-31", "-212.65"],
    ]);
    expect(await cash(db, a.id)).toBe("288.15");
    // a second run changes nothing
    expect(await adjustToStatementCheckpoints(db, a.id)).toEqual([]);
    expect(await cash(db, a.id)).toBe("288.15");
    // the card expires: the balance is written off on the closing date, once
    const w = await writeOffOnClose(db, a.id, "2024-08-31");
    expect(w?.amount.toFixed()).toBe("-288.15");
    expect(await cash(db, a.id)).toBe("0");
    expect(await writeOffOnClose(db, a.id, "2024-08-31")).toBeNull();
    close();
  });
});
