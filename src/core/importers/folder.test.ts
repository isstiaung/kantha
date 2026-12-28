// The folder import (Import → "Import a folder…"): reading every statement under a folder, matching each to its account by what
// the statement prints, ordering the lines as agreed, and importing them through the single-import commit path.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Account } from "@/core/db/schema";
import { testDb } from "@/core/db/testing";
import { loadDecisions } from "@/core/decisions/journal";
import { perform } from "@/core/decisions";
import { nowIso } from "@/core/model/dates";
import * as repo from "@/core/repo";
import { accountsOfGuide, catalogueAccounts } from "@/core/settle/catalogue";
import { clientIdFromFilename, numbersInText } from "./accountHints";
import { parserById } from "./bespoke/registry";
import { isStatementPath, placeHint, planFolder, READER_GUIDES, runFolderPlan, RunPasswords, type PlanLine, type PlaceContext, type Reader } from "./folder";
import { axisAccountHints } from "./axis/relationship";
import { findBuiltinPreset } from "./presets";

const FIXTURES = join(process.cwd(), "fixtures");
const read = async (p: string) => new Uint8Array(readFileSync(p));
const entries = (files: string[]) => files.map((f) => ({ path: join(FIXTURES, f), relPath: f }));
const io = (answers: string[] = []) => {
  const asked: string[] = [];
  const passwords = new RunPasswords(async (filename) => {
    asked.push(filename);
    return answers.shift() ?? null;
  });
  return { read, passwords, asked };
};
const where = (l: PlanLine) => (l.target.kind === "existing" || l.target.kind === "new" ? `${l.target.kind}: ${l.target.account.institution} · ${l.target.account.name}${l.target.account.currency === "INR" ? "" : ` ${l.target.account.currency}`}` : l.target.kind);

function account(p: Partial<Account> & Pick<Account, "institution" | "name" | "type">): Account {
  return { id: `${p.institution}|${p.name}`, currency: "INR", country: "IN", status: "active", openedAt: null, closedAt: null, identifiers: {}, notes: null, createdAt: nowIso(), updatedAt: nowIso(), ...p };
}
const parserReader = (id: string): Reader => {
  const parser = parserById(id)!;
  return { kind: "parser", id, label: parser.label, parser };
};
const ctx = (accounts: Account[], reader: Reader, filename = "file.pdf"): PlaceContext => ({ accounts, reader, filename, sha256: "x", batches: [] });

describe("which files a folder holds", () => {
  it("statements only: no notes, setup or snapshot files, nothing hidden, nothing under dumps/", () => {
    expect(isStatementPath("banks/axis/2026-09.pdf")).toBe(true);
    expect(isStatementPath("zerodha/tradebook-AB1234-EQ-FY2025-26.CSV")).toBe(true);
    expect(isStatementPath("TO-FETCH.md")).toBe(false);
    expect(isStatementPath("setup-2026-11-06.json")).toBe(false);
    expect(isStatementPath("dumps/cdsl-layout.txt")).toBe(false);
    expect(isStatementPath(".DS_Store")).toBe(false);
    expect(isStatementPath("kantha-backup-2026-11-06.zip")).toBe(false);
    expect(isStatementPath("kantha-backup-2026-12-28.zip")).toBe(false);
  });
});

describe("what a statement prints about its account", () => {
  it("an account number's tail and a labelled IFSC; a payee's IFSC in a narration is not the account's", () => {
    expect(numbersInText("Account Branch : SAMPLE ROAD        Account No : 50100XXXXXX1234\nIFSC Code : HDFC0000001")).toEqual({ last4: "1234", ifsc: "HDFC0000001" });
    expect(numbersInText("Account No :- 000000000001234")).toEqual({ last4: "1234" });
    expect(numbersInText("NEFT CR-SBIN0001234-SOMEONE")).toEqual({});
    // a card's number in groups; a number too short to be one is not
    expect(numbersInText("Card No: XXXX XXXX XXXX 4321")).toEqual({ last4: "4321" });
    expect(numbersInText("Account No: 1234 Branch")).toEqual({});
    expect(numbersInText("A/c No 1234567890 01/04/2024")).toEqual({ last4: "7890" });
  });

  it("a Zerodha client id from the file name, never a financial year", () => {
    expect(clientIdFromFilename("tradebook-AB1234-EQ.csv")).toBe("AB1234");
    expect(clientIdFromFilename("zerodha-funds-statement-FY2023-24.xlsx")).toBeUndefined();
  });

  it("the catalogue's accounts, each with its own guide's type and the currency written beside it", () => {
    const all = catalogueAccounts();
    const find = (i: string, n: string) => all.find((a) => a.institution === i && a.name === n);
    expect(find("Axis", "Forex")).toMatchObject({ type: "bank", currency: "SGD" });
    expect(find("Wint Wealth", "Bonds")).toMatchObject({ type: "bond_platform", sourceId: "wint-wealth" });
    expect(find("CAMS KFintech", "Folios")).toMatchObject({ type: "mf_folio_set" });
    expect(find("INDmoney", "US Stocks")).toMatchObject({ currency: "USD" });
    expect(find("SafeGold", "Digital gold")).toBeDefined();
    expect(all.some((a) => /[<>]/.test(a.institution + a.name))).toBe(false);
  });
});

describe("the accounts a statement covers (accountHints)", () => {
  const bytes = (f: string) => new Uint8Array(readFileSync(join(FIXTURES, f)));

  it("Axis: the savings account and the Forex card; imported into one, that one's numbers go on the account", async () => {
    const p = parserById("axis_relationship")!;
    const input = { filename: "axis.pdf", bytes: bytes("axis/axis_relationship_like.pdf") };
    const r = await p.parse(input, { accountCurrency: "SGD" });
    expect(r.accountHints).toEqual([
      { institution: "Axis Bank", accountType: "bank", currency: "INR", part: "savings", last4: "0001", ifsc: "UTIB0000001" },
      { institution: "Axis Bank", accountType: "bank", currency: "SGD", part: "Forex card", last4: "0002" },
    ]);
    expect(r.accountIdentifiers).toEqual({ last4: "0002" });
    expect((await p.parse(input, { accountCurrency: "INR" })).accountIdentifiers).toEqual({ last4: "0001", ifsc: "UTIB0000001" });
  });

  it("Axis: the savings account's numbers are the ones above its first row, never a card's printed further down", () => {
    const lines = [
      "AXIS BANK",
      "Customer ID : 000000001",
      "01-04-2024 OPENING BALANCE 1000.00",
      "05-04-2024 UPI/SOMEONE/A/c No 99998888777766 200.00",
      "Credit Card Summary",
      "Card No: XXXX XXXX XXXX 4321",
    ];
    const [savings] = axisAccountHints(lines);
    expect(savings).toEqual({ institution: "Axis Bank", accountType: "bank", currency: "INR", part: "savings" });
    expect(axisAccountHints(["Account No : 9XXXXXXXXX0001", ...lines])[0]).toMatchObject({ last4: "0001" });
  });

  it("the depository CAS: each demat account holding something, with its number, then the fund folios", async () => {
    const r = await parserById("nsdl_cdsl_cas")!.parse({ filename: "cas.pdf", bytes: bytes("cas/cdsl_cas_like.pdf") }, { accountCurrency: "INR" });
    expect(r.accountHints).toEqual([
      { institution: "ALPHA BROKING LIMITED", demat: "1200000000000001", part: "CDSL demat with ALPHA BROKING LIMITED" },
      { institution: "BETAWATER SERVICES PRIVATE LIMITED", demat: "IN30000010000001", part: "NSDL demat with BETAWATER SERVICES PRIVATE LIMITED" },
      { institution: "CAMS / KFintech", accountType: "mf_folio_set", part: "fund folios" },
    ]);
  });

  it("Zerodha: the client id from the sheet's client block; Stable: its demat", async () => {
    const t = await parserById("zerodha_taxpnl")!.parse({ filename: "taxpnl.xlsx", bytes: bytes("zerodha/taxpnl_like.xlsx") }, { accountCurrency: "INR" });
    expect(t.accountHints).toEqual([{ institution: "Zerodha", accountType: "broker", clientId: "AB1234" }]);
    expect(t.accountIdentifiers).toEqual({ client_id: "AB1234" });
    const s = await parserById("stable_bonds_report")!.parse({ filename: "stable.xlsx", bytes: bytes("fixedincome/stable_bonds_like.xlsx") }, { accountCurrency: "INR" });
    expect(s.accountHints).toEqual([{ institution: "Stable Money", accountType: "bond_platform", demat: "1200000000000001" }]);
  });
});

describe("matching a statement to its account", () => {
  const cas = parserReader("nsdl_cdsl_cas");
  const zerodha = account({ institution: "Zerodha", name: "Kite-Coin", type: "broker" });
  const stable = account({ institution: "Stable Money", name: "Bonds", type: "bond_platform", identifiers: { demat: "1208160000000001" } });

  it("the owner's record naming Institution · Name is that account, never another sharing a word of it", () => {
    const friend = account({ institution: "Friend", name: "Samplebank purchases", type: "bank" });
    const hint = { institution: "Samplebank Savings", name: "Savings", accountType: "bank" as const, part: "Samplebank Savings · Savings" };
    expect(placeHint(hint, ctx([friend], parserReader("manual_template")))).toMatchObject({ kind: "new", account: { institution: "Samplebank Savings", name: "Savings" } });
  });

  it("a demat line goes to its broker, never to a platform sharing the demat", () => {
    const hint = { institution: "ZERODHA BROKING LIMITED", demat: "1208160000000001" };
    expect(placeHint(hint, ctx([stable, { ...zerodha, identifiers: { demat: "1208160000000001" } }], cas))).toMatchObject({ kind: "existing", account: { institution: "Zerodha" }, by: "its demat number" });
    // no Zerodha account yet: the catalogue's, not Stable
    expect(placeHint(hint, ctx([stable], cas))).toMatchObject({ kind: "new", account: { institution: "Zerodha", name: "Kite-Coin", type: "broker" } });
  });

  it("a participant known by another name: Wint Wealth's demat is FourDegreeWater's", () => {
    expect(placeHint({ institution: "FOURDEGREEWATER SERVICES PRIVATE LIMITED", demat: "IN30000010000001" }, ctx([stable], cas))).toMatchObject({ kind: "new", account: { institution: "Wint Wealth", name: "Bonds", type: "bond_platform" } });
  });

  it("an account whose own number differs is another account; the same tail is that account", () => {
    const preset: Reader = { kind: "preset", id: "hdfc_savings_pdf", label: "HDFC", preset: { id: "hdfc_savings_pdf", institution: "HDFC Bank", label: "HDFC", accountType: "bank", confidence: "known", headerSignature: [], mapping: {} as never } };
    const a = account({ institution: "HDFC", name: "Savings", type: "bank", identifiers: { last4: "1234" } });
    const b = account({ institution: "HDFC Bank", name: "Salary", type: "bank", identifiers: { last4: "9876" } });
    expect(placeHint({ institution: "HDFC Bank", accountType: "bank", last4: "9876" }, ctx([a, b], preset))).toMatchObject({ kind: "existing", account: { name: "Salary" }, by: "its account number" });
    expect(placeHint({ institution: "HDFC Bank", accountType: "bank", last4: "5555" }, ctx([a, b], preset))).toMatchObject({ kind: "new", account: { institution: "HDFC", name: "Savings" } });
    // a card at the same bank is not the savings account
    expect(placeHint({ institution: "HDFC Bank", accountType: "bank" }, ctx([account({ institution: "HDFC", name: "Card", type: "credit_card" })], preset))).toMatchObject({ kind: "new" });
  });

  it("an Axis statement's two accounts by currency: the savings table and the Forex card", () => {
    const axis = parserReader("axis_relationship");
    const savings = account({ institution: "Axis Bank", name: "Savings", type: "bank" });
    expect(placeHint({ institution: "Axis Bank", accountType: "bank", currency: "INR" }, ctx([savings], axis))).toMatchObject({ kind: "existing", account: { name: "Savings" } });
    expect(placeHint({ institution: "Axis Bank", accountType: "bank", currency: "SGD" }, ctx([savings], axis))).toMatchObject({ kind: "new", account: { institution: "Axis", name: "Forex", currency: "SGD" } });
  });

  it("a broker's client id finds its account", () => {
    const tb = parserReader("zerodha_tradebook");
    const other = account({ institution: "Zerodha", name: "Family", type: "broker", identifiers: { client_id: "XY9999" } });
    const mine = account({ institution: "Zerodha", name: "Kite-Coin", type: "broker", identifiers: { client_id: "AB1234" } });
    expect(placeHint({ institution: "Zerodha", accountType: "broker", clientId: "AB1234" }, ctx([other, mine], tb))).toMatchObject({ kind: "existing", account: { name: "Kite-Coin" }, by: "its client ID" });
  });

  it("a platform's table that says nothing of itself is placed by its file name", () => {
    const fi = parserReader("fixed_income_holdings");
    expect(placeHint(null, ctx([], fi, "WintWealth_Report_INVESTMENT_TRANSACTIONS_ALL_TIME.xlsx"))).toMatchObject({ kind: "new", account: { institution: "Wint Wealth", name: "Bonds" } });
    expect(placeHint(null, ctx([], fi, "report.xlsx"))).toMatchObject({ kind: "none" });
  });

  it("a file whose statement says nothing of itself goes to the account its guide names, though another guide names it first", () => {
    // every reader with a guide naming an account of its type: a hint-less file is placed (fd-advice-hdfc names "HDFC ·
    // Savings", whose own guide is the bank statement's)
    const failures: string[] = [];
    for (const [id, guideId] of Object.entries(READER_GUIDES)) {
      const parser = parserById(id);
      const preset = parser ? undefined : findBuiltinPreset(id);
      const reader: Reader | null = parser ? { kind: "parser", id, label: parser.label, parser } : preset ? { kind: "preset", id, label: preset.label, preset } : null;
      if (!reader) continue;
      const types = parser ? parser.accountTypes : [preset!.accountType];
      const named = accountsOfGuide(guideId).filter((c) => types.includes(c.type));
      if (named.length === 0) continue;
      const t = placeHint(null, ctx([], reader, "statement.pdf"));
      if (t.kind !== "new" || !named.some((c) => c.institution === t.account.institution && c.name === t.account.name)) failures.push(`${id} (${guideId}): ${t.kind === "new" ? `${t.account.institution} · ${t.account.name}` : t.kind}`);
    }
    expect(failures).toEqual([]);
  });
});

const FOLDER = [
  "README.md",
  "dumps/cdsl.csv",
  "fixedincome/stable_bonds_like.xlsx",
  "cas/cdsl_cas_like.pdf",
  "zerodha/taxpnl_like.xlsx",
  "zerodha/tradebook_like.csv",
  "axis/axis_relationship_like.pdf",
  "presets/canara_savings.csv",
  "hdfc/hdfc_savings_like.pdf",
  "fixedincome/wint_like.xlsx",
  "cas/cams_cas_like_encrypted.pdf",
];

async function setup() {
  const { db } = await testDb();
  // the CAS fixture's participants are synthetic: their accounts exist; Stable shares the broker's demat
  await repo.createAccount(db, { institution: "Alpha", name: "Demat", type: "broker", currency: "INR", country: "IN" });
  await repo.createAccount(db, { institution: "Betawater Services", name: "Bonds", type: "bond_platform", currency: "INR", country: "IN" });
  await repo.createAccount(db, { institution: "Stable Money", name: "Bonds", type: "bond_platform", currency: "INR", country: "IN", identifiers: { demat: "1200000000000001" } });
  return db;
}

describe("a folder's plan", () => {
  it("one line per account a statement covers, in the suggested order: banks, Zerodha (tradebooks before the Tax P&L), the CAS, Stable, Wint, the fund CAS", async () => {
    const db = await setup();
    const plan = await planFolder(db, entries(FOLDER), io(["SAMPL1234E"]));
    expect(plan.lines.map((l) => [l.file.relPath, where(l), l.status])).toEqual([
      ["axis/axis_relationship_like.pdf", "new: Axis · Savings", "new"],
      ["axis/axis_relationship_like.pdf", "new: Axis · Forex SGD", "new"],
      ["presets/canara_savings.csv", "new: Canara · Savings", "new"],
      ["hdfc/hdfc_savings_like.pdf", "new: HDFC · Savings", "new"],
      ["zerodha/tradebook_like.csv", "new: Zerodha · Kite-Coin", "new"],
      ["zerodha/taxpnl_like.xlsx", "new: Zerodha · Kite-Coin", "new"],
      ["cas/cdsl_cas_like.pdf", "existing: Alpha · Demat", "new"],
      ["cas/cdsl_cas_like.pdf", "existing: Betawater Services · Bonds", "new"],
      ["cas/cdsl_cas_like.pdf", "new: CAMS KFintech · Folios", "new"],
      ["fixedincome/stable_bonds_like.xlsx", "existing: Stable Money · Bonds", "new"],
      ["fixedincome/wint_like.xlsx", "new: Wint Wealth · Bonds", "new"],
      ["cas/cams_cas_like_encrypted.pdf", "new: CAMS KFintech · Folios", "new"],
    ]);
    expect(plan.files.map((f) => f.relPath)).not.toContain("README.md");
    expect(plan.files.map((f) => f.relPath)).not.toContain("dumps/cdsl.csv");
    // the Stable report matched by its demat; the CAS's broker line by its institution, not by the demat Stable shares
    expect(plan.lines.find((l) => l.file.relPath.includes("stable"))!.target).toMatchObject({ by: "its demat number" });
    expect(plan.lines.find((l) => l.file.relPath.includes("tradebook"))!.detail).toMatch(/new account Zerodha · Kite-Coin/);
  }, 30_000);

  it("a protected PDF asks once per run; a file it cannot read, or with no password given, is listed as such", async () => {
    const db = await setup();
    const run = io([]);
    const plan = await planFolder(db, entries(["cas/cams_cas_like_encrypted.pdf", "hdfc/hdfc_savings_like_encrypted.pdf"]), run);
    expect(run.asked).toEqual(["cams_cas_like_encrypted.pdf", "hdfc_savings_like_encrypted.pdf"]);
    expect(plan.lines.map((l) => [l.status, l.detail])).toEqual([
      ["unreadable", "Needs a password: none was given"],
      ["unreadable", "Needs a password: none was given"],
    ]);
    // a password that opened one file is tried on the next before asking again
    const again = io(["SAMP1234"]);
    await planFolder(db, entries(["hdfc/hdfc_savings_like_encrypted.pdf", "hdfc/hdfc_savings_like_encrypted.pdf"]), again);
    expect(again.asked).toEqual(["hdfc_savings_like_encrypted.pdf"]);
  }, 30_000);
});

describe("importing a folder", () => {
  it("creates the accounts the statements name with their numbers, imports every line in order, and a second plan finds them all imported", async () => {
    const db = await setup();
    const plan = await planFolder(db, entries(FOLDER), io(["SAMPL1234E"]));
    const states: string[] = [];
    const r = await runFolderPlan(db, plan.lines, { read, onLine: (_id, s) => states.push(s) });
    expect(r.failed).toEqual([]);
    expect(r.done).toBe(12);
    expect(r.accountsCreated).toEqual(["Axis · Savings", "Axis · Forex", "Canara · Savings", "HDFC · Savings", "Zerodha · Kite-Coin", "CAMS KFintech · Folios", "Wint Wealth · Bonds"]);
    const accounts = await repo.listAccounts(db);
    const by = (i: string, n: string) => accounts.find((a) => a.institution === i && a.name === n)!;
    expect(by("Axis", "Savings")).toMatchObject({ currency: "INR", identifiers: { last4: "0001", ifsc: "UTIB0000001" } });
    expect(by("Axis", "Forex")).toMatchObject({ currency: "SGD", identifiers: { last4: "0002" } });
    expect(by("HDFC", "Savings").identifiers).toEqual({ last4: "1234" });
    // the tradebook made the account; the Tax P&L found it and brought the client id
    expect(by("Zerodha", "Kite-Coin").identifiers).toEqual({ client_id: "AB1234" });
    expect(accounts.filter((a) => a.institution === "Zerodha")).toHaveLength(1);
    // the CAS wrote the broker's demat; Stable kept its own
    expect(by("Alpha", "Demat").identifiers).toEqual({ demat: "1200000000000001" });
    expect(by("Stable Money", "Bonds").identifiers).toEqual({ demat: "1200000000000001" });
    expect(states.filter((s) => s === "done")).toHaveLength(12);

    const again = await planFolder(db, entries(FOLDER), io(["SAMPL1234E"]));
    expect(again.lines.map((l) => l.status)).toEqual(Array(12).fill("imported"));
    expect(await runFolderPlan(db, again.lines, { read })).toMatchObject({ done: 0, failed: [] });
  }, 60_000);

  it("the same plan run a second time imports nothing twice: a file already in for its account is skipped", async () => {
    const db = await setup();
    const plan = await planFolder(db, entries(FOLDER), io(["SAMPL1234E"]));
    // every account exists before the second run of the stale plan, as on the screen after the first
    expect((await runFolderPlan(db, plan.lines, { read })).done).toBe(12);
    const batches = (await repo.listImportBatches(db)).length;
    const stale = (await planFolder(db, entries(FOLDER), io(["SAMPL1234E"]))).lines.map((l) => ({ ...l, status: "new" as const }));
    const states: string[] = [];
    const r = await runFolderPlan(db, stale, { read, onLine: (_id, st) => states.push(st) });
    expect(r).toMatchObject({ done: 0, skipped: 12, failed: [] });
    expect(states.filter((x) => x === "skipped")).toHaveLength(12);
    // a statement of holdings has no rows to recognise it by: before this it went in again, one more import each time
    expect((await repo.listImportBatches(db)).length).toBe(batches);
  }, 60_000);

  it("a summary report another import already covers is listed as overlapping, and skipped", async () => {
    const db = await setup();
    const z = await repo.createAccount(db, { institution: "Zerodha", name: "Kite-Coin", type: "broker", currency: "INR", country: "IN" });
    await repo.createImportBatch(db, { source: "zerodha_taxpnl", accountId: z.id, filename: "taxpnl-full.xlsx", sha256: "other", storedPath: null, rowCount: 0, params: { period: { from: "2024-01-01", to: "2025-12-31" } } });
    const plan = await planFolder(db, entries(["zerodha/taxpnl_like.xlsx"]), io());
    expect(plan.lines.map((l) => [where(l), l.status, l.detail])).toEqual([["existing: Zerodha · Kite-Coin", "overlap", "taxpnl-full.xlsx already covers 1 Apr 2024 to 31 Mar 2025"]]);
  }, 30_000);

  it("the user's account for a line is kept as a decision and used by the next plan; none means not imported", async () => {
    const db = await setup();
    const mine = await repo.createAccount(db, { institution: "Canara", name: "Joint", type: "bank", currency: "INR", country: "IN" });
    const first = await planFolder(db, entries(["presets/canara_savings.csv"]), io());
    const line = first.lines[0]!;
    await perform(db, "import.assign", { sha256: line.file.sha256, filename: line.file.filename, part: line.hintKey, account: { institution: mine.institution, name: mine.name, type: mine.type, currency: mine.currency } });
    const second = await planFolder(db, entries(["presets/canara_savings.csv"]), io());
    expect(second.lines.map((l) => [where(l), l.target.kind === "existing" ? l.target.by : ""])).toEqual([["existing: Canara · Joint", "your choice"]]);
    await perform(db, "import.assign", { sha256: line.file.sha256, filename: line.file.filename, part: line.hintKey, account: null });
    expect((await planFolder(db, entries(["presets/canara_savings.csv"]), io())).lines.map((l) => l.status)).toEqual(["skipped"]);
  }, 30_000);

  it("an account the import created is the one a replayed account.create adopts: no duplicate", async () => {
    const db = await setup();
    const plan = await planFolder(db, entries(["presets/canara_savings.csv"]), io());
    await runFolderPlan(db, plan.lines, { read });
    const r = await loadDecisions(db, [{ seq: 1, kind: "account.create", payload: { institution: "Canara", name: "Savings", type: "bank", currency: "INR", country: "IN" }, requires: [], recordedAt: nowIso() }], []);
    expect(r.applied).toBe(1);
    expect((await repo.listAccounts(db)).filter((a) => a.institution === "Canara")).toHaveLength(1);
  }, 30_000);

  it("a line that fails stops only itself", async () => {
    const db = await setup();
    const plan = await planFolder(db, entries(["presets/canara_savings.csv", "hdfc/hdfc_savings_like.pdf"]), io());
    const r = await runFolderPlan(db, plan.lines, { read: async (p) => (p.includes("hdfc") ? Promise.reject(new Error("disk gone")) : read(p)) });
    expect(r.failed.map((f) => [f.filename, f.message])).toEqual([["hdfc_savings_like.pdf", "disk gone"]]);
    expect(r.done).toBe(1);
  }, 30_000);
});

describe("a folder chosen inside the statements folder", () => {
  it("keeps the place its files have from the statements folder", async () => {
    const { placeUnder } = await import("./folder");
    expect(placeUnder("/Users/a/Documents/statements", "/Users/a/Documents/statements/banks/jupiter")).toBe("banks/jupiter");
    expect(placeUnder("/Users/a/Documents/statements/", "/Users/a/Documents/statements/banks/jupiter/")).toBe("banks/jupiter");
    expect(placeUnder("C:\\Users\\a\\Documents\\statements", "C:\\Users\\a\\Documents\\statements\\mf")).toBe("mf");
    // the folder itself, one beside it, one that only starts with its name, and no statements folder at all
    expect(placeUnder("/Users/a/Documents/statements", "/Users/a/Documents/statements")).toBeNull();
    expect(placeUnder("/Users/a/Documents/statements", "/Users/a/Downloads/jupiter")).toBeNull();
    expect(placeUnder("/Users/a/Documents/statements", "/Users/a/Documents/statements-old/mf")).toBeNull();
    expect(placeUnder("/Users/a/Documents", "/Users/a/Documents/mf")).toBeNull();
    expect(placeUnder(undefined, "/Users/a/Documents/statements/mf")).toBeNull();
  });
});
