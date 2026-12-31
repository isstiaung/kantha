// Cards read from what the five readers really record: every card statement fixture goes in through the folder import, and
// each card then says what its statements print and adds up to what Spending counts on it. Synthetic statements.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { cashFlow } from "@/core/cashflow";
import { allTransferLinks } from "@/core/credits";
import { testDb } from "@/core/db/testing";
import { planFolder, runFolderPlan, RunPasswords } from "@/core/importers/folder";
import { D } from "@/core/model/decimal";
import { loadEngineInput } from "@/core/reconcile/load";
import * as repo from "@/core/repo";
import { spending, spendTotal } from "@/core/spending";
import { cardOver, moneyLines, readCards } from "./index";

const FIXTURES = join(process.cwd(), "fixtures");
const read = async (p: string) => new Uint8Array(readFileSync(p));
const ALL = ["2000-01-01", "2099-12-31"] as const;

describe("cards, from statements as the readers record them", () => {
  it("each issuer's card says what its statements print, and its lines add up to Spending's", async () => {
    const { db, close } = await testDb();
    const files = readdirSync(join(FIXTURES, "cards")).filter((f) => f.endsWith(".pdf") && !f.includes("misread") && !f.includes("unsummed")).map((f) => `cards/${f}`);
    const plan = await planFolder(db, files.map((f) => ({ path: join(FIXTURES, f), relPath: f })), { read, passwords: new RunPasswords(async () => null) });
    const ran = await runFolderPlan(db, plan.lines.filter((l) => l.status === "new"), { read });
    expect(ran.failed).toEqual([]);
    expect(ran.done).toBeGreaterThanOrEqual(15);

    const input = await loadEngineInput(db);
    const links = await allTransferLinks(db);
    const flow = cashFlow({ accounts: input.accounts, transactions: input.transactions, links, marks: {}, rate: () => null });
    const spent = spending({ accounts: input.accounts, transactions: input.transactions, links, entries: flow.entries, marks: {} });
    const cards = readCards({ accounts: input.accounts, batches: await repo.listImportBatches(db), transactions: input.transactions, spent });
    expect(cards.length).toBeGreaterThanOrEqual(8);

    // what each issuer's statements print, by the cards made from them
    const prints = new Map<string, Set<string>>();
    for (const c of cards) prints.set(c.account.institution, (prints.get(c.account.institution) ?? new Set()).add(c.prints));
    const said = Object.fromEntries([...prints].map(([k, v]) => [k, [...v].sort()]));
    expect(Object.keys(said).sort()).toEqual(["American Express", "Axis", "HDFC", "ICICI", "SBI Card"].sort());
    expect(said["American Express"]).toEqual(["nothing"]);
    // a card whose only statement has no purchase has no row to print points beside: its summary is all it prints
    expect(said["ICICI"]).toContain("rows");
    expect(said["ICICI"]!.every((p) => p === "rows" || p === "summary")).toBe(true);
    expect(said["SBI Card"]).toEqual(["summary"]);
    expect(said["Axis"]!.every((p) => p === "balance" || p === "nothing")).toBe(true);
    expect(said["Axis"]).toContain("balance");
    expect(said["HDFC"]).toContain("rows");

    for (const card of cards) {
      const view = cardOver(card, ...ALL);
      const name = `${card.account.institution} · ${card.account.name}`;
      // every statement of the card is there, and no card is left as not read
      expect(card.statements.length, name).toBeGreaterThan(0);
      expect(card.prints, name).not.toBe("notRead");
      // the card's money lines are Spending's items of its account, to the paisa
      const ofCard = spent.items.filter((i) => i.accountId === card.account.id);
      expect([name, moneyLines(view.money).reduce((s, l) => s.plus(l.line.inr), D(0)).toFixed(2)]).toEqual([name, spendTotal(ofCard, ...ALL).toFixed(2)]);
      // a programme a statement prints is shown with that statement, and what was checked never exceeds what could be
      for (const p of view.points) {
        expect(p.statements.length, name).toBeGreaterThan(0);
        expect(p.agree, name).toBeLessThanOrEqual(p.checked);
        expect(p.printedOn, name).toBeLessThanOrEqual(p.statements.length);
      }
    }

    // a card whose statements print its earnings in rupees: they are its money back, each statement's rows adding up to it
    const rupees = cards.map((c) => ({ c, v: cardOver(c, ...ALL) })).filter(({ v }) => v.points.some((p) => p.unit === "money"));
    expect(rupees.length).toBeGreaterThan(0);
    for (const { c, v } of rupees) {
      const p = v.points.find((x) => x.unit === "money")!;
      expect([c.account.name, p.agree]).toEqual([c.account.name, p.checked]);
      expect(v.ret.printed.toFixed()).toBe(p.earned!.toFixed());
    }
    // a card whose statements print nothing of what was earned, of an issuer whose rule the app ships: worked out from it,
    // over the same purchases Spending counts; a card with no rule, or whose statements print what was earned, is not
    for (const c of cards) {
      const v = cardOver(c, ...ALL);
      const name = `${c.account.institution} · ${c.account.name}`;
      if (c.account.institution !== "American Express") {
        expect([name, v.worked]).toEqual([name, []]);
        continue;
      }
      expect([name, v.worked.map((w) => w.programme)]).toEqual([name, ["Membership Rewards"]]);
      const w = v.worked[0]!;
      expect(w.rules.map((r) => r.names.some((n) => c.products.some((p) => p.product === n)))).toEqual(w.rules.map(() => true));
      expect([name, w.total.spent.toFixed(2)]).toEqual([name, v.money.spent.toFixed(2)]);
      expect(w.total.points.gt(0), name).toBe(true);
      // never more than the rule's best rate could give
      expect(w.total.points.lte(v.money.purchases.inr.div(40).times(3)), name).toBe(true);
      expect(w.statements, name).toBe(c.statements.length);
    }
    // a card whose statements print only a balance never shows it as earned
    for (const c of cards.filter((x) => x.prints === "balance")) for (const p of cardOver(c, ...ALL).points) expect(p.balanceOnly).toBe(true);
    close();
  }, 180_000);
});
