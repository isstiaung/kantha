// Where a source stands and where an item stands, from the facts alone. Synthetic data.
import { describe, expect, it } from "vitest";
import { D } from "@/core/model/decimal";
import type { SourceDue } from "./due";
import { comparePlan, isPending, itemIsOf, itemState, sourceStage, standings, worstDue } from "./stage";
import type { Acceptance } from "./state";
import type { OpenItem } from "./types";

const seen = (out: string) => ({ out: D(out), count: 2, first: "2026-01-01", last: "2026-02-01" });
const due = (status: SourceDue["status"], nextDue: string | null): SourceDue => ({ status, lastCovered: null, nextDue, guides: [], dueGuides: [] });
const item = (id: string, over: Partial<OpenItem> = {}): OpenItem => ({ id, kind: "gap", title: id, detail: "", atStake: null, settlers: [], route: "/import", ...over });
const accepted = (basis: string): Acceptance => ({ reason: "not mine", amount: null, currency: null, acceptedAt: "2026-10-01", title: "t", kind: "gap", basis });

describe("sourceStage", () => {
  it("no account and no payment out is unused, never pending; money that only came back hints at nothing", () => {
    expect(sourceStage({}, { state: "none" })).toEqual({ s: "unused" });
    expect(sourceStage({}, { state: "none", seen: seen("0") })).toEqual({ s: "unused" });
    expect(isPending({ s: "unused" })).toBe(false);
  });
  it("payments with no account hint at it; an account with nothing, or only cash, in is pending whatever was paid", () => {
    expect(sourceStage({}, { state: "none", seen: seen("500") })).toMatchObject({ s: "hinted", count: 2, first: "2026-01-01" });
    expect(sourceStage({}, { state: "account_only", seen: seen("500") })).toEqual({ s: "account_only" });
    expect(sourceStage({}, { state: "cash_only" })).toEqual({ s: "cash_only" });
    for (const state of ["account_only", "cash_only"] as const) expect(isPending(sourceStage({}, { state }))).toBe(true);
    expect(isPending(sourceStage({}, { state: "none", seen: seen("1") }))).toBe(true);
  });
  it("in, with its due; a source left out of the plan is never pending", () => {
    const d = due("due", "2026-10-05");
    expect(sourceStage({}, { state: "done", seen: seen("9"), due: d })).toEqual({ s: "in", due: d });
    expect(sourceStage({ hidden: true }, { state: "none", seen: seen("9") })).toEqual({ s: "unused" });
  });
});

describe("worstDue", () => {
  it("overdue before due before up to date before nothing in; the earlier date among equals", () => {
    const of = (...d: SourceDue[]) => worstDue(d.map((x) => ({ due: x })))?.due;
    expect(of(due("up_to_date", "2026-12-05"), due("overdue", "2026-05-05"), due("due", "2026-10-05"))?.status).toBe("overdue");
    expect(of(due("not_started", null), due("up_to_date", null))?.status).toBe("up_to_date");
    expect(of(due("due", "2026-10-09"), due("due", "2026-10-05"))?.nextDue).toBe("2026-10-05");
    expect(of()).toBeUndefined();
  });
});

describe("itemState and standings", () => {
  it("open, accepted while what it rests on is unchanged, reopened with the old reason once it moved", () => {
    expect(itemState(item("a", { basis: "1" }), undefined)).toEqual({ s: "open" });
    expect(itemState(item("a", { basis: "1" }), accepted("1")).s).toBe("accepted");
    expect(itemState(item("a", { basis: "2" }), accepted("1"))).toMatchObject({ s: "reopened", was: { reason: "not mine" } });
  });
  it("a question another item asks is asked once, and its earlier answer is told on the item that asks", () => {
    const items = [item("gap", { basis: "g" }), item("plan", { kind: "plan", basis: "p", askedBy: "gap" })];
    const got = (a: Record<string, Acceptance>) => standings(items, a).map((x) => [x.item.id, x.state.s]);
    expect(got({})).toEqual([["gap", "open"]]);
    expect(got({ gap: accepted("g") })).toEqual([["gap", "accepted"]]);
    expect(got({ plan: accepted("p") })).toEqual([["gap", "open"], ["plan", "accepted"]]);
    expect(got({ plan: accepted("old") })).toEqual([["gap", "reopened"]]);
  });
  it("still to import: most money first, then by title", () => {
    const m = (id: string, inr: string | null) => item(id, { atStake: inr === null ? null : { amount: D(inr), currency: "INR", inr: D(inr), measure: "unrecorded" } });
    expect([m("b", null), m("small", "1"), m("a", null), m("big", "9")].sort(comparePlan).map((i) => i.id)).toEqual(["big", "small", "a", "b"]);
  });
});

describe("itemIsOf", () => {
  const of = { sourceId: "sample-bank", accountIds: ["a1", "a2"] };
  it("an item is a source's when it is the source's own, or about one of its accounts", () => {
    expect(itemIsOf(item("plan:sample-bank", { sourceId: "sample-bank" }), of)).toBe(true);
    expect(itemIsOf(item("gap:behind:a2", { accountId: "a2" }), of)).toBe(true);
  });
  it("another source's, another account's, or one about no account is not", () => {
    expect(itemIsOf(item("plan:other", { sourceId: "other-bank" }), of)).toBe(false);
    expect(itemIsOf(item("gap:behind:a3", { accountId: "a3" }), of)).toBe(false);
    expect(itemIsOf(item("doubt:noprice:i1", { instrumentId: "i1" }), of)).toBe(false);
    expect(itemIsOf(item("gap:behind:a1", { accountId: "a1" }), { sourceId: "sample-bank", accountIds: [] })).toBe(false);
  });
});
