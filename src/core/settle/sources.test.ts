// The Sources overview: each plan source's state, accounts, files, coverage and gaps. Synthetic accounts and rows; no real names.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { testDb } from "@/core/db/testing";
import type { Db } from "@/core/db/drizzle";
import type { Account } from "@/core/db/schema";
import { D, ZERO } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { PARSERS } from "@/core/importers/bespoke/registry";
import { openItems } from "./items";
import { sourcesOverview, whatTheAppReads, type SourceRow, type SourcesOverview } from "./sources";

const ASOF = "2026-10-29";

beforeAll(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(`${ASOF}T12:00:00`));
});
afterAll(() => {
  vi.useRealTimers();
});

const find = (o: SourcesOverview, id: string): SourceRow => o.groups.flatMap((g) => g.sources).find((s) => s.id === id)!;
function cash(db: Db, a: Account, date: string, type: "DEPOSIT" | "WITHDRAWAL", amount: string, importBatchId?: string) {
  return repo.createTransaction(db, { accountId: a.id, instrumentId: null, type, tradeDate: date, quantity: null, price: null, amount: D(amount), fees: ZERO, taxes: ZERO, currency: "INR", narration: "x", ...(importBatchId ? { importBatchId } : {}) });
}

describe("sourcesOverview", () => {
  it("a bank with balance statements and a hole between them: imported, its files and periods, the statement gap", async () => {
    const { db, close } = await testDb();
    const a = await repo.createAccount(db, { name: "Savings", institution: "Axis Bank", type: "bank", currency: "INR", country: "IN" });
    const jan = await repo.createImportBatch(db, { source: "generic_csv", accountId: a.id, filename: "jan.csv", sha256: "jan", storedPath: null, rowCount: 1, params: {} });
    const mar = await repo.createImportBatch(db, { source: "generic_csv", accountId: a.id, filename: "mar.csv", sha256: "mar", storedPath: null, rowCount: 2, params: { period: { from: "2026-03-01", to: "2026-03-31" } } });
    await cash(db, a, "2026-01-05", "DEPOSIT", "1000", jan.id);
    await repo.addCheckpoint(db, { accountId: a.id, date: "2026-01-31", kind: "balance", value: D(1000), currency: "INR", source: "statement", importBatchId: jan.id });
    await repo.createTransaction(db, { accountId: a.id, instrumentId: null, type: "OPENING_BALANCE", tradeDate: "2026-03-01", quantity: null, price: null, amount: D(500), fees: ZERO, taxes: ZERO, currency: "INR", narration: "Opening balance implied by the statement", importBatchId: mar.id, raw: { impliedBalance: "1500" } });
    await cash(db, a, "2026-03-10", "WITHDRAWAL", "100", mar.id);
    await repo.addCheckpoint(db, { accountId: a.id, date: "2026-03-31", kind: "balance", value: D(1400), currency: "INR", source: "statement", importBatchId: mar.id });

    const o = await sourcesOverview(db, "2026-04-15");
    expect(o.groups[0]!.label).toBe("Banks");
    const s = find(o, "axis-bank");
    expect(s.status).toBe("imported");
    expect(s.accounts.map((x) => [x.institution, x.name, x.type])).toEqual([["Axis Bank", "Savings", "bank"]]);
    expect(s.intendedAccount).toBeNull();
    expect(s.files.map((f) => [f.filename, f.from, f.to])).toEqual([
      ["jan.csv", "2026-01-05", "2026-01-31"],
      ["mar.csv", "2026-03-01", "2026-03-31"],
    ]);
    // the plug is the app's: coverage runs over the rows brought in
    expect([s.from, s.to]).toEqual(["2026-01-05", "2026-03-10"]);
    expect(s.accounts[0]!.balances).toBe(true);
    expect(s.accounts[0]!.gaps).toHaveLength(1);
    expect(s.accounts[0]!.gaps[0]).toMatchObject({ kind: "statement", from: "2026-02-01" });
    expect(s.openItems).toBeGreaterThanOrEqual(1);
    close();
  });

  it("a statement that prints its period, downloaded on its last day, is covered to the period's end, though its last row is months earlier (a quiet account)", async () => {
    const { db, close } = await testDb();
    // the file is downloaded and imported on 21 Dec: nothing can say it covers a day after the day it was imported
    vi.setSystemTime(new Date("2026-12-21T12:00:00"));
    const a = await repo.createAccount(db, { name: "Savings", institution: "Axis Bank", type: "bank", currency: "INR", country: "IN" });
    const year = await repo.createImportBatch(db, { source: "generic_csv", accountId: a.id, filename: "year.xlsx", sha256: "year", storedPath: null, rowCount: 1, params: { covers: { from: "2026-01-01", to: "2026-12-21" }, fileDay: "2026-12-21" } });
    await cash(db, a, "2026-08-14", "DEPOSIT", "250", year.id);
    const due = find(await sourcesOverview(db, "2026-12-21"), "axis-bank").due!;
    expect(due.lastCovered).toBe("2026-12-21");
    expect(due.status).toBe("up_to_date");
    // without a printed period the last row is all there is to go by
    const bare = await testDb();
    const b = await repo.createAccount(bare.db, { name: "Savings", institution: "Axis Bank", type: "bank", currency: "INR", country: "IN" });
    const file = await repo.createImportBatch(bare.db, { source: "generic_csv", accountId: b.id, filename: "year.csv", sha256: "y2", storedPath: null, rowCount: 1, params: {} });
    await cash(bare.db, b, "2026-08-14", "DEPOSIT", "250", file.id);
    const late = find(await sourcesOverview(bare.db, "2026-12-21"), "axis-bank").due!;
    expect(late.lastCovered).toBe("2026-08-14");
    expect(late.status).toBe("overdue");
    close();
    bare.close();
  });

  it("a broker with tradebook rows and months with none: no gap, a month without trades is a quiet month", async () => {
    const { db, close } = await testDb();
    const z = await repo.createAccount(db, { name: "Kite", institution: "Zerodha", type: "broker", currency: "INR", country: "IN" });
    const stock = await repo.createInstrument(db, { kind: "equity", name: "SAMPLE LTD", symbol: "SAMPLE", currency: "INR", assetClass: "equity", geography: "india" });
    const b = await repo.createImportBatch(db, { source: "zerodha_tradebook", accountId: z.id, filename: "tradebook-XX0000-EQ.csv", sha256: "tb", storedPath: null, rowCount: 3, params: {} });
    for (const d of ["2024-01-10", "2024-02-12", "2024-06-03"])
      await repo.createTransaction(db, { accountId: z.id, instrumentId: stock.id, type: "BUY", tradeDate: d, quantity: D(1), price: D(100), amount: D(100), fees: ZERO, taxes: ZERO, currency: "INR", importBatchId: b.id });

    const o = await sourcesOverview(db, ASOF);
    const s = find(o, "zerodha");
    expect(o.groups.find((g) => g.sources.includes(s))!.label).toBe("Indian shares and mutual funds");
    expect(s.status).toBe("imported");
    expect(s.files).toEqual([expect.objectContaining({ filename: "tradebook-XX0000-EQ.csv", from: "2024-01-10", to: "2024-06-03" })]);
    expect([s.from, s.to]).toEqual(["2024-01-10", "2024-06-03"]);
    expect(s.accounts[0]!.balances).toBe(false);
    expect(s.accounts[0]!.gaps).toEqual([]);
    close();
  });

  it("a source with no account and no payment to it: unused, with the account its guide says to import into", async () => {
    const { db, close } = await testDb();
    const o = await sourcesOverview(db, ASOF);
    const s = find(o, "zerodha");
    expect(s.status).toBe("unused");
    expect(s.accounts).toEqual([]);
    expect(s.files).toEqual([]);
    expect(s.intendedAccount).toEqual({ label: "Zerodha · Kite-Coin", type: "broker" });
    expect(s.guides[0]).toBe("zerodha-tradebook-equity");
    expect(o.totals.unused).toBe(o.totals.sources);
    // groups in the order the pages list them (an add-on in this clone may bring more), sources by name within each
    const own = ["Banks", "Indian shares and mutual funds", "Bonds", "Fixed deposits (FDs)", "EPF, PPF and NPS", "Credit cards", "US stocks and ESOPs", "Gold"];
    expect(o.groups.map((g) => g.label).filter((label) => own.includes(label))).toEqual(own);
    const banks = o.groups[0]!.sources.map((x) => x.id);
    expect(banks.slice(0, 3)).toEqual(["axis-bank", "boi-savings", "canara-bank"]);
    close();
  });

  it("an HDFC card statement in the card's account marks the card imported, not HDFC Bank; To settle agrees", async () => {
    const { db, close } = await testDb();
    const card = await repo.createAccount(db, { name: "Regalia", institution: "HDFC Credit Card", type: "credit_card", currency: "INR", country: "IN" });
    const b = await repo.createImportBatch(db, { source: "generic_csv", accountId: card.id, filename: "hdfc-card-2026-09.csv", sha256: "card", storedPath: null, rowCount: 1, params: {} });
    await cash(db, card, "2026-09-05", "WITHDRAWAL", "500", b.id);
    const o = await sourcesOverview(db, ASOF);
    expect(find(o, "hdfc-card").status).toBe("imported");
    expect(find(o, "hdfc-bank").status).toBe("unused");
    expect(find(o, "hdfc-bank").files).toEqual([]);
    const plan = (await openItems(db, ASOF)).filter((i) => i.kind === "plan").map((i) => i.sourceId);
    // nothing points to an account at HDFC Bank, so it is not asked for; the card is in
    expect(plan).toEqual([]);
    // a file naming HDFC with no account, or in HDFC Bank's own account, still marks the bank
    await repo.createImportBatch(db, { source: "generic_csv", accountId: null, filename: "hdfc-statement.csv", sha256: "bank", storedPath: null, rowCount: 0, params: {} });
    expect(find(await sourcesOverview(db, ASOF), "hdfc-bank").status).toBe("imported");
    expect((await openItems(db, ASOF)).some((i) => i.sourceId === "hdfc-bank")).toBe(false);
    close();
  });

  it("a platform account named for Stable Money: listed under Stable Bonds (Bonds), not the FDs", async () => {
    const { db, close } = await testDb();
    const p = await repo.createAccount(db, { name: "Bonds", institution: "Stable Money", type: "bond_platform", currency: "INR", country: "IN" });
    const o = await sourcesOverview(db, ASOF);
    const bonds = find(o, "stable-bonds");
    expect(o.groups.find((g) => g.sources.includes(bonds))!.label).toBe("Bonds");
    expect(bonds.accounts.map((a) => a.id)).toEqual([p.id]);
    expect(bonds.status).toBe("account_only");
    const fds = find(o, "stable-fds");
    expect(o.groups.find((g) => g.sources.includes(fds))!.label).toBe("Fixed deposits (FDs)");
    expect(fds.accounts).toEqual([]);
    expect(fds.status).toBe("unused");
    close();
  });
});

describe("what the app reads", () => {
  it("lists every parser once, with formats, and the column mapper last", () => {
    const groups = whatTheAppReads();
    const parsers = groups.flatMap((g) => g.readers).filter((r) => r.kind === "parser");
    expect(parsers.map((p) => p.id).sort()).toEqual(PARSERS.map((p) => p.id).sort());
    for (const r of groups.flatMap((g) => g.readers)) expect(r.formats.length).toBeGreaterThan(0);
    expect(groups.at(-1)!.readers[0]!.kind).toBe("mapper");
    expect(groups.find((g) => g.id === "bonds")!.readers.map((r) => r.id)).toContain("stable_bonds_report");
    // cards: a statement PDF's own reader beside the column layouts
    const cards = groups.find((g) => g.id === "cards")!.readers;
    expect(cards.filter((r) => r.kind === "parser").map((r) => r.id)).toEqual(["amex_card_pdf", "hdfc_card_pdf", "axis_card_pdf", "sbi_card_pdf", "icici_card_pdf"]);
    expect(cards.filter((r) => r.kind !== "parser").every((r) => r.kind === "preset")).toBe(true);
  });
});
