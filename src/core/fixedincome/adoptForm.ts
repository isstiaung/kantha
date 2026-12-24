// The "Add" dialog of a deposit found in bank statements (src/features/fixedincome/DepositsFound.tsx), as data: the
// values it fills in (`adoptDefaults`), the checks its submit button waits on (`checkAdoptFields`) and what its submit
// hands to adoptDeposit (`adoptRequest`). "Add all with the app's values" (`adoptAllWithDefaults`) runs the same three
// for every deposit still to add, so a bulk add books exactly what clicking through each dialog unedited would.

import type { Db } from "@/core/db/drizzle";
import { D } from "@/core/model/decimal";
import { today as todayIso, type IsoDate } from "@/core/model/dates";
import * as repo from "@/core/repo";
import { addMonths } from "./accrual";
import { adoptDeposit, ignoredDeposits, scanDepositsDetailed, type AdoptOptions, type AdoptResult, type DepositCandidate } from "./scan";
import { listAppAddedDeposits, recordAppAddedDeposit, undoAppAddedDeposit, type AppAddedDeposit } from "./appAdded";
import { referenceMatches, type AssumableKey, type FixedIncomeTerms } from "./terms";
import { t } from "@/strings";

/** The dialog's editable fields as the inputs hold them (numbers as typed), and whether the user changed the two that can be assumed. */
export interface AdoptFields {
  name: string;
  /** % p.a. */
  rate: string;
  rateTouched: boolean;
  /** The maturity date; for a deposit renewed into another number, the handover date. */
  maturityDate: IsoDate;
  maturityTouched: boolean;
  autoRenew: boolean;
  /** Months it renews by; empty: start to the maturity above. */
  termMonths: string;
}

/** One deposit's dialog: what it books (a renewal first-leg-first, whichever row was clicked) and the values it opens with. */
export interface AdoptForm extends AdoptFields {
  first: DepositCandidate;
  /** The FD the first leg renewed into under another number: both are booked in the same call. */
  second?: DepositCandidate;
  issuer: string;
  /** Renewed under its own number and closed since: every term's rate comes from what the bank paid. */
  settled: boolean;
  /** Renewed under its own number: the start of the last term. */
  lastStart?: IsoDate;
}

export interface AdoptRequest {
  candidate: DepositCandidate;
  partner?: DepositCandidate;
  opts: AdoptOptions;
}

const label = (x: DepositCandidate) => (x.kind === "rd" ? "RD" : "FD");

/**
 * The values the dialog opens with for candidate `c` (`partner`: the other leg of its renewal, if any). Closed: the rate
 * the bank's payment implies and the closing date. Printed: the printed rate and maturity. Open: 7% and a
 * year from the start, renewing automatically once that year is behind `asOf`.
 */
export function adoptDefaults(c: DepositCandidate, partner: DepositCandidate | undefined, issuer: string, asOf: IsoDate): AdoptForm {
  // A renewal is always shown first-leg-first, whichever row was clicked.
  const first = c.renewedFrom && partner ? partner : c;
  const second = c.renewedFrom && partner ? c : c.renewedInto ? partner : undefined;
  const renewals = first.renewals ?? [];
  const last = renewals[renewals.length - 1];
  return {
    first,
    ...(second ? { second } : {}),
    issuer,
    settled: renewals.length > 0 && first.closedDate !== null,
    ...(last ? { lastStart: last.date } : {}),
    // a deposit the user added by hand keeps the name they typed
    name: first.known?.entered !== undefined ? first.known.name : `${issuer || "Bank"} ${label(first)} …${first.reference.slice(-6)}`,
    // a closed deposit's rate is solved from what the bank paid; the field only overrides it
    rate: (first.closedDate ? first.impliedRatePct?.toDecimalPlaces(2) : null)?.toFixed() ?? first.known?.ratePct.toFixed() ?? first.impliedRatePct?.toDecimalPlaces(2).toFixed() ?? "7",
    rateTouched: false,
    maturityDate: first.closedDate ?? first.known?.maturityDate ?? (last ? addMonths(last.date, last.termMonths) : addMonths(first.startDate, 12)),
    maturityTouched: false,
    // an open deposit whose one-year default is long past was rolled over by the bank: renewing is the likely truth
    autoRenew: !first.closedDate && !first.known && renewals.length === 0 && addMonths(first.startDate, 12) < asOf,
    termMonths: "",
  };
}

/** What the submit button waits on: `problem` says why it is disabled, null when it is not. */
export function checkAdoptFields(form: Pick<AdoptForm, "first" | "second" | "lastStart">, f: AdoptFields): { dateOk: boolean; termOk: boolean; problem: string | null } {
  const { first, second, lastStart } = form;
  const rateNum = Number(f.rate);
  const dateOk = /^\d{4}-\d{2}-\d{2}$/.test(f.maturityDate) && f.maturityDate > (lastStart ?? first.startDate) && (!second?.closedDate || f.maturityDate < second.closedDate);
  const termOk = f.termMonths.trim() === "" || (/^\d+$/.test(f.termMonths.trim()) && Number(f.termMonths) > 0 && Number(f.termMonths) <= 120);
  const problem =
    f.name.trim() === ""
      ? t("fixedincome.adoptProblem.noName")
      : !(Number.isFinite(rateNum) && rateNum >= 0 && rateNum <= 30)
        ? t("fixedincome.adoptProblem.rate", { rate: f.rate })
        : !dateOk
          ? second
            ? t("fixedincome.adoptProblem.handover", { date: f.maturityDate, start: first.startDate, closed: second.closedDate ?? t("terms.format.none") })
            : t("fixedincome.adoptProblem.maturity", { date: f.maturityDate, start: lastStart ?? first.startDate })
          : !termOk
            ? t("fixedincome.adoptProblem.term", { months: f.termMonths })
            : null;
  return { dateOk, termOk, problem };
}

/** What the dialog's submit books: adoptDeposit(db, candidate, opts, partner), from the first leg of a renewal. */
export function adoptRequest(form: AdoptForm, f: AdoptFields = form): AdoptRequest {
  const { first, second, settled, issuer } = form;
  const open = !second && !first.closedDate;
  // what the user left at the dialog's defaults (no bank figure behind them)
  const assumed: AssumableKey[] = [];
  if (!first.closedDate && !first.known && !f.rateTouched) assumed.push("rate");
  if (!first.closedDate && !first.known && !f.maturityTouched) assumed.push("maturityDate");
  return {
    candidate: first,
    ...(second ? { partner: second } : {}),
    opts: {
      name: f.name.trim(),
      issuer,
      // an open deposit needs a rate; a closed one only when the user overrides the one the bank's payment implies
      ...(second || settled ? {} : open || f.rateTouched ? { ratePct: D(f.rate) } : {}),
      maturityDate: f.maturityDate,
      ...(open && f.autoRenew ? { autoRenew: true, ...(f.termMonths.trim() ? { termMonths: Number(f.termMonths) } : {}) } : {}),
      ...(assumed.length ? { assumed } : {}),
    },
  };
}

/** The deposits the table offers "Add" for that are not ignored, in its order. */
export function depositsToAdd(candidates: readonly DepositCandidate[], ignored: ReadonlySet<string>): DepositCandidate[] {
  return candidates.filter((c) => !c.adopted && !ignored.has(c.reference));
}

/** The other leg of `c`'s renewal into another number, as the table finds it for the dialog. */
export function renewalPartner(candidates: readonly DepositCandidate[], c: DepositCandidate): DepositCandidate | undefined {
  return candidates.find((x) => x.reference === c.renewedInto || x.reference === c.renewedFrom);
}

/** Holdings one adoptDeposit booked: a renewal's two legs, or one per term of a deposit renewed under its own number. */
export function holdingsBooked(r: AdoptResult | undefined): number {
  return r ? 1 + holdingsBooked(r.partner) : 0;
}

export interface AdoptAllResult {
  /** Dialogs submitted (a renewal into another number is one, for both legs). */
  deposits: number;
  holdings: number;
  /** The deposit it stopped at and why; it and those after it are left to add one by one. */
  stopped?: { name: string; reason: string };
  /** With `skipUnfit`: the deposits whose dialog would not submit unedited, and why; each is left to add by hand. */
  skipped?: { name: string; reason: string }[];
}

export interface AdoptAllOptions {
  /**
   * Leave a deposit whose dialog would not submit unedited (or whose booking fails) and go on with the next, instead of
   * stopping at it: what the app does by itself after an import, where nothing should wait on one doubtful deposit.
   */
  skipUnfit?: boolean;
  /** The app adds these by itself (after an import): each is remembered as its own, for a decision of the user's to undo (appAdded.ts). */
  appAdded?: boolean;
}

/**
 * "Add all with the app's values": for each deposit still to add, in the table's order, what clicking its Add and then
 * the dialog's submit without changing a field does. The candidates are scanned again after each, as the table is, so a
 * renewal's second leg, added with its first, is not added again. Stops at the first that cannot be added (with
 * `skipUnfit`, leaves it and goes on).
 */
export async function adoptAllWithDefaults(db: Db, asOf: IsoDate = todayIso(), opts: AdoptAllOptions = {}): Promise<AdoptAllResult> {
  const ignored = await ignoredDeposits(db);
  const accounts = await repo.listAccounts(db);
  const tried = new Set<string>();
  const left = new Set<string>();
  const skipped: { name: string; reason: string }[] = [];
  let deposits = 0;
  let holdings = 0;
  const done = (): AdoptAllResult => ({ deposits, holdings, ...(opts.skipUnfit ? { skipped } : {}) });
  for (;;) {
    const txns = await repo.allTransactions(db);
    const instruments = await repo.listInstruments(db);
    const candidates = scanDepositsDetailed(txns, instruments).candidates;
    const c = depositsToAdd(candidates, ignored).find((x) => !left.has(`${x.accountId}|${x.reference}`));
    if (!c) return done();
    const form = adoptDefaults(c, renewalPartner(candidates, c), accounts.find((a) => a.id === c.accountId)?.institution ?? "", asOf);
    const key = `${c.accountId}|${c.reference}`;
    const stop = (reason: string): AdoptAllResult | null => {
      if (!opts.skipUnfit) return { deposits, holdings, stopped: { name: form.name, reason } };
      left.add(key);
      // a renewal's other leg opens the same dialog: it is left with this one
      if (form.second) left.add(`${form.second.accountId}|${form.second.reference}`);
      left.add(`${form.first.accountId}|${form.first.reference}`);
      skipped.push({ name: form.name, reason });
      return null;
    };
    // added and still offered: adding it again would loop for ever
    if (tried.has(key)) {
      const r = stop(t("fixedincome.adoptProblem.stillOffered"));
      if (r) return r;
      continue;
    }
    tried.add(key);
    const { problem } = checkAdoptFields(form, form);
    if (problem) {
      const r = stop(problem);
      if (r) return r;
      continue;
    }
    const { candidate, opts: adopt, partner } = adoptRequest(form);
    try {
      const booked = await adoptDeposit(db, candidate, { ...adopt, asOf }, partner);
      if (opts.appAdded) await recordAppAddedDeposit(db, candidate, partner, txns, new Set(instruments.map((i) => i.id)), booked);
      holdings += holdingsBooked(booked);
      deposits++;
    } catch (e) {
      const r = stop(e instanceof Error ? e.message : String(e));
      if (r) return r;
    }
  }
}

/**
 * A deposit about to be added by hand with its number (an RD, 31a; an FD), booked as an opening balance in a bank account and
 * kept as a deposit: the deposits the app added by itself in that account under the same number (after an import,
 * appAdded.ts) are undone first, so the hand deposit takes the bank's rows (`bookOnHandDeposit`) instead of being held beside the
 * app's copy. That is what happens when the hand deposit came first, so it is held once whichever came first, a rebuild's
 * replay included (where every statement is in, and Add all has run, before the hand deposit's decision replays). Returns what
 * was undone; throws when one cannot be undone (a decision of the user's stands behind it), before anything is added.
 */
export async function undoAppAddedForHandDeposit(db: Db, accountId: string, terms: FixedIncomeTerms, booking: "opening_balance" | "buy", instrumentKind: string | null): Promise<AppAddedDeposit[]> {
  const reference = terms.kind === "rd" || terms.kind === "fd" ? terms.reference?.trim() : undefined;
  if (!reference || booking !== "opening_balance" || (instrumentKind !== null && instrumentKind !== "fd")) return [];
  const entries = (await listAppAddedDeposits(db)).filter((e) => e.accountId === accountId && e.references.some((r) => referenceMatches(r, reference)));
  for (const e of entries) {
    const why = await undoAppAddedDeposit(db, e);
    if (why) throw new Error(t("fixedincome.error.handBlocked", { reference: reference.slice(-6), reason: why }));
  }
  return entries;
}

/**
 * The bank's rows under a hand deposit's number booked on it, as Add all with the app's values books them when the hand deposit
 * came first (an RD's debits each take the place of the hand row of its month, `handInstalmentsTaken`, a month with no debit
 * keeping its hand row; an FD's booking takes the place of its opening balance); one whose dialog would not submit unedited is
 * left for the user, as Add all leaves it. A deposit of `undone` the hand one does not take (its terms do not fit the bank's
 * rows) is added back as the app added it, so nothing the app had added is lost. Returns how many were booked on it.
 */
export async function bookOnHandDeposit(db: Db, instrumentId: string, undone: readonly AppAddedDeposit[], asOf: IsoDate): Promise<number> {
  const ignored = await ignoredDeposits(db);
  const accounts = await repo.listAccounts(db);
  const ours = (x: DepositCandidate) => undone.some((e) => e.accountId === x.accountId && e.references.includes(x.reference));
  let booked = 0;
  for (const tried = new Set<string>(); ; ) {
    const txns = await repo.allTransactions(db);
    const instruments = await repo.listInstruments(db);
    const candidates = scanDepositsDetailed(txns, instruments).candidates;
    const open = depositsToAdd(candidates, ignored).filter((x) => !tried.has(`${x.accountId}|${x.reference}`));
    // the hand deposit's own first, then the rest of what was undone
    const c = open.find((x) => x.known?.instrumentId === instrumentId) ?? open.find(ours);
    if (!c) return booked;
    tried.add(`${c.accountId}|${c.reference}`);
    const form = adoptDefaults(c, renewalPartner(candidates, c), accounts.find((a) => a.id === c.accountId)?.institution ?? "", asOf);
    if (form.second) tried.add(`${form.second.accountId}|${form.second.reference}`);
    tried.add(`${form.first.accountId}|${form.first.reference}`);
    if (checkAdoptFields(form, form).problem) continue;
    const { candidate, opts, partner } = adoptRequest(form);
    const result = await adoptDeposit(db, candidate, { ...opts, asOf }, partner);
    if (c.known?.instrumentId === instrumentId) booked++;
    else await recordAppAddedDeposit(db, candidate, partner, txns, new Set(instruments.map((i) => i.id)), result);
  }
}
