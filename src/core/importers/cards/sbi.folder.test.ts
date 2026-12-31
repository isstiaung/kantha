// SBI Card statements in the folder import. The statement prints two digits of the card's number and no name for it, so
// its months go into the one account of the issuer; what was owed before the first is the account's start, each month's closing
// balance stands on its own day, and a statement whose lines do not reach its totals waits for import by hand. Each import
// keeps what its statement prints of what the card gave: its points, its cash back and its fuel waiver.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import * as repo from "@/core/repo";
import { planFolder, runFolderPlan, RunPasswords, type PlanLine } from "../folder";
import { cardFactsOfParams, cardFactsParam } from "./facts";

const FIXTURES = join(process.cwd(), "fixtures");
const read = async (p: string) => new Uint8Array(readFileSync(p));
const entries = (files: string[]) => files.map((f) => ({ path: join(FIXTURES, f), relPath: f }));
const io = () => ({ read, passwords: new RunPasswords(async () => null) });
const where = (l: PlanLine) => (l.target.kind === "existing" || l.target.kind === "new" ? `${l.target.kind}: ${l.target.account.institution} · ${l.target.account.name}` : l.target.kind);

describe("SBI Card statements in a folder", () => {
  it("three months of one card go into one account and follow on from one another", async () => {
    const { db } = await testDb();
    const files = ["cards/sbi_card_credit_like.pdf", "cards/sbi_card_empty_like.pdf", "cards/sbi_card_like.pdf"];
    const plan = await planFolder(db, entries(files), io());
    expect(plan.lines.map((l) => [l.file.reader?.id ?? null, where(l), l.status])).toEqual([
      ["sbi_card_pdf", "new: SBI Card · Credit card", "new"],
      ["sbi_card_pdf", "new: SBI Card · Credit card", "new"],
      ["sbi_card_pdf", "new: SBI Card · Credit card", "new"],
    ]);
    const r = await runFolderPlan(db, plan.lines, { read });
    expect(r).toMatchObject({ done: 3, failed: [] });
    expect(r.accountsCreated).toEqual(["SBI Card · Credit card"]);

    const accounts = await repo.listAccounts(db);
    expect(accounts.map((a) => [a.institution, a.name, a.type, a.identifiers])).toEqual([["SBI Card", "Credit card", "credit_card", {}]]);
    const txns = (await repo.listTransactions(db, { accountId: accounts[0]!.id }, { limit: 1000, offset: 0 })).rows;
    // owed 2,817.36 the day before the first month's payment: cash of −2,817.36 on a card
    expect(txns.filter((t) => t.type === "OPENING_BALANCE").map((t) => [t.tradeDate, t.amount.toFixed()])).toEqual([["2023-06-15", "-2817.36"]]);
    // that start, the first month's payment and the third's twelve lines: nothing is made up between the months
    expect(txns.length).toBe(1 + 1 + 12);
    const checkpoints = await repo.allCheckpoints(db);
    expect(checkpoints.map((c) => [c.date, c.value?.toFixed(2)]).sort()).toEqual([
      ["2023-07-07", "-0.64"],
      ["2023-08-07", "-0.64"],
      ["2023-09-07", "5653.01"],
    ]);

    // each import keeps its statement's points and what the card gave, and the months' points follow on from one another
    const kept = Object.fromEntries((await repo.listImportBatches(db)).map((b) => [b.filename, cardFactsParam(cardFactsOfParams(b.params)!)]));
    expect(kept).toEqual({
      "sbi_card_credit_like.pdf": {
        date: "2023-07-07",
        rewards: [{ programme: "Shop & Smile", unit: "points", opening: "1200", earned: "340", redeemed: "0", closing: "1540", earnedInAll: "15200" }],
        given: [
          { kind: "cashback", amount: "0", inAll: "0" },
          { kind: "fuelWaiver", amount: "0", inAll: "1290" },
        ],
      },
      "sbi_card_empty_like.pdf": {
        date: "2023-08-07",
        rewards: [{ programme: "Shop & Smile", unit: "points", opening: "1540", earned: "0", redeemed: "0", closing: "1540", earnedInAll: "15200" }],
        given: [
          { kind: "cashback", amount: "0", inAll: "0" },
          { kind: "fuelWaiver", amount: "0", inAll: "1290" },
        ],
      },
      "sbi_card_like.pdf": {
        date: "2023-09-07",
        rewards: [{ programme: "Shop & Smile", unit: "points", opening: "1540", earned: "10460", redeemed: "1000", closing: "11000", earnedInAll: "25660" }],
        given: [
          { kind: "cashback", amount: "150", inAll: "150" },
          { kind: "fuelWaiver", amount: "20", inAll: "1310" },
        ],
      },
    });

    // read again: each file is in the card's account
    const again = await planFolder(db, entries(files), io());
    expect(again.lines.map((l) => [where(l), l.status])).toEqual([
      ["existing: SBI Card · Credit card", "imported"],
      ["existing: SBI Card · Credit card", "imported"],
      ["existing: SBI Card · Credit card", "imported"],
    ]);
  }, 60_000);

  it("a statement whose lines do not reach its totals is held for import by hand", async () => {
    const { db } = await testDb();
    const plan = await planFolder(db, entries(["cards/sbi_card_misread_like.pdf"]), io());
    expect(plan.lines.map((l) => l.status)).toEqual(["by_hand"]);
    expect(plan.lines[0]!.detail).toMatch(/import it by hand: 2 rows of it could not be read/);
  }, 60_000);
});
