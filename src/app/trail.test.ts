import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it } from "vitest";
import { isJump, JUMP, nextTrail, NO_TRAIL, scrollOnArrival, stopId, trailAsText, trailFromText, wayBack, wayForward, type Move, type Trail } from "./trail";
import { carryViews, forgetAllViews, keepAt, keepOnlyStops, keptAt, ShownAt, useViewState } from "./viewState";

const walk = (moves: readonly [Move, string, string][], from: Trail = NO_TRAIL): Trail => moves.reduce((trail, [move, key, path]) => nextTrail(trail, move, { key, path }), from);
const paths = (trail: Trail) => trail.stops.map((s) => s.path);

describe("where the window has been", () => {
  it("has no way back at the first page, and one after a page is opened from it", () => {
    const first = walk([["POP", "default", "/spending"]]);
    expect([wayBack(first), wayForward(first)]).toEqual([null, null]);
    const opened = walk([["PUSH", "a", "/transactions"]], first);
    expect(wayBack(opened)).toEqual({ stop: { key: "default", path: "/spending" }, steps: -1 });
    expect(wayForward(opened)).toBeNull();
  });

  it("going back keeps the page left as the way forward, and a new page from there drops it", () => {
    const back = walk([["POP", "default", "/spending"], ["PUSH", "a", "/transactions"], ["PUSH", "b", "/accounts"], ["POP", "a", "/transactions"]]);
    expect([wayBack(back)?.stop.path, wayForward(back)?.stop.path]).toEqual(["/spending", "/accounts"]);
    const elsewhere = walk([["PUSH", "c", "/tax"]], back);
    expect(paths(elsewhere)).toEqual(["/spending", "/transactions", "/tax"]);
    expect(wayForward(elsewhere)).toBeNull();
  });

  it("a page put in place of the present one takes its place, and the same stop told twice is one stop", () => {
    const trail = walk([["POP", "default", "/"], ["PUSH", "a", "/import"], ["REPLACE", "b", "/import?account=x"], ["REPLACE", "b", "/import?account=x"], ["PUSH", "c", "/sources"], ["PUSH", "c", "/sources"]]);
    expect(paths(trail)).toEqual(["/", "/import?account=x", "/sources"]);
    expect(trail.at).toBe(2);
  });

  it("a stop the trail does not know starts it anew", () => {
    const trail = walk([["POP", "default", "/"], ["PUSH", "a", "/tax"], ["POP", "from-before", "/goals"]]);
    expect(trail).toEqual({ stops: [{ key: "from-before", path: "/goals" }], at: 0 });
  });

  // every entry the router did not make has the key "default": the first page, and any address typed into the bar (the online demo)
  it("an address typed into the bar is another stop, not the first page again", () => {
    const typed = walk([["POP", "default", "/accounts"], ["POP", "default", "/transactions"]]);
    expect(typed).toEqual({ stops: [{ key: "default", path: "/transactions" }], at: 0 });
    expect(stopId({ key: "default", path: "/accounts?x=1" })).not.toBe(stopId({ key: "default", path: "/transactions" }));
  });

  it("Back leaves the page: stops of the same page with another query are stepped over, both ways", () => {
    // Instruments opened a holding's Events (its own query), which were closed again; then the same with Import told of an account
    const trail = walk([["POP", "default", "/"], ["PUSH", "a", "/instruments"], ["PUSH", "b", "/instruments?events=x"], ["REPLACE", "c", "/instruments"]]);
    expect(wayBack(trail)).toEqual({ stop: { key: "default", path: "/" }, steps: -2 });
    const home = walk([["POP", "default", "/"]], trail);
    expect(wayForward(home)).toEqual({ stop: { key: "a", path: "/instruments" }, steps: 1 });
    const one = walk([["POP", "default", "/import?account=x"], ["PUSH", "a", "/import"]]);
    expect(wayBack(one)).toBeNull();
  });

  it("a jump a page makes within itself is a stop: Back returns to the part it was made from, Forward to the part it led to", () => {
    // Tax's year, whose "Set your slab rate" opened Tax's Settings tab
    const jumped = nextTrail(walk([["POP", "default", "/spending"], ["PUSH", "a", "/tax"]]), "PUSH", { key: "b", path: "/tax", jump: true });
    expect(wayBack(jumped)).toEqual({ stop: { key: "a", path: "/tax" }, steps: -1 });
    const back = walk([["POP", "a", "/tax"]], jumped);
    expect(back.at).toBe(1);
    expect([wayBack(back)?.stop.path, wayBack(back)?.steps]).toEqual(["/spending", -1]);
    expect(wayForward(back)).toEqual({ stop: { key: "b", path: "/tax", jump: true }, steps: 1 });
    // from the page before, Forward is to the page as it was first opened, not past it to the jump
    expect(wayForward(walk([["POP", "default", "/spending"]], back))?.stop.key).toBe("a");

    // a page opened from the part jumped to comes back to that part, and from there Back is still to the part before the jump
    const on = walk([["PUSH", "c", "/transactions"]], jumped);
    expect(wayBack(on)?.stop.key).toBe("b");
    expect(wayBack(walk([["POP", "b", "/tax"]], on))?.stop.key).toBe("a");

    // the part jumped to changed its own query: one part still, stepped over both ways
    const queried = walk([["PUSH", "c", "/tax?year=2025"]], jumped);
    expect(wayBack(queried)).toEqual({ stop: { key: "a", path: "/tax" }, steps: -2 });
    expect(wayForward(walk([["POP", "a", "/tax"]], queried))?.stop.key).toBe("b");

    // one jump after another is gone back through one at a time
    const twice = nextTrail(jumped, "PUSH", { key: "c", path: "/tax", jump: true });
    expect([wayBack(twice)?.stop.key, wayBack(walk([["POP", "b", "/tax"]], twice))?.stop.key]).toEqual(["b", "a"]);

    // the page asked for afresh from the menu in place of the part jumped to is the page itself again: Back leaves it
    const afresh = walk([["REPLACE", "d", "/tax"]], jumped);
    expect(wayBack(afresh)).toEqual({ stop: { key: "default", path: "/spending" }, steps: -2 });

    // the trail kept as text still knows the jump
    expect(wayBack(trailFromText(trailAsText(jumped)))?.stop.key).toBe("a");
    expect(trailFromText(trailAsText(jumped))).toEqual(jumped);
  });

  it("a jump is told by the router's state, with whatever else the page put in it", () => {
    expect([isJump(JUMP), isJump({ ...JUMP, tab: "settings" })]).toEqual([true, true]);
    for (const not of [null, undefined, "jump", {}, { jump: "yes" }, { ids: ["a"], label: "Rent" }]) expect(isJump(not)).toBe(false);
  });

  it("a page keeps its scroll when only its query changes, goes back to where it was left, and starts at the top otherwise", () => {
    expect([scrollOnArrival("POP", 840, false, false), scrollOnArrival("POP", undefined, false, false)]).toEqual([840, 0]);
    expect([scrollOnArrival("PUSH", 840, false, false), scrollOnArrival("REPLACE", 840, false, false)]).toEqual([0, 0]);
    expect([scrollOnArrival("PUSH", undefined, true, false), scrollOnArrival("REPLACE", undefined, true, false)]).toEqual([null, null]);
    // asked for again from the menu
    expect(scrollOnArrival("REPLACE", 840, true, true)).toBe(0);
  });

  it("is kept as text while the window lives, and nothing else is taken for a trail", () => {
    const trail = walk([["POP", "default", "/spending"], ["PUSH", "a", "/transactions"]]);
    expect(trailFromText(trailAsText(trail))).toEqual(trail);
    // the window loaded again (the app locked itself): the router gives the entry its old key, and the way back is still known
    expect(wayBack(nextTrail(trailFromText(trailAsText(trail)), "POP", { key: "a", path: "/transactions" }))?.stop.path).toBe("/spending");
    for (const bad of [null, "", "{", "[]", '{"stops":[],"at":0}', '{"stops":[{"key":1,"path":"/"}],"at":0}', '{"stops":[{"key":"a","path":"https://elsewhere"}],"at":0}']) expect(trailFromText(bad)).toEqual(NO_TRAIL);
    expect(trailFromText('{"stops":[{"key":"a","path":"/tax"}],"at":7}').at).toBe(0);
  });
});

describe("what a page was showing", () => {
  beforeEach(forgetAllViews);

  /** What a page reads for `name` when it is drawn at a stop. */
  function shownAt<T>(stop: string, turn: number, name: string, initial: T): T {
    let read: T | undefined;
    const Page = () => {
      [read] = useViewState(name, initial);
      return null;
    };
    renderToStaticMarkup(createElement(ShownAt.Provider, { value: { stop, turn } }, createElement(Page)));
    return read as T;
  }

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

  it("is forgotten for a stop the trail has dropped, and all of it when the data is replaced", () => {
    keepAt("a", "period", "2025-26");
    keepAt("b", "period", "all");
    keepOnlyStops(new Set(["b"]));
    expect([keptAt("a", "period").found, keptAt("b", "period").found]).toEqual([false, true]);
    forgetAllViews();
    expect(keptAt("b", "period").found).toBe(false);
  });

  it("is read by the page that kept it, at that stop, and by no other page that uses the same name", () => {
    // Accounts keeps its sort as "sort"; so do Transactions, Instruments and Market data
    const accounts = stopId({ key: "default", path: "/accounts" });
    keepAt(accounts, "sort", { by: "institution", dir: "asc" });
    expect(shownAt(accounts, 0, "sort", { by: "name", dir: "asc" })).toEqual({ by: "institution", dir: "asc" });
    expect(shownAt(stopId({ key: "default", path: "/transactions" }), 0, "sort", { by: "tradeDate", dir: "desc" })).toEqual({ by: "tradeDate", dir: "desc" });
  });

  it("starts as new when the page is asked for afresh at the same stop", () => {
    keepAt("a", "filter", { search: "rent" }, 0);
    expect(shownAt("a", 0, "filter", {})).toEqual({ search: "rent" });
    expect(shownAt("a", 1, "filter", {})).toEqual({});
  });

  it("goes with the page to a new stop of it, without undoing what that stop has", () => {
    keepAt("a", "tab", "whatIf");
    keepAt("a", "year", 2025);
    keepAt("b", "year", 2026);
    carryViews("a", "b");
    expect([keptAt("b", "tab").value, keptAt("b", "year").value]).toEqual(["whatIf", 2026]);
  });

  it("a part drawn by itself keeps nothing", () => {
    let read: string | undefined;
    const Part = () => {
      [read] = useViewState("tab", "year");
      return null;
    };
    renderToStaticMarkup(createElement(Part));
    expect(read).toBe("year");
  });
});
