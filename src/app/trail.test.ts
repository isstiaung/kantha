import { beforeEach, describe, expect, it } from "vitest";
import { nextTrail, NO_TRAIL, scrollOnArrival, stopAfter, stopBefore, type Move, type Trail } from "./trail";
import { keepAt, keepOnlyStops, keptAt } from "./viewState";

const walk = (moves: readonly [Move, string, string][], from: Trail = NO_TRAIL): Trail => moves.reduce((trail, [move, key, path]) => nextTrail(trail, move, { key, path }), from);

describe("where the window has been", () => {
  it("has no way back at the first page, and one after a page is opened from it", () => {
    const first = walk([["POP", "default", "/spending"]]);
    expect([stopBefore(first), stopAfter(first)]).toEqual([null, null]);
    const opened = walk([["PUSH", "a", "/transactions"]], first);
    expect(stopBefore(opened)).toEqual({ key: "default", path: "/spending" });
    expect(stopAfter(opened)).toBeNull();
  });

  it("going back keeps the page left as the way forward, and a new page from there drops it", () => {
    const back = walk([["POP", "default", "/spending"], ["PUSH", "a", "/transactions"], ["PUSH", "b", "/accounts"], ["POP", "a", "/transactions"]]);
    expect([stopBefore(back)?.path, stopAfter(back)?.path]).toEqual(["/spending", "/accounts"]);
    const elsewhere = walk([["PUSH", "c", "/tax"]], back);
    expect(elsewhere.stops.map((s) => s.path)).toEqual(["/spending", "/transactions", "/tax"]);
    expect(stopAfter(elsewhere)).toBeNull();
  });

  it("a page put in place of the present one takes its place, and the same stop told twice is one stop", () => {
    const trail = walk([["POP", "default", "/"], ["PUSH", "a", "/import"], ["REPLACE", "b", "/import?account=x"], ["REPLACE", "b", "/import?account=x"], ["PUSH", "c", "/sources"], ["PUSH", "c", "/sources"]]);
    expect(trail.stops.map((s) => s.path)).toEqual(["/", "/import?account=x", "/sources"]);
    expect(trail.at).toBe(2);
  });

  it("a stop from before the window was loaded again starts the trail anew", () => {
    const trail = walk([["POP", "default", "/"], ["PUSH", "a", "/tax"], ["POP", "from-before", "/goals"]]);
    expect(trail).toEqual({ stops: [{ key: "from-before", path: "/goals" }], at: 0 });
  });

  it("scrolls back to where a page was left only when it is come back to", () => {
    expect([scrollOnArrival("POP", 840), scrollOnArrival("POP", undefined), scrollOnArrival("PUSH", 840), scrollOnArrival("REPLACE", 840)]).toEqual([840, 0, 0, 0]);
  });
});

describe("what a page was showing", () => {
  beforeEach(() => keepOnlyStops(new Set()));

  it("is kept for its stop and its name, a kept nothing included", () => {
    keepAt("a", "period", "2025-26");
    keepAt("a", "opened", null);
    keepAt("b", "period", "all");
    expect([keptAt("a", "period"), keptAt("a", "opened"), keptAt("b", "period")]).toEqual([
      { found: true, value: "2025-26" },
      { found: true, value: null },
      { found: true, value: "all" },
    ]);
    expect(keptAt("a", "sort").found).toBe(false);
    expect(keptAt("c", "period").found).toBe(false);
  });

  it("is forgotten for a stop the trail has dropped", () => {
    keepAt("a", "period", "2025-26");
    keepAt("b", "period", "all");
    keepOnlyStops(new Set(["b"]));
    expect([keptAt("a", "period").found, keptAt("b", "period").found]).toEqual([false, true]);
  });
});
