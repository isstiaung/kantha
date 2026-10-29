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
import { FUND_EVENT_LABELS, fundEventViews, instrumentsReachedByEvents, type FundEventView } from "@/core/fundevents";
import { perform } from "@/core/decisions";
import { Badge, Button, Dialog, ErrorText, Table, Td, Th } from "@/ui/primitives";
import { fmtDate, fmtMoney, fmtQty } from "@/ui/format";
import { EventForm, WindUpForm } from "./FundEventForms";
import { useAutoPrices } from "@/features/market/hooks";
import { AutoPricesLine } from "@/features/market/AutoPricesLine";

type Mode = { type: "list" } | { type: "pick" } | { type: "add"; kind: FundEventKind } | { type: "edit"; view: FundEventView } | { type: "windup" };

const KIND_HINTS: Record<FundEventKind, string> = {
  payout_extinguish: "A wind-up tranche, a side pocket's payment, a redemption the fund forced. Units go for an amount, and the gain or loss is realised.",
  payout_keep: "A side pocket's interest, or money recovered after the units are gone. Income by default, or a return of capital that lowers the cost.",
  side_pocket: "Units of a segregated portfolio, allotted against the units held. The cost splits by NAV, and the purchase dates carry over.",
  merger: "The units become units of another scheme at a ratio. Cost and purchase dates carry over, and no gain is realised.",
};

/** What an event did, in figures. */
function figures(v: FundEventView, nameOf: (id: string) => string, currency: string): string {
  const e = v.event;
  if (!e) return "Its figures cannot be read.";
  const units = v.facts?.units ?? null;
  switch (e.kind) {
    case "payout_extinguish": {
      const u = units ?? D(e.params.units);
      return `${fmtQty(u, 3)} units extinguished for ${fmtMoney(D(e.params.amount), currency)}${e.params.final ? ", final" : ""}`;
    }
    case "payout_keep": {
      const amount = fmtMoney(D(e.params.amount), currency);
      const asIncome = e.params.incomeType === "INTEREST" ? "interest" : "a dividend";
      // more than the cost: the cost went to nil and the part beyond it is income
      const returned = v.facts?.capitalReturned;
      const beyond = v.facts?.incomeBooked;
      if (returned && beyond) return `${amount}, units kept: ${fmtMoney(returned, currency)} a return of capital (cost down to nil), ${fmtMoney(beyond, currency)} beyond the cost booked as ${asIncome}`;
      if (v.facts?.bookedAs === "income" || e.params.treatment === "income") return `${amount}, units kept, booked as ${asIncome}`;
      const f = v.facts?.costFraction;
      return `${amount}, units kept, a return of capital${f ? ` (cost down ${f.times(100).toDecimalPlaces(2).toFixed()}%)` : ""}`;
    }
    case "side_pocket": {
      const f = v.facts?.costFraction;
      const cost = f && f.gt(0) ? `${f.times(100).toDecimalPlaces(4).toFixed()}% of the cost moved` : "no cost moved";
      return v.incoming
        ? `${units ? fmtQty(units, 3) : "Units"} allotted from ${nameOf(e.instrumentId)}; ${cost}`
        : `${units ? fmtQty(units, 3) : "Units"} of ${nameOf(e.params.sideInstrumentId)} allotted; ${cost}`;
    }
    case "merger":
      return v.incoming
        ? `${units ? fmtQty(units, 3) : "Units"} from ${nameOf(e.instrumentId)} at ${e.params.ratio} per unit`
        : `${v.facts ? fmtQty(v.facts.held, 3) : "The"} units became ${units ? fmtQty(units, 3) : ""} of ${nameOf(e.params.toInstrumentId)} at ${e.params.ratio} per unit`;
  }
}

export function FundEventsDialog({ instrument, instruments, onClose }: { instrument: Instrument | null; instruments: readonly Instrument[]; onClose: () => void }) {
  const { db } = useDb();
  const [mode, setMode] = useState<Mode>({ type: "list" });
  const [deleting, setDeleting] = useState<string | null>(null);
  const id = instrument?.id ?? "";
  const views = useQuery({ queryKey: ["fundEvents", id], queryFn: () => fundEventViews(db, id), enabled: id !== "" });
  const remove = useDbMutation((dbx: Db, eventId: string) => perform(dbx, "fundEvent.remove", { id: eventId }));
  const nameOf = (iid: string) => instruments.find((i) => i.id === iid)?.name ?? "an instrument that is gone";
  const holdingOf = (v: FundEventView) => instruments.find((i) => i.id === v.row.instrumentId) ?? instrument;

  const close = () => {
    setMode({ type: "list" });
    setDeleting(null);
    onClose();
  };
  const back = () => setMode({ type: "list" });
  // a side pocket's new instrument, or a merger's scheme now held from an earlier date, gets its prices in the background
  const autoPrices = useAutoPrices();
  const saved = () => {
    if (instrument) autoPrices.fetchNew(instrumentsReachedByEvents(db, instrument.id));
    back();
  };

  const title = !instrument
    ? "Events"
    : mode.type === "add"
      ? `${FUND_EVENT_LABELS[mode.kind]}: ${instrument.name}`
      : mode.type === "edit"
        ? `Edit event: ${mode.view.event ? FUND_EVENT_LABELS[mode.view.event.kind] : "event"}`
        : mode.type === "windup"
          ? `Wind-up payouts: ${instrument.name}`
          : `Events: ${instrument.name}`;

  return (
    <Dialog open={instrument !== null} onClose={close} title={title} width="max-w-4xl">
      {instrument && mode.type === "list" && (
        <div className="space-y-3 text-sm">
          <p className="text-xs text-neutral-500">What the fund did to this holding that no trade shows. The app writes the ledger rows from each event and rewrites them when you edit it.</p>
          <ErrorText error={views.error ?? remove.error} />
          <AutoPricesLine status={autoPrices.status} />
          {views.isLoading && <div className="text-neutral-500">Loading…</div>}
          {views.data && views.data.length === 0 && <div className="text-neutral-500">No events yet.</div>}
          {views.data && views.data.length > 0 && (
            <Table>
              <thead>
                <tr>
                  <Th>Date</Th>
                  <Th>Event</Th>
                  <Th>What it did</Th>
                  <Th>Paid into</Th>
                  <Th />
                </tr>
              </thead>
              <tbody>
                {views.data.map((v) => (
                  <tr key={v.row.id}>
                    <Td className="whitespace-nowrap">{fmtDate(v.row.date)}</Td>
                    <Td>
                      <div className="flex flex-wrap items-center gap-1">
                        {FUND_EVENT_LABELS[v.row.kind] ?? v.row.kind}
                        {v.incoming && <Badge tone="blue">incoming</Badge>}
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
                    <Td className="text-xs">{v.paidTo ?? "—"}</Td>
                    <Td right>
                      {deleting === v.row.id ? (
                        <div className="flex items-center justify-end gap-1 text-xs">
                          <span>Delete this event?</span>
                          <Button size="sm" variant="danger" disabled={remove.isPending} onClick={() => remove.mutate(v.row.id, { onSuccess: () => setDeleting(null) })}>
                            Yes
                          </Button>
                          <Button size="sm" variant="ghost" onClick={() => setDeleting(null)}>
                            No
                          </Button>
                        </div>
                      ) : (
                        <div className="flex justify-end gap-1">
                          {v.event && (
                            <Button size="sm" variant="ghost" onClick={() => setMode({ type: "edit", view: v })}>
                              Edit
                            </Button>
                          )}
                          <Button size="sm" variant="ghost" onClick={() => setDeleting(v.row.id)}>
                            Delete
                          </Button>
                        </div>
                      )}
                    </Td>
                  </tr>
                ))}
              </tbody>
            </Table>
          )}
          <div className="text-[11px] text-neutral-500">Deleting an event removes the rows the app wrote for it, and their links to bank credits.</div>
          <div className="flex justify-end gap-2">
            <Button onClick={() => setMode({ type: "windup" })}>Wind-up payouts…</Button>
            <Button variant="primary" onClick={() => setMode({ type: "pick" })}>
              + Event
            </Button>
          </div>
        </div>
      )}

      {instrument && mode.type === "pick" && (
        <div className="space-y-2 text-sm">
          <p className="text-xs text-neutral-500">What did the fund do?</p>
          {FUND_EVENT_KINDS.map((k) => (
            <button key={k} type="button" className="block w-full rounded-md border border-neutral-200 p-2.5 text-left hover:bg-neutral-50 dark:border-neutral-800 dark:hover:bg-neutral-800" onClick={() => setMode({ type: "add", kind: k })}>
              <div className="font-medium">{FUND_EVENT_LABELS[k]}</div>
              <div className="text-xs text-neutral-500">{KIND_HINTS[k]}</div>
            </button>
          ))}
          <div className="flex justify-end">
            <Button onClick={back}>Back</Button>
          </div>
        </div>
      )}

      {instrument && mode.type === "add" && <EventForm key={`add-${mode.kind}`} instrument={instrument} instruments={instruments} kind={mode.kind} onDone={saved} onCancel={back} />}

      {instrument && mode.type === "edit" && mode.view.event && (
        <EventForm key={`edit-${mode.view.row.id}`} instrument={holdingOf(mode.view)!} instruments={instruments} kind={mode.view.event.kind} initial={mode.view.event} onDone={saved} onCancel={back} />
      )}

      {instrument && mode.type === "windup" && <WindUpForm instrument={instrument} onDone={saved} onCancel={back} />}
    </Dialog>
  );
}
