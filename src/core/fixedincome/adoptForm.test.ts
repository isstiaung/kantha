// "Add all with the app's values" (DepositsFound.tsx) books what clicking through each deposit's Add dialog unedited
// does. The oracle is the dialog as it was before its defaults moved to adoptForm.ts, copied below.
// Synthetic numbers; deposit numbers are made up.
import { afterEach, describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import type { Transaction } from "@/core/db/schema";
import { D, ZERO, type Dec } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { addMonths } from "./accrual";
import { adoptAllWithDefaults, adoptDefaults, adoptRequest, checkAdoptFields, depositsToAdd, renewalPartner } from "./adoptForm";
import { adoptDeposit, scanDepositsDetailed, setDepositIgnored, type DepositCandidate } from "./scan";
import { serialiseTerms, type AssumableKey, type FixedIncomeTerms } from "./terms";

type Db = Awaited<ReturnType<typeof testDb>>["db"];
type NewRow = Omit<Transaction, "id" | "createdAt">;
function row(accountId: string, tradeDate: string, type: Transaction["type"], amount: string, narration: string): NewRow {
  // the same in every database seeded, so rows can be matched across them
  return { accountId, instrumentId: null, type, tradeDate, tradeAt: null, quantity: null, price: null, amount: D(amount), fees: ZERO, taxes: ZERO, currency: "INR", fxRateToInr: null, narration, notes: null, groupId: null, flowClass: null, importBatchId: null, sourceRowHash: `${tradeDate} ${narration}`, raw: null };
}

const asOf = "2026-10-29";

/** Every kind of row the table offers: closed FD and RD, an RD and an FD renewed into another number, an FD renewed under its own, open ones. */
function hdfc(a: string): NewRow[] {
  return [
    // closed FD
    row(a, "2014-12-03", "WITHDRAWAL", "25000", "FD BOOKED THROUGH NET-50300012345678"),
    row(a, "2016-02-24", "DEPOSIT", "25000", "IB FD PREMAT PRINCIPAL-50300012345678"),
    row(a, "2016-02-24", "INTEREST", "2026", "IB FD PREMAT INT PAID-50300012345678"),
    // closed RD
    row(a, "2016-05-19", "WITHDRAWAL", "3000", "IB RD OPENING DR-50400098765432"),
    row(a, "2016-06-14", "WITHDRAWAL", "3000", "50400098765432- RD INSTALLMENT-JUN 2016"),
    row(a, "2016-07-14", "WITHDRAWAL", "3000", "50400098765432- RD INSTALLMENT-JUL 2016"),
    row(a, "2017-05-19", "DEPOSIT", "9140", "MATURED RD. TRANSFER CR 50400098765432"),
    // a three-year cumulative term paid out and the principal renewed under the same number, closed since
    row(a, "2016-11-10", "WITHDRAWAL", "48000", "FD BOOKED THROUGH NET-50300000000072"),
    row(a, "2019-11-11", "INTEREST", "12708", "INT. AUTO_REDEMPTION 50300000000072"),
    row(a, "2023-02-14", "DEPOSIT", "48000", "IB FD PREMAT PRINCIPAL-50300000000072"),
    row(a, "2023-02-14", "INTEREST", "8442", "IB FD PREMAT INT PAID-50300000000072"),
    // an FD renewed into another number: only the second number's closure is printed
    row(a, "2021-03-15", "WITHDRAWAL", "100000", "FD THROUGH NET-50300044440001:A N OTHER"),
    row(a, "2023-09-20", "DEPOSIT", "107186", "IB FD PREMAT PRINCIPAL-50300044440002"),
    row(a, "2023-09-20", "INTEREST", "9250", "IB FD PREMAT INT PAID-50300044440002"),
    // an RD that became an FD
    row(a, "2018-07-23", "WITHDRAWAL", "6000", "RD THROUGH MOBILE-50400000000023 :A N OTHER"),
    ...Array.from({ length: 11 }, (_, i) => row(a, `${2018 + Math.floor((7 + i) / 12)}-${String(((7 + i) % 12) + 1).padStart(2, "0")}-23`, "WITHDRAWAL", "6000", `50400000000023- RD INSTALLMENT-M${i}`)),
    row(a, "2020-12-28", "DEPOSIT", "79779", "IB FD PREMAT PRINCIPAL-50300000000024"),
    row(a, "2020-12-28", "INTEREST", "1416", "IB FD PREMAT INT PAID-50300000000024"),
    // open, booked more than a year ago and never mentioned again
    row(a, "2025-01-05", "WITHDRAWAL", "50000", "FD BOOKED THROUGH NET-50300077777777"),
    // open, with printed terms
    row(a, "2026-02-10", "WITHDRAWAL", "200000", "FD BOOKED THROUGH NET-50300066666666"),
  ];
}

/** Canara term deposits funded from savings: open, the dialog ticks "Renews automatically" by itself. */
function canara(a: string): NewRow[] {
  return [row(a, "2019-05-14", "WITHDRAWAL", "7500", "TD1234567890 TD. Payin Casa Xfer.:"), row(a, "2021-06-08", "WITHDRAWAL", "3500", "TD1234567890 TD. Payin Casa Xfer.:2")];
}

const printed: FixedIncomeTerms = { kind: "fd", principal: D(200000), rate: D("7.25"), startDate: "2026-02-10", maturityDate: "2027-02-10", compounding: "quarterly", payout: "cumulative", unit: "deposit", reference: "50300066666666", issuer: "HDFC Bank" };

let closers: (() => void)[] = [];
afterEach(() => {
  for (const c of closers) c();
  closers = [];
});

async function seed(extra: (a: string) => NewRow[] = () => []) {
  const { db, close } = await testDb();
  closers.push(close);
  const h = await repo.createAccount(db, { name: "Savings", institution: "HDFC Bank", type: "bank", currency: "INR", country: "IN", status: "active", openedAt: null, closedAt: null, identifiers: {}, notes: null });
  const c = await repo.createAccount(db, { name: "Savings", institution: "Canara Bank", type: "bank", currency: "INR", country: "IN", status: "active", openedAt: null, closedAt: null, identifiers: {}, notes: null });
  for (const r of [...hdfc(h.id), ...extra(h.id), ...canara(c.id)]) await repo.createTransaction(db, r);
  await repo.createInstrument(db, { kind: "fd", name: "Printed FD", symbol: "PRINTED-1", isin: null, exchange: null, currency: "INR", assetClass: "debt", subClass: "FD", geography: "india", liquidity: "locked", identifiers: serialiseTerms(printed), priceSource: "accrual", manualValued: true, notes: null });
  const scan = async () => scanDepositsDetailed(await repo.allTransactions(db), await repo.listInstruments(db)).candidates;
  const issuer = async (c: DepositCandidate) => (await repo.listAccounts(db)).find((a) => a.id === c.accountId)?.institution ?? "";
  return { db, scan, issuer };
}

interface OldValues {
  partner?: DepositCandidate;
  name: string;
  issuer: string;
  ratePct?: Dec;
  maturityDate: string;
  autoRenew?: boolean;
  termMonths?: number;
  assumed: AssumableKey[];
}

/**
 * AdoptDialog before this change, verbatim but for `today()` → `asOf`: its initial state, its submit check, and what
 * pressing submit unedited handed to adoptDeposit (the dialog's onSubmit, then the page's mutation).
 */
function oldDialog(c: DepositCandidate, partner: DepositCandidate | undefined, issuer: string) {
  const first = c.renewedFrom && partner ? partner : c;
  const second = c.renewedFrom && partner ? c : c.renewedInto ? partner : undefined;
  const label = (x: DepositCandidate) => (x.kind === "rd" ? "RD" : "FD");
  const renewals = first.renewals ?? [];
  const settled = renewals.length > 0 && first.closedDate !== null;
  const lastStart = renewals[renewals.length - 1]?.date;
  const name = `${issuer || "Bank"} ${label(first)} …${first.reference.slice(-6)}`;
  const rate = (first.closedDate ? first.impliedRatePct?.toDecimalPlaces(2) : null)?.toFixed() ?? first.known?.ratePct.toFixed() ?? first.impliedRatePct?.toDecimalPlaces(2).toFixed() ?? "7";
  const rateTouched = false;
  const maturity = first.closedDate ?? first.known?.maturityDate ?? (lastStart ? addMonths(lastStart, renewals[renewals.length - 1]!.termMonths) : addMonths(first.startDate, 12));
  const maturityTouched = false;
  const autoRenew = !first.closedDate && !first.known && renewals.length === 0 && addMonths(first.startDate, 12) < asOf;
  const termMonths = "";
  const rateNum = Number(rate);
  const dateOk = /^\d{4}-\d{2}-\d{2}$/.test(maturity) && maturity > (lastStart ?? first.startDate) && (!second?.closedDate || maturity < second.closedDate);
  const termOk = termMonths.trim() === "" || (/^\d+$/.test(termMonths.trim()) && Number(termMonths) > 0 && Number(termMonths) <= 120);
  const valid = name.trim() !== "" && Number.isFinite(rateNum) && rateNum >= 0 && rateNum <= 30 && dateOk && termOk;
  const assumed: AssumableKey[] = [];
  if (!first.closedDate && !first.known && !rateTouched) assumed.push("rate");
  if (!first.closedDate && !first.known && !maturityTouched) assumed.push("maturityDate");
  const open = !second && !first.closedDate;
  const a: OldValues = {
    ...(second ? { partner: second } : {}),
    name: name.trim(),
    issuer,
    ...(second || settled ? {} : open || rateTouched ? { ratePct: D(rate) } : {}),
    maturityDate: maturity,
    ...(open && autoRenew ? { autoRenew: true, ...(termMonths.trim() ? { termMonths: Number(termMonths) } : {}) } : {}),
    assumed,
  };
  const opts = { name: a.name, issuer: a.issuer, ...(a.ratePct ? { ratePct: a.ratePct } : {}), maturityDate: a.maturityDate, ...(a.autoRenew ? { autoRenew: true } : {}), ...(a.termMonths ? { termMonths: a.termMonths } : {}), ...(a.assumed.length ? { assumed: a.assumed } : {}) };
  return { state: { name, rate, maturityDate: maturity, autoRenew, termMonths }, valid, candidate: c, opts, partner: a.partner };
}

/** The dialog opened from row `ref` (as the table finds its partner and issuer), and the same through adoptForm.ts. */
async function both(s: Awaited<ReturnType<typeof seed>>, ref: string) {
  const all = await s.scan();
  const c = all.find((x) => x.reference === ref)!;
  const partner = renewalPartner(all, c);
  const issuer = await s.issuer(c);
  const form = adoptDefaults(c, partner, issuer, asOf);
  return { c, form, req: adoptRequest(form), old: oldDialog(c, partner, issuer) };
}

const plain = (r: { candidate: DepositCandidate; partner?: DepositCandidate; opts: object }) => ({ candidate: r.candidate.reference, partner: r.partner?.reference, opts: JSON.parse(JSON.stringify(r.opts)) as unknown });

describe("adoptDefaults: the values the Add dialog opens with", () => {
  it("a closed FD: the rate the bank's payment implies and the closing date; submitted without a rate, so it is solved on the ledger", async () => {
    const s = await seed();
    const { form, req, old } = await both(s, "50300012345678");
    expect(form).toMatchObject({ name: "HDFC Bank FD …345678", rate: "6.4", maturityDate: "2016-02-24", autoRenew: false, termMonths: "", settled: false });
    expect(form.second).toBeUndefined();
    expect(form).toMatchObject(old.state);
    expect(checkAdoptFields(form, form).problem).toBeNull();
    expect(plain(req)).toEqual({ candidate: "50300012345678", opts: { name: "HDFC Bank FD …345678", issuer: "HDFC Bank", maturityDate: "2016-02-24" } });
    expect(plain(req)).toEqual(plain(old));
  });

  it("an open FD booked over a year ago: 7% and a year from the start, both assumed, renewing automatically", async () => {
    const s = await seed();
    const { form, req, old } = await both(s, "50300077777777");
    expect(form).toMatchObject({ name: "HDFC Bank FD …777777", rate: "7", maturityDate: "2026-01-05", autoRenew: true, termMonths: "" });
    expect(form).toMatchObject(old.state);
    expect(plain(req)).toEqual({ candidate: "50300077777777", opts: { name: "HDFC Bank FD …777777", issuer: "HDFC Bank", ratePct: "7", maturityDate: "2026-01-05", autoRenew: true, assumed: ["rate", "maturityDate"] } });
    expect(plain(req)).toEqual(plain(old));
    // the Canara term deposits too
    const td = await both(s, "1234567890-2");
    expect(td.form).toMatchObject({ name: "Canara Bank FD …7890-2", rate: "7", maturityDate: "2022-06-08", autoRenew: true });
    expect(plain(td.req)).toEqual(plain(td.old));
  });

  it("an open FD with printed terms: the printed rate and maturity, nothing assumed, not renewing", async () => {
    const s = await seed();
    const { form, req, old } = await both(s, "50300066666666");
    expect(form).toMatchObject({ rate: "7.25", maturityDate: "2027-02-10", autoRenew: false });
    expect(plain(req)).toEqual({ candidate: "50300066666666", opts: { name: "HDFC Bank FD …666666", issuer: "HDFC Bank", ratePct: "7.25", maturityDate: "2027-02-10" } });
    expect(plain(req)).toEqual(plain(old));
  });

  it("an FD renewed into another number: first leg first, the estimated handover, no rate; from either row", async () => {
    const s = await seed();
    const fromFirst = await both(s, "50300044440001");
    expect(fromFirst.form.first.reference).toBe("50300044440001");
    expect(fromFirst.form.second?.reference).toBe("50300044440002");
    expect(fromFirst.form).toMatchObject({ name: "HDFC Bank FD …440001", maturityDate: fromFirst.form.first.closedDate, autoRenew: false });
    expect(fromFirst.form.maturityDate < "2023-09-20").toBe(true);
    expect(fromFirst.form).toMatchObject(fromFirst.old.state);
    expect(checkAdoptFields(fromFirst.form, fromFirst.form).problem).toBeNull();
    expect(plain(fromFirst.req)).toEqual({ candidate: "50300044440001", partner: "50300044440002", opts: { name: "HDFC Bank FD …440001", issuer: "HDFC Bank", maturityDate: fromFirst.form.maturityDate } });
    expect(plain(fromFirst.req)).toEqual(plain(fromFirst.old));
    // the second leg's row opens the same dialog and books the same, from the first leg (it used to hand adoptDeposit the
    // second leg as its own partner, which has no booking row to take a currency from)
    const fromSecond = await both(s, "50300044440002");
    expect(fromSecond.form).toMatchObject(fromFirst.old.state);
    expect(plain(fromSecond.req)).toEqual(plain(fromFirst.req));
    expect(plain(fromSecond.old)).toMatchObject({ candidate: "50300044440002", partner: "50300044440002" });
    await expect(adoptDeposit(s.db, fromSecond.old.candidate, { ...fromSecond.old.opts, asOf }, fromSecond.old.partner)).rejects.toThrow(/currency/);
  });

  it("an RD that became an FD: the RD first, handed over on the estimated date", async () => {
    const s = await seed();
    const { form, req, old } = await both(s, "50400000000023");
    expect(form).toMatchObject({ name: "HDFC Bank RD …000023", maturityDate: "2020-07-23", autoRenew: false });
    expect(form.second?.reference).toBe("50300000000024");
    expect(form).toMatchObject(old.state);
    expect(plain(req)).toEqual({ candidate: "50400000000023", partner: "50300000000024", opts: { name: "HDFC Bank RD …000023", issuer: "HDFC Bank", maturityDate: "2020-07-23" } });
    expect(plain(req)).toEqual(plain(old));
  });

  it("an FD renewed under its own number and closed since: settled, every term's rate from what the bank paid", async () => {
    const s = await seed();
    const { form, req, old } = await both(s, "50300000000072");
    expect(form).toMatchObject({ settled: true, lastStart: "2019-11-11", maturityDate: "2023-02-14", autoRenew: false });
    expect(form).toMatchObject(old.state);
    expect(plain(req)).toEqual({ candidate: "50300000000072", opts: { name: "HDFC Bank FD …000072", issuer: "HDFC Bank", maturityDate: "2023-02-14" } });
    expect(plain(req)).toEqual(plain(old));
  });
});

/** Everything adding wrote, keyed by what does not depend on generated ids. */
async function booked(db: Db) {
  const instruments = await repo.listInstruments(db);
  const key = new Map(instruments.map((i) => [i.id, `${i.symbol} ${i.name}`]));
  const holdings = await Promise.all(
    instruments.map(async (i) => ({
      key: key.get(i.id),
      kind: i.kind,
      subClass: i.subClass,
      currency: i.currency,
      identifiers: JSON.stringify(i.identifiers),
      notes: i.notes,
      priceSource: i.priceSource,
      prices: (await repo.pricesFor(db, i.id)).map((p) => `${p.date} ${p.price.toFixed()} ${p.source}`),
    })),
  );
  const rows = (await repo.allTransactions(db)).map((t) => ({
    row: t.sourceRowHash ?? `${t.tradeDate} ${t.narration}`,
    type: t.type,
    instrument: t.instrumentId ? key.get(t.instrumentId) : null,
    tradeDate: t.tradeDate,
    quantity: t.quantity?.toFixed() ?? null,
    price: t.price?.toFixed() ?? null,
    amount: t.amount.toFixed(),
    groupId: t.groupId,
    narration: t.narration,
    notes: t.notes,
    importBatchId: t.importBatchId,
  }));
  const by = <T extends { key?: string | undefined; row?: string }>(a: T, b: T) => ((a.key ?? a.row ?? "") < (b.key ?? b.row ?? "") ? -1 : 1);
  return { holdings: holdings.sort(by), rows: rows.sort(by) };
}

/** The user today: top to bottom, Add on each row still offered (the table refetched after each), submit unedited. */
async function clickThrough(s: Awaited<ReturnType<typeof seed>>, ignored: ReadonlySet<string> = new Set()) {
  const order = depositsToAdd(await s.scan(), ignored).map((c) => `${c.accountId}|${c.reference}`);
  let dialogs = 0;
  for (const key of order) {
    const all = await s.scan();
    const c = all.find((x) => `${x.accountId}|${x.reference}` === key && !x.adopted);
    if (!c) continue; // added as the second half of a renewal
    const old = oldDialog(c, all.find((x) => x.reference === c.renewedInto || x.reference === c.renewedFrom), await s.issuer(c));
    expect(old.valid).toBe(true);
    await adoptDeposit(s.db, old.candidate, { ...old.opts, asOf }, old.partner);
    dialogs++;
  }
  return dialogs;
}

describe("adoptAllWithDefaults: Add all with the app's values", () => {
  it("books the same holdings, terms, prices and linked rows as clicking through every dialog unedited", async () => {
    const bulk = await seed();
    const byHand = await seed();
    expect(depositsToAdd(await bulk.scan(), new Set())).toHaveLength(11);
    const r = await adoptAllWithDefaults(bulk.db, asOf);
    // 9 dialogs: two renewals into another number add both legs, the deposit renewed under its own number one per term
    expect(r).toEqual({ deposits: 9, holdings: 12 });
    expect(await clickThrough(byHand)).toBe(9);
    const a = await booked(bulk.db);
    expect(a.holdings).toHaveLength(12);
    expect(a.rows.filter((t) => t.groupId?.startsWith("renewal:"))).toHaveLength(6);
    expect(a).toEqual(await booked(byHand.db));
    expect((await bulk.scan()).every((c) => c.adopted)).toBe(true);
    // nothing left: the button hides
    expect(depositsToAdd(await bulk.scan(), new Set())).toEqual([]);
    expect(await adoptAllWithDefaults(bulk.db, asOf)).toEqual({ deposits: 0, holdings: 0 });
  });

  it("skips ignored deposits, and adds a renewal's ignored second leg with its first as the dialog does", async () => {
    const bulk = await seed();
    const byHand = await seed();
    const ignored = new Set(["50400098765432", "1234567890-2", "50300000000024"]);
    for (const s of [bulk, byHand]) for (const ref of ignored) await setDepositIgnored(s.db, ref, true);
    const r = await adoptAllWithDefaults(bulk.db, asOf);
    expect(r).toEqual({ deposits: 7, holdings: 10 });
    await clickThrough(byHand, ignored);
    expect(await booked(bulk.db)).toEqual(await booked(byHand.db));
    const left = (await bulk.scan()).filter((c) => !c.adopted).map((c) => c.reference);
    expect(left.sort()).toEqual(["1234567890-2", "50400098765432"]);
  });

  it("stops at a deposit whose dialog would not submit, names it, and leaves it and the rest", async () => {
    // closed after six months with 17% interest: the implied 32.9% is outside the dialog's 0–30%
    const s = await seed((a) => [row(a, "2017-08-01", "WITHDRAWAL", "10000", "FD BOOKED THROUGH NET-50300099990001"), row(a, "2018-02-01", "DEPOSIT", "11700", "PRIN AND INT AUTO_REDEEM 50300099990001")]);
    const before = depositsToAdd(await s.scan(), new Set()).map((c) => c.reference);
    const r = await adoptAllWithDefaults(s.db, asOf);
    expect(r.deposits).toBe(3); // the closed FD, the closed RD and the deposit renewed under its own number start before it
    expect(r.stopped?.name).toBe("HDFC Bank FD …990001");
    expect(r.stopped?.reason).toMatch(/^its interest rate 3\d\.\d+% is not between 0% and 30%$/);
    const left = depositsToAdd(await s.scan(), new Set()).map((c) => c.reference);
    expect(left).toEqual(before.slice(before.indexOf("50300099990001")));
  });

  it("with skipUnfit (after an import), leaves a deposit whose dialog would not submit and adds the rest", async () => {
    const s = await seed((a) => [row(a, "2017-08-01", "WITHDRAWAL", "10000", "FD BOOKED THROUGH NET-50300099990001"), row(a, "2018-02-01", "DEPOSIT", "11700", "PRIN AND INT AUTO_REDEEM 50300099990001")]);
    const r = await adoptAllWithDefaults(s.db, asOf, { skipUnfit: true });
    expect(r.stopped).toBeUndefined();
    expect(r.skipped).toEqual([{ name: "HDFC Bank FD …990001", reason: expect.stringMatching(/^its interest rate 3\d\.\d+% is not between 0% and 30%$/) }]);
    expect(r.deposits).toBe(9); // every other dialog, as without it
    expect(depositsToAdd(await s.scan(), new Set()).map((c) => c.reference)).toEqual(["50300099990001"]);
    // again: nothing more to do, the same one left
    expect(await adoptAllWithDefaults(s.db, asOf, { skipUnfit: true })).toEqual({ deposits: 0, holdings: 0, skipped: r.skipped });
  });
});
