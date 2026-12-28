// Opt-in: every bank account kept in another currency than rupees, on a COPY of the database: what it is, its balance and what
// the app values it at in rupees, what Cash flow counts its rows as, and the possible transfers its rows are one side of.
// Read-only. Prints counts and totals only: no narration, name, number or single amount.
//   DB_COPY=… [AS_OF=2026-12-21] npx vitest run src/dev/foreignBankCheck.test.ts --silent=false
import { describe, it } from "vitest";
import { buildAnalytics } from "@/core/analytics";
import { cashFlow } from "@/core/cashflow";
import { creditMarks, payerMarks } from "@/core/cashflow/marks";
import { allTransferLinks } from "@/core/credits";
import { createDb } from "@/core/db/drizzle";
import { sqliteExecutor } from "@/core/db/testing";
import { ZERO } from "@/core/model/decimal";
import { loadEngineInput } from "@/core/reconcile/load";
import { suggestTransfers } from "@/core/transfers";

const file = process.env.DB_COPY;
/** A row's kind by the general words of its narration: never the words themselves. */
const entryKind = (narration: string | null): string => {
  const n = narration ?? "";
  if (/\bgiro\b/i.test(n)) return "GIRO";
  if (/debit card|point-of-sale|\bnets\b|\bpos\b/i.test(n)) return "card";
  if (/telegraphic|remittance/i.test(n)) return "remittance";
  if (/\batm\b|cash withdrawal/i.test(n)) return "cash";
  if (/funds transfer|\bfast\b|paynow/i.test(n)) return "funds transfer";
  if (/interest/i.test(n)) return "interest";
  return "other";
};

describe.skipIf(!file)("bank accounts in another currency", () => {
  it("prints", async () => {
    const exec = sqliteExecutor(file!);
    const db = createDb(exec);
    const input = await loadEngineInput(db);
    const a = buildAnalytics(input);
    const asOf = process.env.AS_OF ?? new Date().toISOString().slice(0, 10);
    const foreign = input.accounts.filter((x) => x.type === "bank" && x.currency !== "INR");
    const out: string[] = [`as of ${asOf}: ${foreign.length} bank account(s) in another currency`];
    const cf = cashFlow({ accounts: input.accounts, transactions: input.transactions, links: await allTransferLinks(db), marks: await payerMarks(db), credits: await creditMarks(db), rate: (c, d) => a.ctx.fx.rate(c, "INR", d) });
    const kindOf = new Map(cf.entries.map((e) => [e.txnId, e]));
    const unconverted = new Set(cf.unconverted.map((u) => (typeof u === "string" ? u : (u as { id: string }).id)));
    const suggestions = await suggestTransfers(db);
    const valued = a.valuedAt(asOf);
    const all = valued.reduce((s, v) => s.plus(v.assetClass === "projected" ? ZERO : (v.valueInr ?? ZERO)), ZERO);
    for (const acc of foreign) {
      const rows = input.transactions.filter((t) => t.accountId === acc.id);
      const cash = valued.filter((v) => v.position.accountId === acc.id && v.position.instrumentId === null);
      out.push(`${acc.institution} · ${acc.name}: ${acc.type}, ${acc.currency}, country ${acc.country}, ${acc.status}; ${rows.length} rows ${rows[0] ? `${rows.map((t) => t.tradeDate).sort()[0]}…${rows.map((t) => t.tradeDate).sort().at(-1)}` : ""}`);
      for (const v of cash) out.push(`  balance ${v.position.quantity.toFixed(2)} ${v.currency} = INR ${v.valueInr?.toFixed(2) ?? "no value"} (rate of ${v.fxDate ?? "-"}${v.fxStale ? ", old" : ""}${v.unpriced ? ", UNPRICED" : ""})`);
      if (cash.length === 0) out.push("  balance: nothing held");
      const by = new Map<string, { n: number; native: typeof ZERO; inr: typeof ZERO }>();
      for (const t of rows) {
        const e = kindOf.get(t.id);
        const key = `${t.type} / ${entryKind(t.narration)} → ${e ? e.kind : unconverted.has(t.id) ? "NOT CONVERTED" : "no entry"}`;
        const g = by.get(key) ?? { n: 0, native: ZERO, inr: ZERO };
        by.set(key, { n: g.n + 1, native: g.native.plus(t.amount), inr: g.inr.plus(e?.inr ?? ZERO) });
      }
      out.push("  rows by type / kind of entry → what Cash flow counts them as (rows, total in the account's currency, total in INR):");
      for (const [key, g] of [...by].sort()) out.push(`    ${key}: ${g.n}, ${g.native.toFixed(2)}, ${g.inr.toFixed(0)}`);
      // why a payer of it counts as income: the rule's own word, never the payer's name
      const ids = new Set(rows.map((t) => t.id));
      for (const p of cf.payers.filter((x) => x.counts !== "other" && x.txns.some((t) => ids.has(t.id)))) out.push(`  a payer counted as ${p.counts} (${p.why ?? "-"}): ${p.txns.filter((t) => ids.has(t.id)).length} rows here of its ${p.txns.length}`);
      const mine = suggestions.filter((s) => s.fromAccount.id === acc.id || s.toAccount.id === acc.id);
      out.push(`  possible transfers with a row of it: ${mine.length}`);
      for (const s of mine)
        out.push(`    ${s.fromAccount.institution} (${s.fromAccount.type}, ${s.fromAccount.currency}) → ${s.toAccount.institution} (${s.toAccount.type}, ${s.toAccount.currency}): ${entryKind(s.from.narration)} → ${entryKind(s.to.narration)}, days apart ${s.dayGap}, amounts ${s.amountMatch}${s.fxDeviationPct === null ? "" : ` (off the day's rate by ${s.fxDeviationPct.toFixed(2)}%)`}, score ${s.score.toFixed(3)}, ${s.confidence}`);
    }
    out.push(`net worth as of ${asOf}: INR ${all.toFixed(0)}; of it these accounts: INR ${valued.filter((v) => foreign.some((f) => f.id === v.position.accountId)).reduce((s, v) => s.plus(v.valueInr ?? ZERO), ZERO).toFixed(2)}`);
    console.log(out.join("\n"));
    exec.close();
  }, 200_000);
});
