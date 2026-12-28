// Review: account.create and account.update now jump ahead of a blocked decision, but
// account.delete does not. A journal that created an account, deleted it and created it again (a mis-made account) replays
// the second create past the delete; the adoption index (applied creates of the same key) then points past the one account
// that exists, and a second one is made. Synthetic data.

import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { nowIso } from "@/core/model/dates";
import * as repo from "@/core/repo";
import { loadDecisions } from "./journal";

const sha = (file: string) => Buffer.from(file).toString("hex").padEnd(64, "0");
const SALARY = { institution: "Sample Bank", name: "Salary", type: "bank", currency: "INR" } as const;

describe("account decisions applied ahead of a blocked one", () => {
  it("create, delete, create again of one account gives one account, not two", async () => {
    const { db } = await testDb();
    const r = await loadDecisions(
      db,
      [
        { seq: 1, kind: "account.create", payload: { ...SALARY, country: "IN" }, requires: [], recordedAt: nowIso() },
        // waits for a statement not imported yet: everything after it that is not an account decision waits too
        { seq: 2, kind: "settings.save", payload: { patch: { autoAfterImport: false } }, requires: [sha("g")], recordedAt: nowIso() },
        { seq: 3, kind: "account.delete", payload: { account: SALARY }, requires: [], recordedAt: nowIso() },
        { seq: 4, kind: "account.create", payload: { ...SALARY, country: "IN" }, requires: [], recordedAt: nowIso() },
      ],
      [{ sha256: sha("g"), filename: "g.csv" }],
    );
    expect(r.blocked?.seq).toBe(2);
    // FINDING: seq 4 applies past the blocked seq 2 while seq 3 (account.delete, not an ACCOUNT_KIND) waits; its adoption index
    // counts one applied create of this key and finds no second account to adopt, so it creates one. Two "Sample Bank · Salary"
    // accounts exist until g.csv arrives; statements imported meanwhile go to the first, which seq 3 then deletes with its data.
    expect((await repo.listAccounts(db)).filter((a) => a.name === "Salary")).toHaveLength(1);
  });
});
