// Money swept into the overnight fund in one funds statement and back in the next. The first file books it as units held
// at cost (its printed closing balance is without it); once the second is in, the units go at what was put in and the rest is
// interest, as within one file. Either file first; deleting either takes the return with it. Synthetic data.
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { buildPositionBook } from "@/core/engine/positions";
import { settleOvernightFunds } from "@/core/holdings/settlement";
import { deleteImport } from "@/core/importers/commit";
import * as repo from "@/core/repo";
import { afterStatements, commitStatement, readStatement } from "../statementImport";
import { OVERNIGHT_FUND, zerodhaLedger } from "./ledger";

type Line = [particulars: string, date: string, voucher: string, debit: string, credit: string, balance: string];
type Db = Awaited<ReturnType<typeof testDb>>["db"];

const bytes = (from: string, to: string, lines: Line[]) =>
  new TextEncoder().encode(["Client ID,ZZ0000", `Ledger for Equity from ${from} to ${to}`, "", "particulars,posting_date,cost_center,voucher_type,debit,credit,net_balance", ...lines.map(([p, d, v, dr, cr, b]) => [p, d, "NSE-EQ", v, dr, cr, b].join(","))].join("\n"));

const FY1 = () =>
  bytes("2023-04-01", "2024-03-31", [
    ["Funds added using UPI", "2024-03-20", "Bank Receipts", "0", "50000", "50000"],
    ["Overnight Liquid Fund Investment- 0000000008", "2024-03-28", "Journal Entry", "37000", "0", "13000"],
  ]);
const FY2 = () =>
  bytes("2024-04-01", "2025-03-31", [
    ["Overnight Liquid Fund Redemption- 0000000009", "2024-04-01", "Journal Entry", "0", "37026.40", "50026.40"],
    ["Funds added using UPI", "2024-05-02", "Bank Receipts", "0", "1000", "51026.40"],
  ]);

const reader = { kind: "parser" as const, id: zerodhaLedger.id, label: zerodhaLedger.label, parser: zerodhaLedger };

async function bring(db: Db, name: string, data: Uint8Array) {
  const [broker] = await repo.listAccounts(db);
  const read = await readStatement({ filename: name, bytes: data, sha256: name.padEnd(64, "0") }, reader, broker!);
  const out = await commitStatement(db, broker!, read);
  await afterStatements(db, broker!, { committed: out.commit !== undefined, auto: false });
  return out;
}

async function state(db: Db, on: string) {
  const [broker] = await repo.listAccounts(db);
  const txns = await repo.allTransactions(db);
  const book = buildPositionBook(txns, on);
  const fund = (await repo.listInstruments(db)).find((i) => i.symbol === OVERNIGHT_FUND.symbol);
  const cash = book.positions().find((p) => p.accountId === broker!.id && p.instrumentId === null)?.quantity.toFixed() ?? "0";
  const units = fund ? (book.positions().find((p) => p.instrumentId === fund.id)?.quantity.toFixed() ?? "0") : "0";
  return { cash, units, rows: txns.map((t) => `${t.tradeDate} ${t.type} ${t.amount.toFixed()}`).sort() };
}

async function start() {
  const t = await testDb();
  await repo.createAccount(t.db, { name: "Demat", institution: "Zerodha", type: "broker", currency: "INR", country: "IN" });
  return t;
}

describe("an overnight fund investment that comes back in the next file", () => {
  it("is held at cost at the first file's end, so its printed closing balance is the ledger's", async () => {
    const { db, close } = await start();
    await bring(db, "fy1.csv", FY1());
    const s = await state(db, "2024-03-31");
    expect(s.cash).toBe("13000");
    expect(s.units).toBe("37000");
    const fund = (await repo.listInstruments(db)).find((i) => i.symbol === OVERNIGHT_FUND.symbol)!;
    expect([fund.kind, fund.assetClass, fund.priceSource]).toEqual(["mf", "debt", "manual"]);
    close();
  });

  it("with both files in, the units are gone and the return is interest; the second file's closing balance is the ledger's", async () => {
    const { db, close } = await start();
    await bring(db, "fy1.csv", FY1());
    await bring(db, "fy2.csv", FY2());
    const s = await state(db, "2025-03-31");
    expect(s.units).toBe("0");
    expect(s.cash).toBe("51026.4");
    expect(s.rows).toEqual(["2024-03-20 DEPOSIT 50000", "2024-03-28 BUY 37000", "2024-04-01 INTEREST 26.4", "2024-04-01 SELL 37000", "2024-05-02 DEPOSIT 1000"]);
    // again: nothing doubles
    expect(await settleOvernightFunds(db)).toEqual([]);
    expect((await state(db, "2025-03-31")).rows).toEqual(s.rows);
    close();
  });

  it("the second file first gives the same ledger", async () => {
    const { db, close } = await start();
    await bring(db, "fy2.csv", FY2());
    expect((await state(db, "2025-03-31")).rows).toEqual(["2024-05-02 DEPOSIT 1000"]);
    await bring(db, "fy1.csv", FY1());
    const s = await state(db, "2025-03-31");
    expect(s.cash).toBe("51026.4");
    expect(s.units).toBe("0");
    close();
  });

  it("deleting either import takes the return with it", async () => {
    const { db, close } = await start();
    await bring(db, "fy1.csv", FY1());
    await bring(db, "fy2.csv", FY2());
    const second = (await repo.listImportBatches(db)).find((b) => b.filename === "fy2.csv")!;
    await deleteImport(db, second.id);
    await settleOvernightFunds(db);
    const s = await state(db, "2025-03-31");
    expect(s.rows).toEqual(["2024-03-20 DEPOSIT 50000", "2024-03-28 BUY 37000"]);
    expect(s.units).toBe("37000");
    close();
  });

  it("within one file nothing changes: the return is interest and no units are held", async () => {
    const r = await zerodhaLedger.parse(
      { filename: "one.csv", bytes: bytes("2023-04-01", "2024-03-31", [["Overnight Liquid Fund Investment- 1", "2024-02-06", "Journal Entry", "37000", "0", "-37000"], ["Overnight Liquid Fund Redemption- 2", "2024-02-07", "Journal Entry", "0", "37006.84", "6.84"]]) },
      { accountCurrency: "INR" },
    );
    expect(r.rows.map((x) => `${x.type} ${x.amount.toFixed()}`)).toEqual(["INTEREST 6.84"]);
    expect(r.overnight).toBeUndefined();
  });
});

describe("money still in the overnight fund", () => {
  it("is priced at what was put in, not a holding carried at cost for want of a price; the health list says where it is", async () => {
    const { dataHealth } = await import("@/core/reconcile");
    const { loadEngineInput } = await import("@/core/reconcile/load");
    const { buildValuationContext, valuePositions } = await import("@/core/engine/valuation");
    const { db, close } = await start();
    await bring(db, "fy1.csv", FY1());
    const input = await loadEngineInput(db);
    const fund = input.instruments.find((i) => i.symbol === OVERNIGHT_FUND.symbol)!;
    const v = valuePositions(buildPositionBook(input.transactions, "2024-03-31").positions(), "2024-03-31", buildValuationContext(input)).find((x) => x.position.instrumentId === fund.id)!;
    expect([v.valueInr?.toFixed(), v.atCost, v.unpriced]).toEqual(["37000", false, false]);
    const issues = (await dataHealth(db, "2024-03-31")).filter((i) => i.instrumentId === fund.id);
    expect(issues.map((i) => [i.kind, i.severity])).toEqual([["sweep_out", "info"]]);
    // the year after next is in, the year between is not: its redemption is no return of this money, and the note is a warning
    await bring(db, "fy3.csv", bytes("2025-04-01", "2026-03-31", [["Funds added using UPI", "2025-05-02", "Bank Receipts", "0", "1000", "1000"]]));
    expect((await dataHealth(db, "2026-03-31")).filter((i) => i.instrumentId === fund.id).map((i) => [i.kind, i.severity])).toEqual([["sweep_out", "warn"]]);
    // with the next file in, nothing is out and nothing is said
    await bring(db, "fy2.csv", FY2());
    expect((await dataHealth(db, "2026-03-31")).filter((i) => i.instrumentId === fund.id)).toEqual([]);
    close();
  });

  it("a complete demat statement dated while it is out does not record the fund at zero", async () => {
    const { absentFromSnapshot } = await import("@/core/holdings/snapshot");
    const { db, close } = await start();
    await bring(db, "fy1.csv", FY1());
    const [broker] = await repo.listAccounts(db);
    expect(absentFromSnapshot(await repo.allTransactions(db), broker!.id, "2024-03-31", new Set())).toEqual([]);
    close();
  });
});
