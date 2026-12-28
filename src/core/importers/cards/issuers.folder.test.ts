// Statements of several issuers' cards in one folder. Each goes into its own issuer's account, also for an issuer
// whose statement prints no usable number (SBI Card) while other cards, named by their products ("… Card"), are there.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import * as repo from "@/core/repo";
import { planFolder, runFolderPlan, RunPasswords, sameInstitution } from "../folder";

const FIXTURES = join(process.cwd(), "fixtures");
const read = async (p: string) => new Uint8Array(readFileSync(p));
const entries = (files: string[]) => files.map((f) => ({ path: join(FIXTURES, f), relPath: f }));

describe("cards of several issuers in a folder", () => {
  it("an issuer is told by its own name, never by the word card in another card's product name", () => {
    const card = (institution: string, name: string) => ({ institution, name, type: "credit_card" as const });
    expect(sameInstitution("SBI Card", card("SBI Card", "Credit card"))).toBe(true);
    for (const other of [card("American Express", "Platinum Card"), card("Axis", "MY ZONE CREDIT CARD"), card("ICICI", "Amazon Pay Credit Card")]) expect([other.name, sameInstitution("SBI Card", other)]).toEqual([other.name, false]);
    expect(sameInstitution("HDFC Bank", card("HDFC", "Marriott Bonvoy"))).toBe(true);
    expect(sameInstitution("American Express", card("American Express", "Platinum Card"))).toBe(true);
  });

  it("every statement goes into its issuer's account; three months of one issuer make one account", async () => {
    const { db } = await testDb();
    const files = ["cards/amex_charge_like.pdf", "cards/axis_myzone_like.pdf", "cards/hdfc_newer_like.pdf", "cards/icici_card_like.pdf", "cards/sbi_card_like.pdf", "cards/sbi_card_credit_like.pdf", "cards/sbi_card_empty_like.pdf"];
    const plan = await planFolder(db, entries(files), { read, passwords: new RunPasswords(async () => null) });
    const r = await runFolderPlan(db, plan.lines, { read });
    expect(r).toMatchObject({ done: 7, failed: [] });
    const accounts = (await repo.listAccounts(db)).filter((a) => a.type === "credit_card");
    const batches = await repo.listImportBatches(db);
    const perIssuer = new Map<string, { accounts: number; files: number }>();
    for (const a of accounts) {
      const e = perIssuer.get(a.institution) ?? { accounts: 0, files: 0 };
      perIssuer.set(a.institution, { accounts: e.accounts + 1, files: e.files + batches.filter((b) => b.accountId === a.id).length });
    }
    expect([...perIssuer].sort(([x], [y]) => x.localeCompare(y))).toEqual([
      ["American Express", { accounts: 1, files: 1 }],
      ["Axis", { accounts: 1, files: 1 }],
      ["HDFC", { accounts: 1, files: 1 }],
      ["ICICI", { accounts: 1, files: 1 }],
      ["SBI Card", { accounts: 1, files: 3 }],
    ]);
  }, 120_000);
});
