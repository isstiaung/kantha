// Cross-area detection matrix: every fixture is claimed by exactly its own parser, and
// nothing claims the generic bank/card fixtures.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { FIXED_INCOME_PARSERS } from "./fixedincome";
import { RETIREMENT_PARSERS } from "./retirement";
import { CARD_PARSERS } from "./cards";
import type { BespokeParser, ParseInput } from "./bespoke/types";

const ALL: readonly BespokeParser[] = [...FIXED_INCOME_PARSERS, ...RETIREMENT_PARSERS, ...CARD_PARSERS];

const OWNERS: Record<string, string> = {
  "fixedincome/holdings_like.csv": "fixed_income_holdings",
  "retirement/epfo_passbook_like.xlsx": "epfo_passbook",
  "retirement/epfo_passbook_like.pdf": "epfo_passbook",
  "retirement/nps_protean_like.csv": "nps_protean_statement",
  "retirement/nps_protean_like.pdf": "nps_protean_statement",
  "retirement/canara_ppf_like.pdf": "canara_ppf",
  "retirement/canara_ppf_unknown_like.pdf": "canara_ppf",
  "cards/amex_charge_like.pdf": "amex_card_pdf",
  "cards/amex_credit_like.pdf": "amex_card_pdf",
  "cards/amex_misread_like.pdf": "amex_card_pdf",
  "cards/amex_renumbered_like.pdf": "amex_card_pdf",
  "cards/sbi_card_like.pdf": "sbi_card_pdf",
  "cards/sbi_card_credit_like.pdf": "sbi_card_pdf",
  "cards/sbi_card_empty_like.pdf": "sbi_card_pdf",
  "cards/sbi_card_misread_like.pdf": "sbi_card_pdf",
  "cards/icici_card_like.pdf": "icici_card_pdf",
  "cards/icici_credit_like.pdf": "icici_card_pdf",
  "cards/icici_empty_like.pdf": "icici_card_pdf",
  "cards/icici_misread_like.pdf": "icici_card_pdf",
  "cards/axis_myzone_like.pdf": "axis_card_pdf",
  "cards/axis_privilege_like.pdf": "axis_card_pdf",
  "cards/axis_quiet_like.pdf": "axis_card_pdf",
  "cards/axis_unsummed_like.pdf": "axis_card_pdf",
  "cards/axis_misread_like.pdf": "axis_card_pdf",
  "cards/hdfc_older_like.pdf": "hdfc_card_pdf",
  "cards/hdfc_older_first_like.pdf": "hdfc_card_pdf",
  "cards/hdfc_newer_like.pdf": "hdfc_card_pdf",
  "cards/hdfc_newer_credit_like.pdf": "hdfc_card_pdf",
  "cards/hdfc_newer_empty_like.pdf": "hdfc_card_pdf",
  "cards/hdfc_misread_like.pdf": "hdfc_card_pdf",
};

function input(rel: string): ParseInput {
  const filename = rel.split("/").pop()!;
  return { filename, bytes: new Uint8Array(readFileSync(join(process.cwd(), "fixtures", rel))) };
}

async function scores(i: ParseInput): Promise<[string, number][]> {
  return Promise.all(ALL.map(async (p) => [p.id, await p.detect(i)] as [string, number]));
}

describe("detection matrix", () => {
  it("has unique parser ids across areas", () => {
    expect(new Set(ALL.map((p) => p.id)).size).toBe(ALL.length);
  });

  for (const [rel, owner] of Object.entries(OWNERS)) {
    it(`${rel} is claimed only by ${owner}`, async () => {
      const s = await scores(input(rel));
      const mine = s.find(([id]) => id === owner)!;
      expect(mine[1]).toBeGreaterThanOrEqual(0.5);
      for (const [id, score] of s) {
        if (id === owner) continue;
        expect(score, `${id} on ${rel}`).toBeLessThan(mine[1]);
        expect(score, `${id} on ${rel}`).toBeLessThanOrEqual(0.3);
      }
    });
  }

  it("claims none of the generic bank/card fixtures", async () => {
    const generic = readdirSync(join(process.cwd(), "fixtures", "generic")).map((f) => `generic/${f}`);
    const pdfs = ["hdfc/hdfc_savings_like.pdf"];
    for (const rel of [...generic, ...pdfs]) {
      const s = await scores(input(rel));
      for (const [id, score] of s) expect(score, `${id} on ${rel}`).toBeLessThan(0.5);
    }
  });

  it("never throws on an unreadable file", async () => {
    const junk: ParseInput = { filename: "junk.pdf", bytes: new Uint8Array([0x25, 0x50, 0x44, 0x46, 1, 2, 3]) };
    for (const p of ALL) expect(await p.detect(junk)).toBe(0);
  });
});
