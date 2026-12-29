// Deposits found in statements and fixed-income holdings. A found deposit is its account and printed number; a replay
// scans the statements again for it and books it with the values submitted. Add all replays as the action, on the decision's
// day. Terms are kept as the instrument keeps them (`serialiseTerms`): exact strings.

import { attributeInterestPaidToBank } from "@/core/fixedincome/payouts";
import type { Db } from "@/core/db/drizzle";
import {
  adoptAllWithDefaults,
  adoptClosure,
  bookOnHandDeposit,
  undoAppAddedForHandDeposit,
  appAddedDepositOf,
  forgetAppAddedDeposit,
  undoAppAddedDeposit,
  adoptDeposit,
  adoptInstalments,
  bookPaidOut,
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
import { t } from "@/strings";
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
import { clearAppLinks } from "./transfers";

/** A deposit found in a bank account's statements: the account and the number printed. */
type DepositRef = { account: AccountRef; reference: string };

async function scan(db: Db) {
  return scanDepositsDetailed(await repo.allTransactions(db), await repo.listInstruments(db));
}

const depositRefOf = async (db: Db, c: Pick<DepositCandidate, "accountId" | "reference">): Promise<DepositRef> => ({ account: await accountRefOf(db, c.accountId), reference: c.reference });

async function candidateOf(db: Db, ref: DepositRef): Promise<DepositCandidate> {
  const accountId = need(await resolveAccount(db, ref.account)).id;
  const c = (await scan(db)).candidates.find((x) => x.accountId === accountId && x.reference === ref.reference);
  if (!c) throw new TargetNotFound(t("core.refs.missing.deposit", { number: ref.reference.slice(-6), account: describeAccount(ref.account) }));
  return c;
}

/** Undo the app's own adoption of this deposit (after an import, with its assumed values), if that is what holds it. */
async function undoAppAdded(db: Db, c: DepositCandidate): Promise<void> {
  if (!c.adopted) return;
  const entry = await appAddedDepositOf(db, c);
  if (!entry) return;
  const why = await undoAppAddedDeposit(db, entry);
  if (why) throw new Error(t("core.errors.depositAddedByApp", { number: c.reference.slice(-6), reason: why }));
}

/** What a found deposit's texts name it by: the end of its printed number, and its account. */
const depositValues = (ref: DepositRef) => ({ number: ref.reference.slice(-6), account: describeAccount(ref.account) });

export const depositsAddAll = defineAction({
  kind: "deposits.addAll",
  retry: true,
  ledger: true,
  apply: (db, _p: Record<string, never>, ctx) => adoptAllWithDefaults(db, ctx.today),
  describe: () => t("core.decisions.depositsAddAll"),
});

/** What the Add dialog submitted, as kept: the rate as an exact string. */
type AdoptOpts = { name?: string; issuer?: string; ratePct?: string; maturityDate?: IsoDate; autoRenew?: boolean; termMonths?: number; assumed?: AssumableKey[] };
type DepositAdd = { deposit: DepositRef; partner: string | null; opts: AdoptOpts };

export const depositAdd = defineAction({
  kind: "deposit.add",
  retry: true,
  accounts: accountsNamedIn,
  ledger: true,
  async prepare(db, r: AdoptRequest): Promise<DepositAdd> {
    const { ratePct, asOf: _asOf, compounding: _c, ...rest } = r.opts;
    return { deposit: await depositRefOf(db, r.candidate), partner: r.partner?.reference ?? null, opts: { ...rest, ...(ratePct ? { ratePct: ratePct.toFixed() } : {}) } };
  },
  async apply(db, p: DepositAdd, ctx) {
    // added already by the app after an import, with its own values: the user's values win (appAdded.ts)
    for (const reference of [p.deposit.reference, ...(p.partner === null ? [] : [p.partner])]) await undoAppAdded(db, await candidateOf(db, { account: p.deposit.account, reference }));
    const c = await candidateOf(db, p.deposit);
    const partner = p.partner === null ? undefined : await candidateOf(db, { account: p.deposit.account, reference: p.partner });
    const { ratePct, ...rest } = p.opts;
    // a step that fails takes the holding with it, and the bank's rows are as they were: the deposit is there to add again
    return repo.allOrNothing(db, () => adoptDeposit(db, c, { ...rest, ...(ratePct !== undefined ? { ratePct: D(ratePct) } : {}), asOf: ctx.today }, partner));
  },
  describe: (p) => (p.partner ? t("core.decisions.depositAddWithPartner", { ...depositValues(p.deposit), partner: p.partner.slice(-6) }) : t("core.decisions.depositAdd", { ...depositValues(p.deposit) })),
});

export const depositInstalments = defineAction({
  kind: "deposit.instalments",
  accounts: accountsNamedIn,
  ledger: true,
  prepare: async (db, c: DepositCandidate): Promise<{ deposit: DepositRef }> => ({ deposit: await depositRefOf(db, c) }),
  apply: async (db, p: { deposit: DepositRef }) => adoptInstalments(db, await candidateOf(db, p.deposit)),
  describe: (p) => t("core.decisions.depositInstalments", { ...depositValues(p.deposit) }),
});

type Closure = { credit: LedgerRowRef; instrument: InstrumentRef };

export const depositClosure = defineAction({
  kind: "deposit.closure",
  accounts: accountsNamedIn,
  ledger: true,
  async prepare(db, input: { o: OrphanClosure; instrumentId: string }): Promise<Closure> {
    const credit = input.o.principalCredits[0] ?? input.o.interestCredits[0];
    if (!credit) throw new Error(t("core.errors.notFound.closureCredit"));
    return { credit: await ledgerRowRefOf(db, credit.id), instrument: await instrumentRefOf(db, input.instrumentId) };
  },
  async apply(db, p: Closure) {
    const credit = need(await resolveLedgerRow(db, p.credit)).id;
    const o = (await scan(db)).orphans.find((x) => [...x.principalCredits, ...x.interestCredits].some((t) => t.id === credit));
    if (!o) throw new TargetNotFound(t("core.refs.missing.closure", { transaction: describeRow(p.credit) }));
    const instrumentId = need(await resolveInstrument(db, p.instrument)).id;
    await forgetAppAddedDeposit(db, instrumentId);
    return adoptClosure(db, o, instrumentId);
  },
  describe: (p) => t("core.decisions.depositClosure", { instrument: describeInstrument(p.instrument), transaction: describeRow(p.credit) }),
});

export const depositIgnore = defineAction({
  kind: "deposit.ignore",
  accounts: accountsNamedIn,
  ledger: true,
  async apply(db, p: { reference: string }) {
    // added by the app after an import: ignoring it takes it out again
    for (const c of (await scan(db)).candidates) if (c.reference === p.reference) await undoAppAdded(db, c);
    await setDepositIgnored(db, p.reference, true);
  },
  describe: (p) => t("core.decisions.depositIgnore", { number: p.reference.slice(-6) }),
});

export const depositUnignore = defineAction({
  kind: "deposit.unignore",
  accounts: accountsNamedIn,
  apply: (db, p: { reference: string }) => setDepositIgnored(db, p.reference, false),
  describe: (p) => t("core.decisions.depositUnignore", { number: p.reference.slice(-6) }),
});

function termsFrom(kept: Record<string, string>): FixedIncomeTerms {
  const terms = parseTerms(kept, (kept.kind ?? "fd") as FixedIncomeKind);
  if (!terms) throw new Error(t("core.errors.termsIncomplete"));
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
  apply: async (db, p: HoldingCreate, ctx) => {
    const accountId = need(await resolveAccount(db, p.account)).id;
    const terms = termsFrom(p.terms);
    // a deposit with its number the app had added by itself from the bank's rows (an import before it, or a rebuild's): the
    // app's copy gives way and the rows are this deposit's, as when it came first
    const undone = await undoAppAddedForHandDeposit(db, accountId, terms, p.booking, p.instrumentKind ?? null);
    // a step that fails takes the holding with it: adding it again does not make a second
    return repo.allOrNothing(db, async () => {
      const booked = await createFixedIncomeHolding(db, {
        // the decision's own day: an RD books the instalments due by then, the same on a replay
        asOf: ctx.today,
        accountId,
        name: p.name,
        terms,
        isin: p.isin,
        booking: p.booking,
        notes: p.notes,
        ...(p.units !== null ? { units: D(p.units) } : {}),
        ...(p.tradeDate !== null ? { tradeDate: p.tradeDate } : {}),
        ...(p.currency !== null ? { currency: p.currency } : {}),
        ...(p.instrumentKind ? { instrumentKind: p.instrumentKind } : {}),
      });
      // as Add all books them after an import: read as of the imported data's own last day (afterImport.ts)
      if (undone.length > 0) await bookOnHandDeposit(db, booked.instrument.id, undone, (await repo.importedDataDay(db)) ?? ctx.today);
      // a deposit that pays out: the interest it has paid is already in the bank's statements
      await attributeInterestPaidToBank(db);
      return booked;
    });
  },
  describe: (p) => t("core.decisions.fixedIncomeCreate", { name: p.name, account: describeAccount(p.account) }),
});

type PaidOut = { instrument: InstrumentRef; account: AccountRef; credit: LedgerRowRef };

/** "It was paid out": a matured holding closed with the bank credit the user chose (paidOut.ts). */
export const fixedIncomePaidOut = defineAction({
  kind: "fixedIncome.paidOut",
  ledger: true,
  prepare: async (db, input: { instrumentId: string; accountId: string; creditId: string }): Promise<PaidOut> => ({
    instrument: await instrumentRefOf(db, input.instrumentId),
    account: await accountRefOf(db, input.accountId),
    credit: await ledgerRowRefOf(db, input.creditId),
  }),
  async apply(db, p: PaidOut) {
    const instrumentId = need(await resolveInstrument(db, p.instrument)).id;
    const accountId = need(await resolveAccount(db, p.account)).id;
    const creditId = need(await resolveLedgerRow(db, p.credit)).id;
    // the user's now, never taken back as the app's own
    await forgetAppAddedDeposit(db, instrumentId);
    // a transfer the app read in the credit gives way to the user's word
    await bookPaidOut(db, { instrumentId, accountId, creditId }, () => clearAppLinks(db, creditId, creditId));
    // its interest in the bank ends with it
    await attributeInterestPaidToBank(db);
  },
  describe: (p) => t("core.decisions.fixedIncomePaidOut", { instrument: describeInstrument(p.instrument), transaction: describeRow(p.credit) }),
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
  async apply(db, p: HoldingUpdate) {
    const id = need(await resolveInstrument(db, p.instrument)).id;
    // edited by hand: the user's, never taken back as the app's own
    await forgetAppAddedDeposit(db, id);
    // what the user saved is confirmed, changed or not: no term of it is the app's assumption any more
    const { assumed: _marks, ...terms } = termsFrom(p.terms);
    const updated = await updateFixedIncomeHolding(db, id, { name: p.name, isin: p.isin, terms, notes: p.notes });
    // its interest in the bank follows the terms as they are now
    await attributeInterestPaidToBank(db);
    return updated;
  },
  describe: (p) => t("core.decisions.fixedIncomeUpdate", { instrument: describeInstrument(p.instrument) }),
});
