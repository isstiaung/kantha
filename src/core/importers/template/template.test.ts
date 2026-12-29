// A record kept by hand in the app's CSV template. Fixtures: fixtures/template/my_trades_like.csv (synthetic) and
// templates built here.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Db } from "@/core/db/drizzle";
import { testDb } from "@/core/db/testing";
import { buildPositionBook, instrumentKey } from "@/core/engine/positions";
import { D, ZERO } from "@/core/model/decimal";
import { REFERENCE } from "@/core/model/reference";
import * as repo from "@/core/repo";
import { openItems } from "@/core/settle/items";
import { suggestTransfers } from "@/core/transfers";
import { t } from "@/strings";
import { detectAll } from "../bespoke/registry";
import { brief } from "../readerFixtures";
import { isUnreadNote, planFolder, runFolderPlan, RunPasswords } from "../folder";
import { afterStatements, commitStatement, readStatement, type Reader } from "../statementImport";
import { COLUMN_HEADERS, TEMPLATE_COLUMNS, manualTemplate, templateCsv } from "./template";

const FIXTURE = join(process.cwd(), "fixtures", "template", "my_trades_like.csv");
const bytesOf = (text: string) => new TextEncoder().encode(text);
const fixture = () => ({ filename: "my_trades_like.csv", bytes: new Uint8Array(readFileSync(FIXTURE)) });
const demat = { institution: "ExampleX", name: "Demat", type: "broker" as const };

describe("the CSV template reader", () => {
  it("is claimed by its header alone, before any other reader; the downloaded template is one", async () => {
    const all = await detectAll(fixture());
    expect(all[0]).toMatchObject({ parser: { id: "manual_template" }, confidence: 0.97 });
    expect(await manualTemplate.detect({ filename: "blank.csv", bytes: bytesOf(templateCsv()) })).toBe(0.97);
    // the blank template reads as nothing at all: its examples are commented out
    const blank = await manualTemplate.parse({ filename: "blank.csv", bytes: bytesOf(templateCsv()) }, { accountCurrency: "INR" });
    expect([blank.rows.length, blank.warnings, blank.accountHints ?? []]).toEqual([0, [], []]);
    expect(await manualTemplate.detect({ filename: "x.csv", bytes: bytesOf("Date,Narration,Amount\n2020-01-01,x,1\n") })).toBe(0);
  });

  it("reads a date a spreadsheet app shortened to DD/MM/YY like the full one", async () => {
    const csv = (d: string) => bytesOf(`date,account,type,asset,quantity,price,amount,currency,fee,fee_in,note\n${d},ExampleX · Demat,deposit,INR,,,500,INR,,,\n`);
    const short = await manualTemplate.parse({ filename: "a.csv", bytes: csv("28/02/22") }, { accountCurrency: "INR" });
    const full = await manualTemplate.parse({ filename: "a.csv", bytes: csv("2022-02-28") }, { accountCurrency: "INR" });
    expect(short.rows.map((r) => r.tradeDate)).toEqual(["2022-02-28"]);
    expect(short.rows.map((r) => r.tradeDate)).toEqual(full.rows.map((r) => r.tradeDate));
  });

  it("names each account it covers", async () => {
    const r = await manualTemplate.parse(fixture(), { accountCurrency: "INR" });
    expect(r.accountHints).toEqual([
      { institution: "ExampleX", name: "Demat", accountType: "broker", part: "ExampleX · Demat" },
      { institution: "ExampleY", name: "US shares", accountType: "broker", part: "ExampleY · US shares" },
    ]);
  });

  it("one account's part: money in, shares bought and sold with a charge; rows to fill said", async () => {
    const r = await manualTemplate.parse(fixture(), { accountCurrency: "INR", account: demat, part: "ExampleX · Demat" });
    expect(r.rows.map(brief)).toEqual([
      { date: "2023-03-14", type: "DEPOSIT", sym: null, qty: null, price: null, amount: "16000", fees: "0", taxes: "0", ccy: "INR", at: null },
      { date: "2023-03-14", type: "BUY", sym: "SAMPLE", qty: "200", price: "80", amount: "16000", fees: "0", taxes: "0", ccy: "INR", at: null },
      { date: "2023-04-21", type: "SELL", sym: "SAMPLE", qty: "50", price: "90", amount: "4500", fees: "12.5", taxes: "0", ccy: "INR", at: null },
    ]);
    expect(r.rows.map((x) => x.narration)).toEqual(["INR deposit 16000 · UPI to the broker", "BUY 200 SAMPLE @ 80 INR · first lot", "SELL 50 SAMPLE @ 90 INR · order 1"]);
    expect(r.rows[0]!.raw).toMatchObject({ line: "3", note: "UPI to the broker", "My column": "x" });
    expect(r.toFill).toEqual([
      "row 7 (2023-06-08 buy OTHER): quantity missing: write how many OTHER were bought, or the price per OTHER in INR beside the amount",
      "row 8 (05/07/2023 buy 10 OTHER): price missing: write the price per OTHER or the amount paid, in INR",
      "row 14 (2024-05-06 buy 1 AAPL): account missing: write the account, as Institution · Name",
    ]);
    expect(r.instrumentsSeen).toEqual([{ symbol: "SAMPLE", kind: "equity", currency: "INR" }]);
    // the rows to fill hold nothing back: the folder imports the file (its notes name no line the reader could not read)
    expect(r.warnings.filter(isUnreadNote)).toEqual([]);
    expect(r.checkpoints).toEqual([]);
  });

  it("another part: units in kind, a reward, a sale with its fee, money out; a bad type and a row with no account said", async () => {
    const r = await manualTemplate.parse(fixture(), { accountCurrency: "USD", account: { institution: "ExampleY", name: "US shares", type: "broker" }, part: "ExampleY · US shares" });
    expect(r.rows.map(brief)).toEqual([
      { date: "2024-02-05", type: "DEPOSIT", sym: "AAPL", qty: "5", price: null, amount: "0", fees: "0", taxes: "0", ccy: "USD", at: null },
      { date: "2024-02-19", type: "REWARD", sym: "AAPL", qty: "0.1", price: null, amount: "0", fees: "0", taxes: "0", ccy: "USD", at: null },
      { date: "2024-03-11", type: "SELL", sym: "AAPL", qty: "2", price: "180", amount: "360", fees: "1.5", taxes: "0", ccy: "USD", at: null },
      { date: "2024-04-02", type: "WITHDRAWAL", sym: null, qty: null, price: null, amount: "300", fees: "0", taxes: "0", ccy: "USD", at: null },
    ]);
    expect(r.rows[0]!.raw.transfer).toBe("in");
    expect(r.toFill).toEqual([
      `row 13 (2024-04-16 gift 1 AAPL): the type "gift" is not one of ${t("imports.template.types")}: write one of them`,
    ]);
  });

  it("on the Import page (no part): the account's own rows, by its name or its institution", async () => {
    const r = await manualTemplate.parse(fixture(), { accountCurrency: "INR", account: { institution: "examplex", name: "Main", type: "broker" } });
    expect(r.rows).toEqual([]);
    expect(r.warnings[0]).toBe("None of its rows is for examplex · Main: the accounts it names are ExampleX · Demat, ExampleY · US shares");
    const own = await manualTemplate.parse(fixture(), { accountCurrency: "INR", account: { institution: "examplex", name: "demat", type: "broker" } });
    expect(own.rows.length).toBe(3);
  });

  it("any two of quantity, price and amount give the third", async () => {
    const csv = ["date,account,type,asset,quantity,price,amount,currency", "2022-10-11,ExampleX,buy,SAMPLE,,81.5,8150,INR", "2022-10-20,ExampleX,buy,OTHER,2,,40,INR", ""].join("\n");
    const r = await manualTemplate.parse({ filename: "t.csv", bytes: bytesOf(csv) }, { accountCurrency: "INR", account: demat, part: "ExampleX" });
    expect(r.rows.map((x) => [x.type, x.instrumentRef?.symbol, x.quantity?.toFixed(), x.price?.toFixed(), x.amount.toFixed()])).toEqual([
      ["BUY", "SAMPLE", "100", "81.5", "8150"],
      ["BUY", "OTHER", "2", "20", "40"],
    ]);
    expect(r.toFill).toBeUndefined();
  });

  it("a currency the app does not know is said, for every type of row, and nothing of the row is booked", async () => {
    const parse = (rows: string[]) =>
      manualTemplate.parse({ filename: "t.csv", bytes: bytesOf(["date,account,type,asset,quantity,price,amount,currency,fee,fee_in", ...rows, ""].join("\n")) }, { accountCurrency: "INR", account: demat, part: "ExampleX" });
    const typed = ["buy,SAMPLE,10,80,", "sell,SAMPLE,10,80,", "deposit,,,,500", "withdraw,SAMPLE,10,,", "fee,,,,20", "income,,,,20", "dividend,SAMPLE,,,20", "transfer_in,SAMPLE,10,,"];
    const r = await parse(typed.map((row) => `2024-01-02,ExampleX,${row},INRR,,`));
    expect([r.rows, r.instrumentsSeen]).toEqual([[], []]);
    expect(r.toFill).toHaveLength(typed.length);
    expect(r.toFill![0]).toBe('row 2 (2024-01-02 buy 10 SAMPLE): the currency "INRR" is not one the app knows: write a currency such as INR or USD');
    for (const line of r.toFill!) expect(line).toContain('the currency "INRR" is not one the app knows');
    // the fee's own column, and a currency only the account is kept in
    const fees = await parse(["2024-01-02,ExampleX,buy,SAMPLE,10,80,,INR,5,INRR", "2024-01-02,ExampleX,buy,OTHER,10,80,,INR,5,usd", "2024-01-03,ExampleX,withdraw,OTHER,8,,,INR,0.5,OTHER"]);
    expect(fees.toFill).toEqual(['row 2 (2024-01-02 buy 10 SAMPLE): the fee is in "INRR", which is not a currency the app knows: write a currency such as INR or USD']);
    expect(fees.rows.map((x) => [x.type, x.instrumentRef?.symbol ?? null, x.quantity?.toFixed() ?? null, x.amount.toFixed(), x.currency])).toEqual([
      ["BUY", "OTHER", "10", "800", "INR"],
      ["FEE", null, null, "5", "USD"],
      ["WITHDRAWAL", "OTHER", "8", "0", "INR"],
      ["FEE", "OTHER", "0.5", "0", "INR"],
    ]);
    const taka = await manualTemplate.parse({ filename: "t.csv", bytes: bytesOf("date,account,type,asset,quantity,price,amount,currency\n2024-01-02,ExampleX,deposit,,,,500,\n") }, { accountCurrency: "BDT", account: demat, part: "ExampleX" });
    expect(taka.rows.map((x) => [x.amount.toFixed(), x.currency])).toEqual([["500", "BDT"]]);
  });

  it("a new asset is added as a share; one made beforehand with the same symbol and currency takes the file's rows as the kind it is", async () => {
    const { db, close } = await testDb();
    const account = await repo.createAccount(db, { institution: "ExampleX", name: "Demat", type: "broker", currency: "INR", country: "IN" });
    await repo.createInstrument(db, { kind: "mf", name: "Sample Debt Fund", symbol: "SAMPLEDEBT", currency: "INR", assetClass: "debt", geography: "india" });
    const csv = ["date,account,type,asset,quantity,price,amount,currency", "2024-01-02,ExampleX,buy,sampledebt,100,12,,INR", "2024-01-02,ExampleX,buy,SAMPLE,10,80,,INR", ""].join("\n");
    await importInto(db, account.id, "own.csv", bytesOf(csv), templateReader, "ExampleX");
    expect((await repo.listInstruments(db)).map((i) => [i.symbol, i.kind, i.assetClass]).sort()).toEqual([["SAMPLE", "equity", "equity"], ["SAMPLEDEBT", "mf", "debt"]]);
    close();
  });

  it("the same rows from an XLSX saved by a spreadsheet", async () => {
    const { csvToXlsx } = await import("../bespoke/testing");
    const xlsx = { filename: "my_trades_like.xlsx", bytes: csvToXlsx(fixture().bytes) };
    const a = await manualTemplate.parse(fixture(), { accountCurrency: "INR", account: demat, part: "ExampleX · Demat" });
    const b = await manualTemplate.parse(xlsx, { accountCurrency: "INR", account: demat, part: "ExampleX · Demat" });
    expect(b.rows.map(brief)).toEqual(a.rows.map(brief));
  });
});

describe("time and reference", () => {
  const REF = COLUMN_HEADERS.reference;
  const CSV = [
    `date,account,type,asset,quantity,price,amount,currency,fee,fee_in,note,time,${REF}`,
    "2024-01-02,ExampleX,buy,SAMPLE,10,100,,INR,,,second,18:00,T2",
    "2024-01-02,ExampleX,buy,OTHER,100,80,,INR,,,first,09:30,T1",
    "2024-01-02,ExampleX,buy,OTHER,100,80,,INR,,,the same again,09:30,T1",
    "2024-01-02,ExampleX,buy,THIRD,1,1000,,INR,,,no time,,",
    "2024-01-03,ExampleX,transfer_out,SAMPLE,10,,,,,,to my other demat,10:00,MOVE1234567",
    "2024-01-03,ExampleZ · Demat,transfer_in,SAMPLE,10,,,,,,from ExampleX,10:20,MOVE1234567",
    "2024-01-04,ExampleX,buy,SAMPLE,10,1,,INR,,,,25:00,",
    "",
  ].join("\n");
  it("time orders the day (untimed first) and is kept as the instant in India; a repeated reference is read once; a bad time is said", async () => {
    const r = await manualTemplate.parse({ filename: "t.csv", bytes: bytesOf(CSV) }, { accountCurrency: "INR", account: demat, part: "ExampleX" });
    expect(r.rows.map((x) => [x.tradeDate, x.tradeAt ?? null, x.type, x.instrumentRef?.symbol, x.raw[REFERENCE.key] ?? null])).toEqual([
      ["2024-01-02", null, "BUY", "THIRD", null],
      ["2024-01-02", "2024-01-02T04:00:00Z", "BUY", "OTHER", "T1"],
      ["2024-01-02", "2024-01-02T12:30:00Z", "BUY", "SAMPLE", "T2"],
      ["2024-01-03", "2024-01-03T04:30:00Z", "WITHDRAWAL", "SAMPLE", "MOVE1234567"],
    ]);
    expect(r.warnings).toContain(`row 4 (2024-01-02 buy 100 OTHER) repeats row 3 (the same ${REF} T1, type, asset and quantity): read once`);
    expect(r.toFill).toEqual(['row 8 (2024-01-04 buy 10 SAMPLE): the time "25:00" is not HH:MM: write the time as HH:MM, or leave it empty']);
    expect(r.warnings.filter(isUnreadNote)).toEqual([]);
    // the downloaded template has both columns
    expect(templateCsv().split("\n")[0]).toBe(TEMPLATE_COLUMNS.map((c) => COLUMN_HEADERS[c]).join(","));
  });

  it("units moved out of one account and into another under one reference carry their lots; a second file listing a reference already in adds nothing", async () => {
    const { db, close } = await testDb();
    const w = await repo.createAccount(db, { institution: "ExampleX", name: "Demat", type: "broker", currency: "INR", country: "IN" });
    const l = await repo.createAccount(db, { institution: "ExampleZ", name: "Demat", type: "broker", currency: "INR", country: "IN" });
    await importInto(db, l.id, "my-trades.csv", bytesOf(CSV), templateReader, "ExampleZ · Demat");
    await importInto(db, w.id, "my-trades.csv", bytesOf(CSV), templateReader, "ExampleX");
    const inst = new Map((await repo.listInstruments(db)).map((i) => [i.symbol, i]));
    const book = buildPositionBook(await repo.allTransactions(db), "2024-01-05");
    expect(book.get(instrumentKey(l.id, inst.get("SAMPLE")!.id))!.lots.map((x) => [x.date, x.quantity.toFixed(), x.costInr?.toFixed()])).toEqual([["2024-01-02", "10", "1000"]]);
    // another file, the same purchase with another note: the transaction is already in
    const others = async () => (await repo.allTransactions(db)).filter((t) => t.accountId === w.id && t.type === "BUY" && t.instrumentId === inst.get("OTHER")!.id).length;
    expect(await others()).toBe(1);
    const more = [`date,account,type,asset,quantity,price,amount,currency,note,time,${REF}`, "2024-01-02,ExampleX,buy,OTHER,100,80,,INR,from the order e-mail,09:30,t1", ""].join("\n");
    const out = await importInto(db, w.id, "more.csv", bytesOf(more), templateReader, "ExampleX");
    expect(out.nothingNew).toBe(true);
    expect(await others()).toBe(1);
    close();
  }, 60_000);

  it("money with a reference another account's row prints is one transfer: Transfers says so", async () => {
    const { db, close } = await testDb();
    const { suggestTransfers } = await import("@/core/transfers");
    const bank = await repo.createAccount(db, { institution: "HDFC", name: "Savings", type: "bank", currency: "INR", country: "IN" });
    const w = await repo.createAccount(db, { institution: "ExampleX", name: "Demat", type: "broker", currency: "INR", country: "IN" });
    await repo.createTransaction(db, { accountId: bank.id, instrumentId: null, type: "WITHDRAWAL", tradeDate: "2024-01-02", quantity: null, price: null, amount: D(5000), fees: ZERO, taxes: ZERO, currency: "INR", narration: "IMPS/ABCD0001XYZ9/someone", notes: null, importBatchId: null, raw: {} });
    const csv = [`date,account,type,asset,quantity,price,amount,currency,${REF}`, "2024-01-03,ExampleX,deposit,INR,,,5000,INR,ABCD0001XYZ9", ""].join("\n");
    await importInto(db, w.id, "my-trades.csv", bytesOf(csv), templateReader, "ExampleX");
    const s = (await suggestTransfers(db)).find((x) => x.from.accountId === bank.id && x.to.accountId === w.id);
    expect(s?.hints).toContain("both carry the reference …XYZ9");
    close();
  }, 60_000);
});

// -- With the ledger -----------------------------------------------------------------------------------------------------------

const templateReader: Reader = { kind: "parser", id: manualTemplate.id, label: manualTemplate.label, parser: manualTemplate };

async function importInto(db: Db, accountId: string, name: string, bytes: Uint8Array, reader: Reader, part?: string) {
  const account = (await repo.getAccount(db, accountId))!;
  const read = await readStatement({ filename: name, bytes, sha256: `${name}:${bytes.length}`, day: "2024-07-01" }, reader, account, part);
  const out = await commitStatement(db, account, read);
  await afterStatements(db, account, { committed: out.commit !== null, pick: { files: [{ name, rows: read.rows }], committed: out.commit !== null } });
  return out;
}

async function ledger(db: Db, accountId: string) {
  const symbols = new Map((await repo.listInstruments(db)).map((i) => [i.id, i.symbol]));
  return (await repo.allTransactions(db))
    .filter((t) => t.accountId === accountId)
    .map((t) => [t.tradeDate, t.type, t.instrumentId ? symbols.get(t.instrumentId) : null, t.quantity?.toFixed() ?? null, t.amount.toFixed(), t.fees.toFixed(), t.currency, t.fxRateToInr?.toFixed() ?? null, t.narration].join("|"))
    .sort();
}

describe("the template on the ledger", () => {
  it("Import a folder: each account of the file placed (an existing one by its institution, a new one as named); the rows to fill on To settle until a later version fills them", async () => {
    const { db, close } = await testDb();
    const hdfc = await repo.createAccount(db, { institution: "HDFC", name: "Savings", type: "bank", currency: "INR", country: "IN" });
    await repo.createAccount(db, { institution: "ExampleX", name: "Main", type: "broker", currency: "INR", country: "IN" });
    // the bank's side of the payment, on the day
    await repo.createTransaction(db, { accountId: hdfc.id, instrumentId: null, type: "WITHDRAWAL", tradeDate: "2023-03-14", quantity: null, price: null, amount: D(16000), fees: ZERO, taxes: ZERO, currency: "INR", narration: "UPI/broker", notes: null, importBatchId: null, raw: {} });
    let content = readFileSync(FIXTURE, "utf8");
    const files = new Map<string, Uint8Array>();
    const read = async (p: string) => files.get(p)!;
    const run = async () => {
      files.set("/s/shares/my-trades.csv", bytesOf(content));
      const plan = await planFolder(db, [{ path: "/s/shares/my-trades.csv", relPath: "shares/my-trades.csv" }], { read, passwords: new RunPasswords(async () => null), fileDay: async () => (content.includes("2023-06-08,ExampleX · Demat,buy,OTHER,20") ? "2024-06-04" : "2024-06-03") });
      const r = await runFolderPlan(db, plan.lines, { read });
      expect(r.failed).toEqual([]);
      return plan;
    };
    const plan = await run();
    expect(plan.lines.map((l) => [l.hint?.part, l.status, l.target.kind === "new" || l.target.kind === "existing" ? `${l.target.kind} ${l.target.account.institution} · ${l.target.account.name} ${l.target.account.type}` : l.target.kind])).toEqual([
      ["ExampleX · Demat", "new", "existing ExampleX · Main broker"],
      ["ExampleY · US shares", "new", "new ExampleY · US shares broker"],
    ]);
    const main = (await repo.listAccounts(db)).find((a) => a.name === "Main")!;
    const items = async () => (await openItems(db, "2025-01-15")).filter((i) => i.id.startsWith("doubt:template-fill:")).map((i) => [i.title, i.detail.split(": ").slice(1, 3).join(": ")]);
    expect((await items()).map((x) => x[0]).sort()).toEqual(["my-trades.csv: 1 row for ExampleY · US shares to fill in", "my-trades.csv: 3 rows for ExampleX · Main to fill in"]);
    // the rupees into the account pair with the bank's payment, as any statement's deposit does
    const pairs = (await suggestTransfers(db)).map((s) => [s.from.accountId === hdfc.id, s.to.accountId === main.id, s.to.amount.toFixed()]);
    expect(pairs).toContainEqual([true, true, "16000"]);

    // the two rows of ExampleX filled in and imported again: only they are new; To settle no longer asks for them
    const own = async () => (await repo.allTransactions(db)).filter((t) => t.accountId === main.id && t.sourceRowHash !== null).length;
    const before = await own();
    content = content.replace("2023-06-08,ExampleX · Demat,buy,OTHER,,260", "2023-06-08,ExampleX · Demat,buy,OTHER,20,260").replace("05/07/2023,ExampleX · Demat,buy,OTHER,10,,", "05/07/2023,ExampleX · Demat,buy,OTHER,10,300,");
    const again = await run();
    expect(again.lines.map((l) => [l.hint?.part, l.status, l.detail])).toEqual([
      ["ExampleX · Demat", "new", "replaces the import of my-trades.csv of 3 Jun 2024"],
      ["ExampleY · US shares", "nothing_new", "every one of its 4 rows is already imported"],
    ]);
    expect(await own()).toBe(before + 2);
    expect((await items()).map((x) => x[0])).toEqual(["my-trades.csv: 1 row for ExampleX · Main to fill in", "my-trades.csv: 1 row for ExampleY · US shares to fill in"]);
    close();
  }, 120_000);

  it("a label that names no institution the app knows is an account of its own, never one whose name has the same word for its kind", async () => {
    const rows = ["2024-01-02,SampleOne · Broker,buy,SAMPLE,50,1000,,INR", "2024-01-03,Old Broker,buy,OTHER,1,100,,INR"];
    for (const [made, order] of [[true, rows], [false, rows], [false, [...rows].reverse()]] as const) {
      const { db, close } = await testDb();
      if (made) await repo.createAccount(db, { institution: "SampleOne", name: "Broker", type: "broker", currency: "INR", country: "IN" });
      const content = bytesOf(["date,account,type,asset,quantity,price,amount,currency", ...order, ""].join("\n"));
      const read = async () => content;
      const plan = await planFolder(db, [{ path: "/s/own.csv", relPath: "own.csv" }], { read, passwords: new RunPasswords(async () => null) });
      expect((await runFolderPlan(db, plan.lines, { read })).failed).toEqual([]);
      const names = new Map((await repo.listAccounts(db)).map((a) => [a.id, a.institution]));
      const symbols = new Map((await repo.listInstruments(db)).map((i) => [i.id, i.symbol]));
      const bought = (await repo.allTransactions(db)).filter((t) => t.type === "BUY").map((t) => [names.get(t.accountId), symbols.get(t.instrumentId!)]);
      expect(bought.sort()).toEqual([["Old Broker", "OTHER"], ["SampleOne", "SAMPLE"]]);
      close();
    }
  }, 60_000);

  it("the newest version of the file stands, whichever is imported first: a corrected row replaces the old one", async () => {
    const v1 = ["date,account,type,asset,quantity,price,amount,currency", "2024-01-02,ExampleX,buy,SAMPLE,50,1000,,INR", "2024-01-03,ExampleX,buy,OTHER,1,100,,INR", ""].join("\n");
    const v2 = v1.replace("2024-01-02,ExampleX,buy,SAMPLE,50,1000", "2024-01-02,ExampleX,buy,SAMPLE,5,1000");
    const results: string[][] = [];
    for (const order of [["v1", "v2"], ["v2", "v1"]]) {
      const { db, close } = await testDb();
      const account = await repo.createAccount(db, { institution: "ExampleX", name: "Demat", type: "broker", currency: "INR", country: "IN" });
      const outcomes = [];
      for (const v of order) {
        const bytes = bytesOf(v === "v1" ? v1 : v2);
        const acc = (await repo.getAccount(db, account.id))!;
        const read = await readStatement({ filename: "my-trades.csv", bytes, sha256: v, day: v === "v1" ? "2024-02-01" : "2024-02-05" }, templateReader, acc, "ExampleX");
        outcomes.push([v, await commitStatement(db, acc, read)] as const);
      }
      const second = outcomes[1]!;
      if (second[0] === "v2") expect(second[1].superseded).toEqual(["my-trades.csv"]);
      else expect(second[1].skipped).toBe("a later version of my-trades.csv (of 5 Feb 2024) is already imported");
      results.push(await ledger(db, account.id));
      expect((await repo.listImportBatches(db)).map((b) => b.sha256)).toEqual(["v2"]);
      close();
    }
    expect(results[0]).toEqual(results[1]);
    expect(results[0]!.filter((r) => r.includes("|BUY|SAMPLE|")).map((r) => r.split("|")[3])).toEqual(["5"]);
  }, 60_000);

  it("a template deposit is the evidence for money the app had written itself: it replaces that row; a payment it does not list gets no other side there", async () => {
    const { db, close } = await testDb();
    const { mirrorTransfer, suggestMirrors } = await import("@/core/transfers");
    const bank = await repo.createAccount(db, { institution: "HDFC", name: "Savings", type: "bank", currency: "INR", country: "IN" });
    const broker = await repo.createAccount(db, { institution: "ExampleX", name: "Demat", type: "broker", currency: "INR", country: "IN" });
    const debit = async (date: string, amount: number) => repo.createTransaction(db, { accountId: bank.id, instrumentId: null, type: "WITHDRAWAL", tradeDate: date, quantity: null, price: null, amount: D(amount), fees: ZERO, taxes: ZERO, currency: "INR", narration: "UPI-EXAMPLEX-PAYMENT", notes: null, importBatchId: null, raw: {} });
    const first = await debit("2024-01-02", 6400);
    const second = await debit("2024-03-02", 5000);
    await mirrorTransfer(db, first.id, broker.id, { madeBy: "app" });
    const csv = ["date,account,type,asset,quantity,price,amount,currency", "2024-01-02,ExampleX,deposit,INR,,,6400,INR", ""].join("\n");
    await importInto(db, broker.id, "my-trades.csv", bytesOf(csv), templateReader, "ExampleX");
    // the app's own row for the first payment gave way to the template's, which takes its link; the second payment, which the
    // template does not list, gets no other side made up there from the narration's word: the account is kept by the
    // record now, which lists what went there
    const rows = (await repo.allTransactions(db)).filter((t) => t.accountId === broker.id && t.type === "DEPOSIT").sort((a, b) => a.tradeDate.localeCompare(b.tradeDate));
    expect(rows.map((t) => [t.tradeDate, t.amount.toFixed(), t.sourceRowHash !== null ? "template" : (t.raw as Record<string, unknown>).mirrorOf === second.id ? "app's" : "?"])).toEqual([["2024-01-02", "6400", "template"]]);
    const links = await (await import("@/core/transfers")).listTransferLinks(db);
    expect(links.map((l) => [l.out.id, l.in.id])).toEqual([[first.id, rows[0]!.id]]);
    expect(await suggestMirrors(db)).toEqual([]);
    close();
  }, 60_000);
});
