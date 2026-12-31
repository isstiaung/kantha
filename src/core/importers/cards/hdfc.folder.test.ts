// HDFC Bank card statements in the folder import. Each card is its own account, named as its statement names it; a card's
// statements, in either layout, land in its one account and follow on; a statement whose lines do not reach its totals waits
// for import by hand.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import * as repo from "@/core/repo";
import { planFolder, runFolderPlan, RunPasswords, type PlanLine } from "../folder";
import { cardFactsOfParams } from "./facts";

const FIXTURES = join(process.cwd(), "fixtures");
const read = async (p: string) => new Uint8Array(readFileSync(p));
const entries = (files: string[]) => files.map((f) => ({ path: join(FIXTURES, f), relPath: f }));
const io = () => ({ read, passwords: new RunPasswords(async () => null) });
const where = (l: PlanLine) => (l.target.kind === "existing" || l.target.kind === "new" ? `${l.target.kind}: ${l.target.account.institution} · ${l.target.account.name}` : l.target.kind);

describe("HDFC Bank card statements in a folder", () => {
  it("each card becomes its own account, with what was owed before its statement and on its day", async () => {
    const { db } = await testDb();
    const files = ["cards/hdfc_older_like.pdf", "cards/hdfc_newer_credit_like.pdf", "cards/hdfc_newer_empty_like.pdf", "cards/hdfc_newer_like.pdf"];
    const plan = await planFolder(db, entries(files), io());
    expect(plan.lines.map((l) => [l.file.reader?.id ?? null, where(l), l.status])).toEqual([
      ["hdfc_card_pdf", "new: HDFC · Sample Gold MasterCard", "new"],
      ["hdfc_card_pdf", "new: HDFC · Sample Miles", "new"],
      ["hdfc_card_pdf", "new: HDFC · Sample Gold", "new"],
      ["hdfc_card_pdf", "new: HDFC · Sample Miles", "new"],
    ]);
    const r = await runFolderPlan(db, plan.lines, { read });
    expect(r).toMatchObject({ done: 4, failed: [] });
    expect(r.accountsCreated).toEqual(["HDFC · Sample Gold MasterCard", "HDFC · Sample Miles", "HDFC · Sample Gold"]);

    const accounts = await repo.listAccounts(db);
    const checkpoints = await repo.allCheckpoints(db);
    const of = async (name: string) => {
      const a = accounts.find((x) => x.name === name)!;
      const txns = (await repo.listTransactions(db, { accountId: a.id }, { limit: 1000, offset: 0 })).rows;
      return { type: a.type, identifiers: a.identifiers, rows: txns.length, opening: txns.filter((t) => t.type === "OPENING_BALANCE").map((t) => [t.tradeDate, t.amount.toFixed()]), closing: checkpoints.filter((c) => c.accountId === a.id).map((c) => [c.date, c.value?.toFixed(2)]).sort() };
    };
    // owed 8,412.35 the day before the statement's first day: cash of −8,412.35 on a card. The closing balance is to the paisa.
    expect(await of("Sample Gold MasterCard")).toEqual({ type: "credit_card", identifiers: { last4: "3401" }, rows: 22, opening: [["2022-08-06", "-8412.35"]], closing: [["2022-09-06", "12761.70"]] });
    expect(await of("Sample Gold")).toEqual({ type: "credit_card", identifiers: { last4: "3402" }, rows: 15, opening: [["2025-12-10", "-41208.4"]], closing: [["2026-01-10", "24109.09"]] });
    // two statements of one card, the second with no lines: one account, one start, the credit balance standing on both days,
    // and nothing booked to make them agree
    expect(await of("Sample Miles")).toEqual({ type: "credit_card", identifiers: { last4: "3403" }, rows: 2, opening: [["2025-10-17", "-6204.82"]], closing: [["2025-11-12", "-0.18"], ["2025-12-12", "-0.18"]] });
    // what each statement prints of the card and its points is kept with its import: the balance where one is printed, the
    // card's name and day alone where the statement prints nothing of points
    const facts = Object.fromEntries((await repo.listImportBatches(db)).map((b) => [b.filename, cardFactsOfParams(b.params)]));
    expect(Object.fromEntries(Object.entries(facts).map(([file, f]) => [file, [f?.date, f?.product, f?.rewards?.[0]?.programme, f?.rewards?.[0]?.closing?.toFixed(), f?.given?.[0]?.amount.toFixed()]]))).toEqual({
      "hdfc_older_like.pdf": ["2022-09-06", "Sample Gold MasterCard", "Reward Points", "1327", "50"],
      "hdfc_newer_like.pdf": ["2026-01-10", "Sample Gold", "Reward Points", "2378", undefined],
      "hdfc_newer_credit_like.pdf": ["2025-11-12", "Sample Miles", "Sample Miles Points", "2000", undefined],
      "hdfc_newer_empty_like.pdf": ["2025-12-12", "Sample Miles", undefined, undefined, undefined],
    });
    const all = (await repo.listTransactions(db, {}, { limit: 1000, offset: 0 })).rows;
    expect(all.filter((t) => t.type !== "OPENING_BALANCE" && !["CARD_SPEND", "CARD_PAYMENT", "FEE"].includes(t.type)).map((t) => t.type)).toEqual([]);

    // read again: each file is in its own card's account
    const again = await planFolder(db, entries(files), io());
    expect(again.lines.map((l) => [where(l), l.status])).toEqual([
      ["existing: HDFC · Sample Gold MasterCard", "imported"],
      ["existing: HDFC · Sample Miles", "imported"],
      ["existing: HDFC · Sample Gold", "imported"],
      ["existing: HDFC · Sample Miles", "imported"],
    ]);
  }, 60_000);

  it("a statement whose lines do not reach its totals is held for import by hand", async () => {
    const { db } = await testDb();
    const plan = await planFolder(db, entries(["cards/hdfc_misread_like.pdf"]), io());
    expect(plan.lines.map((l) => l.status)).toEqual(["by_hand"]);
    expect(plan.lines[0]!.detail).toMatch(/import it by hand: 2 rows of it could not be read/);
  }, 60_000);
});
