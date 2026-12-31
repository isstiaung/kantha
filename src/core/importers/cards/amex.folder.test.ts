// Card statements in the folder import. Each card is its own account, named as its statement names it; the balance before
// a card's first statement is its start; a statement whose lines do not reach its totals waits for import by hand.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import * as repo from "@/core/repo";
import { planFolder, runFolderPlan, RunPasswords, type PlanLine } from "../folder";

const FIXTURES = join(process.cwd(), "fixtures");
const read = async (p: string) => new Uint8Array(readFileSync(p));
const entries = (files: string[]) => files.map((f) => ({ path: join(FIXTURES, f), relPath: f }));
const io = () => ({ read, passwords: new RunPasswords(async () => null) });
const where = (l: PlanLine) => (l.target.kind === "existing" || l.target.kind === "new" ? `${l.target.kind}: ${l.target.account.institution} · ${l.target.account.name}` : l.target.kind);

describe("American Express statements in a folder", () => {
  it("two cards of one issuer become two accounts, each with what was owed before its statement and on its day", async () => {
    const { db } = await testDb();
    const files = ["cards/amex_charge_like.pdf", "cards/amex_credit_like.pdf"];
    const plan = await planFolder(db, entries(files), io());
    expect(plan.lines.map((l) => [l.file.reader?.id ?? null, where(l), l.status])).toEqual([
      ["amex_card_pdf", "new: American Express · Platinum Card", "new"],
      ["amex_card_pdf", "new: American Express · Platinum Reserve Credit Card", "new"],
    ]);
    const r = await runFolderPlan(db, plan.lines, { read });
    expect(r).toMatchObject({ done: 2, failed: [] });
    expect(r.accountsCreated).toEqual(["American Express · Platinum Card", "American Express · Platinum Reserve Credit Card"]);

    const accounts = await repo.listAccounts(db);
    const checkpoints = await repo.allCheckpoints(db);
    const of = async (name: string) => {
      const a = accounts.find((x) => x.name === name)!;
      const txns = (await repo.listTransactions(db, { accountId: a.id }, { limit: 1000, offset: 0 })).rows;
      return { type: a.type, identifiers: a.identifiers, rows: txns.length, opening: txns.filter((t) => t.type === "OPENING_BALANCE").map((t) => [t.tradeDate, t.amount.toFixed()]), closing: checkpoints.filter((c) => c.accountId === a.id).map((c) => [c.date, c.value?.toFixed(2)]) };
    };
    // owed 43,500 the day before the statement's first line: cash of −43,500 on a card
    expect(await of("Platinum Card")).toEqual({ type: "credit_card", identifiers: { last4: "1007" }, rows: 21, opening: [["2022-12-08", "-43500"]], closing: [["2023-01-08", "17452.70"]] });
    expect(await of("Platinum Reserve Credit Card")).toEqual({ type: "credit_card", identifiers: { last4: "1003" }, rows: 7, opening: [["2023-09-19", "-8400"]], closing: [["2023-10-19", "-1250.00"]] });

    // read again: each file is in its own card's account
    const again = await planFolder(db, entries(files), io());
    expect(again.lines.map((l) => [where(l), l.status])).toEqual([
      ["existing: American Express · Platinum Card", "imported"],
      ["existing: American Express · Platinum Reserve Credit Card", "imported"],
    ]);
  }, 60_000);

  it("a card account made by hand, with no number, takes the first card's statements; the second card still gets its own", async () => {
    const { db } = await testDb();
    await repo.createAccount(db, { institution: "American Express", name: "Card", type: "credit_card", currency: "INR", country: "IN" });
    const first = await planFolder(db, entries(["cards/amex_charge_like.pdf"]), io());
    expect(first.lines.map((l) => [where(l), l.status])).toEqual([["existing: American Express · Card", "new"]]);
    await runFolderPlan(db, first.lines, { read });
    const second = await planFolder(db, entries(["cards/amex_credit_like.pdf"]), io());
    expect(second.lines.map((l) => [where(l), l.status])).toEqual([["new: American Express · Platinum Reserve Credit Card", "new"]]);
  }, 60_000);

  it("a statement whose lines do not reach its totals is held for import by hand", async () => {
    const { db } = await testDb();
    const plan = await planFolder(db, entries(["cards/amex_misread_like.pdf"]), io());
    expect(plan.lines.map((l) => l.status)).toEqual(["by_hand"]);
    expect(plan.lines[0]!.detail).toMatch(/import it by hand: 2 rows of it could not be read/);
  }, 60_000);
});
