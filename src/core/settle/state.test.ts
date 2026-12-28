// Accepting an open item with a reason, reopening it when its amount moves, and remembering what settled.
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { D } from "@/core/model/decimal";
import { acceptItem, loadAccepted, movedSinceAccepted, recordSeen, reopenItem, SETTLED_SHOWN_DAYS } from "./state";
import type { OpenItem } from "./types";

const item = (id: string, amount: string | null, currency = "INR"): OpenItem => ({
  id,
  kind: "mismatch",
  title: `item ${id}`,
  detail: "",
  atStake: amount === null ? null : { amount: D(amount), currency, inr: currency === "INR" ? D(amount) : null, measure: "off" },
  settlers: [],
  route: "/import",
});

describe("accepting an open item", () => {
  it("needs a reason, keeps the amount it had, and can be reopened", async () => {
    const { db, close } = await testDb();
    await expect(acceptItem(db, item("a", "1830.45"), "  ", "2026-10-29")).rejects.toThrow(/Say why/);
    await acceptItem(db, item("a", "1830.45"), "the broker no longer serves that year", "2026-10-29");
    const accepted = await loadAccepted(db);
    expect(accepted["a"]).toMatchObject({ reason: "the broker no longer serves that year", amount: "1830.45", currency: "INR", acceptedAt: "2026-10-29" });
    await reopenItem(db, "a");
    expect(await loadAccepted(db)).toEqual({});
    close();
  });

  it("reopens when the amount moves by more than ₹1, or the currency changes, or an amount appears or goes", async () => {
    const a = { reason: "r", amount: "1830.45", currency: "INR", acceptedAt: "2026-10-29", title: "t", kind: "mismatch" as const };
    expect(movedSinceAccepted(a, item("a", "1830.45"))).toBe(false);
    expect(movedSinceAccepted(a, item("a", "1831.23"))).toBe(false);
    expect(movedSinceAccepted(a, item("a", "1831.46"))).toBe(true);
    expect(movedSinceAccepted(a, item("a", "1830.45", "SGD"))).toBe(true);
    expect(movedSinceAccepted(a, item("a", null))).toBe(true);
    expect(movedSinceAccepted({ ...a, amount: null, currency: null }, item("a", null))).toBe(false);
  });
});

describe("what settled", () => {
  it("an item no longer produced is settled that day, shown for 30 days, and comes back open if it returns", async () => {
    const { db, close } = await testDb();
    expect(await recordSeen(db, [item("a", "10"), item("b", "20")], "2026-10-01")).toEqual([]);
    const settled = await recordSeen(db, [item("b", "20")], "2026-10-05");
    expect(settled.map((s) => [s.id, s.settledAt, s.firstSeen, s.amount?.toFixed()])).toEqual([["a", "2026-10-05", "2026-10-01", "10"]]);
    // still listed until the window passes
    expect((await recordSeen(db, [item("b", "20")], "2026-10-20")).map((s) => s.id)).toEqual(["a"]);
    expect(await recordSeen(db, [item("b", "20")], `2026-11-${String(5 + SETTLED_SHOWN_DAYS - 30 + 6).padStart(2, "0")}`)).toEqual([]);
    // b comes back after settling: open again, not settled
    await recordSeen(db, [], "2026-11-12");
    expect((await recordSeen(db, [item("b", "25")], "2026-11-13")).map((s) => s.id)).toEqual([]);
    close();
  });

  it("an accepted item that stays settled for SETTLED_SHOWN_DAYS is no longer accepted; one back sooner keeps its reason", async () => {
    const { db, close } = await testDb();
    await recordSeen(db, [item("a", "10")], "2026-10-01");
    await acceptItem(db, item("a", "10"), "not mine", "2026-10-01");
    await recordSeen(db, [], "2026-10-02");
    expect(Object.keys(await loadAccepted(db))).toEqual(["a"]);
    await recordSeen(db, [], "2026-11-01");
    expect(await loadAccepted(db)).toEqual({});
    close();
  });
});

describe("an acceptance replayed before its item was ever read", () => {
  it("is kept through reads that do not produce it, for SETTLED_SHOWN_DAYS", async () => {
    const { db, close } = await testDb();
    await acceptItem(db, item("r", "10"), "known", "2026-10-01");
    await recordSeen(db, [], "2026-10-02");
    expect(Object.keys(await loadAccepted(db))).toEqual(["r"]);
    await recordSeen(db, [item("r", "10")], "2026-10-03");
    expect(Object.keys(await loadAccepted(db))).toEqual(["r"]);
    close();
  });
});
