// A card given a new number is one card, read off its statements; in the folder import it is one account.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { D } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { planFolder, runFolderPlan, RunPasswords, type PlanLine } from "../folder";
import { cardKey, cardNames, cardNumberChains, type CardStatementFact } from "./succession";

const fact = (last4: string, from: string, to: string, previous: string, closing: string, o: Partial<CardStatementFact> = {}): CardStatementFact => ({ institution: "Sample Bank", last4, name: "Blue Card", from, to, previous: D(previous), closing: D(closing), ...o });
const chainOf = (facts: CardStatementFact[], last4: string) => cardNumberChains(facts).get(cardKey({ institution: "Sample Bank", last4 })) ?? null;

describe("which card numbers are one card", () => {
  const old = [fact("1111", "2018-01-10", "2018-02-09", "0", "500"), fact("1111", "2018-02-10", "2018-03-09", "500", "940.25")];

  it("a number whose first statement starts where another's last one ended, owing the same, is that card", () => {
    const facts = [...old, fact("2222", "2018-03-10", "2018-04-09", "940.25", "80"), fact("2222", "2018-04-10", "2018-05-09", "80", "0"), fact("3333", "2018-05-11", "2018-06-09", "0", "40")];
    // 2222 follows 1111 on its balance; 3333 follows 2222 on nothing owed, the same product, two days on
    for (const n of ["1111", "2222", "3333"]) expect([n, chainOf(facts, n)]).toEqual([n, ["1111", "2222", "3333"]]);
  });

  it("a card is called what its latest statement calls it, across its numbers", () => {
    const facts = [...old, fact("2222", "2018-03-10", "2018-04-09", "940.25", "80", { name: "Blue Card Plus" }), fact("2222", "2018-04-10", "2018-05-09", "80", "30", { name: "Blue Plus" }), fact("4444", "2018-01-10", "2018-02-09", "0", "7", { name: "Green Card" })];
    const names = cardNames(facts, cardNumberChains(facts));
    expect(["1111", "2222", "4444"].map((n) => names.get(cardKey({ institution: "Sample Bank", last4: n })))).toEqual(["Blue Plus", "Blue Plus", "Green Card"]);
  });

  it("another card of the same issuer is another card", () => {
    // running beside it; starting later owing something else; starting months later; another issuer's
    expect(chainOf([...old, fact("2222", "2018-02-10", "2018-03-09", "500", "10")], "2222")).toBeNull();
    expect(chainOf([...old, fact("2222", "2018-03-10", "2018-04-09", "940.00", "10")], "2222")).toBeNull();
    expect(chainOf([...old, fact("2222", "2018-06-10", "2018-07-09", "940.25", "10")], "2222")).toBeNull();
    expect(cardNumberChains([...old, fact("2222", "2018-03-10", "2018-04-09", "940.25", "10", { institution: "Other Bank" })]).size).toBe(0);
  });

  it("with nothing owed, only the same product carries on; two that fit equally settle nothing", () => {
    const paid = [fact("1111", "2018-01-10", "2018-02-09", "300", "0")];
    expect(chainOf([...paid, fact("2222", "2018-02-10", "2018-03-09", "0", "10")], "2222")).toEqual(["1111", "2222"]);
    expect(chainOf([...paid, fact("2222", "2018-02-10", "2018-03-09", "0", "10", { name: "Green Card" })], "2222")).toBeNull();
    const two = [...old, fact("2222", "2018-03-10", "2018-04-09", "940.25", "1"), fact("3333", "2018-03-10", "2018-04-09", "940.25", "2")];
    expect(cardNumberChains(two).size).toBe(0);
  });
});

describe("a card given a new number, in a folder", () => {
  const FIXTURES = join(process.cwd(), "fixtures");
  const read = async (p: string) => new Uint8Array(readFileSync(p));
  const entries = (files: string[]) => files.map((f) => ({ path: join(FIXTURES, f), relPath: f }));
  const io = () => ({ read, passwords: new RunPasswords(async () => null) });
  const where = (l: PlanLine) => (l.target.kind === "existing" || l.target.kind === "new" ? `${l.target.kind}: ${l.target.account.institution} · ${l.target.account.name}` : l.target.kind);

  it("its statements go into one account, which owes what the latest says; another card of the issuer stays its own", async () => {
    const { db } = await testDb();
    const files = ["cards/amex_charge_like.pdf", "cards/amex_renumbered_like.pdf", "cards/amex_credit_like.pdf"];
    const plan = await planFolder(db, entries(files), io());
    expect(plan.lines.map((l) => [l.file.filename, where(l), l.hint?.cardNumbers ?? null])).toEqual([
      ["amex_charge_like.pdf", "new: American Express · Platinum Card", ["1007", "1013"]],
      ["amex_renumbered_like.pdf", "new: American Express · Platinum Card", ["1007", "1013"]],
      ["amex_credit_like.pdf", "new: American Express · Platinum Reserve Credit Card", null],
    ]);
    const r = await runFolderPlan(db, plan.lines, { read });
    expect(r).toMatchObject({ done: 3, failed: [] });
    expect(r.accountsCreated).toEqual(["American Express · Platinum Card", "American Express · Platinum Reserve Credit Card"]);
    const accounts = await repo.listAccounts(db);
    expect(accounts.map((a) => [a.name, a.identifiers.last4]).sort()).toEqual([["Platinum Card", "1013"], ["Platinum Reserve Credit Card", "1003"]]);
    const card = accounts.find((a) => a.name === "Platinum Card")!;
    const txns = (await repo.listTransactions(db, { accountId: card.id }, { limit: 1000, offset: 0 })).rows;
    // one start, before the old number's statement; the new number's statement adds none
    expect(txns.filter((t) => t.type === "OPENING_BALANCE").map((t) => [t.tradeDate, t.amount.toFixed()])).toEqual([["2022-12-08", "-43500"]]);
    expect((await repo.allCheckpoints(db)).filter((c) => c.accountId === card.id).map((c) => [c.date, c.value?.toFixed(2)]).sort()).toEqual([["2023-01-08", "17452.70"], ["2023-02-08", "1200.00"]]);

    // read again, and with only the new number's statement left in the folder: both are that account
    const again = await planFolder(db, entries(files), io());
    expect(again.lines.map((l) => [where(l), l.status])).toEqual([
      ["existing: American Express · Platinum Card", "imported"],
      ["existing: American Express · Platinum Card", "imported"],
      ["existing: American Express · Platinum Reserve Credit Card", "imported"],
    ]);
  }, 60_000);

  it("the new number's statement alone is a card of its own: nothing says whose balance it carries", async () => {
    const { db } = await testDb();
    const plan = await planFolder(db, entries(["cards/amex_renumbered_like.pdf", "cards/amex_credit_like.pdf"]), io());
    expect(plan.lines.map((l) => [where(l), l.hint?.cardNumbers ?? null])).toEqual([
      ["new: American Express · Platinum Card", null],
      ["new: American Express · Platinum Reserve Credit Card", null],
    ]);
  }, 60_000);
});
