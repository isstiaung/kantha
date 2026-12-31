// Goals, goal links, allocation targets, manual prices, app settings and saved column mappings: plain choices, kept exactly.

import type { Db } from "@/core/db/drizzle";
import { payerMarks, setCreditMark, setPaidOwn, setPayerMark } from "@/core/cashflow/marks";
import type { CreditMark, PayerMark } from "@/core/cashflow/payers";
import { CATEGORY_LABEL, type SpendCategory } from "@/core/spending/categories";
import { setClaimMark } from "@/core/spending/claims";
import { setMerchantMark } from "@/core/spending/marks";
import type { Goal, Instrument } from "@/core/db/schema";
import { rebuildAccrualPrices } from "@/core/fixedincome/book";
import { isFixedIncomeKind } from "@/core/fixedincome/terms";
import { addManualPrice, removeManualPrice, type ManualPriceInput } from "@/core/market/manual";
import { getMarketSettings, MARKET_SETTINGS_KEY } from "@/core/market/refresh";
import { sourceIdsFor } from "@/core/market/resolve";
import { MANUAL_SOURCE } from "@/core/market/types";
import { D, type Dec } from "@/core/model/decimal";
import type { IsoDate } from "@/core/model/dates";
import type { TargetDimension } from "@/core/model/enums";
import { exactPercent, fieldList, priceText } from "@/core/model/labels";
import * as repo from "@/core/repo";
import { addGoalLink, createGoal, deleteGoal, deleteGoalLink, updateGoal, updateGoalLink, type GoalInput, type GoalLinkInput } from "@/core/repo/goals";
import { replaceTargets } from "@/core/repo/targets";
import { dec } from "@/core/snapshot/build";
import { t, type StringKey } from "@/strings";
import { money } from "@/strings/format";
import {
  accountRefOf,
  describeAccount,
  describeInstrument,
  goalLinkRefOf,
  goalRefOf,
  instrumentRefOf,
  need,
  presetRefOf,
  resolveAccount,
  resolveGoal,
  resolveGoalLink,
  resolveInstrument,
  resolvePreset,
  type AccountRef,
  type GoalLinkRef,
  type GoalRef,
  type InstrumentRef,
  type PresetRef,
} from "../refs";
import { accountsNamedIn, noAccounts, defineAction, type Json } from "../registry";
import { changedFields } from "./fields";

type GoalFields = { name: string; targetAmount: string; targetDate: IsoDate; expectedReturnPct: string };

const goalFields = (g: Partial<GoalInput>): Partial<GoalFields> => ({
  ...(g.name !== undefined ? { name: g.name } : {}),
  ...(g.targetAmount !== undefined ? { targetAmount: dec(g.targetAmount) } : {}),
  ...(g.targetDate !== undefined ? { targetDate: g.targetDate } : {}),
  ...(g.expectedReturnPct !== undefined ? { expectedReturnPct: dec(g.expectedReturnPct) } : {}),
});

const goalInput = (f: Partial<GoalFields>): Partial<GoalInput> => ({
  ...(f.name !== undefined ? { name: f.name } : {}),
  ...(f.targetAmount !== undefined ? { targetAmount: D(f.targetAmount) } : {}),
  ...(f.targetDate !== undefined ? { targetDate: f.targetDate } : {}),
  ...(f.expectedReturnPct !== undefined ? { expectedReturnPct: D(f.expectedReturnPct) } : {}),
});

export const goalCreate = defineAction({
  kind: "goal.create",
  accounts: noAccounts,
  prepare: async (_db, input: GoalInput): Promise<GoalFields> => goalFields(input) as GoalFields,
  apply: (db, p: GoalFields): Promise<Goal> => createGoal(db, goalInput(p) as GoalInput),
  describe: (p) => t("core.decisions.goalCreate", { name: p.name }),
});

export const goalUpdate = defineAction({
  kind: "goal.update",
  accounts: noAccounts,
  async prepare(db, input: { id: string; patch: Partial<GoalInput> }): Promise<{ goal: GoalRef; patch: Partial<GoalFields> }> {
    const current = await repo.getGoal(db, input.id);
    if (!current) throw new Error(t("core.errors.notFound.goal"));
    return { goal: await goalRefOf(db, input.id), patch: changedFields(goalFields(current), goalFields(input.patch)) };
  },
  apply: async (db, p: { goal: GoalRef; patch: Partial<GoalFields> }) => updateGoal(db, need(await resolveGoal(db, p.goal)).id, goalInput(p.patch)),
  describe: (p) => t("core.decisions.goalUpdate", { name: p.goal.name }),
});

export const goalDelete = defineAction({
  kind: "goal.delete",
  accounts: noAccounts,
  prepare: async (db, input: { id: string }): Promise<{ goal: GoalRef }> => ({ goal: await goalRefOf(db, input.id) }),
  apply: async (db, p: { goal: GoalRef }) => deleteGoal(db, need(await resolveGoal(db, p.goal)).id),
  describe: (p) => t("core.decisions.goalDelete", { name: p.goal.name }),
});

type LinkAdd = { goal: GoalRef; account: AccountRef | null; instrument: InstrumentRef | null; allocationPct: string };

export const goalLinkAdd = defineAction({
  kind: "goalLink.add",
  accounts: accountsNamedIn,
  prepare: async (db, input: GoalLinkInput): Promise<LinkAdd> => ({
    goal: await goalRefOf(db, input.goalId),
    account: input.accountId ? await accountRefOf(db, input.accountId) : null,
    instrument: input.instrumentId ? await instrumentRefOf(db, input.instrumentId) : null,
    allocationPct: dec(input.allocationPct),
  }),
  apply: async (db, p: LinkAdd) =>
    addGoalLink(db, {
      goalId: need(await resolveGoal(db, p.goal)).id,
      accountId: p.account ? need(await resolveAccount(db, p.account)).id : null,
      instrumentId: p.instrument ? need(await resolveInstrument(db, p.instrument)).id : null,
      allocationPct: D(p.allocationPct),
    }),
  describe: (p) => {
    const values = { name: p.goal.name, percent: exactPercent(D(p.allocationPct)) };
    if (p.account && p.instrument) return t("core.decisions.goalLinkBoth", { ...values, account: describeAccount(p.account), instrument: describeInstrument(p.instrument) });
    if (p.instrument) return t("core.decisions.goalLinkInstrument", { ...values, instrument: describeInstrument(p.instrument) });
    return t("core.decisions.goalLinkAccount", { ...values, account: p.account ? describeAccount(p.account) : "" });
  },
});

export const goalLinkUpdate = defineAction({
  kind: "goalLink.update",
  accounts: accountsNamedIn,
  prepare: async (db, input: { id: string; allocationPct: string }): Promise<{ link: GoalLinkRef; allocationPct: string }> => ({ link: await goalLinkRefOf(db, input.id), allocationPct: dec(D(input.allocationPct)) }),
  apply: async (db, p: { link: GoalLinkRef; allocationPct: string }) => updateGoalLink(db, need(await resolveGoalLink(db, p.link)).id, { allocationPct: D(p.allocationPct) }),
  describe: (p) => t("core.decisions.goalLinkUpdate", { name: p.link.goal.name, percent: exactPercent(D(p.allocationPct)) }),
});

export const goalLinkDelete = defineAction({
  kind: "goalLink.delete",
  accounts: accountsNamedIn,
  prepare: async (db, input: { id: string }): Promise<{ link: GoalLinkRef }> => ({ link: await goalLinkRefOf(db, input.id) }),
  apply: async (db, p: { link: GoalLinkRef }) => deleteGoalLink(db, need(await resolveGoalLink(db, p.link)).id),
  describe: (p) => t("core.decisions.goalLinkDelete", { name: p.link.goal.name }),
});

type Targets = { dimension: TargetDimension; rows: { key: string; targetPct: string }[] };

const TARGETS_KEY: Record<TargetDimension, StringKey> = {
  asset_class: "core.decisions.targetsAssetClass",
  geography: "core.decisions.targetsGeography",
  currency: "core.decisions.targetsCurrency",
};

export const targetsReplace = defineAction({
  kind: "targets.replace",
  retry: true,
  accounts: noAccounts,
  prepare: async (_db, input: { dimension: TargetDimension; rows: { key: string; targetPct: Dec }[] }): Promise<Targets> => ({ dimension: input.dimension, rows: input.rows.map((r) => ({ key: r.key, targetPct: dec(r.targetPct) })) }),
  apply: (db, p: Targets) => replaceTargets(db, p.dimension, p.rows.map((r) => ({ key: r.key, targetPct: D(r.targetPct) }))),
  describe: (p) => t(TARGETS_KEY[p.dimension] ?? "core.decisions.targetsAssetClass"),
});

type ManualPrice = { instrument: InstrumentRef; date: IsoDate; price: string; currency: string };

export const priceManualAdd = defineAction({
  kind: "price.manual.add",
  prepare: async (db, input: ManualPriceInput): Promise<ManualPrice> => ({ instrument: await instrumentRefOf(db, input.instrumentId), date: input.date, price: D(input.price).toFixed(), currency: input.currency }),
  apply: async (db, p: ManualPrice) => addManualPrice(db, { instrumentId: need(await resolveInstrument(db, p.instrument)).id, date: p.date, price: p.price, currency: p.currency }),
  describe: (p) => t("core.decisions.priceByHandAdd", { instrument: describeInstrument(p.instrument), price: priceText(D(p.price), p.currency), date: p.date }),
});

type ManualPriceGone = { instrument: InstrumentRef; date: IsoDate };

/** A manual price taken back: the day is left for the feed to fill again at the next refresh. A feed's price is never removed. */
export const priceManualRemove = defineAction({
  kind: "price.manual.remove",
  // a deposit's or bond's terms roll on when its values are worked out again, as an import's own steps do
  ledger: true,
  prepare: async (db, input: { instrumentId: string; date: IsoDate }): Promise<ManualPriceGone> => ({ instrument: await instrumentRefOf(db, input.instrumentId), date: input.date }),
  apply: async (db, p: ManualPriceGone) => {
    const instrument = need(await resolveInstrument(db, p.instrument));
    if (!(await removeManualPrice(db, instrument.id, p.date))) return;
    await refillPriceDay(db, instrument, p.date);
  },
  describe: (p) => t("core.decisions.priceByHandRemove", { instrument: describeInstrument(p.instrument), date: p.date }),
});

/**
 * The day a manual price stood on, given back to what prices the instrument otherwise. Its terms' accrual series is written
 * again; a feed, which resumes from its latest stored day, is told to fetch from that day at the next refresh (the incomplete-history
 * memo, kept at the earliest such day, so the order of removals does not matter; a full fetch from there clears it).
 */
async function refillPriceDay(db: Db, instrument: Instrument, date: IsoDate): Promise<void> {
  if (isFixedIncomeKind(instrument.kind)) {
    // the rebuild writes every day of the term; the manual prices still standing win over it
    const kept = (await repo.pricesFor(db, instrument.id)).filter((p) => p.source === MANUAL_SOURCE);
    await rebuildAccrualPrices(db, instrument);
    if (kept.length > 0) await repo.upsertPrices(db, kept);
  }
  if (instrument.manualValued || sourceIdsFor(instrument).length === 0) return;
  const settings = await getMarketSettings(db);
  const from = settings.incompleteHistory?.[instrument.id];
  if (from !== undefined && from <= date) return;
  await repo.setSetting(db, MARKET_SETTINGS_KEY, { ...settings, incompleteHistory: { ...(settings.incompleteHistory ?? {}), [instrument.id]: date } });
}

/** The app's settings as a decision's line names them. */
const SETTING_FIELD: Record<string, StringKey> = {
  baseCurrency: "core.fields.settings.baseCurrency",
  esopVestedInNetWorth: "core.fields.settings.esopVestedInNetWorth",
  staleDays: "core.fields.settings.staleDays",
  benchmarks: "core.fields.settings.benchmarks",
  autoAfterImport: "core.fields.settings.autoAfterImport",
  lockAfterMinutes: "core.fields.settings.lockAfterMinutes",
};

export const settingsSave = defineAction({
  kind: "settings.save",
  retry: true,
  accounts: noAccounts,
  prepare: async (_db, patch: Partial<repo.AppSettings>): Promise<{ patch: { [k: string]: Json } }> => ({ patch: JSON.parse(JSON.stringify(patch)) as { [k: string]: Json } }),
  apply: (db, p: { patch: { [k: string]: Json } }) => repo.saveAppSettings(db, p.patch as Partial<repo.AppSettings>),
  describe: (p) => t("core.decisions.settingsSave", { fields: fieldList(Object.keys(p.patch), SETTING_FIELD) }),
});

type PayerSaid = { payer: string; keys: string[]; mark: PayerMark | null };
/** `saidOnSpending`: the forms whose mark is Spending's word from a decision that kept the two as one. */
type PayerMarked = PayerSaid & { saidOnSpending?: string[] };

const PAYER_KEY: Record<PayerMark, StringKey> = {
  income: "core.decisions.payerPay",
  incomeBack: "core.decisions.payerPayAndBack",
  own: "core.decisions.payerOwn",
  other: "core.decisions.payerNotPay",
};

/** Of these names, those marked an own account by a Spending decision made when that took the place of the payer's mark. */
async function ownSaidOnSpending(db: Db, keys: readonly string[]): Promise<string[]> {
  const marks = await payerMarks(db);
  const own = keys.filter((k) => marks[k] === "own");
  if (own.length === 0) return [];
  const last = new Map<string, boolean>();
  for (const d of (await repo.listDecisions(db)).filter((x) => x.status === "applied").sort((a, b) => a.seq - b.seq)) {
    if (d.kind !== "cashflow.payer" && (d.kind !== "spending.own" || (d.payload as OwnParty).beside)) continue;
    for (const k of (d.payload as { keys: string[] }).keys) last.set(k, d.kind === "spending.own");
  }
  return own.filter((k) => last.get(k));
}

/**
 * Cash flow: what a payer's credits count as, kept under the payer's name as the bank prints it. What Spending says of
 * the same name stays.
 */
export const cashflowPayer = defineAction({
  kind: "cashflow.payer",
  accounts: noAccounts,
  retry: true,
  async prepare(db, p: PayerSaid): Promise<PayerMarked> {
    const saidOnSpending = p.mark === null || p.mark === "own" ? [] : await ownSaidOnSpending(db, p.keys);
    return { payer: p.payer, keys: p.keys, mark: p.mark, ...(saidOnSpending.length > 0 ? { saidOnSpending } : {}) };
  },
  apply: (db, p: PayerMarked) => setPayerMark(db, p.keys, p.mark, p.saidOnSpending),
  describe: (p) => t(p.mark === null ? "core.decisions.payerAsAppReads" : (PAYER_KEY[p.mark] ?? "core.decisions.payerNotPay"), { payer: p.payer }),
});

type CreditMarked = { payer: string; key: string; date: string; amount: string; currency?: string; mark: CreditMark | null };

/**
 * Cash flow: what one credit counts as, kept under its payer, day and amount as the bank prints them. The currency is
 * for the line only; a decision kept before it was is a rupee credit, as bank credits are unless they say otherwise.
 */
export const cashflowCredit = defineAction({
  kind: "cashflow.credit",
  accounts: noAccounts,
  retry: true,
  apply: (db, p: CreditMarked) => setCreditMark(db, p.key, p.mark),
  describe: (p) => {
    const values = { amount: money(D(p.amount), p.currency ?? "INR"), payer: p.payer, date: p.date };
    return p.mark === null ? t("core.decisions.creditAsPayer", { ...values }) : p.mark === "pay" ? t("core.decisions.creditPay", { ...values }) : t("core.decisions.creditBack", { ...values });
  },
});

type MerchantFiled = { merchant: string; keys: string[]; category: SpendCategory | null };

/** Spending: the category a party is filed under, kept under the party's name as statements print it. */
export const spendingMerchant = defineAction({
  kind: "spending.merchant",
  accounts: noAccounts,
  retry: true,
  apply: (db, p: MerchantFiled) => setMerchantMark(db, p.keys, p.category),
  // (worded as src/core/spending/marks.test.ts expects it)
  describe: (p) => (p.category === null ? t("core.decisions.payeeAsAppReads", { payee: p.merchant }) : t("core.decisions.payeeFiled", { payee: p.merchant, category: CATEGORY_LABEL[p.category] ?? p.category })),
});

/**
 * `row`: the one row it is said of (its day and amount, for the line; `back` when it is money that came from the payee);
 * without it, it is said of everything paid to the payee.
 */
type ClaimSaid = { payee: string; keys: string[]; claim: boolean | null; row?: { date: string; amount: string; currency?: string; back?: true } };

/**
 * Spending: what the owner is to be paid back for, kept under the party's name as statements print it, or under one row's
 * party, day and amount. Of a row, `false` says it was the owner's own though its payee is marked; `null` takes the word back.
 */
export const spendingClaim = defineAction({
  kind: "spending.claim",
  accounts: noAccounts,
  retry: true,
  apply: (db, p: ClaimSaid) => setClaimMark(db, p.keys, p.claim === null || (p.claim === false && !p.row) ? null : p.row ? (p.claim ? "yes" : "no") : "all"),
  describe: (p) => {
    if (!p.row) return t(p.claim ? "core.decisions.payeeClaim" : "core.decisions.payeeNotClaim", { payee: p.payee });
    const values = { amount: money(D(p.row.amount).abs(), p.row.currency ?? "INR"), payee: p.payee, date: p.row.date };
    if (p.row.back) return p.claim === null ? t("core.decisions.refundAsPayee", { ...values }) : t(p.claim ? "core.decisions.refundClaim" : "core.decisions.refundNotClaim", { ...values });
    return p.claim === null ? t("core.decisions.spendAsPayee", { ...values }) : t(p.claim ? "core.decisions.spendClaim" : "core.decisions.spendNotClaim", { ...values });
  },
});

type OwnSaid = { payee: string; keys: string[]; own: boolean };
/** `beside`: kept beside the name's mark as a payer. A decision without it was made when it took that mark's place, and replays so. */
type OwnParty = OwnSaid & { beside?: true };

/**
 * Spending: a party that is no spending, the owner's own account or investment that is not in the app, kept under the
 * party's name as statements print it, beside what the same name counts as as a payer (`cashflow.payer`): neither replaces the other.
 */
export const spendingOwn = defineAction({
  kind: "spending.own",
  accounts: noAccounts,
  retry: true,
  prepare: async (_db, p: OwnSaid): Promise<OwnParty> => ({ payee: p.payee, keys: p.keys, own: p.own, beside: true }),
  apply: (db, p: OwnParty) => (p.beside ? setPaidOwn(db, p.keys, p.own) : setPayerMark(db, p.keys, p.own ? "own" : null)),
  describe: (p) => t(p.own ? "core.decisions.payeeOwn" : "core.decisions.payeeNotOwn", { payee: p.payee }),
});

type Preset = { preset: PresetRef | null; name: string; account: AccountRef | null; mapping: { [k: string]: Json } };

export const presetSave = defineAction({
  kind: "preset.save",
  accounts: noAccounts,
  prepare: async (db, input: { id?: string; name: string; accountId: string | null; mapping: Record<string, unknown> }): Promise<Preset> => ({
    preset: input.id ? await presetRefOf(db, input.id) : null,
    name: input.name,
    account: input.accountId ? await accountRefOf(db, input.accountId) : null,
    mapping: JSON.parse(JSON.stringify(input.mapping)) as { [k: string]: Json },
  }),
  apply: async (db, p: Preset) =>
    repo.saveImportPreset(db, {
      ...(p.preset ? { id: need(await resolvePreset(db, p.preset)).id } : {}),
      name: p.name,
      accountId: p.account ? need(await resolveAccount(db, p.account)).id : null,
      mapping: p.mapping,
    }),
  describe: (p) => t("core.decisions.presetSave", { name: p.name }),
});
