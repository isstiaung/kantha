// Opt-in: on a COPY of a real database, do what the app would do after today's changes and show the result:
// import a deposit summary (STATEMENT_FILE, optional), close booked deposits with the closure credits the
// scanner now recognises, rebuild every deposit's accrual series (anchored to printed values), then print
// the Reconcile lines and health issues. Mutates the copy only.
//   DB_COPY=/path/copy.sqlite [STATEMENT_FILE=~/Desktop/summary.pdf] npx vitest run src/dev/healAndCheck.test.ts --reporter=verbose
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { describe, expect, it } from "vitest";
import { sqliteExecutor } from "@/core/db/testing";
import { createDb } from "@/core/db/drizzle";
import { adoptClosure, applyPrintedTerms, rebuildAccrualPrices, scanDepositsDetailed } from "@/core/fixedincome";
import { adjustToStatementCheckpoints, writeOffOnClose } from "@/core/importers/opening";
import { detectAll, instrumentIdLookup, resolveInstruments } from "@/core/importers";
import { dataHealth, reconcileAccounts } from "@/core/reconcile";
import * as repo from "@/core/repo";

const file = process.env.DB_COPY;
const mask = (s: string) => s.replace(/\d{5,}/g, "#");
describe.skipIf(!file)("heal and check on a db copy", () => {
  it("runs", async () => {
    const exec = sqliteExecutor(file!);
    const db = createDb(exec);
    const out: string[] = [];
    if (process.env.STATEMENT_FILE) {
      const path = process.env.STATEMENT_FILE.replace(/^~/, process.env.HOME ?? "");
      const bytes = new Uint8Array(readFileSync(path));
      const best = (await detectAll({ filename: basename(path), bytes })).sort((a, b) => b.confidence - a.confidence)[0]!;
      const r = await best.parser.parse({ filename: basename(path), bytes }, { accountCurrency: "INR" });
      const before = new Set((await repo.listInstruments(db)).map((i) => i.id));
      const resolved = await resolveInstruments(db, r.instrumentsSeen, best.parser.id);
      const lookup = instrumentIdLookup(resolved);
      const byId = new Map([...resolved.values()].map((i) => [i.id, i]));
      let changed = 0;
      for (const s of r.instrumentsSeen) {
        const id = lookup(s);
        const inst = id ? byId.get(id) : undefined;
        if (inst && before.has(inst.id) && s.terms && (await applyPrintedTerms(db, inst, s.terms))) changed++;
      }
      out.push(`summary ${best.parser.id}: ${r.instrumentsSeen.length} deposits, terms replaced on ${changed}`);
    }
    const txns = await repo.allTransactions(db);
    const instruments = await repo.listInstruments(db);
    const scan = scanDepositsDetailed(txns, instruments);
    for (const o of scan.orphans) {
      if (!o.closes) {
        out.push(mask(`orphan …${o.reference.slice(-4)} ${o.date} ${o.principal.toFixed()}: no open deposit carries this number`));
        continue;
      }
      const r = await adoptClosure(db, o, o.closes.instrumentId);
      out.push(mask(`closed ${o.closes.name} with the ${o.date} credit (${r.retyped} row(s))`));
    }
    let rebuilt = 0;
    for (const i of await repo.listInstruments(db)) if (i.kind === "fd" || i.kind === "bond") rebuilt += (await rebuildAccrualPrices(db, i)) > 0 ? 1 : 0;
    out.push(`accrual series rebuilt for ${rebuilt} deposits (anchored to printed values where present)`);
    // ADJUST=1: accept the bank's figures where the ledger cannot reach them; CLOSE="<account name>:<date>": write the balance off
    if (process.env.ADJUST) {
      for (const r of await reconcileAccounts(db)) {
        if (!r.lines.some((l) => l.basis === "cash" && l.status !== "ok")) continue;
        const adj = await adjustToStatementCheckpoints(db, r.account.id);
        out.push(mask(`adjusted ${r.account.institution} · ${r.account.name}: ${adj.map((x) => `${x.amount.toFixed()} on ${x.date}`).join(", ") || "nothing"}`));
      }
    }
    if (process.env.CLOSE) {
      const [name, date] = process.env.CLOSE.split(":");
      const acc = (await repo.listAccounts(db)).find((a) => a.name === name);
      if (acc && date) {
        const w = await writeOffOnClose(db, acc.id, date);
        out.push(`closed ${acc.name} on ${date}: ${w ? `${w.amount.toFixed()} ${w.currency} written off` : "balance already zero"}`);
      }
    }
    for (const r of await reconcileAccounts(db)) {
      out.push(mask(`account ${r.account.institution} · ${r.account.name} [${r.status}]`));
      for (const l of r.lines) if (l.status !== "ok") out.push(mask(`    ${l.status} ${l.instrumentName ?? l.basis} ${l.date} statement ${l.statement.toFixed()} engine ${l.engine?.toFixed() ?? "-"} diff ${l.diff?.toFixed() ?? "-"}${l.note ? ` (${l.note})` : ""}`));
    }
    const issues = await dataHealth(db);
    out.push(`health issues: ${issues.length}`);
    for (const i of issues) if (i.kind !== "unmatched_transfer") out.push(mask(`    [${i.severity}] ${i.kind}: ${i.title}`));
    out.push(`    unmatched transfers: ${issues.filter((i) => i.kind === "unmatched_transfer").length}`);
    console.log(out.join("\n"));
    exec.close();
    expect(true).toBe(true);
  });
});
