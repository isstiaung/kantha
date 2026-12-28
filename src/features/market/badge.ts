// The status of an instrument on Market data. What a held one is valued by is the engine's answer (`ValuedBy`): this only puts it in a badge.
import type { ValuedBy } from "@/core/engine/valuation";
import { withoutValue } from "@/core/engine/valuation";
import type { Instrument } from "@/core/db/schema";
import { daysBetween, type IsoDate } from "@/core/model/dates";

export type PriceBadge =
  | { key: "byHand" | "valueByHand" | "noSourceNotHeld"; tone: "neutral" }
  | { key: "noPrice"; tone: "red" }
  | { key: "historyIncomplete"; tone: "amber" }
  | { key: "old"; tone: "amber"; days: number }
  | { key: "upToDate"; tone: "green" };

export function priceBadge(o: {
  instrument: Pick<Instrument, "manualValued">;
  /** The day of its latest price; null with none. */
  priceDate: IsoDate | null;
  /** What it is valued by where it is held (the weakest, held in several accounts); null when not held or not known yet. */
  valuedBy: ValuedBy | null;
  noFeed: boolean;
  incomplete: boolean;
  staleDays: number;
  asOf: IsoDate;
}): PriceBadge {
  const { valuedBy: by, priceDate } = o;
  // held, and nothing gives it a value: said whoever was to price it
  if (by && withoutValue(by) && priceDate === null) return { key: "noPrice", tone: "red" };
  // held at a dated value newer than any price of it
  if (by?.kind === "valuation") return { key: "valueByHand", tone: "neutral" };
  if (o.instrument.manualValued) return { key: "byHand", tone: "neutral" };
  // no feed lists it and it is not held: a refresh after an import does not ask again; Refresh all and Refresh do
  if (o.noFeed) return { key: "noSourceNotHeld", tone: "neutral" };
  if (priceDate === null) return { key: "noPrice", tone: "red" };
  if (o.incomplete) return { key: "historyIncomplete", tone: "amber" };
  const days = daysBetween(priceDate, o.asOf);
  return days > o.staleDays ? { key: "old", tone: "amber", days } : { key: "upToDate", tone: "green" };
}
