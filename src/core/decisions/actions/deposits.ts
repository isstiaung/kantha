// Deposits found in statements and fixed-income holdings. A found deposit is its account and printed number; a replay
// scans the statements again for it and books it with the values submitted. Add all replays as the action, on the decision's
// day. Terms are kept as the instrument keeps them (`serialiseTerms`): exact strings.

import type { Db } from "@/core/db/drizzle";
import {
  adoptAllWithDefaults,
  adoptClosure,
  adoptDeposit,
  adoptInstalments,
  createFixedIncomeHolding,
  parseTerms,
  scanDepositsDetailed,
  serialiseTerms,
  setDepositIgnored,
  updateFixedIncomeHolding,
  type AdoptRequest,
  type Booking,
  type DepositCandidate,
  type FixedIncomeKind,
  type FixedIncomeTerms,
  type NewFixedIncomeHolding,
  type OrphanClosure,
} from "@/core/fixedincome";
import type { AssumableKey } from "@/core/fixedincome/terms";
import { D } from "@/core/model/decimal";
import type { IsoDate } from "@/core/model/dates";
import * as repo from "@/core/repo";
import {
  accountRefOf,
  describeAccount,
  describeInstrument,
  describeRow,
  instrumentRefOf,
  ledgerRowRefOf,
  need,
  resolveAccount,
  resolveInstrument,
  resolveLedgerRow,
  TargetNotFound,
  type AccountRef,
  type InstrumentRef,
  type LedgerRowRef,
} from "../refs";
import { accountsNamedIn, defineAction } from "../registry";

/** A deposit found in a bank account's statements: the account and the number printed. */
type DepositRef = { account: AccountRef; reference: string };

async function scan(db: Db) {
  return scanDepositsDetailed(await repo.allTransactions(db), await repo.listInstruments(db));
}

const depositRefOf = async (db: Db, c: Pick<DepositCandidate, "accountId" | "reference">): Promise<DepositRef> => ({ account: await accountRefOf(db, c.accountId), reference: c.reference });

async function candidateOf(db: Db, ref: DepositRef): Promise<DepositCandidate> {
  const accountId = need(await resolveAccount(db, ref.account)).id;
  const c = (await scan(db)).candidates.find((x) => x.accountId === accountId && x.reference === ref.reference);
  if (!c) throw new TargetNotFound(`No deposit …${ref.reference.slice(-6)} found in ${describeAccount(ref.account)}`);
  return c;
}

const describeDeposit = (ref: DepositRef) => `deposit …${ref.reference.slice(-6)} in ${describeAccount(ref.account)}`;

export const depositsAddAll = defineAction({
  kind: "deposits.addAll",
  ledger: true,
  apply: (db, _p: Record<string, never>, ctx) => adoptAllWithDefaults(db, ctx.today),
  describe: () => "Deposits found: add all with the app's values",
});

/** What the Add dialog submitted, as kept: the rate as an exact string. */
type AdoptOpts = { name?: string; issuer?: string; ratePct?: string; maturityDate?: IsoDate; autoRenew?: boolean; termMonths?: number; assumed?: AssumableKey[] };
type DepositAdd = { deposit: DepositRef; partner: string | null; opts: AdoptOpts };

export const depositAdd = defineAction({
  kind: "deposit.add",
  accounts: accountsNamedIn,
  ledger: true,
  async prepare(db, r: AdoptRequest): Promise<DepositAdd> {
    const { ratePct, asOf: _asOf, compounding: _c, ...rest } = r.opts;
    return { deposit: await depositRefOf(db, r.candidate), partner: r.partner?.reference ?? null, opts: { ...rest, ...(ratePct ? { ratePct: ratePct.toFixed() } : {}) } };
  },
  async apply(db, p: DepositAdd, ctx) {
    const c = await candidateOf(db, p.deposit);
    const partner = p.partner === null ? undefined : await candidateOf(db, { account: p.deposit.account, reference: p.partner });
    const { ratePct, ...rest } = p.opts;
    return adoptDeposit(db, c, { ...rest, ...(ratePct !== undefined ? { ratePct: D(ratePct) } : {}), asOf: ctx.today }, partner);
  },
  describe: (p) => `Deposits found: add ${describeDeposit(p.deposit)}${p.partner ? ` and …${p.partner.slice(-6)}` : ""}`,
});

export const depositInstalments = defineAction({
  kind: "deposit.instalments",
  accounts: accountsNamedIn,
  ledger: true,
  prepare: async (db, c: DepositCandidate): Promise<{ deposit: DepositRef }> => ({ deposit: await depositRefOf(db, c) }),
  apply: async (db, p: { deposit: DepositRef }) => adoptInstalments(db, await candidateOf(db, p.deposit)),
  describe: (p) => `Deposits found: link the late instalments of ${describeDeposit(p.deposit)}`,
});

type Closure = { credit: LedgerRowRef; instrument: InstrumentRef };

export const depositClosure = defineAction({
  kind: "deposit.closure",
  accounts: accountsNamedIn,
  ledger: true,
  async prepare(db, input: { o: OrphanClosure; instrumentId: string }): Promise<Closure> {
    const credit = input.o.principalCredits[0] ?? input.o.interestCredits[0];
    if (!credit) throw new Error("That closure has no credit");
    return { credit: await ledgerRowRefOf(db, credit.id), instrument: await instrumentRefOf(db, input.instrumentId) };
  },
  async apply(db, p: Closure) {
    const credit = need(await resolveLedgerRow(db, p.credit)).id;
    const o = (await scan(db)).orphans.find((x) => [...x.principalCredits, ...x.interestCredits].some((t) => t.id === credit));
    if (!o) throw new TargetNotFound(`No closure credit ${describeRow(p.credit)} without its deposit`);
    return adoptClosure(db, o, need(await resolveInstrument(db, p.instrument)).id);
  },
  describe: (p) => `Deposits found: close ${describeInstrument(p.instrument)} with ${describeRow(p.credit)}`,
});

export const depositIgnore = defineAction({
  kind: "deposit.ignore",
  accounts: accountsNamedIn,
  apply: (db, p: { reference: string }) => setDepositIgnored(db, p.reference, true),
  describe: (p) => `Deposits found: ignore …${p.reference.slice(-6)}`,
});

export const depositUnignore = defineAction({
  kind: "deposit.unignore",
  accounts: accountsNamedIn,
  apply: (db, p: { reference: string }) => setDepositIgnored(db, p.reference, false),
  describe: (p) => `Deposits found: stop ignoring …${p.reference.slice(-6)}`,
});

function termsFrom(t: Record<string, string>): FixedIncomeTerms {
  const terms = parseTerms(t, (t.kind ?? "fd") as FixedIncomeKind);
  if (!terms) throw new Error("These terms are incomplete");
  return terms;
}

type HoldingCreate = {
  account: AccountRef;
  name: string;
  terms: Record<string, string>;
  isin: string | null;
  units: string | null;
  booking: Booking;
  tradeDate: IsoDate | null;
  currency: string | null;
  instrumentKind: NewFixedIncomeHolding["instrumentKind"] | null;
  notes: string | null;
};

export const fixedIncomeCreate = defineAction({
  kind: "fixedIncome.create",
  accounts: accountsNamedIn,
  ledger: true,
  prepare: async (db, h: NewFixedIncomeHolding): Promise<HoldingCreate> => ({
    account: await accountRefOf(db, h.accountId),
    name: h.name,
    terms: serialiseTerms(h.terms),
    isin: h.isin ?? null,
    units: h.units?.toFixed() ?? null,
    booking: h.booking,
    tradeDate: h.tradeDate ?? null,
    currency: h.currency ?? null,
    instrumentKind: h.instrumentKind ?? null,
    notes: h.notes ?? null,
  }),
  apply: async (db, p: HoldingCreate) =>
    createFixedIncomeHolding(db, {
      accountId: need(await resolveAccount(db, p.account)).id,
      name: p.name,
      terms: termsFrom(p.terms),
      isin: p.isin,
      booking: p.booking,
      notes: p.notes,
      ...(p.units !== null ? { units: D(p.units) } : {}),
      ...(p.tradeDate !== null ? { tradeDate: p.tradeDate } : {}),
      ...(p.currency !== null ? { currency: p.currency } : {}),
      ...(p.instrumentKind ? { instrumentKind: p.instrumentKind } : {}),
    }),
  describe: (p) => `Fixed income: add ${p.name} in ${describeAccount(p.account)}`,
});

type HoldingUpdate = { instrument: InstrumentRef; name: string; isin: string | null; terms: Record<string, string>; notes: string | null };

export const fixedIncomeUpdate = defineAction({
  kind: "fixedIncome.update",
  ledger: true,
  prepare: async (db, a: { instrumentId: string; name: string; isin: string | null; terms: FixedIncomeTerms; notes: string | null }): Promise<HoldingUpdate> => ({
    instrument: await instrumentRefOf(db, a.instrumentId),
    name: a.name,
    isin: a.isin,
    terms: serialiseTerms(a.terms),
    notes: a.notes,
  }),
  apply: async (db, p: HoldingUpdate) => updateFixedIncomeHolding(db, need(await resolveInstrument(db, p.instrument)).id, { name: p.name, isin: p.isin, terms: termsFrom(p.terms), notes: p.notes }),
  describe: (p) => `Fixed income: edit the terms of ${describeInstrument(p.instrument)}`,
});
