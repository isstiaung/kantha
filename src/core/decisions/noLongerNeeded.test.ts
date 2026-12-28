// A saved To settle decision whose item the data no longer raises (a rule now settles it) ends there: applied, with the reason,
// never listed as one that could not apply.

import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { nowIso } from "@/core/model/dates";
import * as repo from "@/core/repo";
import { setupStatus } from "./journal";
import { loadDecisions } from "./journal";

describe("a To settle decision about an item no longer raised", () => {
  it("is applied with a note, and Setup lists nothing that could not apply", async () => {
    const { db } = await testDb();
    const item = { key: "doubt:noprice:INE000A00000", title: "SAMPLEBOND: no price, so it is carried at what it cost" };
    const r = await loadDecisions(db, [
      { seq: 1, kind: "settle.apply", payload: { item, asOf: "2026-10-30" }, requires: [], recordedAt: nowIso() },
      { seq: 2, kind: "settle.accept", payload: { item, reason: "known", asOf: "2026-10-30" }, requires: [], recordedAt: nowIso() },
    ], []);
    expect(r.failed).toBe(0);
    expect(r.applied).toBe(2);
    const rows = await repo.listDecisions(db);
    expect(rows.map((d) => [d.status, d.message])).toEqual([
      ["applied", `No longer needed: nothing raises "${item.title}" any more.`],
      ["applied", `No longer needed: nothing raises "${item.title}" any more.`],
    ]);
    expect((await setupStatus(db)).failed).toEqual([]);
  });
});
