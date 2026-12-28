// ICICI Bank card statements in the folder import. Each card is its own account, named as its statement names it; the
// balance before a card's first statement is its start; a statement whose lines do not reach its totals waits for import by hand.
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

describe("ICICI Bank card statements in a folder", () => {
  it("two cards become two accounts, each with what was owed before its statement and at its end", async () => {
    const { db } = await testDb();
    // the plan is in date order; the issuer as the app's guide to these statements names it, the card as its statement names it
    const files = ["cards/icici_card_like.pdf", "cards/icici_credit_like.pdf"];
    const plan = await planFolder(db, entries(files), io());
    expect(plan.lines.map((l) => [l.file.reader?.id ?? null, where(l), l.status])).toEqual([
      ["icici_card_pdf", "new: ICICI · Skyline Credit Card", "new"],
      ["icici_card_pdf", "new: ICICI · Harbour Credit Card", "new"],
    ]);
    const r = await runFolderPlan(db, plan.lines, { read });
    expect(r).toMatchObject({ done: 2, failed: [] });
    expect(r.accountsCreated).toEqual(["ICICI · Skyline Credit Card", "ICICI · Harbour Credit Card"]);

    const accounts = await repo.listAccounts(db);
    const checkpoints = await repo.allCheckpoints(db);
    const of = async (name: string) => {
      const a = accounts.find((x) => x.name === name)!;
      const txns = (await repo.listTransactions(db, { accountId: a.id }, { limit: 1000, offset: 0 })).rows;
      return { type: a.type, identifiers: a.identifiers, rows: txns.length, opening: txns.filter((t) => t.type === "OPENING_BALANCE").map((t) => [t.tradeDate, t.amount.toFixed()]), closing: checkpoints.filter((c) => c.accountId === a.id).map((c) => [c.date, c.value?.toFixed(2)]) };
    };
    // owed 15,000 the day before the statement's first day: cash of −15,000 on a card
    expect(await of("Skyline Credit Card")).toEqual({ type: "credit_card", identifiers: { last4: "1028" }, rows: 14, opening: [["2024-10-03", "-15000"]], closing: [["2024-11-03", "16120.75"]] });
    expect(await of("Harbour Credit Card")).toEqual({ type: "credit_card", identifiers: { last4: "2003" }, rows: 4, opening: [["2025-05-05", "-1250"]], closing: [["2025-06-03", "-1500.00"]] });

    // read again: each file is in its own card's account
    const again = await planFolder(db, entries(files), io());
    expect(again.lines.map((l) => [where(l), l.status])).toEqual([
      ["existing: ICICI · Skyline Credit Card", "imported"],
      ["existing: ICICI · Harbour Credit Card", "imported"],
    ]);
  }, 60_000);

  it("a statement whose lines do not reach its totals is held for import by hand", async () => {
    const { db } = await testDb();
    const plan = await planFolder(db, entries(["cards/icici_misread_like.pdf"]), io());
    expect(plan.lines.map((l) => l.status)).toEqual(["by_hand"]);
    expect(plan.lines[0]!.detail).toMatch(/import it by hand: 2 rows of it could not be read/);
  }, 60_000);
});
