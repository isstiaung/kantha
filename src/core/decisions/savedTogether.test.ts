// One Save that makes a thing and then a second thing: both are saved or neither, so pressing Save again after a failure makes
// one of it, with what the form says by then. Invented names and amounts.
import { describe, expect, it } from "vitest";
import { createDb, type Db } from "@/core/db/drizzle";
import type { Executor } from "@/core/db/executor";
import { transferLinks } from "@/core/db/schema";
import { testDb } from "@/core/db/testing";
import { loadSetup, parseSetup, perform, serialiseSetup, setupStatus } from "@/core/decisions";
import { scanDepositsDetailed } from "@/core/fixedincome/scan";
import { withLedgerLock } from "@/core/ledgerLock";
import { D } from "@/core/model/decimal";
import { addDays, today } from "@/core/model/dates";
import * as repo from "@/core/repo";
import { addProperty, changePropertyShare, updateProperty, type NewProperty } from "@/features/accounts/PropertyDialog";
import { describeDecision, finishCutShortDecisions } from "./journal";

const GRANT = { kind: "option_grant", name: "Bluepeak options", currency: "USD", assetClass: "projected", geography: "us" } as const;
const FAIR = { date: "2026-01-05", price: "12.50", currency: "USD" };
const kinds = async (db: Db) => (await repo.listDecisions(db)).map((d) => d.kind);
const manual = async (db: Db, id: string) => (await repo.pricesFor(db, id)).map((p) => `${p.date} ${p.price.toFixed()} ${p.currency} ${p.source}`);

/** The same database, its writes to `table` failing until `mended` (a full disk, a locked file). */
function failingOn(exec: Executor, table: string): { db: Db; mend: () => void } {
  let broken = true;
  const check = (sql: string) => {
    if (broken && !/^\s*select/i.test(sql) && new RegExp(`^\\s*(insert into|update|delete from) "${table}"`, "i").test(sql)) throw new Error("disk full");
  };
  const db = createDb({
    query: async (sql, params) => (check(sql), exec.query(sql, params)),
    execute: async (sql, params) => (check(sql), exec.execute(sql, params)),
    batch: async (statements) => {
      statements.forEach((s) => check(s.sql));
      return exec.batch(statements);
    },
  });
  return { db, mend: () => (broken = false) };
}

const replayed = async (db: Db) => {
  const setup = parseSetup(await serialiseSetup(db));
  const two = await testDb();
  await withLedgerLock(two.db, () => loadSetup(two.db, setup));
  expect(await setupStatus(two.db)).toMatchObject({ failed: [], waiting: 0, cutShort: [] });
  return two.db;
};

describe("an option grant with its fair value", () => {
  it.each([
    ["zero", { ...FAIR, price: "0" }, "Price must be more than zero."],
    ["on a day to come", { ...FAIR, date: addDays(today(), 3) }, "Date must not be in the future"],
    ["with no currency", { ...FAIR, currency: "" }, "Currency must be a currency code"],
  ])("a fair value that cannot be saved (%s) saves no grant and says so; saved again with it put right there is one", async (_what, fairValue, reason) => {
    const { db } = await testDb();
    const refused = perform(db, "instrument.create", { ...GRANT, fairValue });
    await expect(refused).rejects.toThrow(reason);
    await expect(refused).rejects.toThrow(/^Could not save the fair value\. .* Nothing was changed\.$/);
    expect([await repo.listInstruments(db), await kinds(db)]).toEqual([[], []]);
    // edited in between: the name too
    await perform(db, "instrument.create", { ...GRANT, name: "Bluepeak options 2026", fairValue: FAIR });
    const [grant, ...others] = await repo.listInstruments(db);
    expect([grant!.name, others, await manual(db, grant!.id)]).toEqual(["Bluepeak options 2026", [], ["2026-01-05 12.5 USD manual"]]);
  });

  it("a write that fails takes the grant with it", async () => {
    const { exec, db } = await testDb();
    const failing = failingOn(exec, "prices");
    await expect(perform(failing.db, "instrument.create", { ...GRANT, fairValue: FAIR })).rejects.toThrow();
    expect([await repo.listInstruments(db), await kinds(db)]).toEqual([[], []]);
    failing.mend();
    await perform(failing.db, "instrument.create", { ...GRANT, fairValue: FAIR });
    expect([(await repo.listInstruments(db)).length, await kinds(db)]).toEqual([1, ["instrument.create"]]);
  });

  it("an edit with a fair value that cannot be saved changes nothing; one that can changes both", async () => {
    const { db } = await testDb();
    const { id } = await perform(db, "instrument.create", GRANT);
    await expect(perform(db, "instrument.update", { id, patch: { name: "Renamed" }, fairValue: { ...FAIR, price: "0" } })).rejects.toThrow("Nothing was changed.");
    expect((await repo.getInstrument(db, id))!.name).toBe(GRANT.name);
    await perform(db, "instrument.update", { id, patch: { name: "Renamed" }, fairValue: FAIR });
    expect([(await repo.getInstrument(db, id))!.name, await manual(db, id)]).toEqual(["Renamed", ["2026-01-05 12.5 USD manual"]]);
  });

  it("replays, and so does a setup saved when the two were two decisions", async () => {
    const one = await testDb();
    const a = await perform(one.db, "instrument.create", { ...GRANT, fairValue: FAIR });
    await perform(one.db, "instrument.update", { id: a.id, patch: { notes: "four years" }, fairValue: { ...FAIR, date: "2026-02-05", price: "13" } });
    const old = await perform(one.db, "instrument.create", { ...GRANT, name: "Older grant" });
    await perform(one.db, "price.manual.add", { instrumentId: old.id, date: "2025-01-05", price: "9", currency: "USD" });
    const db = await replayed(one.db);
    const list = await repo.listInstruments(db);
    expect(await Promise.all(list.map(async (i) => [i.name, i.notes, (await manual(db, i.id)).sort()]))).toEqual([
      ["Bluepeak options", "four years", ["2026-01-05 12.5 USD manual", "2026-02-05 13 USD manual"]],
      ["Older grant", null, ["2025-01-05 9 USD manual"]],
    ]);
  });

  it("says what was decided in words", () => {
    expect(describeDecision("instrument.create", { ...GRANT, fairValue: FAIR })).toMatch(/^Add instrument .*Bluepeak options.* with a fair value of \$12\.50 on 5 Jan 2026$/);
    expect(describeDecision("instrument.update", { instrument: { isin: null, kind: "option_grant", symbol: null, name: "Bluepeak options" }, patch: { name: "X" }, fairValue: FAIR })).toMatch(/: name and fair value \(\$12\.50 on 5 Jan 2026\)$/);
  });
});

const HOUSE: NewProperty = { name: "Sample house", sharePct: "20", value: "6000000", valueDate: "2025-11-01", how: "bought", cameOn: "2012-08-20", originalDate: "", originalPrice: "350000", valueThen: "900000" };
const counts = async (db: Db) => [(await repo.listAccounts(db)).length, (await repo.listInstruments(db)).length, (await repo.allTransactions(db)).length, (await repo.allPrices(db)).length];

describe("a property", () => {
  it.each(["instruments", "transactions", "prices"])("a write to %s that fails leaves no part of it, and adding it again makes one", async (table) => {
    const { exec, db } = await testDb();
    const failing = failingOn(exec, table);
    await expect(addProperty(failing.db, HOUSE)).rejects.toThrow();
    expect([await counts(db), await kinds(db)]).toEqual([[0, 0, 0, 0], []]);
    failing.mend();
    await addProperty(failing.db, { ...HOUSE, name: "Sample house, Pune" });
    expect([await counts(db), await kinds(db), (await repo.listAccounts(db))[0]!.name]).toEqual([[1, 1, 1, 2], ["property.create"], "Sample house, Pune"]);
  });

  it("replays with what was done to it since, two of one name staying two", async () => {
    const one = await testDb();
    await addProperty(one.db, HOUSE);
    await addProperty(one.db, { ...HOUSE, sharePct: "50" });
    const [account] = (await repo.listAccounts(one.db)).filter((a) => a.type === "property");
    await perform(one.db, "account.update", { id: account!.id, patch: { notes: "with papers" } });
    const db = await replayed(one.db);
    expect(await counts(db)).toEqual(await counts(one.db));
    expect((await repo.allTransactions(db)).map((x) => x.quantity!.toFixed()).sort()).toEqual(["0.2", "0.5"]);
    expect((await repo.listAccounts(db)).map((a) => a.notes).sort()).toEqual([null, "with papers"].sort());
  });

  it("cut short after it was written: the app finds it there and makes no second", async () => {
    const { db } = await testDb();
    await addProperty(db, HOUSE);
    const [d] = await repo.listDecisions(db);
    await repo.markDecision(db, d!.id, { status: "applying", message: null, appliedAt: null });
    await finishCutShortDecisions(db);
    expect(await setupStatus(db)).toMatchObject({ cutShort: [], applied: 1 });
    expect(await counts(db)).toEqual([1, 1, 1, 2]);
  });

  it("a new value and a new share are saved together or not at all, whichever way the share moved", async () => {
    for (const how of ["changed", "correct"] as const) {
      const { exec, db } = await testDb();
      await addProperty(db, HOUSE);
      const [account] = await repo.listAccounts(db);
      const [instrument] = await repo.listInstruments(db);
      const failing = failingOn(exec, "transactions");
      const save = (valueDate: string) => updateProperty(failing.db, account!.id, instrument!.id, "20", { value: "7000000", valueDate, change: { sharePct: "30", how, date: "2026-02-01", amount: "" } });
      await expect(save("2026-01-01")).rejects.toThrow();
      expect((await repo.pricesFor(db, instrument!.id)).map((p) => p.date).sort()).toEqual(["2012-08-20", "2025-11-01"]);
      failing.mend();
      // the day put right in between: the first try's day is not left behind
      await save("2026-01-02");
      expect((await repo.pricesFor(db, instrument!.id)).map((p) => p.date).sort()).toEqual(["2012-08-20", "2025-11-01", "2026-01-02"]);
      const shares = async (d: Db) => (await repo.allTransactions(d)).map((x) => `${x.tradeDate} ${x.quantity!.toFixed()} ${x.amount.toFixed()}`);
      expect(await shares(db)).toEqual(how === "changed" ? ["2012-08-20 0.2 70000", "2026-02-01 0.1 0"] : ["2012-08-20 0.3 105000"]);
      const two = await replayed(db);
      expect([await shares(two), (await repo.allPrices(two)).length]).toEqual([await shares(db), 3]);
    }
  });

  it("a setup saved when a property was several decisions replays beside a new one", async () => {
    const one = await testDb();
    const account = await perform(one.db, "account.create", { institution: "Property", name: "Old plot", type: "property", currency: "INR", country: "IN" });
    const instrument = await perform(one.db, "instrument.create", { kind: "real_estate", name: "Old plot", currency: "INR", assetClass: "real_estate", geography: "india", priceSource: "manual" });
    await perform(one.db, "txn.create", { accountId: account.id, instrumentId: instrument.id, type: "DEPOSIT", tradeDate: "2020-01-01", quantity: D("0.5"), price: null, amount: D(0), fees: D(0), taxes: D(0), currency: "INR", narration: "Bought: 50% of Old plot", notes: null, raw: { property: "bought" } });
    await perform(one.db, "price.manual.add", { instrumentId: instrument.id, date: "2024-01-01", price: "4000000", currency: "INR" });
    await addProperty(one.db, { ...HOUSE, name: "Old plot" });
    await changePropertyShare(one.db, account.id, { sharePct: "60", how: "correct", date: "", amount: "" });
    const db = await replayed(one.db);
    expect(await counts(db)).toEqual([2, 2, 2, 3]);
    expect((await repo.allTransactions(db)).map((x) => x.quantity!.toFixed())).toEqual(["0.2", "0.6"]);
  });
});

describe("a fund event with a new side pocket", () => {
  const setUp = async () => {
    const t = await testDb();
    const a = await perform(t.db, "account.create", { institution: "Testbroker", name: "Demat", type: "broker", currency: "INR", country: "IN" });
    const f = await perform(t.db, "instrument.create", { kind: "mf", name: "Sample credit fund", currency: "INR", assetClass: "debt", geography: "india" });
    await perform(t.db, "txn.create", { accountId: a.id, instrumentId: f.id, type: "BUY", tradeDate: "2025-01-01", quantity: D(100), price: D(10), amount: D(1000), fees: D(0), taxes: D(0), currency: "INR", narration: null, notes: null });
    const save = (db: Db, navTotal: string, name = "Sample credit fund, side pocket") =>
      perform(db, "fundEvent.save", { draft: { instrumentId: f.id, accountId: a.id, kind: "side_pocket", date: "2025-06-01", note: null, params: { sideInstrumentId: "new", units: null, navSide: "1", navTotal } }, newSide: { name, isin: null } });
    return { ...t, save };
  };

  it("an event refused for its figures leaves no side pocket behind", async () => {
    const { db, save } = await setUp();
    await expect(save(db, "")).rejects.toThrow();
    expect((await repo.listInstruments(db)).map((i) => i.name)).toEqual(["Sample credit fund"]);
    await save(db, "10", "Side pocket, renamed");
    expect((await repo.listInstruments(db)).map((i) => i.name).sort()).toEqual(["Sample credit fund", "Side pocket, renamed"]);
    expect(await repo.listFundEvents(db)).toHaveLength(1);
  });

  it.each(["fund_events", "transactions"])("nor does one whose write to %s fails", async (table) => {
    const { exec, db, save } = await setUp();
    const failing = failingOn(exec, table);
    await expect(save(failing.db, "10")).rejects.toThrow();
    failing.mend();
    await save(failing.db, "10");
    expect((await repo.listInstruments(db)).length).toBe(2);
    expect((await repo.listFundEvents(db)).length).toBe(1);
  });
});

/** The same database with its `n`th write from now failing, once (0: none does). */
function failingOnce(exec: Executor, n: number): { db: Db; failed: () => boolean } {
  let left = n;
  let failed = false;
  const write = <T>(run: () => Promise<T>): Promise<T> => {
    if (--left !== 0) return run();
    failed = true;
    return Promise.reject(new Error("disk full"));
  };
  const reads = (sql: string) => /^\s*(select|with|pragma)/i.test(sql);
  const db = createDb({
    query: (sql, params) => (reads(sql) ? exec.query(sql, params) : write(() => exec.query(sql, params))),
    execute: (sql, params) => write(() => exec.execute(sql, params)),
    batch: (statements) => write(() => exec.batch(statements)),
  });
  return { db, failed: () => failed };
}

/** What there is, without ids and times. */
async function ledgerOf(db: Db) {
  const held = new Map((await repo.listInstruments(db)).map((i) => [i.id, i.name]));
  const links = await db.select({ out: transferLinks.outTxnId, in: transferLinks.inTxnId }).from(transferLinks);
  const row = new Map((await repo.allTransactions(db)).map((x) => [x.id, `${x.tradeDate} ${x.type} ${x.amount.toFixed()} ${x.instrumentId ? held.get(x.instrumentId) : "-"} ${x.flowClass} ${x.narration}`]));
  return {
    accounts: (await repo.listAccounts(db)).map((a) => a.name).sort(),
    held: [...held.values()].sort(),
    rows: [...row.values()].sort(),
    links: links.map((l) => `${row.get(l.out)} > ${row.get(l.in)}`),
    prices: (await repo.allPrices(db)).map((p) => `${held.get(p.instrumentId)} ${p.date} ${p.price.toFixed()}`).sort(),
    events: (await repo.listFundEvents(db)).length,
  };
}

const BANK = { institution: "Testbank", name: "Savings", type: "bank", currency: "INR", country: "IN" } as const;
const bankRow = (accountId: string, type: "DEPOSIT" | "WITHDRAWAL", tradeDate: string, amount: string, narration: string) => ({ accountId, instrumentId: null, type, tradeDate, quantity: null, price: null, amount: D(amount), fees: D(0), taxes: D(0), currency: "INR", narration, notes: null });
/** A bank with an FD booked and matured in its statement, and money sent to a second account. */
async function bankWithDeposit(db: Db) {
  const bank = await repo.createAccount(db, BANK);
  await repo.createAccount(db, { ...BANK, institution: "Otherbank" });
  await repo.createTransaction(db, bankRow(bank.id, "DEPOSIT", "2024-01-02", "500000", "OPENING CREDIT"));
  await repo.createTransaction(db, bankRow(bank.id, "WITHDRAWAL", "2024-03-01", "100000", "FD BOOKED THROUGH NET - 111122223"));
  await repo.createTransaction(db, bankRow(bank.id, "DEPOSIT", "2024-09-01", "103250.50", "FD MATURED - 111122223"));
  await repo.createTransaction(db, bankRow(bank.id, "WITHDRAWAL", "2024-10-01", "40000", "NEFT TO OTHERBANK"));
}

const bankId = async (db: Db) => (await repo.listAccounts(db)).find((a) => a.institution === "Testbank")!.id;
const SAVES: Record<string, { before: (db: Db) => Promise<unknown>; save: (db: Db) => Promise<unknown> }> = {
  "an option grant": { before: async () => undefined, save: (db) => perform(db, "instrument.create", { ...GRANT, fairValue: FAIR }) },
  "a property": { before: async () => undefined, save: (db) => addProperty(db, HOUSE) },
  "an FD by hand": {
    before: (db) => repo.createAccount(db, BANK),
    save: async (db) =>
      perform(db, "fixedIncome.create", {
        accountId: await bankId(db),
        name: "Sample FD",
        booking: "buy",
        terms: { kind: "fd", principal: D(100000), rate: D(7), startDate: "2025-01-01", maturityDate: "2025-04-01", payout: "cumulative", compounding: "quarterly", unit: "deposit" },
      }),
  },
  "an FD found in a statement": {
    before: bankWithDeposit,
    save: async (db) => perform(db, "deposit.add", { candidate: scanDepositsDetailed(await repo.allTransactions(db), await repo.listInstruments(db)).candidates.find((c) => !c.adopted)!, opts: {} }),
  },
  "a side pocket": {
    before: async (db) => {
      const a = await repo.createAccount(db, { institution: "Testbroker", name: "Folio", type: "mf_folio_set", currency: "INR", country: "IN" });
      const f = await repo.createInstrument(db, { kind: "mf", name: "Sample credit fund", currency: "INR", assetClass: "debt", geography: "india" });
      await repo.createTransaction(db, { ...bankRow(a.id, "DEPOSIT", "2025-01-01", "1000", "units"), instrumentId: f.id, type: "BUY", quantity: D(100), price: D(10) });
    },
    save: async (db) =>
      perform(db, "fundEvent.save", {
        draft: { instrumentId: (await repo.listInstruments(db))[0]!.id, accountId: (await repo.listAccounts(db))[0]!.id, kind: "side_pocket", date: "2025-06-01", note: null, params: { sideInstrumentId: "new", units: null, navSide: "1", navTotal: "10" } },
        newSide: { name: "Side pocket", isin: null },
      }),
  },
  "a transaction by hand": { before: bankWithDeposit, save: async (db) => perform(db, "txn.create", bankRow(await bankId(db), "WITHDRAWAL", "2024-11-01", "300", "cash by hand")) },
  "the other side of a transfer": {
    before: bankWithDeposit,
    save: async (db) =>
      perform(db, "transfer.mirror", { legId: (await repo.allTransactions(db)).find((x) => x.narration === "NEFT TO OTHERBANK")!.id, toAccountId: (await repo.listAccounts(db)).find((a) => a.institution === "Otherbank")!.id }),
  },
};

describe("a save in several steps", () => {
  it.each(Object.entries(SAVES))("%s: whichever write fails, nothing of it is left, and saving again makes it once", async (_what, { before, save }) => {
    const clean = await testDb();
    await before(clean.db);
    const untouched = await ledgerOf(clean.db);
    await save(clean.db);
    const wanted = await ledgerOf(clean.db);
    expect(wanted).not.toEqual(untouched);
    let n = 1;
    for (; ; n++) {
      const { exec, db } = await testDb();
      await before(db);
      const failing = failingOnce(exec, n);
      const refused = await save(failing.db).then(() => false, () => true);
      if (!failing.failed()) break;
      if (refused) {
        expect([n, await ledgerOf(db), await kinds(db)]).toEqual([n, untouched, []]);
        await save(db);
      }
      expect([n, await ledgerOf(db)]).toEqual([n, wanted]);
    }
    expect(n).toBeGreaterThan(3);
  });
});
