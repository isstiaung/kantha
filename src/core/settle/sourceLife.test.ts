// A source's life across To settle and Sources: unused, seen in payments, an account with nothing in it, in and due.
// Synthetic accounts and rows; no real names.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { loadDecisions } from "@/core/decisions/journal";
import { perform } from "@/core/decisions";
import type { Db } from "@/core/db/drizzle";
import type { Account } from "@/core/db/schema";
import { testDb } from "@/core/db/testing";
import { D, ZERO } from "@/core/model/decimal";
import { nowIso } from "@/core/model/dates";
import type { AccountType } from "@/core/model/enums";
import * as repo from "@/core/repo";
import { acceptItem, openItems, settleList, sourcesOverview, statementsDue, type SourceRow } from "./index";
import { loadAccepted, loadRegistry, recordSeen, REGISTRY_KEY } from "./state";

const DAY = "2026-10-29";
const PAYS = "NEFT DR-UTIB0000123-SHRIRAM FINANCE LIMITED-NETBANK";
beforeAll(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(`${DAY}T12:00:00`));
});
afterAll(() => {
  vi.useRealTimers();
});

const account = (db: Db, institution: string, name: string, type: AccountType = "bank") => repo.createAccount(db, { name, institution, type, currency: "INR", country: "IN" });
const cash = (db: Db, a: Account, date: string, type: "DEPOSIT" | "WITHDRAWAL", amount: string, narration = "x", importBatchId?: string) =>
  repo.createTransaction(db, { accountId: a.id, instrumentId: null, type, tradeDate: date, quantity: null, price: null, amount: D(amount), fees: ZERO, taxes: ZERO, currency: "INR", narration, ...(importBatchId ? { importBatchId } : {}) });
const statement = (db: Db, a: Account, from: string, to: string) =>
  repo.createImportBatch(db, { source: "generic_csv", accountId: a.id, filename: `${a.name}-${to}.csv`, sha256: `${a.id}${to}`, storedPath: null, rowCount: 0, params: { period: { from, to } } });
const source = async (db: Db, id: string, opts = {}): Promise<SourceRow> => (await sourcesOverview(db, DAY, opts)).groups.flatMap((g) => g.sources).find((s) => s.id === id)!;

describe("what is still to import", () => {
  it("an empty app asks for nothing: every source is one the app can import", async () => {
    const { db, close } = await testDb();
    const list = await settleList(db, DAY);
    expect([list.open, list.plan, list.nextImport]).toEqual([[], [], null]);
    const o = await sourcesOverview(db, DAY);
    expect(o.totals.unused).toBe(o.totals.sources);
    close();
  });

  it("payments to an institution with no account are one question, and accepting it answers it everywhere", async () => {
    const { db, close } = await testDb();
    const b = await account(db, "HDFC Bank", "Savings");
    await cash(db, b, "2026-10-20", "WITHDRAWAL", "60000", PAYS);
    const list = await settleList(db, DAY);
    expect(list.open.filter((i) => i.sourceId === "shriram-finance").map((i) => i.id)).toEqual(["gap:untracked:shriram-finance"]);
    expect(list.plan).toEqual([]);
    expect(list.nextImport).toMatch(/Shriram/);
    expect((await source(db, "shriram-finance")).stage).toMatchObject({ s: "hinted", count: 1 });
    await acceptItem(db, list.open.find((i) => i.id === "gap:untracked:shriram-finance")!, "paid for someone else", DAY);
    const after = await settleList(db, DAY);
    expect([...after.open, ...after.plan].filter((i) => i.sourceId === "shriram-finance")).toEqual([]);
    expect(after.nextImport).toBeNull();
    close();
  });

  it("an empty account no source still to import stands for is listed: a second one of a bank already in, or one the app has no source for", async () => {
    const { db, close } = await testDb();
    const first = await account(db, "HDFC Bank", "Savings");
    await cash(db, first, "2026-10-20", "DEPOSIT", "100");
    const second = await account(db, "HDFC Bank", "Salary");
    const other = await account(db, "Sample Gramin Bank", "Savings");
    const wint = await account(db, "Wint Wealth", "Bonds", "bond_platform");
    const gone = await account(db, "Sample Gramin Bank", "Old");
    await repo.updateAccount(db, gone.id, { status: "dormant" });
    const plan = (await settleList(db, DAY)).plan.map((i) => i.id);
    expect(plan.sort()).toEqual([`plan:account:${second.id}`, `plan:account:${other.id}`, "plan:wint-wealth"].sort());
    expect(plan).not.toContain(`plan:account:${wint.id}`);
    await cash(db, second, "2026-10-20", "DEPOSIT", "100");
    const list = await settleList(db, DAY);
    expect(list.plan.map((i) => i.id)).not.toContain(`plan:account:${second.id}`);
    expect(list.settled.map((s) => s.id)).toEqual([`plan:account:${second.id}`]);
    close();
  });

  it("a source typed in by hand is not called imported", async () => {
    const { db, close } = await testDb();
    const b = await account(db, "HDFC Bank", "Savings");
    await cash(db, b, "2026-10-20", "DEPOSIT", "100");
    expect((await source(db, "hdfc-bank")).status).toBe("by_hand");
    await statement(db, b, "2026-09-01", "2026-09-30");
    expect((await source(db, "hdfc-bank")).status).toBe("imported");
    close();
  });
});

describe("what the app remembered of a source nothing points to", () => {
  it("is forgotten, not listed as settled; an acceptance of it stays, past the 30 days too, and it comes back with the reason when money goes there", async () => {
    const { db, close } = await testDb();
    const entry = (title: string) => ({ title, kind: "plan" as const, amount: null, currency: null, firstSeen: "2026-08-01", lastSeen: "2026-10-28" });
    await repo.setSetting(db, REGISTRY_KEY, { "plan:nps": entry("Import NPS"), "plan:shriram-finance": entry("Import Shriram") });
    await repo.setSetting(db, "settle.accepted", { "plan:shriram-finance": { reason: "no account there", amount: null, currency: null, acceptedAt: "2026-08-01", title: "Import Shriram", kind: "plan", basis: "none|0" } });
    const list = await settleList(db, DAY);
    expect(list.settled).toEqual([]);
    expect(await loadRegistry(db)).toEqual({});
    vi.setSystemTime(new Date("2026-12-29T12:00:00"));
    expect((await settleList(db, "2026-12-29")).settled).toEqual([]);
    expect(Object.keys(await loadAccepted(db))).toEqual(["plan:shriram-finance"]);
    const b = await account(db, "HDFC Bank", "Savings");
    await cash(db, b, "2026-12-20", "WITHDRAWAL", "5000", PAYS);
    const after = await settleList(db, "2026-12-29");
    expect(after.open.map((i) => i.id)).toContain("gap:untracked:shriram-finance");
    expect(after.reopened["gap:untracked:shriram-finance"]?.reason).toBe("no account there");
    vi.setSystemTime(new Date(`${DAY}T12:00:00`));
    close();
  });

  it("an Accept made while the list is being read is not written over", async () => {
    const { db, close } = await testDb();
    const item = (id: string) => ({ id, kind: "gap" as const, title: id, detail: "", atStake: null, settlers: [], route: "/import" as const });
    await acceptItem(db, item("old"), "settled long ago", "2026-08-01");
    await repo.setSetting(db, REGISTRY_KEY, { old: { title: "old", kind: "gap", amount: null, currency: null, firstSeen: "2026-08-01", lastSeen: "2026-08-01", settledAt: "2026-09-10" } });
    const get = repo.getSetting;
    let reads = 0;
    const spy = vi.spyOn(repo, "getSetting").mockImplementation(async (d, key) => {
      const value = await get(d, key);
      // the click lands just after the read that finds "old" stale
      if (key === "settle.accepted" && reads++ === 0) await acceptItem(db, item("new"), "mine", DAY);
      return value as never;
    });
    await recordSeen(db, [item("new")], DAY);
    spy.mockRestore();
    expect(Object.keys(await loadAccepted(db))).toEqual(["new"]);
    close();
  });
});

describe("a source's statements due", () => {
  it("the worst of its active accounts, each by its own files; dormant ones and accepted ones are left out", async () => {
    const { db, close } = await testDb();
    const fresh = await account(db, "Axis Bank", "Savings");
    const old = await account(db, "Axis Bank", "Salary");
    await statement(db, fresh, "2026-09-01", "2026-09-30");
    await statement(db, old, "2026-05-01", "2026-05-31");
    // the savings account's September statement says nothing of the salary account
    const s = await source(db, "axis-bank");
    expect([s.due!.status, s.due!.lastCovered, s.dueAccountId]).toEqual(["overdue", "2026-05-31", old.id]);
    expect((await statementsDue(db, DAY)).map((x) => x.id)).toEqual(["axis-bank"]);
    const behind = (await openItems(db, DAY)).find((i) => i.id === `gap:behind:${old.id}`)!;
    await acceptItem(db, behind, "the bank shows no older ones", DAY);
    expect((await source(db, "axis-bank")).due!.status).toBe("up_to_date");
    expect(await statementsDue(db, DAY)).toEqual([]);
    // a later statement moves the last day covered: the acceptance no longer holds, and it counts again
    await statement(db, old, "2026-06-01", "2026-06-30");
    expect((await statementsDue(db, DAY)).map((x) => x.dueAccountId)).toEqual([old.id]);
    await repo.updateAccount(db, old.id, { status: "dormant" });
    expect(await statementsDue(db, DAY)).toEqual([]);
    close();
  });
});

describe("accepting, kept with the amount it had", () => {
  const accept = (amount?: { amount: string; currency: string }) => ({
    seq: 1,
    kind: "settle.accept",
    payload: { item: { key: "gap:untracked:shriram-finance", title: "₹60,000 sent to Shriram Finance" }, reason: "paid for someone else", asOf: DAY, ...(amount ? { amount } : {}) },
    requires: [],
    recordedAt: nowIso(),
  });
  const ledger = async () => {
    const { db, close } = await testDb();
    const b = await account(db, "HDFC Bank", "Savings");
    await cash(db, b, "2026-10-20", "WITHDRAWAL", "60000", PAYS);
    return { db, close };
  };

  it("a replay over the same amount accepts it; over another leaves it open and says it was accepted before; an old decision accepts as before", async () => {
    for (const [amount, state] of [["60000", "accepted"], ["60000.60", "accepted"], ["45000", "open"], [undefined, "accepted"]] as const) {
      const { db, close } = await ledger();
      const r = await loadDecisions(db, [accept(amount ? { amount, currency: "INR" } : undefined)], []);
      expect([r.applied, r.failed]).toEqual([1, 0]);
      const list = await settleList(db, DAY);
      expect(list.accepted.map((a) => a.item.id), amount).toEqual(state === "accepted" ? ["gap:untracked:shriram-finance"] : []);
      expect(list.reopened["gap:untracked:shriram-finance"]?.reason, amount).toBe(state === "open" ? "paid for someone else" : undefined);
      close();
    }
  });

  it("the click keeps measured money, never a value the market moves", async () => {
    const { db, close } = await ledger();
    const gap = (await settleList(db, DAY)).open.find((i) => i.id === "gap:untracked:shriram-finance")!;
    await perform(db, "settle.accept", { item: gap, reason: "known", asOf: DAY });
    await perform(db, "settle.accept", { item: { ...gap, atStake: { ...gap.atStake!, measure: "unverified" } }, reason: "known", asOf: DAY });
    const payloads = (await repo.listDecisions(db)).map((d) => (d.payload as { amount?: unknown }).amount);
    expect(payloads).toEqual([{ amount: "60000", currency: "INR" }, undefined]);
    close();
  });

  it("reopening something no longer accepted has nothing left to do, and is no failure", async () => {
    const { db, close } = await testDb();
    const r = await loadDecisions(db, [{ seq: 1, kind: "settle.reopen", payload: { item: { key: "plan:nps", title: "Import NPS" } }, requires: [], recordedAt: nowIso() }], []);
    expect([r.applied, r.failed]).toEqual([1, 0]);
    close();
  });
});
