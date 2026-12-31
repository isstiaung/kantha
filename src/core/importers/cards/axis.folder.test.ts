// Axis Bank card statements in the folder import. Each card is its own account, named as its statement names it, under
// the name the app's list of accounts gives the bank ("Axis"); the balance before a card's first statement is its start; a
// month with no lines still records what was owed on its day; a statement whose lines do not reach its totals waits for import
// by hand. Each import keeps what its statement prints of the card: its name, and the points of its rewards box with their day.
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

describe("Axis Bank card statements in a folder", () => {
  it("two cards become two accounts, each with what was owed before its first statement and on each statement's day", async () => {
    const { db } = await testDb();
    const files = ["cards/axis_myzone_like.pdf", "cards/axis_privilege_like.pdf", "cards/axis_quiet_like.pdf"];
    const plan = await planFolder(db, entries(files), io());
    expect(plan.lines.map((l) => [l.file.reader?.id ?? null, where(l), l.status])).toEqual([
      ["axis_card_pdf", "new: Axis · MY ZONE CREDIT CARD", "new"],
      ["axis_card_pdf", "new: Axis · Visa Privilege Credit Card", "new"],
      ["axis_card_pdf", "new: Axis · Visa Privilege Credit Card", "new"],
    ]);
    const r = await runFolderPlan(db, plan.lines, { read });
    expect(r).toMatchObject({ done: 3, failed: [] });
    expect(r.accountsCreated).toEqual(["Axis · MY ZONE CREDIT CARD", "Axis · Visa Privilege Credit Card"]);

    const accounts = await repo.listAccounts(db);
    const checkpoints = await repo.allCheckpoints(db);
    const of = async (name: string) => {
      const a = accounts.find((x) => x.name === name)!;
      const txns = (await repo.listTransactions(db, { accountId: a.id }, { limit: 1000, offset: 0 })).rows;
      return { type: a.type, identifiers: a.identifiers, rows: txns.length, opening: txns.filter((t) => t.type === "OPENING_BALANCE").map((t) => [t.tradeDate, t.amount.toFixed()]), closing: checkpoints.filter((c) => c.accountId === a.id).map((c) => [c.date, c.value?.toFixed(2)]).sort() };
    };
    // owed 15,000 the day before the statement's first day: cash of −15,000 on a card
    expect(await of("MY ZONE CREDIT CARD")).toEqual({ type: "credit_card", identifiers: { last4: "1007" }, rows: 23, opening: [["2021-06-08", "-15000"]], closing: [["2021-07-08", "17895.11"]] });
    // the lines of the card it replaced, printed in its statement, are its account's; the quiet month adds its day's balance
    expect(await of("Visa Privilege Credit Card")).toEqual({
      type: "credit_card",
      identifiers: { last4: "2003" },
      rows: 10,
      opening: [["2023-09-04", "-8200"]],
      closing: [
        ["2023-10-03", "-1250.00"],
        ["2023-11-04", "-1250.00"],
      ],
    });

    // each import keeps the card's name and its points on the box's day; a box with nothing under its headings gives none
    const kept = Object.fromEntries((await repo.listImportBatches(db)).map((b) => [b.filename, cardFactsParam(cardFactsOfParams(b.params)!)]));
    expect(kept).toEqual({
      "axis_myzone_like.pdf": { date: "2021-07-08", product: "MY ZONE CREDIT CARD", rewards: [{ programme: "eDGE Reward Points", unit: "points", closing: "1200", balanceOn: "2021-07-02" }] },
      "axis_privilege_like.pdf": { date: "2023-10-03", product: "Visa Privilege Credit Card", rewards: [{ programme: "eDGE Reward Points", unit: "points", closing: "12480", balanceOn: "2023-09-28" }] },
      "axis_quiet_like.pdf": { date: "2023-11-04", product: "Visa Privilege Credit Card" },
    });

    // read again: each file is in its own card's account
    const again = await planFolder(db, entries(files), io());
    expect(again.lines.map((l) => [where(l), l.status])).toEqual([
      ["existing: Axis · MY ZONE CREDIT CARD", "imported"],
      ["existing: Axis · Visa Privilege Credit Card", "imported"],
      ["existing: Axis · Visa Privilege Credit Card", "imported"],
    ]);
  }, 60_000);

  it("a statement whose lines do not reach its totals is held for import by hand", async () => {
    const { db } = await testDb();
    const plan = await planFolder(db, entries(["cards/axis_misread_like.pdf"]), io());
    expect(plan.lines.map((l) => l.status)).toEqual(["by_hand"]);
    expect(plan.lines[0]!.detail).toMatch(/import it by hand: 2 rows of it could not be read/);
  }, 60_000);

  it("a statement whose own summary does not add up, its balances reached, is imported like any other", async () => {
    const { db } = await testDb();
    const plan = await planFolder(db, entries(["cards/axis_unsummed_like.pdf"]), io());
    expect(plan.lines.map((l) => [where(l), l.status])).toEqual([["new: Axis · Visa Privilege Credit Card", "new"]]);
  }, 60_000);
});
