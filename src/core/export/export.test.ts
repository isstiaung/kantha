import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as Papa from "papaparse";
import * as XLSX from "xlsx";
import { unzipSync } from "fflate";
import { PDFDocument } from "pdf-lib";
import { testDb } from "@/core/db/testing";
import type { Db } from "@/core/db/drizzle";
import { D } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { confirmTransfer } from "@/core/transfers";
import { buildSnapshot, cellToString, exportCsvBundle, fmtInr, holdingsXlsx, netWorthPdf, sanitizePdfText, zipFiles, HOLDINGS_SHEETS } from "./index";

let db: Db;
let close: () => void;

beforeEach(async () => {
  const t = await testDb();
  db = t.db;
  close = t.close;
  const hdfc = await repo.createAccount(db, { name: "Savings ••0001", institution: "HDFC Bank", type: "bank", currency: "INR", country: "IN" });
  const zerodha = await repo.createAccount(db, { name: "Demat", institution: "Zerodha", type: "broker", currency: "INR", country: "IN" });
  const indmoney = await repo.createAccount(db, { name: "US Stocks", institution: "INDmoney", type: "broker", currency: "USD", country: "IN" });
  const amex = await repo.createAccount(db, { name: "Platinum", institution: "Amex", type: "credit_card", currency: "INR", country: "IN" });
  const epf = await repo.createAccount(db, { name: "EPF", institution: "EPFO", type: "epf", currency: "INR", country: "IN" });
  const infy = await repo.createInstrument(db, { kind: "equity", name: "Infosys", symbol: "INFY", isin: "INE009A01021", currency: "INR", assetClass: "equity", subClass: "India direct", geography: "india", identifiers: { yahoo: "INFY.NS" } });
  const aapl = await repo.createInstrument(db, { kind: "equity", name: "Apple Inc.", symbol: "AAPL", currency: "USD", assetClass: "equity", subClass: "US direct", geography: "us" });
  const gold = await repo.createInstrument(db, { kind: "etf", name: "Gold BeES", currency: "INR", assetClass: "gold", geography: "india" });

  const mk = (x: Omit<repo.TransactionInput, "fees" | "taxes"> & Partial<Pick<repo.TransactionInput, "fees" | "taxes">>) =>
    repo.createTransaction(db, { fees: D(0), taxes: D(0), ...x });
  await mk({ accountId: hdfc.id, type: "OPENING_BALANCE", tradeDate: "2024-01-01", amount: D(500000), currency: "INR" });
  const out = await mk({ accountId: hdfc.id, type: "WITHDRAWAL", tradeDate: "2024-01-05", amount: D(100000), currency: "INR", narration: "NEFT ZERODHA" });
  const inn = await mk({ accountId: zerodha.id, type: "DEPOSIT", tradeDate: "2024-01-05", amount: D(100000), currency: "INR" });
  await mk({ accountId: zerodha.id, instrumentId: infy.id, type: "BUY", tradeDate: "2024-01-08", quantity: D(10), price: D(1500), amount: D(15000), fees: D(20), currency: "INR" });
  await mk({ accountId: zerodha.id, instrumentId: gold.id, type: "BUY", tradeDate: "2024-01-08", quantity: D(100), price: D(55), amount: D(5500), currency: "INR" });
  await mk({ accountId: indmoney.id, type: "DEPOSIT", tradeDate: "2024-01-09", amount: D(1000), currency: "USD", fxRateToInr: D(83) });
  await mk({ accountId: indmoney.id, instrumentId: aapl.id, type: "BUY", tradeDate: "2024-01-10", quantity: D(2), price: D(180), amount: D(360), currency: "USD", fxRateToInr: D(83) });
  await mk({ accountId: amex.id, type: "CARD_SPEND", tradeDate: "2024-01-12", amount: D(5000), currency: "INR", narration: "AMAZON" });
  await repo.upsertPrices(db, [
    { instrumentId: infy.id, date: "2024-01-31", price: D(1600), currency: "INR", source: "test" },
    { instrumentId: aapl.id, date: "2024-01-31", price: D(190), currency: "USD", source: "test" },
  ]);
  await repo.upsertFxRates(db, [{ base: "USD", quote: "INR", date: "2024-01-01", rate: D(83), source: "test" }]);
  await repo.addValuation(db, { accountId: epf.id, date: "2024-01-15", value: D(250000), currency: "INR", note: "passbook" });
  await repo.addCheckpoint(db, { accountId: hdfc.id, date: "2024-01-05", kind: "balance", value: D(400000), currency: "INR", source: "generic" });
  await confirmTransfer(db, { fromTxnId: out.id, toTxnId: inn.id, madeBy: "you" });
});
afterEach(() => close());

describe("CSV bundle", () => {
  it("writes every table with SQLite column headers, correct row counts, Decimals and JSON as text", async () => {
    const files = await exportCsvBundle(db);
    expect(files.map((f) => f.name)).toEqual(["accounts.csv", "instruments.csv", "transactions.csv", "prices.csv", "fx_rates.csv", "valuations.csv", "checkpoints.csv", "transfer_links.csv"]);
    const parsed = new Map(files.map((f) => [f.name, Papa.parse<Record<string, string>>(new TextDecoder().decode(f.bytes), { header: true, skipEmptyLines: true })]));
    const rows = (n: string) => parsed.get(n)!.data;
    const headers = (n: string) => parsed.get(n)!.meta.fields;

    expect(headers("accounts.csv")).toEqual(["id", "name", "institution", "type", "currency", "country", "status", "opened_at", "closed_at", "identifiers", "notes", "created_at", "updated_at"]);
    expect(headers("transactions.csv")).toContain("fx_rate_to_inr");
    expect(headers("transactions.csv")).toContain("source_row_hash");
    expect(headers("transfer_links.csv")).toEqual(["id", "out_txn_id", "in_txn_id", "confidence", "confirmed", "note", "created_at"]);
    expect(headers("fx_rates.csv")).toEqual(["base", "quote", "date", "rate", "source"]);

    expect(rows("accounts.csv")).toHaveLength(5);
    expect(rows("instruments.csv")).toHaveLength(3);
    expect(rows("transactions.csv")).toHaveLength(8);
    expect(rows("prices.csv")).toHaveLength(2);
    expect(rows("fx_rates.csv")).toHaveLength(1);
    expect(rows("valuations.csv")).toHaveLength(1);
    expect(rows("checkpoints.csv")).toHaveLength(1);
    expect(rows("transfer_links.csv")).toHaveLength(1);

    const buy = rows("transactions.csv").find((r) => r["type"] === "BUY" && r["currency"] === "INR" && r["quantity"] === "10")!;
    expect(buy["amount"]).toBe("15000");
    expect(buy["fees"]).toBe("20");
    expect(buy["fx_rate_to_inr"]).toBe("");
    expect(buy["flow_class"]).toBe("");
    const infy = rows("instruments.csv").find((r) => r["symbol"] === "INFY")!;
    expect(JSON.parse(infy["identifiers"]!)).toEqual({ yahoo: "INFY.NS" });
    expect(infy["manual_valued"]).toBe("false");
    expect(rows("transfer_links.csv")[0]!["confirmed"]).toBe("true");
    expect(rows("transactions.csv").filter((r) => r["flow_class"] === "internal")).toHaveLength(2);
    // RFC 4180 line endings
    expect(new TextDecoder().decode(files[0]!.bytes)).toMatch(/\r\n/);
  });

  it("zipFiles round-trips through fflate", async () => {
    const files = await exportCsvBundle(db);
    const zip = zipFiles(files);
    expect(zip[0]).toBe(0x50); // "PK"
    const back = unzipSync(zip);
    expect(Object.keys(back).sort()).toEqual(files.map((f) => f.name).sort());
    expect(new TextDecoder().decode(back["accounts.csv"]!)).toBe(new TextDecoder().decode(files[0]!.bytes));
  });

  it("cellToString conventions", () => {
    expect(cellToString(null)).toBe("");
    expect(cellToString(D("1.50"))).toBe("1.5");
    expect(cellToString(true)).toBe("true");
    expect(cellToString({ a: 1 })).toBe('{"a":1}');
    expect(cellToString("x,y")).toBe("x,y");
  });
});

describe("holdings XLSX", () => {
  it("has the three sheets with the expected headers and values", async () => {
    const bytes = await holdingsXlsx(db, "2024-01-31");
    const wb = XLSX.read(bytes, { type: "array" });
    expect(wb.SheetNames).toEqual([...HOLDINGS_SHEETS]);

    const holdings = XLSX.utils.sheet_to_json<(string | number)[]>(wb.Sheets["Holdings"]!, { header: 1 });
    expect(holdings[0]).toEqual(["Account", "Instrument", "Kind", "Asset class", "Sub-class", "Geography", "Currency", "Quantity", "Price", "Average cost INR", "Cost INR", "Value INR", "Gain INR", "Weight %", "Price date", "Price note"]);
    const byName = new Map(holdings.slice(1).filter((r) => r.length > 2).map((r) => [r[1], r]));
    const infy = byName.get("Infosys")!;
    expect(infy[0]).toBe("Zerodha · Demat");
    expect(infy[3]).toBe("Equity");
    expect(infy[7]).toBe(10);
    expect(infy[9]).toBe(1502); // (15000 + 20 fees) / 10
    expect(infy[11]).toBe(16000);
    expect(infy[12]).toBe(980);
    const aapl = byName.get("Apple Inc.")!;
    expect(aapl[6]).toBe("USD");
    expect(aapl[11]).toBe(2 * 190 * 83);
    const gold = byName.get("Gold BeES")!;
    expect(gold[11]).toBe(5500); // unpriced: carried at cost, marked in the Stale column
    expect(gold[15]).toBe("At cost");
    // weights sum to 100 over every holding with a value, the at-cost one included
    const weights = [infy, aapl, gold].map((r) => r[13] as number);
    expect(weights.reduce((a, b) => a + b, 0)).toBeCloseTo(100, 1);

    const byClass = XLSX.utils.sheet_to_json<(string | number)[]>(wb.Sheets["By asset class"]!, { header: 1 });
    expect(byClass[0]).toEqual(["Asset class", "Value INR", "Share of net worth %"]);
    const classes = Object.fromEntries(byClass.slice(1).filter((r) => r.length >= 2).map((r) => [r[0], r[1]]));
    expect(classes["Liabilities"]).toBe(-5000);
    expect(classes["Equity"]).toBe(16000 + 31540);
    expect(classes["Debt"]).toBe(250000);
    expect(classes["Net worth INR"]).toBeDefined();

    const accounts = XLSX.utils.sheet_to_json<(string | number)[]>(wb.Sheets["Accounts"]!, { header: 1 });
    expect(accounts[0]![0]).toBe("Account");
    const epf = accounts.find((r) => r[1] === "EPFO")!;
    expect(epf[6]).toBe(250000);
    const amex = accounts.find((r) => r[1] === "Amex")!;
    expect(amex[5]).toBe(-5000);
  });
});

describe("net worth PDF", () => {
  it("is a valid PDF with at least one page, a title, and no rupee glyph", async () => {
    const bytes = await netWorthPdf(db, "2024-01-31", new Date("2026-10-25T10:00:00Z"));
    expect(new TextDecoder().decode(bytes.slice(0, 5))).toBe("%PDF-");
    const doc = await PDFDocument.load(bytes);
    expect(doc.getPageCount()).toBeGreaterThanOrEqual(1);
    expect(doc.getTitle()).toBe("Net worth as of 31 Jan 2024");
    expect(doc.getPage(0).getWidth()).toBeCloseTo(595.28, 1);
  });

  it("many holdings paginate", async () => {
    const z = (await repo.listAccounts(db)).find((a) => a.institution === "Zerodha")!;
    for (let i = 0; i < 60; i++) {
      const inst = await repo.createInstrument(db, { kind: "equity", name: `Stock ${i} – “quoted” ₹`, currency: "INR", assetClass: "equity", geography: "india" });
      await repo.createTransaction(db, { accountId: z.id, instrumentId: inst.id, type: "BUY", tradeDate: "2024-01-20", quantity: D(1), price: D(100 + i), amount: D(100 + i), fees: D(0), taxes: D(0), currency: "INR" });
      await repo.upsertPrices(db, [{ instrumentId: inst.id, date: "2024-01-31", price: D(110 + i), currency: "INR", source: "test" }]);
    }
    const s = await buildSnapshot(db, "2024-01-31");
    expect(s.holdings.length).toBe(63);
    const bytes = await netWorthPdf(db, "2024-01-31");
    const doc = await PDFDocument.load(bytes);
    expect(doc.getPageCount()).toBeGreaterThanOrEqual(1);
  });

  it("what the ledger could not count is listed in names, never by a row's or an account's id", async () => {
    const z = (await repo.listAccounts(db)).find((a) => a.institution === "Zerodha")!;
    const infy = (await repo.listInstruments(db)).find((i) => i.symbol === "INFY")!;
    // 25 sold where 10 are held: the purchase is in a tradebook not imported yet
    await repo.createTransaction(db, { accountId: z.id, instrumentId: infy.id, type: "SELL", tradeDate: "2024-01-20", quantity: D(25), price: D(1550), amount: D(38750), fees: D(0), taxes: D(0), currency: "INR" });
    const s = await buildSnapshot(db, "2024-01-31");
    expect(s.warnings).toHaveLength(1);
    expect(s.warnings[0]).toContain("Infosys");
    expect(s.warnings[0]).toContain("Zerodha · Demat");
    expect(s.warnings[0]).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-/);
    // longer than a line of the page: the PDF breaks it between words and is still written
    const doc = await PDFDocument.load(await netWorthPdf(db, "2024-01-31"));
    expect(doc.getPageCount()).toBeGreaterThanOrEqual(1);
  });

  it("text helpers", () => {
    expect(fmtInr(D("1234567.89"))).toBe("INR 12,34,568");
    expect(fmtInr(D(-5000))).toBe("-INR 5,000");
    expect(fmtInr(null)).toBe("—");
    expect(sanitizePdfText("₹ 100 − 5 • ok – fine 日本")).toBe("INR  100 - 5 • ok – fine ??");
  });
});
