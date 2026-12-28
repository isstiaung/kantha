import { describe, expect, it } from "vitest";
import type { ValuedBy } from "@/core/engine/valuation";
import { priceBadge } from "./badge";

const badge = (over: Partial<Parameters<typeof priceBadge>[0]>) =>
  priceBadge({ instrument: { manualValued: false }, priceDate: "2024-06-28", valuedBy: null, noFeed: false, incomplete: false, staleDays: 7, asOf: "2024-06-30", ...over });
const by = (kind: ValuedBy["kind"], date: string | null = null): ValuedBy => ({ kind, date, stale: false });

describe("the status badge on Market data", () => {
  it("priced by hand, held, with no price at all: no price, not 'entered by hand'", () => {
    expect(badge({ instrument: { manualValued: true }, priceDate: null, valuedBy: by("cost") })).toEqual({ key: "noPrice", tone: "red" });
    expect(badge({ instrument: { manualValued: true }, priceDate: null }).key).toBe("byHand"); // not held: nothing is missing
    expect(badge({ instrument: { manualValued: true }, valuedBy: by("price", "2024-06-28") }).key).toBe("byHand");
  });
  it("held at a dated value: said so, whatever the age of its price", () => {
    expect(badge({ priceDate: "2024-01-01", valuedBy: by("valuation", "2024-06-29") }).key).toBe("valueByHand");
    expect(badge({ priceDate: null, valuedBy: by("valuation", "2024-06-29") }).key).toBe("valueByHand");
  });
  it("the rest as before", () => {
    expect(badge({}).key).toBe("upToDate");
    expect(badge({ priceDate: "2024-06-01" })).toEqual({ key: "old", tone: "amber", days: 29 });
    expect(badge({ incomplete: true }).key).toBe("historyIncomplete");
    expect(badge({ noFeed: true, priceDate: null }).key).toBe("noSourceNotHeld");
    expect(badge({ priceDate: null }).key).toBe("noPrice");
  });
});
