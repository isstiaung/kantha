// A holding's Events list: what the fund did to it that no trade shows. Each event's ledger rows are written by the
// app from it and rewritten when it is edited.
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useDb } from "@/app/DbProvider";
import { useDbMutation } from "@/app/queries";
import type { Db } from "@/core/db/drizzle";
import type { Instrument } from "@/core/db/schema";
import { D } from "@/core/model/decimal";
import { FUND_EVENT_KINDS, type FundEventKind } from "@/core/model/enums";
import { fundEventLabel, fundEventViews, instrumentsReachedByEvents, type FundEventView } from "@/core/fundevents";
import { perform } from "@/core/decisions";
import { Badge, Button, Dialog, ErrorText, Table, Td, Th } from "@/ui/primitives";
import { fmtDate } from "@/ui/format";
import { EventForm, WindUpForm } from "./FundEventForms";
import { useAutoPrices } from "@/features/market/hooks";
import { AutoPricesLine } from "@/features/market/AutoPricesLine";
import { useSavingDialog } from "@/ui/savingDialog";
import { t, type StringKey } from "@/strings";
import { money, percent, quantity } from "@/strings/format";

/** What the dialog shows in place of the list: closed, it shows the list. */
type Mode = { type: "pick" } | { type: "add"; kind: FundEventKind } | { type: "edit"; view: FundEventView } | { type: "windup" };

const KIND_HINT_KEY: Record<FundEventKind, StringKey> = {
  payout_extinguish: "instruments.events.kindHint.payoutExtinguish",
  payout_keep: "instruments.events.kindHint.payoutKeep",
  side_pocket: "instruments.events.kindHint.sidePocket",
  merger: "instruments.events.kindHint.merger",
};

/** What an event did, in figures. */
function figures(v: FundEventView, nameOf: (id: string) => string, currency: string): string {
  const e = v.event;
  if (!e) return t("instruments.events.figures.unreadable");
  const units = v.facts?.units ?? null;
  switch (e.kind) {
    case "payout_extinguish": {
      const u = quantity(units ?? D(e.params.units), 3);
      const amount = money(D(e.params.amount), currency);
      return e.params.final ? t("instruments.events.figures.cancelledLast", { units: u, amount }) : t("instruments.events.figures.cancelled", { units: u, amount });
    }
    case "payout_keep": {
      const amount = money(D(e.params.amount), currency);
      const interest = e.params.incomeType === "INTEREST";
      // more than the cost: the cost went to nil and the part beyond it is income
      const returned = v.facts?.capitalReturned;
      const beyond = v.facts?.incomeBooked;
      if (returned && beyond) {
        const values = { amount, returned: money(returned, currency), beyond: money(beyond, currency) };
        return interest ? t("instruments.events.figures.keptBeyondInterest", { ...values }) : t("instruments.events.figures.keptBeyondDividend", { ...values });
      }
      if (v.facts?.bookedAs === "income" || e.params.treatment === "income") return interest ? t("instruments.events.figures.keptInterest", { amount }) : t("instruments.events.figures.keptDividend", { amount });
      const f = v.facts?.costFraction;
      return f ? t("instruments.events.figures.keptCapitalShare", { amount, percent: percent(f.times(100), 2) }) : t("instruments.events.figures.keptCapital", { amount });
    }
    case "side_pocket": {
      const f = v.facts?.costFraction;
      const cost = f && f.gt(0) ? t("instruments.events.figures.costMoved", { percent: percent(f.times(100), 2) }) : t("instruments.events.figures.noCostMoved");
      const allotted = v.incoming
        ? units
          ? t("instruments.events.figures.allottedFrom", { units: quantity(units, 3), name: nameOf(e.instrumentId) })
          : t("instruments.events.figures.allottedFromUnknown", { name: nameOf(e.instrumentId) })
        : units
          ? t("instruments.events.figures.allottedOf", { units: quantity(units, 3), name: nameOf(e.params.sideInstrumentId) })
          : t("instruments.events.figures.allottedOfUnknown", { name: nameOf(e.params.sideInstrumentId) });
      return `${allotted} ${cost}`;
    }
    case "merger": {
      const ratio = quantity(D(e.params.ratio));
      if (v.incoming) return units ? t("instruments.events.figures.mergedFrom", { units: quantity(units, 3), name: nameOf(e.instrumentId), ratio }) : t("instruments.events.figures.mergedFromUnknown", { name: nameOf(e.instrumentId), ratio });
      return v.facts && units
        ? t("instruments.events.figures.mergedInto", { held: quantity(v.facts.held, 3), units: quantity(units, 3), name: nameOf(e.params.toInstrumentId), ratio })
        : t("instruments.events.figures.mergedIntoUnknown", { name: nameOf(e.params.toInstrumentId), ratio });
    }
  }
}

/** Where a payment's money went, in words. */
function paidToText(v: FundEventView): string {
  const p = v.paidTo;
  if (!p) return "—";
  if (p.kind === "untracked") return t("instruments.events.notInApp");
  if (p.kind === "creditGone") return t("instruments.events.paidTo.creditGone");
  if (p.kind === "credit") return t("instruments.events.paidTo.credit");
  return p.narration ? t("instruments.events.paidTo.creditInNarration", { account: p.account, date: p.date, narration: p.narration }) : t("instruments.events.paidTo.creditIn", { account: p.account, date: p.date });
}

export function FundEventsDialog({ instrument, instruments, onClose }: { instrument: Instrument | null; instruments: readonly Instrument[]; onClose: () => void }) {
  const { db } = useDb();
  const form = useSavingDialog<Mode>();
  const mode = form.target;
  const [deleting, setDeleting] = useState<string | null>(null);
  const id = instrument?.id ?? "";
  const views = useQuery({ queryKey: ["fundEvents", id], queryFn: () => fundEventViews(db, id), enabled: id !== "" });
  const remove = useDbMutation((dbx: Db, eventId: string) => perform(dbx, "fundEvent.remove", { id: eventId }));
  const nameOf = (iid: string) => instruments.find((i) => i.id === iid)?.name ?? t("instruments.events.goneInstrument");
  const holdingOf = (v: FundEventView) => instruments.find((i) => i.id === v.row.instrumentId) ?? instrument;

  const close = () => {
    form.close();
    setDeleting(null);
    onClose();
  };
  // a side pocket's new instrument, or a merger's scheme now held from an earlier date, gets its prices in the background
  const autoPrices = useAutoPrices();
  const saved = () => {
    if (instrument) autoPrices.fetchNew(instrumentsReachedByEvents(db, instrument.id));
  };

  const title = !instrument
    ? t("instruments.events.title")
    : mode?.type === "add"
      ? t("instruments.events.titleAdd", { event: fundEventLabel(mode.kind), name: instrument.name })
      : mode?.type === "edit"
        ? mode.view.event
          ? t("instruments.events.titleEdit", { event: fundEventLabel(mode.view.event.kind) })
          : t("instruments.events.titleEditUnknown")
        : mode?.type === "windup"
          ? t("instruments.events.titleWindUp", { name: instrument.name })
          : t("instruments.events.titleFor", { name: instrument.name });

  return (
    <Dialog open={instrument !== null} onClose={close} busy={form.busy} title={title} width="max-w-4xl">
      {instrument && mode === null && (
        <div className="space-y-3 text-sm">
          <p className="text-xs text-neutral-500">{t("instruments.events.intro")}</p>
          <ErrorText error={views.error ?? remove.error} />
          <AutoPricesLine status={autoPrices.status} />
          {views.isLoading && <div className="text-neutral-500">{t("terms.state.loading")}</div>}
          {views.data && views.data.length === 0 && <div className="text-neutral-500">{t("instruments.events.none")}</div>}
          {views.data && views.data.length > 0 && (
            <Table>
              <thead>
                <tr>
                  <Th>{t("terms.date")}</Th>
                  <Th>{t("instruments.events.event")}</Th>
                  <Th>{t("instruments.events.whatItDid")}</Th>
                  <Th>{t("instruments.events.paidInto")}</Th>
                  <Th />
                </tr>
              </thead>
              <tbody>
                {views.data.map((v) => (
                  <tr key={v.row.id}>
                    <Td className="whitespace-nowrap">{fmtDate(v.row.date)}</Td>
                    <Td>
                      <div className="flex flex-wrap items-center gap-1">
                        {fundEventLabel(v.row.kind)}
                        {v.incoming && <Badge tone="blue">{t("instruments.events.incoming")}</Badge>}
                      </div>
                    </Td>
                    <Td>
                      <div>{figures(v, nameOf, instrument.currency)}</div>
                      {v.row.note && <div className="text-xs text-neutral-500">{v.row.note}</div>}
                      {v.problems.map((p) => (
                        <div key={p} className="text-xs text-amber-700 dark:text-amber-400">
                          {p}
                        </div>
                      ))}
                    </Td>
                    <Td className="text-xs">{paidToText(v)}</Td>
                    <Td right>
                      {deleting === v.row.id ? (
                        <div className="flex items-center justify-end gap-1 text-xs">
                          <span>{t("instruments.events.deleteQuestion")}</span>
                          <Button size="sm" variant="danger" disabled={remove.isPending} onClick={() => remove.mutate(v.row.id, { onSuccess: () => setDeleting(null) })}>
                            {t("terms.actions.yes")}
                          </Button>
                          <Button size="sm" variant="ghost" onClick={() => setDeleting(null)}>
                            {t("terms.actions.no")}
                          </Button>
                        </div>
                      ) : (
                        <div className="flex justify-end gap-1">
                          {v.event && (
                            <Button size="sm" variant="ghost" onClick={() => form.open({ type: "edit", view: v })}>
                              {t("instruments.events.edit")}
                            </Button>
                          )}
                          <Button size="sm" variant="ghost" onClick={() => setDeleting(v.row.id)}>
                            {t("terms.actions.delete")}
                          </Button>
                        </div>
                      )}
                    </Td>
                  </tr>
                ))}
              </tbody>
            </Table>
          )}
          <div className="text-[11px] text-neutral-500">{t("instruments.events.deleteNote")}</div>
          <div className="flex justify-end gap-2">
            <Button onClick={() => form.open({ type: "windup" })}>{t("instruments.events.windUp")}</Button>
            <Button variant="primary" onClick={() => form.open({ type: "pick" })}>
              {t("instruments.events.add")}
            </Button>
          </div>
        </div>
      )}

      {instrument && mode?.type === "pick" && (
        <div className="space-y-2 text-sm">
          <p className="text-xs text-neutral-500">{t("instruments.events.whatDidTheFundDo")}</p>
          {FUND_EVENT_KINDS.map((k) => (
            <button key={k} type="button" className="block w-full rounded-md border border-neutral-200 p-2.5 text-left hover:bg-neutral-50 dark:border-neutral-800 dark:hover:bg-neutral-800" onClick={() => form.open({ type: "add", kind: k })}>
              <div className="font-medium">{fundEventLabel(k)}</div>
              <div className="text-xs text-neutral-500">{t(KIND_HINT_KEY[k])}</div>
            </button>
          ))}
          <div className="flex justify-end">
            <Button onClick={form.close}>{t("terms.actions.back")}</Button>
          </div>
        </div>
      )}

      {instrument && mode?.type === "add" && <EventForm key={`add-${mode.kind}`} instrument={instrument} instruments={instruments} kind={mode.kind} dialog={form} onDone={saved} />}

      {instrument && mode?.type === "edit" && mode.view.event && (
        <EventForm key={`edit-${mode.view.row.id}`} instrument={holdingOf(mode.view)!} instruments={instruments} kind={mode.view.event.kind} initial={mode.view.event} dialog={form} onDone={saved} />
      )}

      {instrument && mode?.type === "windup" && <WindUpForm instrument={instrument} dialog={form} onDone={saved} />}
    </Dialog>
  );
}
