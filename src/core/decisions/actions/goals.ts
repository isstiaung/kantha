// Goals, goal links, allocation targets, manual prices, app settings and saved column mappings: plain choices, kept exactly.

import type { Db } from "@/core/db/drizzle";
import { setCreditMark, setPayerMark } from "@/core/cashflow/marks";
import type { CreditMark, PayerMark } from "@/core/cashflow/payers";
import { CATEGORY_LABEL, type SpendCategory } from "@/core/spending/categories";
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
import * as repo from "@/core/repo";
import { addGoalLink, createGoal, deleteGoal, deleteGoalLink, updateGoal, updateGoalLink, type GoalInput, type GoalLinkInput } from "@/core/repo/goals";
import { replaceTargets } from "@/core/repo/targets";
import { dec } from "@/core/snapshot/build";
import {
  accountRefOf,
  describeAccount,
  describeGoal,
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
  describe: (p) => `Goals: create "${p.name}"`,
});

export const goalUpdate = defineAction({
  kind: "goal.update",
  accounts: noAccounts,
  async prepare(db, input: { id: string; patch: Partial<GoalInput> }): Promise<{ goal: GoalRef; patch: Partial<GoalFields> }> {
    const current = await repo.getGoal(db, input.id);
    if (!current) throw new Error("Goal not found");
    return { goal: await goalRefOf(db, input.id), patch: changedFields(goalFields(current), goalFields(input.patch)) };
  },
  apply: async (db, p: { goal: GoalRef; patch: Partial<GoalFields> }) => updateGoal(db, need(await resolveGoal(db, p.goal)).id, goalInput(p.patch)),
  describe: (p) => `Goals: edit ${describeGoal(p.goal)}`,
});

export const goalDelete = defineAction({
  kind: "goal.delete",
  accounts: noAccounts,
  prepare: async (db, input: { id: string }): Promise<{ goal: GoalRef }> => ({ goal: await goalRefOf(db, input.id) }),
  apply: async (db, p: { goal: GoalRef }) => deleteGoal(db, need(await resolveGoal(db, p.goal)).id),
  describe: (p) => `Goals: delete ${describeGoal(p.goal)}`,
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
  describe: (p) => `Goals: link ${p.account ? describeAccount(p.account) : ""}${p.instrument ? ` ${describeInstrument(p.instrument)}` : ""} to ${describeGoal(p.goal)} at ${p.allocationPct}%`,
});

export const goalLinkUpdate = defineAction({
  kind: "goalLink.update",
  accounts: accountsNamedIn,
  prepare: async (db, input: { id: string; allocationPct: string }): Promise<{ link: GoalLinkRef; allocationPct: string }> => ({ link: await goalLinkRefOf(db, input.id), allocationPct: dec(D(input.allocationPct)) }),
  apply: async (db, p: { link: GoalLinkRef; allocationPct: string }) => updateGoalLink(db, need(await resolveGoalLink(db, p.link)).id, { allocationPct: D(p.allocationPct) }),
  describe: (p) => `Goals: set a link of ${describeGoal(p.link.goal)} to ${p.allocationPct}%`,
});

export const goalLinkDelete = defineAction({
  kind: "goalLink.delete",
  accounts: accountsNamedIn,
  prepare: async (db, input: { id: string }): Promise<{ link: GoalLinkRef }> => ({ link: await goalLinkRefOf(db, input.id) }),
  apply: async (db, p: { link: GoalLinkRef }) => deleteGoalLink(db, need(await resolveGoalLink(db, p.link)).id),
  describe: (p) => `Goals: remove a link of ${describeGoal(p.link.goal)}`,
});

type Targets = { dimension: TargetDimension; rows: { key: string; targetPct: string }[] };

export const targetsReplace = defineAction({
  kind: "targets.replace",
  accounts: noAccounts,
  prepare: async (_db, input: { dimension: TargetDimension; rows: { key: string; targetPct: Dec }[] }): Promise<Targets> => ({ dimension: input.dimension, rows: input.rows.map((r) => ({ key: r.key, targetPct: dec(r.targetPct) })) }),
  apply: (db, p: Targets) => replaceTargets(db, p.dimension, p.rows.map((r) => ({ key: r.key, targetPct: D(r.targetPct) }))),
  describe: (p) => `Allocation: set the ${p.dimension} targets`,
});

type ManualPrice = { instrument: InstrumentRef; date: IsoDate; price: string; currency: string };

export const priceManualAdd = defineAction({
  kind: "price.manual.add",
  prepare: async (db, input: ManualPriceInput): Promise<ManualPrice> => ({ instrument: await instrumentRefOf(db, input.instrumentId), date: input.date, price: D(input.price).toFixed(), currency: input.currency }),
  apply: async (db, p: ManualPrice) => addManualPrice(db, { instrumentId: need(await resolveInstrument(db, p.instrument)).id, date: p.date, price: p.price, currency: p.currency }),
  describe: (p) => `Market data: ${describeInstrument(p.instrument)} at ${p.price} ${p.currency} on ${p.date}`,
});

type ManualPriceGone = { instrument: InstrumentRef; date: IsoDate };

/** A manual price taken back: the day is left for the feed to fill again at the next refresh. A feed's price is never removed. */
export const priceManualRemove = defineAction({
  kind: "price.manual.remove",
  prepare: async (db, input: { instrumentId: string; date: IsoDate }): Promise<ManualPriceGone> => ({ instrument: await instrumentRefOf(db, input.instrumentId), date: input.date }),
  apply: async (db, p: ManualPriceGone) => {
    const instrument = need(await resolveInstrument(db, p.instrument));
    if (!(await removeManualPrice(db, instrument.id, p.date))) return;
    await refillPriceDay(db, instrument, p.date);
  },
  describe: (p) => `Market data: remove the manual price of ${describeInstrument(p.instrument)} on ${p.date}`,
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

export const settingsSave = defineAction({
  kind: "settings.save",
  accounts: noAccounts,
  prepare: async (_db, patch: Partial<repo.AppSettings>): Promise<{ patch: { [k: string]: Json } }> => ({ patch: JSON.parse(JSON.stringify(patch)) as { [k: string]: Json } }),
  apply: (db, p: { patch: { [k: string]: Json } }) => repo.saveAppSettings(db, p.patch as Partial<repo.AppSettings>),
  describe: (p) => `Settings: ${Object.keys(p.patch).join(", ")}`,
});

type PayerMarked = { payer: string; keys: string[]; mark: PayerMark | null };

/** Cash flow: what a payer's credits count as, kept under the payer's name as the bank prints it. */
export const cashflowPayer = defineAction({
  kind: "cashflow.payer",
  accounts: noAccounts,
  retry: true,
  apply: (db, p: PayerMarked) => setPayerMark(db, p.keys, p.mark),
  describe: (p) => `Cash flow: count ${p.payer} as ${p.mark === null ? "the app reads it" : p.mark === "income" ? "income" : p.mark === "incomeBack" ? "income, its one-off amounts as money paid back" : p.mark === "own" ? "an own account" : "not income"}`,
});

type CreditMarked = { payer: string; key: string; date: string; amount: string; mark: CreditMark | null };

/** Cash flow: what one credit counts as, kept under its payer, day and amount as the bank prints them. */
export const cashflowCredit = defineAction({
  kind: "cashflow.credit",
  accounts: noAccounts,
  retry: true,
  apply: (db, p: CreditMarked) => setCreditMark(db, p.key, p.mark),
  describe: (p) => `Cash flow: count ${p.amount} from ${p.payer} on ${p.date} as ${p.mark === null ? "its payer counts" : p.mark === "pay" ? "pay" : "money paid back"}`,
});

type MerchantFiled = { merchant: string; keys: string[]; category: SpendCategory | null };

/** Spending: the category a party is filed under, kept under the party's name as statements print it. */
export const spendingMerchant = defineAction({
  kind: "spending.merchant",
  accounts: noAccounts,
  retry: true,
  apply: (db, p: MerchantFiled) => setMerchantMark(db, p.keys, p.category),
  describe: (p) => `Spending: file ${p.merchant} ${p.category === null ? "as the app reads it" : `under ${CATEGORY_LABEL[p.category] ?? p.category}`}`,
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
  describe: (p) => `Import: save the column mapping "${p.name}"`,
});
