import { describe, it, expect } from "vitest";
import { FxIndex, PriceIndex, ValuationIndex, dayNumber, lastIndexLE } from "./market";
import { mkFx, mkPrice, mkValuation } from "./testutil";

describe("lastIndexLE / dayNumber", () => {
  it("binary search returns the last index ≤ value", () => {
    const d = ["2024-01-01", "2024-01-05", "2024-01-09"];
    expect(lastIndexLE(d, "2023-12-31")).toBe(-1);
    expect(lastIndexLE(d, "2024-01-01")).toBe(0);
    expect(lastIndexLE(d, "2024-01-06")).toBe(1);
    expect(lastIndexLE(d, "2024-01-09")).toBe(2);
    expect(lastIndexLE(d, "2025-01-01")).toBe(2);
    expect(lastIndexLE([], "2025-01-01")).toBe(-1);
  });
  it("dayNumber differences are calendar days", () => {
    expect(dayNumber("2024-03-01") - dayNumber("2024-02-28")).toBe(2); // leap year
    expect(dayNumber("1970-01-01")).toBe(0);
  });
});

describe("PriceIndex", () => {
  const idx = new PriceIndex([
    mkPrice("INFY", "2024-01-10", 1500),
    mkPrice("INFY", "2024-01-02", 1400),
    mkPrice("INFY", "2024-01-05", 1450),
    mkPrice("AAPL", "2024-01-05", 190, "USD"),
  ]);
  it("returns latest ≤ date, null before first", () => {
    expect(idx.latest("INFY", "2024-01-01")).toBeNull();
    expect(idx.latest("INFY", "2024-01-02")!.price.toFixed()).toBe("1400");
    expect(idx.latest("INFY", "2024-01-07")!.price.toFixed()).toBe("1450");
    expect(idx.latest("INFY", "2024-01-07")!.date).toBe("2024-01-05");
    expect(idx.latest("INFY", "2025-01-01")!.price.toFixed()).toBe("1500");
    expect(idx.latest("AAPL", "2024-02-01")!.currency).toBe("USD");
    expect(idx.latest("NOPE", "2024-02-01")).toBeNull();
  });
  it("marks prices older than staleDays as stale", () => {
    expect(idx.latest("INFY", "2024-01-17")!.stale).toBe(false); // 7 days
    expect(idx.latest("INFY", "2024-01-18")!.stale).toBe(true); // 8 days
    expect(idx.latest("INFY", "2024-01-18", 30)!.stale).toBe(false);
    expect(idx.latest("INFY", "2024-01-10")!.stale).toBe(false);
  });
  it("returns the same Decimal object for the same row", () => {
    expect(idx.latest("INFY", "2024-01-06")!.price).toBe(idx.latest("INFY", "2024-01-07")!.price);
  });
});

describe("FxIndex", () => {
  const fx = new FxIndex([mkFx("USD", "INR", "2024-01-01", 83), mkFx("USD", "INR", "2024-02-01", 84), mkFx("INR", "SGD", "2024-01-01", "0.016")]);
  it("identity, direct, inverse, missing", () => {
    expect(fx.rate("INR", "INR", "2024-01-01")!.toFixed()).toBe("1");
    expect(fx.rate("USD", "INR", "2024-01-15")!.toFixed()).toBe("83");
    expect(fx.rate("USD", "INR", "2024-02-15")!.toFixed()).toBe("84");
    expect(fx.rate("USD", "INR", "2023-12-31")).toBeNull();
    expect(fx.rate("SGD", "INR", "2024-01-15")!.toFixed()).toBe("62.5"); // 1 / 0.016
    expect(fx.latest("SGD", "INR", "2024-01-15")!.inverted).toBe(true);
    expect(fx.rate("INR", "USD", "2024-01-15")!.times(83).toFixed()).toBe("1");
    expect(fx.rate("EUR", "INR", "2024-01-15")).toBeNull();
  });
});

describe("ValuationIndex", () => {
  const idx = new ValuationIndex([
    mkValuation({ accountId: "epf", date: "2024-03-31", value: 500000 }),
    mkValuation({ accountId: "epf", date: "2023-03-31", value: 400000 }),
    mkValuation({ accountId: "fdp", instrumentId: "FD1", date: "2024-01-01", value: 100000 }),
    mkValuation({ accountId: "fdp", instrumentId: "FD1", date: "2024-01-01", value: 100500, createdAt: "2026-02-01T00:00:00Z" }),
  ]);
  it("separates account-level and instrument-level series", () => {
    expect(idx.latest("epf", null, "2024-01-01")!.value.toFixed()).toBe("400000");
    expect(idx.latest("epf", null, "2024-03-31")!.value.toFixed()).toBe("500000");
    expect(idx.latest("epf", "X", "2024-03-31")).toBeNull();
    expect(idx.latest("fdp", null, "2024-03-31")).toBeNull();
    expect(idx.hasAccountLevel("epf")).toBe(true);
    expect(idx.hasAccountLevel("fdp")).toBe(false);
    expect(idx.accountLevelAccounts()).toEqual(["epf"]);
  });
  it("same-day duplicates: most recently created wins; stale after 7 days", () => {
    expect(idx.latest("fdp", "FD1", "2024-01-01")!.value.toFixed()).toBe("100500");
    expect(idx.latest("epf", null, "2024-04-07")!.stale).toBe(false);
    expect(idx.latest("epf", null, "2024-04-08")!.stale).toBe(true);
  });
});
