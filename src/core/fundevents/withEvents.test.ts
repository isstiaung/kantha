// The Events button: funds, plus any holding an event already names. Synthetic data.
import { describe, expect, it } from "vitest";
import { instrumentsNamedByEvents, offersEvents } from "./withEvents";

describe("which holdings offer Events", () => {
  const events = [
    { instrumentId: "fund-a", kind: "side_pocket" as const, params: { sideInstrumentId: "pocket-a", units: null, navSide: "1", navTotal: "10" } },
    { instrumentId: "fund-b", kind: "merger" as const, params: { toInstrumentId: "fund-c", ratio: "1.2" } },
    { instrumentId: "bond-x", kind: "payout_keep" as const, params: { amount: "100" } },
  ];
  const named = instrumentsNamedByEvents(events);

  it("an event names the holding it is on and the instrument it reaches", () => {
    expect([...named].sort()).toEqual(["bond-x", "fund-a", "fund-b", "fund-c", "pocket-a"]);
  });

  it("funds always; another kind only when an event names it", () => {
    expect(offersEvents({ id: "new-fund", kind: "mf" }, named)).toBe(true);
    expect(offersEvents({ id: "new-etf", kind: "etf" }, named)).toBe(true);
    expect(offersEvents({ id: "infy", kind: "equity" }, named)).toBe(false);
    expect(offersEvents({ id: "fd-1", kind: "fd" }, named)).toBe(false);
    expect(offersEvents({ id: "bar", kind: "gold_physical" }, new Set())).toBe(false);
    // a holding of another kind that already carries an event keeps its button, so the event can be seen and edited
    expect(offersEvents({ id: "bond-x", kind: "bond" }, named)).toBe(true);
  });
});
