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
import type { AssumableKey } from "./terms";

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
    name: `${issuer || "Bank"} ${label(first)} …${first.reference.slice(-6)}`,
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
      ? "it has no name"
      : !(Number.isFinite(rateNum) && rateNum >= 0 && rateNum <= 30)
        ? `its rate ${f.rate}% is not between 0 and 30%`
        : !dateOk
          ? second
            ? `its handover date ${f.maturityDate} is not between its start ${first.startDate} and the FD's closure ${second.closedDate}`
            : `its maturity ${f.maturityDate} is not after its start ${lastStart ?? first.startDate}`
          : !termOk
            ? `its renewal term "${f.termMonths}" is not 1 to 120 months`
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
}

/**
 * "Add all with the app's values": for each deposit still to add, in the table's order, what clicking its Add and then
 * the dialog's submit without changing a field does. The candidates are scanned again after each, as the table is, so a
 * renewal's second leg, added with its first, is not added again. Stops at the first that cannot be added.
 */
export async function adoptAllWithDefaults(db: Db, asOf: IsoDate = todayIso()): Promise<AdoptAllResult> {
  const ignored = await ignoredDeposits(db);
  const accounts = await repo.listAccounts(db);
  const tried = new Set<string>();
  let deposits = 0;
  let holdings = 0;
  for (;;) {
    const candidates = scanDepositsDetailed(await repo.allTransactions(db), await repo.listInstruments(db)).candidates;
    const c = depositsToAdd(candidates, ignored)[0];
    if (!c) return { deposits, holdings };
    const form = adoptDefaults(c, renewalPartner(candidates, c), accounts.find((a) => a.id === c.accountId)?.institution ?? "", asOf);
    const stop = (reason: string): AdoptAllResult => ({ deposits, holdings, stopped: { name: form.name, reason } });
    // added and still offered: adding it again would loop for ever
    const key = `${c.accountId}|${c.reference}`;
    if (tried.has(key)) return stop("it is still offered after it was added");
    tried.add(key);
    const { problem } = checkAdoptFields(form, form);
    if (problem) return stop(problem);
    const { candidate, opts, partner } = adoptRequest(form);
    try {
      holdings += holdingsBooked(await adoptDeposit(db, candidate, { ...opts, asOf }, partner));
      deposits++;
    } catch (e) {
      return stop(e instanceof Error ? e.message : String(e));
    }
  }
}
