// Fund events. An event is named by its holding, date and kind; its figures are kept as entered, with the credit
// a payout reached named by its row and the side pocket or merger's scheme by its instrument. A side pocket's new instrument
// is created by the action itself.

import type { Db } from "@/core/db/drizzle";
import type { FundEventRow, Instrument } from "@/core/db/schema";
import { checkEvent, createSidePocketInstrument, paidToCredit, removeFundEvent, saveFundEvent, saveFundEvents, type FundEventDraft, type PaidTo } from "@/core/fundevents";
import type { IsoDate } from "@/core/model/dates";
import type { FundEventKind } from "@/core/model/enums";
import * as repo from "@/core/repo";
import {
  accountRefOf,
  describeInstrument,
  fundEventRefOf,
  fundEventValues,
  instrumentRefOf,
  ledgerRowRefOf,
  need,
  resolveAccount,
  resolveFundEvent,
  resolveInstrument,
  resolveLedgerRow,
  type AccountRef,
  type FundEventRef,
  type InstrumentRef,
  type LedgerRowRef,
} from "../refs";
import { accountsNamedIn, defineAction, type Json } from "../registry";
import { fundEventWords } from "@/core/model/labels";
import { t } from "@/strings";

/** Where a payout went: a credit by its row, a credit no longer in the ledger by what it was, or an account the app lacks. */
type PaidToRef =
  | { kind: "untracked" }
  | { kind: "credit"; row: LedgerRowRef }
  | { kind: "credit"; gone: { account: AccountRef; date: IsoDate; amount: string; narration: string | null } };

/** An event as kept: refs for every id; `params` as entered otherwise. */
type EventPayload = {
  event: FundEventRef | null;
  account: AccountRef;
  instrument: InstrumentRef;
  kind: FundEventKind;
  date: IsoDate;
  note: string | null;
  params: { [k: string]: Json };
};

/** What the forms hand in: a draft, and a side pocket to create when its instrument is "new". */
export type FundEventInput = { draft: FundEventDraft; newSide?: { name: string; isin: string | null } };

async function paidToRef(db: Db, p: PaidTo | null | undefined): Promise<PaidToRef | null> {
  if (!p) return null;
  if (p.kind === "untracked") return p;
  if (await repo.getTransaction(db, p.txnId)) return { kind: "credit", row: await ledgerRowRefOf(db, p.txnId) };
  return { kind: "credit", gone: { account: await accountRefOf(db, p.accountId), date: p.date, amount: p.amount, narration: p.narration } };
}

async function paidToOf(db: Db, p: PaidToRef | null): Promise<PaidTo | null> {
  if (!p || p.kind === "untracked") return p;
  if ("row" in p) {
    const t = need(await resolveLedgerRow(db, p.row));
    return paidToCredit({ txnId: t.id, accountId: t.accountId, date: t.tradeDate, amount: t.amount, narration: t.narration });
  }
  // the fund event finds the credit again by account, day, amount and words
  return { kind: "credit", txnId: "", accountId: need(await resolveAccount(db, p.gone.account)).id, date: p.gone.date, amount: p.gone.amount, narration: p.gone.narration };
}

async function toPayload(db: Db, { draft, newSide }: FundEventInput): Promise<EventPayload> {
  const { paidTo, sideInstrumentId, toInstrumentId, ...rest } = draft.params as unknown as Record<string, unknown>;
  const params: Record<string, unknown> = { ...rest };
  if (paidTo !== undefined) params.paidTo = await paidToRef(db, paidTo as PaidTo | null);
  if (typeof sideInstrumentId === "string") params.side = sideInstrumentId === "new" ? { create: newSide ?? null } : sideInstrumentId ? await instrumentRefOf(db, sideInstrumentId) : null;
  if (typeof toInstrumentId === "string") params.to = toInstrumentId ? await instrumentRefOf(db, toInstrumentId) : null;
  return {
    event: draft.id ? await fundEventRefOf(db, draft.id) : null,
    account: await accountRefOf(db, draft.accountId),
    instrument: await instrumentRefOf(db, draft.instrumentId),
    kind: draft.kind,
    date: draft.date,
    note: draft.note,
    params: JSON.parse(JSON.stringify(params)) as { [k: string]: Json },
  };
}

/** The event as the core saves it, and the side pocket's instrument when this made it. */
async function toDraft(db: Db, p: EventPayload): Promise<{ draft: FundEventDraft; made: Instrument | null }> {
  const instrument = need(await resolveInstrument(db, p.instrument));
  const { paidTo, side, to, ...rest } = p.params as Record<string, unknown>;
  const params: Record<string, unknown> = { ...rest };
  if (paidTo !== undefined) params.paidTo = await paidToOf(db, paidTo as PaidToRef | null);
  if (to !== undefined) params.toInstrumentId = to ? need(await resolveInstrument(db, to as InstrumentRef)).id : "";
  const s = side as { create: { name: string; isin: string | null } | null } | InstrumentRef | null | undefined;
  const create = s && "create" in s ? s.create : null;
  if (s !== undefined) params.sideInstrumentId = create ? "new" : !s || "create" in s ? "" : need(await resolveInstrument(db, s)).id;
  const draft = {
    ...(p.event ? { id: need(await resolveFundEvent(db, p.event)).id } : {}),
    instrumentId: instrument.id,
    accountId: need(await resolveAccount(db, p.account)).id,
    kind: p.kind,
    date: p.date,
    note: p.note,
    params,
  } as unknown as FundEventDraft;
  if (!create) return { draft, made: null };
  // the side pocket's instrument is made last, for an event with nothing wrong in it: a refused one leaves none behind
  const problems = checkEvent(draft);
  if (problems.length > 0) throw new Error(problems.join(" "));
  const before = new Set((await repo.listInstruments(db)).map((i) => i.id));
  const pocket = await createSidePocketInstrument(db, instrument, create);
  return { draft: { ...draft, params: { ...params, sideInstrumentId: pocket.id } } as unknown as FundEventDraft, made: before.has(pocket.id) ? null : pocket };
}

const draftValues = (p: EventPayload) => ({ event: fundEventWords(p.kind), instrument: describeInstrument(p.instrument), date: p.date });

export const fundEventSave = defineAction({
  kind: "fundEvent.save",
  accounts: accountsNamedIn,
  ledger: true,
  prepare: (db, input: FundEventInput): Promise<EventPayload> => toPayload(db, input),
  async apply(db, p: EventPayload): Promise<FundEventRow> {
    const { draft, made } = await toDraft(db, p);
    try {
      return await saveFundEvent(db, draft);
    } catch (e) {
      // the instrument made for an event that was not saved goes with it, or saving again would make a second
      if (made) await repo.deleteInstrument(db, made.id).catch(() => undefined);
      throw e;
    }
  },
  describe: (p) => (p.event ? t("core.decisions.fundEventEdit", { ...draftValues(p) }) : t("core.decisions.fundEventAdd", { ...draftValues(p) })),
});

export const fundEventsSaveAll = defineAction({
  kind: "fundEvents.saveAll",
  accounts: accountsNamedIn,
  ledger: true,
  prepare: async (db, drafts: FundEventDraft[]): Promise<{ events: EventPayload[] }> => ({ events: await Promise.all(drafts.map((draft) => toPayload(db, { draft }))) }),
  async apply(db, p: { events: EventPayload[] }) {
    const drafts: FundEventDraft[] = [];
    for (const e of p.events) drafts.push((await toDraft(db, e)).draft);
    return saveFundEvents(db, drafts);
  },
  describe: (p) => (p.events[0] ? t("core.decisions.fundEventsSaveAll", { count: p.events.length, instrument: describeInstrument(p.events[0].instrument) }) : t("core.decisions.fundEventsSaveNone")),
});

export const fundEventRemove = defineAction({
  kind: "fundEvent.remove",
  accounts: accountsNamedIn,
  ledger: true,
  prepare: async (db, input: { id: string }): Promise<{ event: FundEventRef }> => ({ event: await fundEventRefOf(db, input.id) }),
  apply: async (db, p: { event: FundEventRef }) => removeFundEvent(db, need(await resolveFundEvent(db, p.event)).id),
  describe: (p) => t("core.decisions.fundEventRemove", { ...fundEventValues(p.event) }),
});
