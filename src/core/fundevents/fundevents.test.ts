// Fund events and the ledger rows the app writes from them. Synthetic accounts, funds and narrations only.
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import type { Db } from "@/core/db/drizzle";
import { transferLinks, type Account, type Instrument, type Transaction } from "@/core/db/schema";
import { buildPositionBook, cashKey, instrumentKey } from "@/core/engine/positions";
import { buildAnalytics } from "@/core/analytics/context";
import { extractFlows } from "@/core/analytics/flows";
import { realisedPnl } from "@/core/analytics/realised";
import { D, ZERO, type Dec } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { loadEngineInput } from "@/core/reconcile/load";
import { suggestMirrors, suggestTransfers } from "@/core/transfers";
import { openItems } from "@/core/settle";
import { MAINTENANCE_TASKS, runMaintenance } from "@/core/maintenance";
import {
  applyFundEvents,
  fundEventOf,
  fundEventRoleOf,
  fundEventViews,
  namesPayer,
  paidToCredit,
  proposeEvent,
  proposeWindUp,
  removeFundEvent,
  saveFundEvent,
  saveFundEvents,
  windUpPayouts,
  type FundEventDraft,
} from "./index";

const MAIN_ISIN = "INF000A01AA1";
const SIDE_ISIN = "INF000A01SP2";

interface World {
  db: Db;
  close: () => void;
  folio: Account;
  bank: Account;
  fund: Instrument;
}

async function world(): Promise<World> {
  const { db, close } = await testDb();
  const folio = await repo.createAccount(db, { name: "Folios", institution: "Sample Registrar", type: "mf_folio_set", currency: "INR", country: "IN" });
  const bank = await repo.createAccount(db, { name: "Savings", institution: "Sample Bank", type: "bank", currency: "INR", country: "IN" });
  const fund = await repo.createInstrument(db, { kind: "mf", name: "Acme Short Term Fund", isin: MAIN_ISIN, currency: "INR", assetClass: "debt", geography: "india" });
  return { db, close, folio, bank, fund };
}

const fundRow = (db: Db, accountId: string, instrumentId: string, type: "BUY" | "SELL", date: string, units: string, amount: string) =>
  repo.createTransaction(db, { accountId, instrumentId, type, tradeDate: date, quantity: D(units), price: D(amount).div(units), amount: D(amount), fees: ZERO, taxes: ZERO, currency: "INR" });
const cashRow = (db: Db, accountId: string, type: "DEPOSIT" | "WITHDRAWAL", date: string, amount: string, narration = "") =>
  repo.createTransaction(db, { accountId, instrumentId: null, type, tradeDate: date, quantity: null, price: null, amount: D(amount), fees: ZERO, taxes: ZERO, currency: "INR", narration });
/** A purchase paid with money arriving in the folio the same day. */
async function bought(w: World, instrumentId: string, date: string, units: string, amount: string) {
  await cashRow(w.db, w.folio.id, "DEPOSIT", date, amount, "Paid from the bank");
  return fundRow(w.db, w.folio.id, instrumentId, "BUY", date, units, amount);
}

const book = async (db: Db) => buildPositionBook(await repo.allTransactions(db));
const pos = async (db: Db, accountId: string, instrumentId: string) => (await book(db)).get(instrumentKey(accountId, instrumentId));
const cashOf = async (db: Db, accountId: string) => (await book(db)).get(cashKey(accountId, "INR"))?.quantity ?? ZERO;
const eventRows = async (db: Db, eventId?: string) => (await repo.allTransactions(db)).filter((t) => (eventId ? fundEventOf(t) === eventId : fundEventOf(t) !== null));
const links = (db: Db) => db.select().from(transferLinks);
const analytics = async (db: Db) => buildAnalytics(await loadEngineInput(db));
const realisedTotal = async (db: Db) => realisedPnl(await analytics(db)).totalInr;

function payout(w: World, date: string, amount: string, units: string, paidTo: Parameters<typeof paidToCredit>[0] | null, opts: { final?: boolean; instrumentId?: string; paidBy?: string[] } = {}): FundEventDraft {
  return {
    kind: "payout_extinguish",
    instrumentId: opts.instrumentId ?? w.fund.id,
    accountId: w.folio.id,
    date,
    note: null,
    params: { units, amount, final: opts.final ?? false, paidBy: opts.paidBy ?? ["ACME"], paidTo: paidTo ? paidToCredit(paidTo) : { kind: "untracked" } },
  };
}
const credit = (t: Transaction) => ({ txnId: t.id, accountId: t.accountId, date: t.tradeDate, amount: t.amount, narration: t.narration });

describe("a payout extinguishing units", () => {
  it("sells the units for the amount (FIFO gain) and the money leaves to the bank credit it reached, linked and reviewed", async () => {
    const w = await world();
    const { db } = w;
    await bought(w, w.fund.id, "2016-08-09", "100", "1000");
    await bought(w, w.fund.id, "2016-11-14", "50", "600");
    const cr = await cashRow(db, w.bank.id, "DEPOSIT", "2018-07-05", "1250", "NEFT CR-ACME MUTUAL FUND-REF0001");
    const ev = await saveFundEvent(db, payout(w, "2018-07-04", "1250", "110", credit(cr)));

    const p = (await pos(db, w.folio.id, w.fund.id))!;
    expect(p.quantity.toFixed()).toBe("40");
    // FIFO: the 100 units of August (1,000) and 10 of November (120) went for 1,250
    expect(p.realizedNative.toFixed(2)).toBe("130.00");
    expect(p.lots.map((l) => [l.date, l.quantity.toFixed(), l.costNative.toFixed(2)])).toEqual([["2016-11-14", "40", "480.00"]]);
    expect((await cashOf(db, w.folio.id)).toFixed(2)).toBe("0.00");
    const [link] = await links(db);
    const paid = (await eventRows(db, ev.id)).find((t) => fundEventRoleOf(t) === "paid")!;
    expect([link!.outTxnId, link!.inTxnId]).toEqual([paid.id, cr.id]);
    expect((await repo.getTransaction(db, cr.id))!.flowClass).toBe("internal");
    expect((await realisedTotal(db)).toFixed(2)).toBe("130.00");
    // the portfolio sees the money leave: a flow out of 1,250 on the day
    const flows = extractFlows(await analytics(db), { kind: "portfolio" }, "2018-01-01", "2018-12-31").flows;
    expect(flows.map((f) => [f.type, f.amountInr.toFixed(2)])).toEqual([["WITHDRAWAL", "1250.00"]]);
    w.close();
  });

  it("re-applies to nothing, rewrites on an edit, undoes a hand edit, and removes its rows and link when deleted", async () => {
    const w = await world();
    const { db } = w;
    await bought(w, w.fund.id, "2016-08-09", "100", "1000");
    const cr = await cashRow(db, w.bank.id, "DEPOSIT", "2018-07-05", "1250", "NEFT CR-ACME MUTUAL FUND-REF0001");
    const ev = await saveFundEvent(db, payout(w, "2018-07-04", "1250", "60", credit(cr)));
    expect((await applyFundEvents(db)).changed).toBe(0);
    expect((await applyFundEvents(db, w.fund.id)).changed).toBe(0);

    // an edit: more units for the same money
    await saveFundEvent(db, { ...payout(w, "2018-07-04", "1250", "80", credit(cr)), id: ev.id });
    expect((await pos(db, w.folio.id, w.fund.id))!.quantity.toFixed()).toBe("20");
    expect(await eventRows(db, ev.id)).toHaveLength(2);
    expect(await links(db)).toHaveLength(1);

    // a hand edit to the app's row is undone on the next run
    const sell = (await eventRows(db, ev.id)).find((t) => t.type === "SELL")!;
    await repo.updateTransaction(db, sell.id, { amount: D(9) });
    expect((await applyFundEvents(db)).changed).toBe(1);
    expect((await repo.getTransaction(db, sell.id))!.amount.toFixed(2)).toBe("1250.00");

    // the maintenance task runs it on every open
    expect(MAINTENANCE_TASKS.find((t) => t.key === "fund-events")?.every).toBe(true);
    await repo.updateTransaction(db, sell.id, { amount: D(9) });
    await runMaintenance(db);
    expect((await repo.getTransaction(db, sell.id))!.amount.toFixed(2)).toBe("1250.00");

    await removeFundEvent(db, ev.id);
    expect(await eventRows(db)).toHaveLength(0);
    expect(await links(db)).toHaveLength(0);
    expect((await repo.getTransaction(db, cr.id))!.flowClass).toBeNull();
    expect((await pos(db, w.folio.id, w.fund.id))!.quantity.toFixed()).toBe("100");
    w.close();
  });

  it("into an account the app does not have: the money leaves unlinked, nothing pairs it, and To settle lists it until a credit is ticked", async () => {
    const w = await world();
    const { db } = w;
    await bought(w, w.fund.id, "2016-08-09", "100", "1000");
    // a bank credit of the same money in a nearby day, from some other payer: not this payout
    const other = await cashRow(db, w.bank.id, "DEPOSIT", "2018-07-04", "1250", "NEFT CR-ACME MUTUAL FUND-REF0002");
    const ev = await saveFundEvent(db, payout(w, "2018-07-04", "1250", "100", null, { final: true }));
    const paid = (await eventRows(db, ev.id)).find((t) => fundEventRoleOf(t) === "paid")!;
    expect(paid.raw).toMatchObject({ untracked: true });
    expect(paid.flowClass).toBe("internal");
    expect(await links(db)).toHaveLength(0);
    // net worth stays right: the folio's cash is back at zero and the units are gone
    expect((await cashOf(db, w.folio.id)).toFixed(2)).toBe("0.00");
    expect((await pos(db, w.folio.id, w.fund.id))!.quantity.toFixed()).toBe("0");
    // neither transfer matching nor the one-sided transfers pick it up
    expect((await suggestTransfers(db)).some((s) => s.from.id === paid.id)).toBe(false);
    expect((await suggestMirrors(db)).some((m) => m.leg.id === paid.id)).toBe(false);

    const gap = (await openItems(db, "2026-10-29")).find((i) => i.id === `gap:payout:${ev.id}`)!;
    expect(gap.title).toBe("Acme Short Term Fund: ₹1,250 paid into an account not in the app");
    expect(gap.atStake).toMatchObject({ measure: "unrecorded" });
    expect(gap.atStake!.inr!.toFixed(2)).toBe("1250.00");
    expect([gap.route, gap.routeSearch]).toEqual(["/instruments", `?events=${w.fund.id}`]);

    // the account is imported after all and its credit ticked: linked, and the item goes
    await saveFundEvent(db, { ...payout(w, "2018-07-04", "1250", "100", credit(other), { final: true }), id: ev.id });
    const after = (await eventRows(db, ev.id)).find((t) => fundEventRoleOf(t) === "paid")!;
    expect(after.raw).not.toHaveProperty("untracked");
    expect(await links(db)).toHaveLength(1);
    expect((await openItems(db, "2026-10-29")).some((i) => i.id === `gap:payout:${ev.id}`)).toBe(false);
    w.close();
  });

  it("finds its credit again after the bank statement is deleted and imported anew", async () => {
    const w = await world();
    const { db } = w;
    await bought(w, w.fund.id, "2016-08-09", "100", "1000");
    const cr = await cashRow(db, w.bank.id, "DEPOSIT", "2018-07-05", "1250", "NEFT CR-ACME MUTUAL FUND-REF0001");
    const ev = await saveFundEvent(db, payout(w, "2018-07-04", "1250", "100", credit(cr)));
    // the statement goes, and with it the credit and its link
    await repo.deleteTransferLinksForTransactions(db, [cr.id]);
    await repo.deleteTransaction(db, cr.id);
    await applyFundEvents(db);
    expect((await eventRows(db, ev.id)).find((t) => fundEventRoleOf(t) === "paid")!.raw).toMatchObject({ creditMissing: true });
    expect((await openItems(db, "2026-10-29")).find((i) => i.id === `gap:payout:${ev.id}`)?.title).toContain("a bank credit that is gone");
    // the same statement imported again: the same credit under a new id
    const again = await cashRow(db, w.bank.id, "DEPOSIT", "2018-07-05", "1250", "NEFT CR-ACME MUTUAL FUND-REF0001");
    await applyFundEvents(db);
    const [link] = await links(db);
    expect(link!.inTxnId).toBe(again.id);
    expect(((await repo.getFundEvent(db, ev.id))!.params as { paidTo: { txnId: string } }).paidTo.txnId).toBe(again.id);
    expect((await applyFundEvents(db)).changed).toBe(0);
    w.close();
  });

  it("follows its bank statement through a delete and a re-import, without waiting for the next open", async () => {
    const w = await world();
    const { db } = w;
    const { commitImport, deleteImport } = await import("@/core/importers/commit");
    await bought(w, w.fund.id, "2016-08-09", "100", "1000");
    const statement = (sha: string) =>
      commitImport(db, { source: "generic", accountId: w.bank.id, currency: "INR", filename: `${sha}.csv`, sha256: sha, storedPath: null, params: {}, checkpoint: null, fresh: [{ row: { tradeDate: "2018-07-05", type: "DEPOSIT", amount: D(1250), fees: ZERO, taxes: ZERO, currency: "INR", narration: "NEFT CR-ACME MUTUAL FUND-REF0001", rowIndex: 0, raw: {} }, hash: `${sha}-0` }] });
    const first = await statement("s1");
    const cr = (await repo.allTransactions(db)).find((t) => t.importBatchId === first.batchId)!;
    const ev = await saveFundEvent(db, payout(w, "2018-07-04", "1250", "100", credit(cr)));
    await deleteImport(db, first.batchId);
    expect((await eventRows(db, ev.id)).find((t) => fundEventRoleOf(t) === "paid")!.raw).toMatchObject({ creditMissing: true });
    expect((await eventRows(db, ev.id)).find((t) => fundEventRoleOf(t) === "paid")!.flowClass).toBe("internal");
    await statement("s2");
    const [link] = await links(db);
    expect((await repo.getTransaction(db, link!.inTxnId))!.narration).toBe("NEFT CR-ACME MUTUAL FUND-REF0001");
    w.close();
  });

  it("a final payout takes what earlier payouts left; one that asks for more units than are held is capped and says so", async () => {
    const w = await world();
    const { db } = w;
    await bought(w, w.fund.id, "2016-08-09", "100", "1000");
    const first = await saveFundEvent(db, payout(w, "2018-07-04", "500", "30", null));
    const last = await saveFundEvent(db, payout(w, "2018-11-22", "900", "0", null, { final: true }));
    expect((await eventRows(db, last.id)).find((t) => t.type === "SELL")!.quantity!.toFixed()).toBe("70");
    // the first is edited to take more: the final one follows
    await saveFundEvent(db, { ...payout(w, "2018-07-04", "500", "40", null), id: first.id });
    expect((await eventRows(db, last.id)).find((t) => t.type === "SELL")!.quantity!.toFixed()).toBe("60");
    await saveFundEvent(db, { ...payout(w, "2018-07-04", "500", "140", null), id: first.id });
    const views = await fundEventViews(db, w.fund.id);
    expect(views.find((v) => v.row.id === first.id)!.problems.join(" ")).toContain("Only 100 units are held on 4 Jul 2018; this payment cancels 140. It cancels the 100 held.");
    expect((await pos(db, w.folio.id, w.fund.id))!.quantity.toFixed()).toBe("0");
    w.close();
  });
});

describe("a payout keeping units", () => {
  it("is income attributed to the holding by default, and works when no units remain", async () => {
    const w = await world();
    const { db } = w;
    await bought(w, w.fund.id, "2016-08-09", "100", "1000");
    await saveFundEvent(db, payout(w, "2018-07-04", "1100", "100", null, { final: true }));
    const cr = await cashRow(db, w.bank.id, "DEPOSIT", "2020-10-15", "35.00", "NEFT CR-ACME MUTUAL FUND-DISTRIBUTION");
    const ev = await saveFundEvent(db, { kind: "payout_keep", instrumentId: w.fund.id, accountId: w.folio.id, date: "2020-10-15", note: null, params: { amount: "35.00", treatment: "income", incomeType: "INTEREST", paidBy: ["ACME"], paidTo: paidToCredit(credit(cr)) } });
    const rows = await eventRows(db, ev.id);
    expect(rows.map((t) => [t.type, t.instrumentId, t.amount.toFixed(2)]).sort()).toEqual([["INTEREST", w.fund.id, "35.00"], ["WITHDRAWAL", null, "35.00"]]);
    expect((await pos(db, w.folio.id, w.fund.id))!.quantity.toFixed()).toBe("0");
    expect((await cashOf(db, w.folio.id)).toFixed(2)).toBe("0.00");
    expect(await links(db)).toHaveLength(1);
    expect((await realisedTotal(db)).toFixed(2)).toBe("100.00");
    w.close();
  });

  it("a return of capital lowers the cost by the amount and books no income and no gain; it falls back to income when there is no cost to return", async () => {
    const w = await world();
    const { db } = w;
    await bought(w, w.fund.id, "2016-08-09", "100", "1000");
    const roc = await saveFundEvent(db, { kind: "payout_keep", instrumentId: w.fund.id, accountId: w.folio.id, date: "2018-07-04", note: null, params: { amount: "200", treatment: "return_of_capital", incomeType: "DIVIDEND", paidBy: ["ACME"], paidTo: { kind: "untracked" } } });
    const p = (await pos(db, w.folio.id, w.fund.id))!;
    expect([p.quantity.toFixed(), p.costNative.toFixed(2), p.realizedNative.toFixed(2)]).toEqual(["100", "800.00", "0.00"]);
    const rows = await eventRows(db, roc.id);
    expect(rows.some((t) => t.type === "DIVIDEND" || t.type === "INTEREST")).toBe(false);
    expect((await cashOf(db, w.folio.id)).toFixed(2)).toBe("0.00");
    const a = await analytics(db);
    expect(realisedPnl(a).sales).toHaveLength(0);
    // the money leaves the holding: a flow out of the fund's own scope, nothing at the portfolio's but the money leaving it
    expect(extractFlows(a, { kind: "instrument", instrumentId: w.fund.id }, "2018-01-01", "2018-12-31").flows.map((f) => [f.type, f.amountInr.toFixed(2)])).toEqual([["SELL", "200.00"]]);
    expect(extractFlows(a, { kind: "portfolio" }, "2018-01-01", "2018-12-31").flows.map((f) => [f.type, f.amountInr.toFixed(2)])).toEqual([["WITHDRAWAL", "200.00"]]);
    // a sale later realises against the lowered cost
    await fundRow(db, w.folio.id, w.fund.id, "SELL", "2019-02-14", "100", "1100");
    expect((await realisedTotal(db)).toFixed(2)).toBe("300.00");

    // more than the cost (800 left after the first): 800 is returned, taking the cost to nil, and the 4,200 beyond it is
    // income, and it says so
    const big = await saveFundEvent(db, { kind: "payout_keep", instrumentId: w.fund.id, accountId: w.folio.id, date: "2018-09-12", note: null, params: { amount: "5000", treatment: "return_of_capital", incomeType: "DIVIDEND", paidBy: ["ACME"], paidTo: { kind: "untracked" } } });
    const bigRows = await eventRows(db, big.id);
    expect(bigRows.filter((t) => t.type === "DIVIDEND").map((t) => t.amount.toFixed(2))).toEqual(["4200.00"]);
    expect(bigRows.filter((t) => t.type === "SELL").map((t) => t.amount.toFixed(2))).toEqual(["800.00"]);
    expect((await pos(db, w.folio.id, w.fund.id))!.costNative.toFixed(2)).toBe("0.00");
    const view = (await fundEventViews(db, w.fund.id)).find((v) => v.row.id === big.id)!;
    expect(view.problems.join(" ")).toContain("beyond it counts as a dividend.");
    expect(view.facts!.bookedAs).toBe("income");
    expect([view.facts!.capitalReturned?.toFixed(2), view.facts!.incomeBooked?.toFixed(2)]).toEqual(["800.00", "4200.00"]);
    w.close();
  });
});

describe("a side-pocket allotment", () => {
  it("splits each lot's cost by NAV (s.49(2AG)/(2AH)), keeps the purchase dates, allots one unit per settled unit, and is no flow for returns", async () => {
    const w = await world();
    const { db } = w;
    const side = await repo.createInstrument(db, { kind: "mf", name: "Acme Short Term Fund Segregated Portfolio 1", isin: SIDE_ISIN, currency: "INR", assetClass: "debt", geography: "india" });
    await bought(w, w.fund.id, "2020-02-13", "100", "1000");
    await bought(w, w.fund.id, "2020-08-17", "50", "600");
    const ev = await saveFundEvent(db, { kind: "side_pocket", instrumentId: w.fund.id, accountId: w.folio.id, date: "2021-03-19", note: null, params: { sideInstrumentId: side.id, units: null, navSide: "3", navTotal: "12" } });
    const s = (await pos(db, w.folio.id, side.id))!;
    expect(s.lots.map((l) => [l.date, l.quantity.toFixed(), l.costNative.toFixed(2)])).toEqual([["2020-02-13", "100", "250.00"], ["2020-08-17", "50", "150.00"]]);
    const m = (await pos(db, w.folio.id, w.fund.id))!;
    expect([m.quantity.toFixed(), m.costNative.toFixed(2)]).toEqual(["150", "1200.00"]);
    expect(m.lots.map((l) => l.costNative.toFixed(2))).toEqual(["750.00", "450.00"]);
    expect((await realisedTotal(db)).toFixed(2)).toBe("0.00");
    // no money moved: no flow at the portfolio's scope, nor the side pocket's rows anywhere
    const a = await analytics(db);
    const ids = new Set((await eventRows(db, ev.id)).map((t) => t.id));
    expect(extractFlows(a, { kind: "portfolio" }, "2020-12-31", "2021-12-31").flows).toHaveLength(0);
    expect(extractFlows(a, { kind: "assetClass", assetClass: "debt" }, "2020-12-31", "2021-12-31").flows.filter((f) => ids.has(f.txnId))).toHaveLength(0);
    // a sale of the side pocket's units is long-term from the original purchase
    await fundRow(db, w.folio.id, side.id, "SELL", "2023-11-14", "150", "700");
    const sale = realisedPnl(await analytics(db)).sales.find((x) => x.instrumentId === side.id)!;
    expect(sale.lots.map((l) => [l.acquiredDate, l.longTerm])).toEqual([["2020-02-13", true], ["2020-08-17", true]]);
    expect(sale.gainInr!.toFixed(2)).toBe("300.00");
    expect((await applyFundEvents(db)).changed).toBe(0);
    w.close();
  });

  it("valued at nothing: the side pocket costs nil and the main fund keeps its whole cost; a purchase on the split day gets no units", async () => {
    const w = await world();
    const { db } = w;
    const side = await repo.createInstrument(db, { kind: "mf", name: "Acme Segregated Portfolio 1", isin: SIDE_ISIN, currency: "INR", assetClass: "debt", geography: "india" });
    await bought(w, w.fund.id, "2020-10-06", "100", "1000");
    await bought(w, w.fund.id, "2021-03-19", "10", "120");
    const ev = await saveFundEvent(db, { kind: "side_pocket", instrumentId: w.fund.id, accountId: w.folio.id, date: "2021-03-19", note: null, params: { sideInstrumentId: side.id, units: null, navSide: "0", navTotal: "10.5" } });
    const rows = await eventRows(db, ev.id);
    expect(rows.map((t) => t.type)).toEqual(["DEPOSIT"]);
    const s = (await pos(db, w.folio.id, side.id))!;
    expect([s.quantity.toFixed(), s.costNative.toFixed(2), s.lots[0]!.date]).toEqual(["100", "0.00", "2020-10-06"]);
    expect((await pos(db, w.folio.id, w.fund.id))!.costNative.toFixed(2)).toBe("1120.00");
    w.close();
  });
});

describe("a scheme merger", () => {
  it("turns the units into the new scheme's at the ratio, lot by lot, keeping cost and purchase dates; no gain and no flow", async () => {
    const w = await world();
    const { db } = w;
    const target = await repo.createInstrument(db, { kind: "mf", name: "Acme Dynamic Bond Fund", isin: "INF000A01DB3", currency: "INR", assetClass: "debt", geography: "india" });
    await bought(w, w.fund.id, "2017-02-09", "100", "1000");
    await bought(w, w.fund.id, "2018-04-12", "50", "700");
    const ev = await saveFundEvent(db, { kind: "merger", instrumentId: w.fund.id, accountId: w.folio.id, date: "2019-09-16", note: null, params: { toInstrumentId: target.id, ratio: "0.5" } });
    expect((await pos(db, w.folio.id, w.fund.id))!.quantity.toFixed()).toBe("0");
    const b = (await pos(db, w.folio.id, target.id))!;
    expect(b.lots.map((l) => [l.date, l.quantity.toFixed(), l.costNative.toFixed(2)])).toEqual([["2017-02-09", "50", "1000.00"], ["2018-04-12", "25", "700.00"]]);
    expect((await realisedTotal(db)).toFixed(2)).toBe("0.00");
    const a = await analytics(db);
    const ids = new Set((await eventRows(db, ev.id)).map((t) => t.id));
    expect(extractFlows(a, { kind: "portfolio" }, "2018-12-31", "2019-12-31").flows).toHaveLength(0);
    expect(extractFlows(a, { kind: "account", accountId: w.folio.id }, "2018-12-31", "2019-12-31").flows.filter((f) => ids.has(f.txnId))).toHaveLength(0);
    // the merged units sold: the gain is on the carried cost, long-term from the old purchases
    await fundRow(db, w.folio.id, target.id, "SELL", "2020-02-06", "75", "2500");
    const sale = realisedPnl(await analytics(db)).sales[0]!;
    expect([sale.gainInr!.toFixed(2), sale.lots.map((l) => l.acquiredDate).join(",")]).toEqual(["800.00", "2017-02-09,2018-04-12"]);
    // the target's own Events list shows it as incoming
    expect((await fundEventViews(db, target.id)).map((v) => v.incoming)).toEqual([true]);
    w.close();
  });
});

describe("what the app pre-fills", () => {
  it("units held settled on the day, the NAV on and before it, and bank credits near it that name a payer", async () => {
    const w = await world();
    const { db } = w;
    await bought(w, w.fund.id, "2018-02-20", "100", "1000");
    await bought(w, w.fund.id, "2018-07-04", "10", "105");
    await repo.upsertPrices(db, [
      { instrumentId: w.fund.id, date: "2018-07-03", price: D("10.5"), currency: "INR", source: "amfi" },
      { instrumentId: w.fund.id, date: "2018-07-04", price: D("10.6"), currency: "INR", source: "amfi" },
    ]);
    const near = await cashRow(db, w.bank.id, "DEPOSIT", "2018-07-09", "500", "NEFT CR-HDFC0000001-ACME MUTUAL FUND-REF0003");
    await cashRow(db, w.bank.id, "DEPOSIT", "2018-07-29", "400", "NEFT CR-HDFC0000001-ACME MUTUAL FUND-REF0004"); // 25 days on
    const distributor = await cashRow(db, w.bank.id, "DEPOSIT", "2018-07-05", "800", "NEFT CR-ABCD0000001-NORTHSTAR FUND SERVICES PRIVATE LIMITED-XX0001");
    const linked = await cashRow(db, w.bank.id, "DEPOSIT", "2018-07-06", "300", "NEFT CR-ACME MUTUAL FUND-REF0005");
    const out = await cashRow(db, w.folio.id, "WITHDRAWAL", "2018-07-06", "300", "Paid out");
    await (await import("@/core/transfers")).confirmTransfer(db, { fromTxnId: out.id, toTxnId: linked.id, madeBy: "you" });
    await cashRow(db, w.bank.id, "DEPOSIT", "2018-07-07", "999", "UPI-SOMEONE-PAYMENT");

    const p = await proposeEvent(db, { instrumentId: w.fund.id, date: "2018-07-04" });
    expect(p.accountId).toBe(w.folio.id);
    expect([p.units.toFixed(), p.cost.toFixed(2)]).toEqual(["100", "1000.00"]);
    expect([p.nav!.price.toFixed(), p.nav!.date, p.navBefore!.price.toFixed()]).toEqual(["10.6", "2018-07-04", "10.5"]);
    expect(p.paidBy).toEqual(["ACME"]);
    expect(p.credits.map((c) => c.txnId)).toEqual([near.id]);
    // a payer other than the fund house, added by the user
    const more = await proposeEvent(db, { instrumentId: w.fund.id, date: "2018-07-04", paidBy: ["ACME", "NORTHSTAR FUND SERVICES"] });
    expect(more.credits.map((c) => [c.txnId, c.matched])).toEqual([[distributor.id, "NORTHSTAR FUND SERVICES"], [near.id, "ACME"]]);
    // without a date: over the holding's life
    expect((await proposeEvent(db, { instrumentId: w.fund.id })).credits).toHaveLength(2);
    // a credit another event stands on is not offered again, except to that event
    const ev = await saveFundEvent(db, payout(w, "2018-07-09", "500", "10", credit(near)));
    expect((await proposeEvent(db, { instrumentId: w.fund.id, date: "2018-07-04" })).credits).toHaveLength(0);
    expect((await proposeEvent(db, { instrumentId: w.fund.id, date: "2018-07-04", eventId: ev.id })).credits.map((c) => c.txnId)).toEqual([near.id]);
    w.close();
  });

  it("names a payer by whole words, any case and spacing", () => {
    expect(namesPayer("NEFT CR-ABCD0000001-NORTHSTAR FUND SERVICES PRIVATE LIMITED-XX", ["ACME", "northstar fund services"])).toBe("northstar fund services");
    expect(namesPayer("NEFT CR-ACMEX CAPITAL", ["ACME"])).toBeNull();
    expect(namesPayer("ACH CR ACME_MF", ["ACME"])).toBe("ACME");
  });

  it("a wind-up: one payout per credit, units shared by amount, the last final", () => {
    const c = (date: string, amount: string) => ({ date, amount: D(amount) });
    const out = windUpPayouts(D("100"), [c("2018-10-03", "100"), c("2018-06-04", "300")]);
    expect(out.map((o) => [o.credit.date, o.units.toFixed(), o.final])).toEqual([["2018-06-04", "75", false], ["2018-10-03", "25", true]]);
  });
});

describe("To settle routes a fund the statement holds none of to its Events list", () => {
  it("the mismatch says recording the payouts settles it, and recording them does", async () => {
    const w = await world();
    const { db } = w;
    await bought(w, w.fund.id, "2016-08-09", "100", "1000");
    await repo.addCheckpoint(db, { accountId: w.folio.id, date: "2019-03-31", kind: "holding", instrumentId: w.fund.id, quantity: D(0), currency: "INR", source: "cas" });
    const item = (await openItems(db, "2026-10-29")).find((i) => i.kind === "mismatch" && i.instrumentId === w.fund.id)!;
    expect([item.route, item.routeSearch, item.routeLabel]).toEqual(["/instruments", `?events=${w.fund.id}`, "Events"]);
    expect(item.detail).toContain("Record the fund's payouts on its Events list");
    await saveFundEvent(db, payout(w, "2018-11-22", "1100", "0", null, { final: true }));
    expect((await openItems(db, "2026-10-29")).some((i) => i.kind === "mismatch" && i.instrumentId === w.fund.id)).toBe(false);
    w.close();
  });
});

describe("a wound-up fund with a side pocket, end to end", () => {
  // every kind of event in one invented fund: two purchases, a side pocket, tranches paid by a distributor rather than the fund
  // house, the side pocket paid out in parts, and a distribution after every unit is gone
  it("realises the gains and books the late income: together the money back less the money in", async () => {
    const w = await world();
    const { db } = w;
    const side = await repo.createInstrument(db, { kind: "mf", name: "Acme Short Term Fund Segregated Portfolio 1", isin: SIDE_ISIN, currency: "INR", assetClass: "debt", geography: "india" });
    await bought(w, w.fund.id, "2020-02-13", "1000", "10000");
    await bought(w, w.fund.id, "2020-08-17", "500", "6000");

    // the side pocket, at a tenth of the NAV: 1,600 of the 16,000 paid moves to it
    const split = await proposeEvent(db, { instrumentId: w.fund.id, date: "2021-03-19" });
    expect(split.units.toFixed()).toBe("1500");
    await saveFundEvent(db, { kind: "side_pocket", instrumentId: w.fund.id, accountId: w.folio.id, date: "2021-03-19", note: null, params: { sideInstrumentId: side.id, units: null, navSide: "1", navTotal: "10" } });
    expect((await pos(db, w.folio.id, w.fund.id))!.costNative.toFixed(2)).toBe("14400.00");
    expect((await pos(db, w.folio.id, side.id))!.quantity.toFixed()).toBe("1500");

    // four tranches, paid by a distributor
    const tranches: [string, string][] = [
      ["2021-10-05", "6000"],
      ["2022-01-11", "4500"],
      ["2022-06-07", "3000"],
      ["2022-11-15", "1500"],
    ];
    for (const [d, a] of tranches) await cashRow(db, w.bank.id, "DEPOSIT", d, a, `NEFT CR-ABCD0000001-NORTHSTAR FUND SERVICES PRIVATE LIMITED-XXXXXX1234-${d.replaceAll("-", "")}01`);
    // the fund house's own name finds none of them; the distributor's finds all four
    expect((await proposeEvent(db, { instrumentId: w.fund.id })).credits).toHaveLength(0);
    const life = await proposeEvent(db, { instrumentId: w.fund.id, paidBy: ["ACME", "NORTHSTAR FUND SERVICES"] });
    expect(life.credits).toHaveLength(4);
    const drafts = proposeWindUp(w.fund.id, w.folio.id, life.units, life.credits, life.paidBy);
    expect(drafts.map((d) => (d.params as { final: boolean }).final)).toEqual([false, false, false, true]);
    await saveFundEvents(db, drafts);
    expect((await pos(db, w.folio.id, w.fund.id))!.quantity.toFixed()).toBe("0");
    expect(await links(db)).toHaveLength(4);

    // the side pocket paid in parts by extinguishing units, the last 1,000 units for ₹2,000
    const sidePaid: [string, string, string, boolean][] = [
      ["2022-08-23", "700", "500", false],
      ["2024-01-16", "2000", "1000", true],
    ];
    for (const [d, a, units, final] of sidePaid) {
      const cr = await cashRow(db, w.bank.id, "DEPOSIT", d, a, `NEFT CR-ABCD0000002-ACME MF SEGREGATED PORTFOLIO 1-${d.replaceAll("-", "")}`);
      const p = await proposeEvent(db, { instrumentId: side.id, date: d });
      expect(p.credits.map((c) => c.txnId)).toEqual([cr.id]);
      await saveFundEvent(db, payout(w, d, a, units, credit(cr), { final, instrumentId: side.id }));
    }
    const lastSell = (await eventRows(db)).find((t) => t.instrumentId === side.id && t.type === "SELL" && t.tradeDate === "2024-01-16")!;
    expect(lastSell.quantity!.toFixed()).toBe("1000");
    expect((await pos(db, w.folio.id, side.id))!.quantity.toFixed()).toBe("0");

    // ₹40 after every unit was gone: income
    const late = await cashRow(db, w.bank.id, "DEPOSIT", "2024-05-14", "40", "NEFT CR-ABCD0000002-ACME MF DISTRIBUTION");
    await saveFundEvent(db, { kind: "payout_keep", instrumentId: side.id, accountId: w.folio.id, date: "2024-05-14", note: null, params: { amount: "40", treatment: "income", incomeType: "INTEREST", paidBy: ["ACME"], paidTo: paidToCredit(credit(late)) } });

    const a = await analytics(db);
    const realised = realisedPnl(a);
    const income = (await eventRows(db)).filter((t) => t.type === "INTEREST" || t.type === "DIVIDEND").reduce((s: Dec, t) => s.plus(t.amount), ZERO);
    // the tranches: 15,000 − 14,400 = 600; the side pocket: 2,700 − 1,600 = 1,100
    expect(realised.totalInr.toFixed(2)).toBe("1700.00");
    expect(income.toFixed(2)).toBe("40.00");
    expect(realised.totalInr.plus(income).toFixed(2)).toBe(D(17740).minus(16000).toFixed(2));
    // the side pocket's units are held from the fund's purchases: a payout after more than 36 months is long-term (a debt fund)
    const sideSales = realised.sales.filter((s) => s.instrumentId === side.id);
    expect(sideSales.flatMap((s) => s.lots.map((l) => l.acquiredDate))).toEqual(["2020-02-13", "2020-02-13", "2020-08-17"]);
    expect(sideSales.map((s) => [s.date, s.lots.every((l) => l.longTerm)])).toEqual([["2022-08-23", false], ["2024-01-16", true]]);
    // every payout reached the bank: the folio holds no cash, and the portfolio's flows are the money in and the money back
    expect((await cashOf(db, w.folio.id)).toFixed(2)).toBe("0.00");
    const flows = extractFlows(a, { kind: "portfolio" }, "2019-01-01", "2026-10-29");
    expect(flows.netContributionInr.toFixed(2)).toBe(D(16000).minus(17740).toFixed(2));
    expect(flows.flows.filter((f) => f.date === "2021-03-19")).toHaveLength(0);
    // nothing left to settle about the fund's money
    expect((await openItems(db, "2026-10-29")).filter((i) => i.id.startsWith("gap:payout:"))).toHaveLength(0);
    expect((await applyFundEvents(db)).changed).toBe(0);
    w.close();
  });
});
