// Opt-in: run the app's readers over a folder of masked DBS consolidated statement dumps (`*.pages.json`, see dumpInput.ts) and
// print, per year and in all, how many statements the DBS reader takes, how many add up, their rows and totals, and whether
// each statement starts from the balance the one before closed on. Prints counts, days and totals only: no narration, name or
// number.
//   DUMP_DIR=~/Documents/statements/dumps/dbs npx vitest run src/dev/dbsDumpCheck.test.ts --silent=false
//   add EACH=1 for a line per statement
import { basename } from "node:path";
import { describe, expect, it } from "vitest";
import { detectAll } from "@/core/importers/bespoke/registry";
import { dbsConsolidated } from "@/core/importers/dbs/consolidated";
import { isUnreadNote } from "@/core/importers/folder";
import { openingBalanceFromRows } from "@/core/importers/toTransactions";
import { ZERO, type Dec } from "@/core/model/decimal";
import { dumpsUnder, inputFromDump } from "./dumpInput";

const dir = process.env.DUMP_DIR?.replace(/^~/, process.env.HOME ?? "");
const each = process.env.EACH === "1";
const mask = (s: string) => s.replace(/\d{6,}/g, "#");

describe.skipIf(!dir)("the DBS reader over masked dumps", () => {
  it("takes each statement, and each adds up", async () => {
    const lines: string[] = [];
    const count = { files: 0, taken: 0, others: 0, held: 0, clean: 0, empty: 0, rows: 0, moved: 0, backwards: 0, parts: 0 };
    const types = new Map<string, number>();
    let credits = ZERO;
    let debits = ZERO;
    let creditRows = 0;
    let first = "9999-12-31";
    let last = "0000-01-01";
    const statements: { file: string; to: string; opening: Dec | null; closing: Dec | null; currency: string }[] = [];
    for (const path of dumpsUnder(dir!)) {
      count.files += 1;
      const name = mask(basename(path).replace(/\.pages\.json$/, ""));
      const input = inputFromDump(path);
      const takers = await detectAll(input);
      if (takers[0]?.parser.id !== dbsConsolidated.id) {
        count.others += 1;
        lines.push(`${name} | not taken: ${takers.map((d) => d.parser.id).join(", ") || "no reader"}`);
        continue;
      }
      count.taken += 1;
      if (takers.length > 1) lines.push(`${name} | also claimed by ${takers.slice(1).map((d) => d.parser.id).join(", ")}`);
      const r = await dbsConsolidated.parse(input, { accountCurrency: "INR" });
      const held = r.warnings.filter(isUnreadNote);
      if (held.length > 0) count.held += 1;
      else count.clean += 1;
      if (r.rows.length === 0) count.empty += 1;
      count.rows += r.rows.length;
      count.parts += r.accountHints?.length ?? 0;
      for (const [i, row] of r.rows.entries()) {
        types.set(row.type, (types.get(row.type) ?? 0) + 1);
        const credit = row.type === "DEPOSIT" || row.type === "INTEREST" || row.type === "DIVIDEND";
        if (credit) {
          credits = credits.plus(row.amount);
          creditRows += 1;
        } else debits = debits.plus(row.amount);
        const own = typeof row.raw["Transaction date"] === "string" ? row.raw["Transaction date"] : row.tradeDate;
        if (own !== row.tradeDate) count.moved += 1;
        if (own < first) first = own;
        if (own > last) last = own;
        if (i > 0 && row.tradeDate < r.rows[i - 1]!.tradeDate) count.backwards += 1;
      }
      const closing = r.checkpoints.find((c) => c.kind === "balance");
      const opening = r.rows.length > 0 ? openingBalanceFromRows(r.rows) : null;
      const hint = r.accountHints?.[0];
      statements.push({ file: name, to: r.covers?.to ?? "?", opening: opening?.balance ?? closing?.value ?? null, closing: closing?.value ?? null, currency: closing?.currency ?? "?" });
      const say = `${name} | ${r.covers?.from ?? "?"}..${r.covers?.to ?? "?"} | ${hint?.accountType ?? "?"} ${hint?.currency ?? "?"} "${hint?.name ?? "?"}" last4 ${hint?.last4 ? "printed" : "not printed"} | rows ${r.rows.length} | opening ${opening?.balance.toFixed(2) ?? "-"} closing ${closing?.value?.toFixed(2) ?? "-"}${r.warnings.map((w) => `\n      ${held.includes(w) ? "HELD" : "note"}: ${mask(w)}`).join("")}`;
      if (each || r.warnings.length > 0) lines.push(say);
    }
    // in date order, each statement starts with what the one before closed on
    statements.sort((a, b) => a.to.localeCompare(b.to));
    let breaks = 0;
    for (let i = 1; i < statements.length; i++) {
      const prev = statements[i - 1]!;
      const cur = statements[i]!;
      if (cur.opening && prev.closing && !cur.opening.eq(prev.closing)) {
        breaks += 1;
        lines.push(`  ${cur.file} starts from ${cur.opening.toFixed(2)}, the statement before (to ${prev.to}) closed on ${prev.closing.toFixed(2)}`);
      }
    }
    const sameSince = statements.findIndex((s, i) => statements.slice(i).every((x) => x.closing && s.closing && x.closing.eq(s.closing)));
    lines.push(`statements ${count.files}: taken by ${dbsConsolidated.id} ${count.taken}, not taken ${count.others}; adding up ${count.clean}, not adding up ${count.held}; with no rows ${count.empty}; accounts named ${count.parts}`);
    lines.push(`statements ${statements[0]?.to ?? "?"}..${statements.at(-1)?.to ?? "?"}, ${breaks} that do not follow on; first opening ${statements[0]?.opening?.toFixed(2) ?? "-"}, last closing ${statements.at(-1)?.closing?.toFixed(2) ?? "-"} ${statements.at(-1)?.currency ?? ""}, unchanged since the statement to ${statements[sameSince]?.to ?? "?"}`);
    lines.push(`rows ${count.rows} (${[...types].map(([t, n]) => `${t} ${n}`).join(", ")}), first dated ${first}, last ${last}; booked on the statement's first day ${count.moved}; out of date order ${count.backwards}`);
    lines.push(`credits ${creditRows} rows ${credits.toFixed(2)}, debits ${count.rows - creditRows} rows ${debits.toFixed(2)}`);
    console.log(lines.join("\n"));
    expect(count.files).toBeGreaterThan(0);
  }, 600_000);
});
