// Opt-in: run the app's card readers over a folder of masked statement dumps (`*.pages.json`, see dumpInput.ts) and print, for
// each statement, the reader that takes it, what it read and whether that reaches the statement's own totals; then whether each
// card's statements follow on from one another. Prints figures and dates only: no narration, name or number.
//   DUMP_DIR=~/Documents/statements/dumps/cards npx vitest run src/dev/cardDumpCheck.test.ts --silent=false
//   add QUIET=1 for the totals and the statements with something to say only
import { basename } from "node:path";
import { describe, expect, it } from "vitest";
import { PARSERS } from "@/core/importers/bespoke/registry";
import type { BespokeParser, ParseInput } from "@/core/importers/bespoke/types";
import { isUnreadNote } from "@/core/importers/folder";
import { ZERO, type Dec } from "@/core/model/decimal";
import { openingBalanceFromRows } from "@/core/importers/toTransactions";
import { dumpsUnder, inputFromDump } from "./dumpInput";

const dir = process.env.DUMP_DIR?.replace(/^~/, process.env.HOME ?? "");
const quiet = process.env.QUIET === "1";
const mask = (s: string) => s.replace(/\d{6,}/g, "#");

/** The readers that take the file, best first. One that opens the PDF its own way finds no PDF here and is passed over. */
async function detectAll(input: ParseInput): Promise<{ parser: BespokeParser; confidence: number }[]> {
  const out: { parser: BespokeParser; confidence: number }[] = [];
  for (const parser of PARSERS) {
    const confidence = await parser.detect(input).catch(() => 0);
    if (confidence > 0) out.push({ parser, confidence });
  }
  return out.sort((a, b) => b.confidence - a.confidence);
}

describe.skipIf(!dir)("card readers over masked dumps", () => {
  it("reads each statement and checks it", async () => {
    const lines: string[] = [];
    const byCard = new Map<string, { file: string; from: string; to: string; opening: Dec | null; closing: Dec | null }[]>();
    const count = { files: 0, noReader: 0, held: 0, clean: 0 };
    for (const path of dumpsUnder(dir!)) {
      count.files += 1;
      const name = mask(basename(path).replace(/\.pages\.json$/, ""));
      const input = inputFromDump(path);
      const best = (await detectAll(input))[0];
      if (!best) {
        count.noReader += 1;
        lines.push(`${name} | no reader`);
        continue;
      }
      try {
        const r = await best.parser.parse(input, { accountCurrency: "INR" });
        const held = r.warnings.filter(isUnreadNote);
        if (held.length > 0) count.held += 1;
        else count.clean += 1;
        const sum = (types: string[]) => r.rows.filter((x) => types.includes(x.type)).reduce((a, x) => a.plus(x.amount), ZERO);
        const closing = r.checkpoints.filter((c) => c.kind === "balance").sort((a, b) => (a.date < b.date ? 1 : -1))[0];
        const opening = r.rows.length > 0 ? openingBalanceFromRows(r.rows, { liability: true }) : null;
        const hint = r.accountHints?.[0];
        const card = `${hint?.institution ?? "?"} ${hint?.last4 ?? "?"}`;
        const say = `${name} | ${best.parser.id} ${best.confidence} | card ${hint?.last4 ?? "?"} ${hint?.name ?? ""} | ${r.covers?.from ?? "?"}..${r.covers?.to ?? "?"} | rows ${r.rows.length} | spend ${sum(["CARD_SPEND"]).toFixed(2)} fees ${sum(["FEE"]).toFixed(2)} credits ${sum(["CARD_PAYMENT"]).toFixed(2)} | opening ${opening?.balance.toFixed(2) ?? "-"} closing ${closing?.value?.toFixed(2) ?? "-"}${r.warnings.map((w) => `\n      ${held.includes(w) ? "HELD" : "note"}: ${mask(w)}`).join("")}`;
        if (!quiet || r.warnings.length > 0) lines.push(say);
        if (r.covers && closing?.value) byCard.set(card, [...(byCard.get(card) ?? []), { file: name, from: r.covers.from, to: r.covers.to, opening: opening?.balance ?? closing.value, closing: closing.value }]);
      } catch (e) {
        count.held += 1;
        lines.push(`${name} | ${best.parser.id} | THREW ${mask(e instanceof Error ? e.message : String(e))}`);
      }
    }
    // each card's statements in date order: one starts with what the one before ended on, the day after it
    for (const [card, list] of byCard) {
      list.sort((a, b) => a.to.localeCompare(b.to));
      let breaks = 0;
      for (let i = 1; i < list.length; i++) {
        const prev = list[i - 1]!;
        const cur = list[i]!;
        if (cur.opening && prev.closing && !cur.opening.eq(prev.closing)) {
          breaks += 1;
          lines.push(`  ${card}: ${cur.file} starts owing ${cur.opening.toFixed(2)}, the statement before (to ${prev.to}) ended owing ${prev.closing.toFixed(2)}`);
        }
      }
      lines.push(`card ${card}: ${list.length} statements ${list[0]!.from}..${list[list.length - 1]!.to}, ${breaks} that do not follow on`);
    }
    lines.push(`files ${count.files}: adding up ${count.clean}, not adding up ${count.held}, no reader ${count.noReader}`);
    console.log(lines.join("\n"));
    expect(count.files).toBeGreaterThan(0);
  }, 600_000);
});
