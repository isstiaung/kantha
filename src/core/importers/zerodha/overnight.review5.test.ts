// Review 5 of the overnight fund across two funds statements. Synthetic data.
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { buildPositionBook } from "@/core/engine/positions";
import { settleRedemptionsPaidToBank } from "@/core/holdings/settlement";
import { perform } from "@/core/decisions";
import { fundRailFloat } from "@/core/reconcile/balance";
import { D, ZERO } from "@/core/model/decimal";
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
// the fund is redeemed each morning and put in again each evening: the same day's re-investment may be listed first
const FY2_SAME_DAY = () =>
  bytes("2024-04-01", "2025-03-31", [
    ["Overnight Liquid Fund Investment- 0000000010", "2024-04-01", "Journal Entry", "30000", "0", "-30000"],
    ["Overnight Liquid Fund Redemption- 0000000009", "2024-04-01", "Journal Entry", "0", "37026.40", "7026.40"],
    ["Overnight Liquid Fund Redemption- 0000000011", "2024-04-02", "Journal Entry", "0", "30005.00", "37031.40"],
  ]);
const FY3 = () =>
  bytes("2025-04-01", "2026-03-31", [["Overnight Liquid Fund Redemption- 0000000019", "2025-04-01", "Journal Entry", "0", "80010.00", "90000"]]);

const reader = { kind: "parser" as const, id: zerodhaLedger.id, label: zerodhaLedger.label, parser: zerodhaLedger };

async function bring(db: Db, name: string, data: Uint8Array) {
  const broker = (await repo.listAccounts(db)).find((a) => a.type === "broker")!;
  const read = await readStatement({ filename: name, bytes: data, sha256: name.padEnd(64, "0") }, reader, broker);
  const out = await commitStatement(db, broker, read);
  await afterStatements(db, broker, { committed: out.commit !== undefined, auto: false });
  return out;
}

async function state(db: Db, on: string) {
  const broker = (await repo.listAccounts(db)).find((a) => a.type === "broker")!;
  const txns = (await repo.allTransactions(db)).filter((t) => t.accountId === broker.id);
  const book = buildPositionBook(txns, on);
  const fund = (await repo.listInstruments(db)).find((i) => i.symbol === OVERNIGHT_FUND.symbol);
  const cash = book.positions().find((p) => p.accountId === broker.id && p.instrumentId === null)?.quantity.toFixed() ?? "0";
  const units = fund ? (book.positions().find((p) => p.instrumentId === fund.id)?.quantity.toFixed() ?? "0") : "0";
  return { cash, units, rows: txns.map((t) => `${t.tradeDate} ${t.type} ${t.amount.toFixed()}`).sort() };
}

async function start() {
  const t = await testDb();
  await repo.createAccount(t.db, { name: "Demat", institution: "Zerodha", type: "broker", currency: "INR", country: "IN" });
  return t;
}

describe("review 5: overnight fund", () => {
  it("a redemption never takes an investment of its own day: the day's re-investment listed first is not what came back", async () => {
    const { db, close } = await start();
    await bring(db, "fy1.csv", FY1());
    await bring(db, "fy2.csv", FY2_SAME_DAY());
    const s = await state(db, "2025-03-31");
    // 37000 -> 37026.40 (26.40) and 30000 -> 30005 (5.00): 31.40 of interest, no fee
    expect(s.rows.filter((r) => / (INTEREST|FEE) /.test(r))).toEqual(["2024-04-01 INTEREST 26.4", "2024-04-02 INTEREST 5"]);
    expect(s.units).toBe("0");
    close();
  });

  it("a redemption a year after the investment still out (the file between them not in) is not its return", async () => {
    const { db, close } = await start();
    await bring(db, "fy1.csv", FY1());
    await bring(db, "fy3.csv", FY3());
    const s = await state(db, "2026-03-31");
    // 80010 back against 37000 put in a year earlier is not 43010 of interest
    expect(s.rows.filter((r) => / INTEREST /.test(r))).toEqual([]);
    close();
  });

  it("the overnight fund is bought from the trading ledger, not the fund rails: money in the rails stays there", () => {
    const row = (o: Record<string, unknown>) => ({ accountId: "b", instrumentId: null, quantity: null, price: null, fees: ZERO, taxes: ZERO, currency: "INR", narration: null, raw: null, ...o }) as never;
    const rows = [
      row({ id: "d", type: "DEPOSIT", tradeDate: "2024-03-27", amount: D(5000), raw: { mirrorOf: "bank1" } }),
      row({ id: "o", type: "BUY", tradeDate: "2024-03-28", amount: D(37000), quantity: D(37000), price: D(1), instrumentId: "overnight", raw: { overnight: "investment" } }),
    ];
    const float = fundRailFloat(rows, "2024-03-31", () => "ACH D- INDIAN CLEARING CORP-ZERODHA", (id) => id === "overnight");
    expect(float.toFixed()).toBe("5000");
  });

  it("the units going back to cash are not a fund redemption paid to the bank", async () => {
    const { db, close } = await start();
    const bank = await repo.createAccount(db, { name: "Savings", institution: "Bank", type: "bank", currency: "INR", country: "IN" });
    await bring(db, "fy1.csv", FY1());
    await bring(db, "fy2.csv", FY2());
    await repo.createTransaction(db, { accountId: bank.id, instrumentId: null, type: "DEPOSIT", tradeDate: "2024-04-03", quantity: null, price: null, amount: D(37000), fees: ZERO, taxes: ZERO, currency: "INR", narration: "NEFT CR 000123456789", importBatchId: null });
    await settleRedemptionsPaidToBank(db);
    const s = await state(db, "2025-03-31");
    expect(s.rows.filter((r) => / WITHDRAWAL /.test(r))).toEqual([]);
    expect(s.cash).toBe("51026.4");
    close();
  });

  it("deleting the import that shows the money back (Settings, import.delete) takes the return with it at once", async () => {
    const { db, close } = await start();
    await bring(db, "fy1.csv", FY1());
    await bring(db, "fy2.csv", FY2());
    const second = (await repo.listImportBatches(db)).find((b) => b.filename === "fy2.csv")!;
    await perform(db, "import.delete", { batchId: second.id });
    const s = await state(db, "2025-03-31");
    expect(s.units).toBe("37000");
    expect(s.cash).toBe("13000");
    close();
  });
});
