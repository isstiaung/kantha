// INDmoney's US stocks "Trades Report" (XLSX): read into the US stocks account in USD, its summary block checked, orders that
// never happened noted and not booked. The fixture is synthetic, in the real report's layout.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import * as XLSX from "xlsx";
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { buildPositions } from "@/core/engine/positions";
import * as repo from "@/core/repo";
import { detectAll } from "../bespoke/registry";
import { countBy, fixtureBytes, sumAmounts } from "../bespoke/testing";
import { isUnreadNote, planFolder, runFolderPlan, RunPasswords } from "../folder";
import { indmoneyUsTrades } from "./usTrades";

const FILE = "us_trades_like.xlsx";
const bytes = fixtureBytes("indmoney", FILE);
const parse = (b: Uint8Array = bytes, filename = FILE) => indmoneyUsTrades.parse({ filename, bytes: b }, { accountCurrency: "INR" });

/** The fixture with some cells changed: `edits` maps an A1 address to its new value. */
function variant(edits: Record<string, string | number>): Uint8Array {
  const wb = XLSX.read(bytes, { type: "array" });
  const ws = wb.Sheets[wb.SheetNames[0]!]!;
  for (const [addr, v] of Object.entries(edits)) ws[addr] = typeof v === "number" ? { t: "n", v } : { t: "s", v };
  return new Uint8Array(XLSX.write(wb, { type: "array", bookType: "xlsx" }) as ArrayBuffer);
}

describe("INDmoney US stocks trades report", () => {
  it("reads every filled trade in USD with its commission as fees; the cancelled order is noted, not booked", async () => {
    const r = await parse();
    expect(r.warnings).toEqual(['Row 9: status "CANCELLED"; skipped (BUY 2 XMPL on 2024-05-10 was not executed)']);
    expect(r.warnings.filter(isUnreadNote)).toEqual([]);
    expect(r.checkpoints).toEqual([]);
    expect(countBy(r.rows)).toEqual({ SELL: 1, BUY: 5 });
    expect(
      r.rows.map((x) => [x.tradeDate, x.type, x.instrumentRef?.symbol, x.quantity!.toFixed(), x.price!.toFixed(), x.amount.toFixed(), x.fees.toFixed(), x.currency]),
    ).toEqual([
      ["2024-06-20", "SELL", "DEMO", "0.5", "455.5", "227.75", "0.25", "USD"],
      // stored as the double 0.30000000000000004: the binary rounding is dropped
      ["2024-03-05", "BUY", "SMPL", "0.1", "3", "0.3", "0", "USD"],
      ["2024-02-01", "BUY", "EXFD", "1.2345", "200", "246.9", "0.15", "USD"],
      // two identical fills on one day both stand (the hash numbers them)
      ["2024-01-16", "BUY", "SMPL", "3", "1.234", "3.702", "0.05", "USD"],
      ["2024-01-16", "BUY", "SMPL", "3", "1.234", "3.702", "0.05", "USD"],
      ["2024-01-15", "BUY", "DEMO", "1", "410", "410", "0.2", "USD"],
    ]);
    expect(r.rows[0]!.narration).toBe("SELL 0.5 DEMO @ 455.5 USD");
    expect(r.rows[0]!.raw).toMatchObject({ Ticker: "DEMO", Side: "Sell", Status: "FILLED", Broker: "INDMONEY GLOBAL" });
    expect(sumAmounts(r.rows, "BUY").toFixed()).toBe("664.604");
    expect(r.instrumentsSeen).toEqual([{ symbol: "DEMO" }, { symbol: "SMPL" }, { symbol: "EXFD" }]);
    expect(r.accountHints).toEqual([{ institution: "INDmoney", accountType: "broker", currency: "USD" }]);
    // trades only: never the account's statement of its cash
    expect(indmoneyUsTrades.cashMovements).toBe(false);
  });

  it("checks the summary block: the filled trades or every trade listed must make its count and totals", async () => {
    // the report counting the cancelled order too (7 trades, its 100.2 in the buys, its 0.1 in the commission)
    const all = await parse(variant({ B1: 7, B2: 764.804, B4: 0.8 }));
    expect(all.warnings.filter(isUnreadNote)).toEqual([]);
    // a trade the reader did not get: the file is left to be imported by hand
    const short = await parse(variant({ B1: 8 }));
    expect(short.warnings.filter(isUnreadNote)).toEqual([
      "The trades read (6 trades, buys $664.60, sells $227.75, commission $0.70; 7 trades, buys $764.80, sells $227.75, commission $0.80 with those not executed) are not the report's own total (8 trades, buys $664.60, sells $227.75, commission $0.70): a row was not read",
    ]);
    const sells = await parse(variant({ B3: 227.7 }));
    expect(sells.warnings.filter(isUnreadNote)).toHaveLength(1);
    // within a cent is the same total; a figure that cannot be read is a line not read
    expect((await parse(variant({ B2: 664.6089 }))).warnings.filter(isUnreadNote)).toEqual([]);
    expect((await parse(variant({ B4: "n/a" }))).warnings.filter(isUnreadNote)).toEqual(['The summary\'s "Total Commission ($)" could not be read, so the trades read cannot be checked against it']);
  });

  it("a status, a side or a figure it does not know is a line not read; a disclaimer line is not", async () => {
    const pending = await parse(variant({ H10: "PENDING" }));
    expect(pending.warnings.filter(isUnreadNote)).toContain('Row 10: status "PENDING" not understood; skipped');
    const blank = await parse(variant({ H10: "" }));
    expect(blank.warnings.filter(isUnreadNote)).toContain('Row 10: status "" not understood; skipped');
    const side = await parse(variant({ C10: "Short" }));
    expect(side.warnings.filter(isUnreadNote)).toContain('Row 10: unknown side "Short"; skipped');
    const qty = await parse(variant({ D10: "abc" }));
    expect(qty.warnings.filter(isUnreadNote)[0]).toMatch(/^Row 10: could not read the trade/);
    const fee = await parse(variant({ G10: "x" }));
    expect(fee.warnings.filter(isUnreadNote)[0]).toMatch(/^Row 10: could not read the trade .*commission "x"/);
    expect((await parse(variant({ A10: "not a date" }))).warnings.filter(isUnreadNote)).toContain('Row 10: unparsable date "not a date"; skipped');
    // the other trades are read as before
    for (const r of [pending, side, qty]) expect(r.rows).toHaveLength(5);
  });
});

describe("which reader claims the trades report", () => {
  const FIXTURES = join(process.cwd(), "fixtures");
  const walk = (dir: string): string[] => readdirSync(dir).flatMap((n) => (statSync(join(dir, n)).isDirectory() ? walk(join(dir, n)) : [join(dir, n)]));

  it("this reader alone", async () => {
    const all = await detectAll({ filename: FILE, bytes });
    expect(all.map((d) => [d.parser.id, d.confidence])).toEqual([["indmoney_us_trades", 1]]);
    // named by its broker column alone (a file name may be digits only): still this reader's
    const unnamed = await detectAll({ filename: "1234567_ALL_20200101_20261130_v13.xlsx", bytes });
    expect(unnamed.map((d) => d.parser.id)).toEqual(["indmoney_us_trades"]);
  });

  it("claims no other fixture", async () => {
    const claimed: string[] = [];
    for (const p of walk(FIXTURES)) {
      if (!/\.(csv|xlsx?|pdf)$/i.test(p) || p.endsWith(FILE)) continue;
      const score = await indmoneyUsTrades.detect({ filename: p.split("/").pop()!, bytes: new Uint8Array(readFileSync(p)) }).catch(() => 0);
      if (score > 0) claimed.push(relative(FIXTURES, p));
    }
    expect(claimed).toEqual([]);
  });

  it("a dollar trades table that says nothing of INDmoney is not claimed", async () => {
    const wb = XLSX.read(bytes, { type: "array" });
    const ws = wb.Sheets[wb.SheetNames[0]!]!;
    for (const a of ["A1", "A2", "A3", "A4", "B1", "B2", "B3", "B4"]) delete ws[a];
    for (let r = 8; r <= 14; r++) ws[`I${r}`] = { t: "s", v: "OTHER BROKER" };
    const plain = new Uint8Array(XLSX.write(wb, { type: "array", bookType: "xlsx" }) as ArrayBuffer);
    expect(await indmoneyUsTrades.detect({ filename: "trades.xlsx", bytes: plain })).toBe(0);
  });
});

describe("the trades report in the folder import", () => {
  const path = join(process.cwd(), "fixtures", "indmoney", FILE);
  const entries = [{ path, relPath: `us/${FILE}` }];
  const passwords = () => new RunPasswords(async () => null);

  it("is planned into the INDmoney US stocks account (USD) and imported there", async () => {
    const { db } = await testDb();
    const read = async (p: string) => new Uint8Array(readFileSync(p));
    const plan = await planFolder(db, entries, { read, passwords: passwords() });
    expect(plan.lines).toHaveLength(1);
    const line = plan.lines[0]!;
    expect(line.file.reader).toMatchObject({ kind: "parser", id: "indmoney_us_trades" });
    expect(line.target).toMatchObject({ kind: "new", account: { institution: "INDmoney", name: "US Stocks", type: "broker", currency: "USD" } });
    // the cancelled order is a line read and not booked: the file still imports from the folder
    expect(line.status).toBe("new");

    const r = await runFolderPlan(db, plan.lines, { read });
    expect(r).toMatchObject({ done: 1, failed: [] });
    const [account] = (await repo.listAccounts(db)).filter((a) => a.institution === "INDmoney");
    expect(account).toMatchObject({ name: "US Stocks", currency: "USD" });
    const rows = (await repo.allTransactions(db)).filter((t) => t.accountId === account!.id);
    expect(rows.filter((t) => t.type === "BUY" || t.type === "SELL")).toHaveLength(6);
    const instruments = new Map((await repo.listInstruments(db)).map((i) => [i.id, i]));
    for (const i of instruments.values()) expect(i).toMatchObject({ currency: "USD", geography: "us", kind: "equity" });
    const held = buildPositions(rows).map((p) => [p.instrumentId === null ? `cash ${p.currency}` : instruments.get(p.instrumentId)!.symbol, p.quantity.toFixed()]);
    // no wallet funding in the report: the cash is what the trades leave, as with a broker's tradebook alone
    expect(Object.fromEntries(held)).toEqual({ DEMO: "0.5", SMPL: "6.1", EXFD: "1.2345", "cash USD": "-437.554" });

    // a second plan finds it imported
    const again = await planFolder(db, entries, { read, passwords: passwords() });
    expect(again.lines.map((l) => l.status)).toEqual(["imported"]);
  }, 60_000);

  it("a report whose summary its trades do not make is left to be imported by hand", async () => {
    const { db } = await testDb();
    const short = variant({ B1: 8 });
    const plan = await planFolder(db, entries, { read: async () => short, passwords: passwords() });
    expect(plan.lines.map((l) => l.status)).toEqual(["by_hand"]);
    expect(plan.lines[0]!.detail).toMatch(/not the report's own total/);
  }, 60_000);
});
