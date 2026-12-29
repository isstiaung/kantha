// Ledger rows by hand: enter one, edit one (imported or not), delete one. A row's account and instrument are named by
// ref; amounts are kept as exact strings. Each step is followed as the Transactions page always followed it: a reported income
// line the row paid is freed, a cashless account rebalanced, a broker's reconstruction rebuilt.

import { eq, or } from "drizzle-orm";
import type { Db } from "@/core/db/drizzle";
import { transferLinks, type Transaction } from "@/core/db/schema";
import { carriesPayoutMark } from "@/core/fixedincome/paidToBank";
import { attributeInterestPaidToBank, revalueAfterDeletion } from "@/core/fixedincome/payouts";
import { isFixedIncomeKind, termsOf } from "@/core/fixedincome/terms";
import { rebuildAccrualPrices } from "@/core/fixedincome/book";
import { forgetPaidOut, settlePaidOut } from "@/core/fixedincome/paidOut";
import { readManualPrice } from "@/core/market/manual";
import { balanceCashlessAccounts } from "@/core/holdings/cashless";
import { reconstructAfterLedgerChange } from "@/core/holdings/reconstruct";
import { linkOvernightFoliosWithBroker } from "@/core/holdings/settlement";
import { deleteRowsStandingOn } from "@/core/importers/commit";
import { pinPlug, resizeAdjustments } from "@/core/importers/opening";
import { releaseIncomeMatchesOf } from "@/core/income";
import { afterLegChanged, declineMirror, replaceMirrorsWithRows, unlinkTransfer } from "@/core/transfers";
import { D, ZERO, type Dec } from "@/core/model/decimal";
import type { IsoDate } from "@/core/model/dates";
import type { FlowClass, TransactionType } from "@/core/model/enums";
import { fieldList, priceText } from "@/core/model/labels";
import * as repo from "@/core/repo";
import { dec } from "@/core/snapshot/build";
import { t, type StringKey } from "@/strings";
import {
  accountRefOf,
  describeRow,
  instrumentRefOf,
  ledgerRowRefOf,
  need,
  resolveAccount,
  resolveInstrument,
  resolveLedgerRow,
  type AccountRef,
  type InstrumentRef,
  type LedgerRowRef,
} from "../refs";
import { accountsNamedIn, defineAction, type Json } from "../registry";
import { stableJson } from "./fields";

/** A row's fields as the journal keeps them. */
export type RowFields = {
  account: AccountRef;
  instrument: InstrumentRef | null;
  type: TransactionType;
  tradeDate: IsoDate;
  tradeAt?: string | null;
  quantity: string | null;
  price: string | null;
  amount: string;
  fees: string;
  taxes: string;
  currency: string;
  fxRateToInr?: string | null;
  narration: string | null;
  notes: string | null;
  flowClass?: FlowClass | null;
  raw?: { [k: string]: Json } | null;
};

/** What a hand-entered row may carry: everything but the import's own fields. */
export type HandRowInput = Omit<repo.TransactionInput, "importBatchId" | "sourceRowHash" | "groupId">;

/**
 * What the row's holding was worth on a day, typed on the same form (a property's new value beside its new share): its price by
 * hand for that day, saved in one step with the row.
 */
type WithEstimate<P> = { estimate?: { date: IsoDate; price: P; currency: string } };

/** Checked before anything is written. */
function checkEstimate(e: WithEstimate<Dec>["estimate"]): WithEstimate<string> {
  if (!e) return {};
  const { date, price, currency } = readManualPrice(e);
  return { estimate: { date, price: dec(price), currency } };
}
const estimateText = (e: { date: IsoDate; price: string; currency: string }) => ({ price: priceText(D(e.price), e.currency), date: e.date });

const DECIMALS = ["quantity", "price", "amount", "fees", "taxes", "fxRateToInr"] as const;
const PLAIN = ["type", "tradeDate", "tradeAt", "currency", "narration", "notes", "flowClass"] as const;
/** Ids of an import or of a group of rows: never set by hand. */
const NOT_BY_HAND = ["importBatchId", "sourceRowHash", "groupId"] as const;

/** A transaction's fields as an edit's line and an error name them. */
const TRANSACTION_FIELD: Record<string, StringKey> = {
  account: "core.fields.transaction.account",
  instrument: "core.fields.transaction.instrument",
  type: "core.fields.transaction.type",
  tradeDate: "core.fields.transaction.tradeDate",
  tradeAt: "core.fields.transaction.tradeAt",
  quantity: "core.fields.transaction.quantity",
  price: "core.fields.transaction.price",
  amount: "core.fields.transaction.amount",
  fees: "core.fields.transaction.fees",
  taxes: "core.fields.transaction.taxes",
  currency: "core.fields.transaction.currency",
  fxRateToInr: "core.fields.transaction.fxRateToInr",
  narration: "core.fields.transaction.narration",
  notes: "core.fields.transaction.notes",
  flowClass: "core.fields.transaction.flowClass",
  raw: "core.fields.transaction.raw",
};
/** The fields only an import sets, as an error names them: never by the name the code has for them. */
const IMPORT_FIELD: Record<(typeof NOT_BY_HAND)[number], StringKey> = {
  importBatchId: "core.fields.transaction.importBatchId",
  sourceRowHash: "core.fields.transaction.sourceRowHash",
  groupId: "core.fields.transaction.groupId",
};

const decOrNull = (d: Dec | null | undefined): string | null => (d === null || d === undefined ? null : dec(d));

/** Input fields (ids, Decimals) as the journal keeps them; only those present. */
async function toFields(db: Db, input: Partial<repo.TransactionInput>): Promise<Partial<RowFields>> {
  const out: Record<string, unknown> = {};
  for (const k of NOT_BY_HAND) if (input[k] !== undefined && input[k] !== null) throw new Error(t("core.errors.setOnlyByImport", { field: t(IMPORT_FIELD[k]) }));
  if (input.accountId !== undefined) out.account = await accountRefOf(db, input.accountId);
  if (input.instrumentId !== undefined) out.instrument = input.instrumentId === null ? null : await instrumentRefOf(db, input.instrumentId);
  for (const k of DECIMALS) if (input[k] !== undefined) out[k] = decOrNull(input[k]);
  for (const k of PLAIN) if (input[k] !== undefined) out[k] = input[k];
  if (input.raw !== undefined) out.raw = input.raw === null ? null : (JSON.parse(JSON.stringify(input.raw)) as Json);
  return out as Partial<RowFields>;
}

/** Journal fields back to repo input, refs resolved now. */
async function toInput(db: Db, f: Partial<RowFields>): Promise<Partial<repo.TransactionInput>> {
  const out: Partial<repo.TransactionInput> = {};
  if (f.account !== undefined) out.accountId = need(await resolveAccount(db, f.account)).id;
  if (f.instrument !== undefined) out.instrumentId = f.instrument === null ? null : need(await resolveInstrument(db, f.instrument)).id;
  for (const k of DECIMALS) {
    const v = f[k];
    if (v === undefined) continue;
    if (k === "amount" || k === "fees" || k === "taxes") {
      if (v === null) throw new Error(t("core.errors.transactionFieldEmpty", { field: fieldList([k], TRANSACTION_FIELD) }));
      out[k] = D(v);
    } else out[k] = v === null ? null : D(v);
  }
  if (f.type !== undefined) out.type = f.type;
  if (f.tradeDate !== undefined) out.tradeDate = f.tradeDate;
  if (f.tradeAt !== undefined) out.tradeAt = f.tradeAt;
  if (f.currency !== undefined) out.currency = f.currency;
  if (f.narration !== undefined) out.narration = f.narration;
  if (f.notes !== undefined) out.notes = f.notes;
  if (f.flowClass !== undefined) out.flowClass = f.flowClass;
  if (f.raw !== undefined) out.raw = f.raw;
  return out;
}

const isReconstructed = (t: Transaction | undefined): boolean => !!(t?.raw as Record<string, unknown> | null | undefined)?.reconstructed;

/** Types whose `taxes` is tax deducted from the income: the cash is the amount less it. */
const INCOME_TYPES: ReadonlySet<TransactionType> = new Set(["DIVIDEND", "INTEREST", "COUPON"]);

/**
 * A reconstruction stands on the ledger: a hand change to an ordinary row rebuilds it, so splits multiply what is held now.
 * The txn.* actions are ledger actions: a click runs them inside the ledger lock.
 */
async function followLedger(db: Db, before: Transaction | undefined, after: Transaction | undefined): Promise<void> {
  const accounts = new Set([before?.accountId, after?.accountId].filter((x): x is string => !!x));
  // a statement gap's adjustment or a closing write-off sized before this row: sized again, so the account still
  // reaches its statement's balance
  // a cash opening row the user entered, or whose amount or day they changed, is theirs: it keeps that figure
  if (after && (!before || !before.amount.eq(after.amount) || before.tradeDate !== after.tradeDate || before.type !== after.type || before.currency !== after.currency)) await pinPlug(db, after.id);
  const from = [before?.tradeDate, after?.tradeDate].filter((x): x is string => !!x).sort()[0]!;
  for (const id of accounts) await resizeAdjustments(db, id, from);
  // an account that holds things, not money, keeps no cash: its purchases and sales get their money's other side
  for (const id of accounts) await balanceCashlessAccounts(db, id);
  // a bond's value rests on what its units cost: a row of it entered, changed or deleted by hand writes its series again
  for (const id of new Set([before?.instrumentId, after?.instrumentId].filter((x): x is string => !!x))) {
    const i = await repo.getInstrument(db, id);
    if (i && (i.kind === "bond" || i.kind === "sdi") && termsOf(i)) await rebuildAccrualPrices(db, i);
  }
  // a broker's overnight parking paired with a folio follows a hand change to either side now, not on the next open
  const types = new Map((await repo.listAccounts(db)).map((a) => [a.id, a.type]));
  if ([...accounts].some((id) => types.get(id) === "broker" || types.get(id) === "mf_folio_set")) {
    for (const brokerId of (await linkOvernightFoliosWithBroker(db)).accounts) if (!accounts.has(brokerId)) await reconstructAfterLedgerChange(db, brokerId);
  }
  if (isReconstructed(before) || isReconstructed(after)) return;
  for (const id of accounts) await reconstructAfterLedgerChange(db, id);
}

export const txnCreate = defineAction({
  kind: "txn.create",
  accounts: accountsNamedIn,
  ledger: true,
  async prepare(db, input: HandRowInput & WithEstimate<Dec>): Promise<RowFields & WithEstimate<string>> {
    const f = await toFields(db, { ...input, instrumentId: input.instrumentId ?? null });
    if (!f.account) throw new Error(t("core.errors.transactionNeedsAccount"));
    return { ...(f as RowFields), ...checkEstimate(input.estimate) };
  },
  async apply(db, p: RowFields & WithEstimate<string>, ctx) {
    const input = { ...((await toInput(db, p)) as repo.TransactionInput), importBatchId: null };
    const { instrumentId } = input;
    const enter = async () => {
      const t = p.estimate && instrumentId ? await repo.createTransactionWith(db, { ...input, instrumentId }, [readManualPrice(p.estimate)]) : await repo.createTransaction(db, input);
      // a row entered by hand where the app created the other side of a transfer (Create all runs after every import) is
      // that side: it takes the created row's place and link, as a statement's row does, and money is not counted twice
      if (t.flowClass === null) await replaceMirrorsWithRows(db, t.accountId, [t]);
      await followLedger(db, undefined, t);
      // the money of a deposit marked paid out, leaving its account: it takes the place of the app's own row
      await settlePaidOut(db);
      return (await repo.getTransaction(db, t.id)) ?? t;
    };
    // on a click, a step after the row that fails takes the row with it: saving it again does not enter it twice. (A replay
    // does not try this decision a second time, and is spared reading the whole ledger for each.)
    return ctx.replay ? enter() : repo.allOrNothing(db, enter);
  },
  describe: (p) => (p.estimate ? t("core.decisions.transactionCreateWithValue", { transaction: describeRow(p), ...estimateText(p.estimate) }) : t("core.decisions.transactionCreate", { transaction: describeRow(p) })),
});

/**
 * `otherSide: "follows"`: the created other side of a transfer follows this change (`afterLegChanged`). Decisions made before it
 * did carry nothing, and replay as they were made: what the user did next (that other side corrected or deleted by hand) was
 * about the row left as it was.
 */
type OtherSide = { otherSide?: "follows"; writtenFor?: AccountRef };

/**
 * For a row the app wrote from a row of another account (the other side of a transfer, a payout): that account. Named in the
 * decision, so a replay waits for its statements too: until they are in, there is no such row.
 */
async function writtenFor(db: Db, row: Transaction | undefined): Promise<{ writtenFor?: AccountRef }> {
  const raw = row?.raw as Record<string, unknown> | null | undefined;
  const on = typeof raw?.standsOn === "string" ? raw.standsOn : raw?.mirrorOf;
  const source = typeof on === "string" ? await repo.getTransaction(db, on) : undefined;
  return source && source.accountId !== row!.accountId ? { writtenFor: await accountRefOf(db, source.accountId) } : {};
}
type RowUpdate = { row: LedgerRowRef; patch: Partial<RowFields> } & OtherSide & WithEstimate<string>;

/** What stands on the cash of accounts whose created side changed: a broker's rebuilt holdings. */
async function rebuildBrokersOf(db: Db, accountIds: readonly string[]): Promise<void> {
  for (const id of accountIds) if ((await repo.getAccount(db, id))?.type === "broker") await reconstructAfterLedgerChange(db, id);
}

export const txnUpdate = defineAction({
  kind: "txn.update",
  accounts: accountsNamedIn,
  ledger: true,
  /** The row as it was before the edit, and only what the edit changed. */
  async prepare(db, input: { id: string; patch: Partial<HandRowInput> } & WithEstimate<Dec>): Promise<RowUpdate> {
    const current = await repo.getTransaction(db, input.id);
    if (!current) throw new Error(t("core.errors.notFound.transaction"));
    const before = await toFields(db, { ...current, importBatchId: null, sourceRowHash: null, groupId: null });
    const after = await toFields(db, input.patch);
    const patch: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(after)) if (stableJson(v ?? null) !== stableJson((before as Record<string, unknown>)[k] ?? null)) patch[k] = v;
    return { row: await ledgerRowRefOf(db, input.id), patch: patch as Partial<RowFields>, otherSide: "follows", ...(await writtenFor(db, current)), ...checkEstimate(input.estimate) };
  },
  async apply(db, p: RowUpdate) {
    const before = need(await resolveLedgerRow(db, p.row));
    const patch = await toInput(db, p.patch);
    let t = p.estimate && before.instrumentId ? await repo.updateTransactionWith(db, { id: before.id, instrumentId: before.instrumentId }, patch, [readManualPrice(p.estimate)]) : await repo.updateTransaction(db, before.id, patch);
    // a bank credit the terms' rule read as a deposit's interest less tax, typed by hand as something that is not income
    // with its figures as the rule left them: the tax was the rule's working, not the bank's, and the row keeps the cash the bank
    // printed (the amount less that tax, no tax), so the account still reaches its statement's balance
    if (carriesPayoutMark(before) && INCOME_TYPES.has(before.type) && !INCOME_TYPES.has(t.type) && before.taxes.gt(0) && p.patch.amount === undefined && p.patch.taxes === undefined) {
      t = await repo.updateTransaction(db, t.id, { amount: before.amount.minus(before.taxes), taxes: ZERO });
    }
    // a row taken off a dividend or interest (re-typed, or its instrument removed) frees the reported line it paid
    if (before.type !== t.type || before.instrumentId !== t.instrumentId) await releaseIncomeMatchesOf(db, t.id);
    const followed = p.otherSide === "follows" ? await afterLegChanged(db, before, t) : [];
    t = (await repo.getTransaction(db, t.id)) ?? t;
    await followLedger(db, before, t);
    await rebuildBrokersOf(db, followed);
    return t;
  },
  describe: (p) => {
    const transaction = describeRow(p.row);
    const changed = Object.keys(p.patch);
    if (p.estimate && changed.length) return t("core.decisions.transactionUpdateWithValue", { transaction, fields: fieldList(changed, TRANSACTION_FIELD), ...estimateText(p.estimate) });
    return changed.length ? t("core.decisions.transactionUpdate", { transaction, fields: fieldList(changed, TRANSACTION_FIELD) }) : t("core.decisions.transactionUpdateNothing", { transaction });
  },
});

export const txnDelete = defineAction({
  kind: "txn.delete",
  accounts: accountsNamedIn,
  ledger: true,
  prepare: async (db, input: { id: string }): Promise<{ row: LedgerRowRef } & OtherSide> => ({ row: await ledgerRowRefOf(db, input.id), otherSide: "follows", ...(await writtenFor(db, await repo.getTransaction(db, input.id))) }),
  async apply(db, p: { row: LedgerRowRef } & OtherSide) {
    const before = need(await resolveLedgerRow(db, p.row));
    await releaseIncomeMatchesOf(db, before.id);
    const followed = p.otherSide === "follows" ? await afterLegChanged(db, before, null) : [];
    // a linked row loses its link first; an other side the app created, deleted by hand, is not created there again
    const link = await db.query.transferLinks.findFirst({ where: or(eq(transferLinks.outTxnId, before.id), eq(transferLinks.inTxnId, before.id)) });
    if (link) await unlinkTransfer(db, link.id);
    const mirrorOf = (before.raw as Record<string, unknown> | null)?.mirrorOf;
    if (typeof mirrorOf === "string") await declineMirror(db, mirrorOf, before.accountId);
    await forgetPaidOut(db, before);
    await repo.deleteTransaction(db, before.id);
    // what the app booked from this row (a deposit it paid out, a redemption) says nothing without it, as when its import goes
    const stood = p.otherSide === "follows" ? await deleteRowsStandingOn(db, new Set([before.id])) : [];
    for (const r of stood) await resizeAdjustments(db, r.accountId, r.tradeDate);
    await followLedger(db, before, undefined);
    await rebuildBrokersOf(db, [...new Set([...followed, ...stood.map((r) => r.accountId)])]);
    await settlePaidOut(db);
    // a deposit's or a bond's own row (its opening, its purchase): the bank credits typed as its interest follow now
    const held = new Set([before, ...stood].map((r) => r.instrumentId).filter((x): x is string => !!x));
    const fixed = (await repo.listInstruments(db)).filter((i) => held.has(i.id) && isFixedIncomeKind(i.kind)).map((i) => i.id);
    if (fixed.length > 0) {
      await attributeInterestPaidToBank(db);
      // its valued series stands on the credits it sees: one of them, or its own row, is gone
      await revalueAfterDeletion(db, fixed);
    }
  },
  describe: (p) => t("core.decisions.transactionDelete", { transaction: describeRow(p.row) }),
});
