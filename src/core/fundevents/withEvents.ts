// Which holdings the Instruments page offers an Events button for: funds, where a payout, a side pocket or
// a merger can happen, plus any holding that already has an event recorded on it or reaching it (a side pocket's own instrument,
// the scheme a merger went into), so an event is never left without a way to see or edit it.

import type { Db } from "@/core/db/drizzle";
import type { Instrument } from "@/core/db/schema";
import type { FundEventKind, InstrumentKind } from "@/core/model/enums";
import * as repo from "@/core/repo";
import { otherInstrumentOf } from "./types";

/** Kinds that are funds: a mutual fund, and an exchange-traded fund. */
export const FUND_KINDS: ReadonlySet<InstrumentKind> = new Set(["mf", "etf"]);

/** Every instrument an event names: the holding it is recorded on, and the other instrument a side pocket or merger reaches. */
export function instrumentsNamedByEvents(events: readonly { instrumentId: string; kind: FundEventKind; params: unknown }[]): Set<string> {
  const out = new Set<string>();
  for (const e of events) {
    out.add(e.instrumentId);
    const other = otherInstrumentOf(e);
    if (other) out.add(other);
  }
  return out;
}

/** Whether the Events button shows for this instrument. */
export function offersEvents(instrument: Pick<Instrument, "id" | "kind">, withEvents: ReadonlySet<string>): boolean {
  return FUND_KINDS.has(instrument.kind) || withEvents.has(instrument.id);
}

export async function instrumentsWithEvents(db: Db): Promise<Set<string>> {
  return instrumentsNamedByEvents(await repo.listFundEvents(db));
}
