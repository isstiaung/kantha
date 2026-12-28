// Opt-in: import a folder of statements into an account of a COPY of a real database, the way the
// app's Import page does (bespoke parser per file, hashed rows, per-file closing balance, opening
// plug, holding checkpoints, instruments, late instalments, statement-gap adjustments, reported
// income, period supersede), then print Reconcile. Mutates the copy only.
//   DB_COPY=/path/copy.sqlite STATEMENT_DIR=~/statements ACCOUNT_NAME=… npx vitest run src/dev/importFolder.test.ts --reporter=verbose
// Options: ACCOUNT_CREATE=broker ACCOUNT_INSTITUTION=… (create the account when missing);
//          MIRROR=1 (afterwards create the missing counterparts of one-sided transfers, like Transfers → Create all)
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadMigrationsFromDisk, sqliteExecutor } from "@/core/db/testing";
import { runMigrations } from "@/core/db/migrate";
import { createDb } from "@/core/db/drizzle";
import { applyPrintedTerms, isFixedIncomeKind, linkLateBookings, rebuildAccrualPrices } from "@/core/fixedincome";
import { attributeReportedIncome, overdueReportedIncome } from "@/core/income";
import { reconstructHoldings } from "@/core/holdings/reconstruct";
import { checkpointFromRows, detectAll, hashRows, instrumentIdLookup, openingBalanceFromRows, partitionByHash, resolveInstruments, type BespokeParser } from "@/core/importers";
import { statementChain } from "@/core/importers/chain";
import { commitImport, featuresOf, supersedeOverlappingImports } from "@/core/importers/commit";
import { adjustToStatementCheckpoints } from "@/core/importers/opening";
import { LIABILITY_ACCOUNT_TYPES, type AccountType } from "@/core/model/enums";
import { dataHealth, reconcileAccounts } from "@/core/reconcile";
import * as repo from "@/core/repo";
import { mirrorAll } from "@/core/transfers";

const file = process.env.DB_COPY;
const dir = process.env.STATEMENT_DIR;
const accountName = process.env.ACCOUNT_NAME;
const mask = (s: string) => s.replace(/\d{5,}/g, "#");
describe.skipIf(!file || !dir || !accountName)("import a folder into a db copy", () => {
  it("imports like the app", async () => {
    const exec = sqliteExecutor(file!);
    await runMigrations(exec, loadMigrationsFromDisk()); // the app does this on open; a copy taken before a migration needs it too
    const db = createDb(exec);
    let account = (await repo.listAccounts(db)).find((a) => a.name === accountName);
    if (!account && process.env.ACCOUNT_CREATE) {
      account = await repo.createAccount(db, { name: accountName!, institution: process.env.ACCOUNT_INSTITUTION ?? accountName!, type: process.env.ACCOUNT_CREATE as AccountType, currency: process.env.ACCOUNT_CURRENCY ?? "INR", country: "IN", identifiers: process.env.ACCOUNT_NAMES ? { narrationNames: process.env.ACCOUNT_NAMES } : {} });
    }
    if (!account) throw new Error(`no account named ${accountName}`);
    const root = dir!.replace(/^~/, process.env.HOME ?? "");
    const names = readdirSync(root).filter((n) => /\.(pdf|xlsx?|csv)$/i.test(n)).sort();
    const out: string[] = [];
    type Parsed = { name: string; parser: BespokeParser; result: Awaited<ReturnType<BespokeParser["parse"]>>; bytes: Uint8Array };
    const parsed: Parsed[] = [];
    for (const name of names) {
      const bytes = new Uint8Array(readFileSync(join(root, name)));
      const best = (await detectAll({ filename: name, bytes })).filter((d) => d.confidence >= 0.5).sort((a, b) => b.confidence - a.confidence)[0];
      if (!best) {
        out.push(`${name}: no parser`);
        continue;
      }
      const result = await best.parser.parse({ filename: name, bytes }, { accountCurrency: account.currency });
      parsed.push({ name, parser: best.parser, result, bytes });
    }
    const liability = { liability: LIABILITY_ACCOUNT_TYPES.has(account.type) };
    const chain = statementChain(parsed.map((p) => ({ name: p.name, rows: p.result.rows })), liability);
    out.push(`chain: ${chain.links.length} statements, ${chain.breaks.length} break(s)${chain.breaks.some((b) => b.overlap) ? " (overlaps: no gap adjustments)" : ""}`);
    const earliest = [...parsed].filter((p) => p.result.rows.length > 0).sort((a, b) => (a.result.rows[0]!.tradeDate < b.result.rows[0]!.tradeDate ? -1 : 1))[0];
    let inserted = 0;
    let incomeReported = 0;
    const bySource = new Map<string, number>();
    for (const p of parsed) {
      const source = p.parser.id;
      if (p.result.period) {
        const gone = await supersedeOverlappingImports(db, { source, accountId: account.id, period: p.result.period });
        if (gone.length) out.push(`${p.name}: replaced ${gone.map((g) => g.filename).join(", ")}`);
      }
      const hashes = await hashRows(source, account.id, p.result.rows);
      const existing = await repo.existingHashes(db, hashes);
      const { fresh } = partitionByHash(p.result.rows, hashes, existing);
      const refs = p.result.instrumentsSeen;
      const before = new Set((await repo.listInstruments(db)).map((i) => i.id));
      const hints = new Map<string, { segment?: string; exchange?: string }>();
      for (const r of p.result.rows) {
        if (!r.instrumentRef) continue;
        const key = `${r.instrumentRef.isin ?? ""}|${r.instrumentRef.symbol ?? ""}|${r.instrumentRef.name ?? ""}`;
        if (hints.has(key)) continue;
        const segment = typeof r.raw.segment === "string" ? r.raw.segment : undefined;
        const exchange = typeof r.raw.exchange === "string" ? r.raw.exchange : undefined;
        if (segment || exchange) hints.set(key, { ...(segment ? { segment } : {}), ...(exchange ? { exchange } : {}) });
      }
      const resolved = await resolveInstruments(db, refs, source, { hintFor: (ref) => hints.get(`${ref.isin ?? ""}|${ref.symbol ?? ""}|${ref.name ?? ""}`) ?? {} });
      const lookup = instrumentIdLookup(resolved);
      const byId = new Map([...resolved.values()].map((i) => [i.id, i]));
      for (const ref of refs) {
        const id = lookup(ref);
        const inst = id ? byId.get(id) : undefined;
        if (inst && before.has(inst.id) && ref.terms && isFixedIncomeKind(inst.kind)) await applyPrintedTerms(db, inst, ref.terms);
      }
      const holdings = p.result.checkpoints.filter((c) => c.kind === "holding").map((c) => ({ date: c.date, instrumentId: c.instrumentRef ? lookup(c.instrumentRef) : null, quantity: c.quantity ?? null, value: c.value ?? null, currency: c.currency }));
      const fromParser = p.result.checkpoints.filter((c) => c.kind === "balance" && c.value !== undefined).sort((a, b) => (a.date < b.date ? 1 : -1))[0];
      const checkpoint = fromParser && fromParser.value ? { date: fromParser.date, balance: fromParser.value } : checkpointFromRows(p.result.rows);
      const extraBalanceCheckpoints = p.result.checkpoints.filter((c) => c.kind === "balance" && c.value !== undefined && c.date !== checkpoint?.date).map((c) => ({ date: c.date, balance: c.value! }));
      const lots = (p.result.lots ?? []).map((l) => ({ instrumentId: lookup(l.instrumentRef), ...(l.instrumentRef.symbol ? { symbol: l.instrumentRef.symbol } : {}), ...(l.instrumentRef.isin ? { isin: l.instrumentRef.isin } : {}), section: l.section, entryDate: l.entryDate, exitDate: l.exitDate, quantity: l.quantity, buyValue: l.buyValue, sellValue: l.sellValue }));
      const reportedIncome = (p.result.reportedIncome ?? []).map((r) => ({ kind: r.kind, date: r.date, instrumentId: lookup(r.instrumentRef), ...(r.instrumentRef.symbol ? { symbol: r.instrumentRef.symbol } : {}), ...(r.instrumentRef.isin ? { isin: r.instrumentRef.isin } : {}), ...(r.quantity ? { quantity: r.quantity } : {}), ...(r.perUnit ? { perUnit: r.perUnit } : {}), amount: r.amount, currency: r.currency }));
      let opening = null;
      if (p === earliest) {
        const implied = openingBalanceFromRows(p.result.rows, liability);
        if (implied && !implied.balance.isZero()) {
          const prior = await repo.listTransactions(db, { accountId: account.id, to: implied.firstRowDate }, { limit: 1, offset: 0 });
          if (prior.total === 0) opening = implied;
        }
      }
      const newBalance = checkpoint ? !(await repo.hasBalanceCheckpoint(db, account.id, checkpoint.date, checkpoint.balance)) : false;
      if (fresh.length === 0 && holdings.length === 0 && refs.length === 0 && reportedIncome.length === 0 && lots.length === 0 && !newBalance) continue;
      const r = await commitImport(db, { source, accountId: account.id, currency: account.currency, filename: p.name, sha256: p.name, storedPath: null, params: { ...(p.result.period ? { period: p.result.period } : {}), features: featuresOf(p.result) }, fresh, checkpoint, extraBalanceCheckpoints, opening, holdingCheckpoints: holdings, reportedIncome, lots, instrumentIdFor: lookup });
      inserted += r.inserted;
      incomeReported += r.incomeReported;
      bySource.set(source, (bySource.get(source) ?? 0) + r.inserted);
      // like the page: series anchored after the month-end values landed
      for (const h of holdings) if (h.instrumentId) await rebuildAccrualPrices(db, (await repo.getInstrument(db, h.instrumentId))!);
    }
    out.push(`inserted ${inserted} rows (${[...bySource].map(([s, n]) => `${s}: ${n}`).join(", ")}), ${incomeReported} reported income lines`);
    await linkLateBookings(db);
    if (process.env.MIRROR) {
      const n = await mirrorAll(db);
      out.push(`mirrored ${n} one-sided transfers`);
    }
    const matched = await attributeReportedIncome(db);
    out.push(`matched ${matched.length} reported income lines to bank credits`);
    if (account.type === "broker") {
      const rc = await reconstructHoldings(db, account.id);
      out.push(`reconstructed ${rc.created} acquisitions (${rc.fromLots} from sold lots, ${rc.fromIncome} from income quantities, ${rc.fromSplits} from splits)`);
      for (const l of rc.lines.slice(0, Number(process.env.SHOW_RECON ?? 12))) out.push(`  ${l}`);
    }
    for (const m of matched.slice(0, Number(process.env.SHOW_MATCHES ?? 8))) out.push(mask(`  ${m.reported.kind} ${m.reported.symbol} ${m.reported.date} ${m.reported.amount.toFixed()} → bank ${m.txn.tradeDate} ${m.txn.amount.toFixed()} tds ${m.taxes.toFixed()} "${(m.txn.narration ?? "").slice(0, 40)}"`));
    const overdue = await overdueReportedIncome(db, new Date().toISOString().slice(0, 10));
    out.push(`overdue (unmatched past the window): ${overdue.length}`);
    for (const r of overdue.slice(0, Number(process.env.SHOW_OVERDUE ?? 12))) out.push(`  ${r.kind} ${r.symbol} ${r.date} ${r.amount.toFixed()}`);
    for (const r of await reconcileAccounts(db)) {
      if (r.account.id !== account.id) continue;
      out.push(`reconcile before adjusting ${r.account.name} [${r.status}]: ${r.lines.map((l) => `${l.status} ${l.date} stmt ${l.statement.toFixed()} engine ${l.engine?.toFixed() ?? "-"}`).join("; ")}`);
    }
    if (chain.breaks.length > 0 && !chain.breaks.some((b) => b.overlap)) {
      const adj = await adjustToStatementCheckpoints(db, account.id);
      out.push(mask(`gaps: ${adj.map((x) => `${x.amount.toFixed()} on ${x.date}`).join(", ") || "none"}`));
    }
    for (const r of await reconcileAccounts(db)) {
      if (r.account.id !== account.id) continue;
      out.push(`reconcile ${r.account.name} [${r.status}]: ${r.lines.map((l) => `${l.status} ${l.date} stmt ${l.statement.toFixed()} engine ${l.engine?.toFixed() ?? "-"}`).join("; ")}`);
    }
    const health = (await dataHealth(db)).filter((h) => h.accountId === account.id || h.kind === "unmatched_income" || h.kind === "ledger_warning");
    out.push(`health (this account): ${health.length}`);
    for (const h of health.slice(0, 15)) out.push(`  ${h.severity} ${h.kind}: ${h.title}${h.detail ? ` — ${h.detail.slice(0, 160)}` : ""}`);
    console.log(out.join("\n"));
    exec.close();
    expect(parsed.length).toBeGreaterThan(0);
  }, 600_000);
});
