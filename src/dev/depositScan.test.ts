// Opt-in: run the deposit scanner over a COPY of a real database and print what it finds (digits masked).
//   DB_COPY=/path/to/copy.sqlite npx vitest run src/dev/depositScan.test.ts --reporter=verbose
import { describe, expect, it } from "vitest";
import { sqliteExecutor } from "@/core/db/testing";
import { createDb } from "@/core/db/drizzle";
import * as repo from "@/core/repo";
import { scanDepositsDetailed } from "@/core/fixedincome";

const file = process.env.DB_COPY;
describe.skipIf(!file)("deposit scan on a db copy", () => {
  it("lists candidates", async () => {
    const exec = sqliteExecutor(file!);
    const db = createDb(exec);
    const txns = await repo.allTransactions(db);
    const scan = scanDepositsDetailed(txns);
    const found = scan.candidates;
    const lines = found.map((c) =>
      `${c.kind.toUpperCase()} …${c.reference.slice(-4)} start ${c.startDate} ${c.closedDate ? `closed ${c.closedDate}` : "open"} principal ${c.principal.toFixed()} back ${c.maturityAmount?.toFixed() ?? "-"} interest ${c.interestTotal.toFixed()} rate ${c.impliedRatePct?.toFixed() ?? "-"} bookings ${c.bookings.length} principalCredits ${c.principalCredits.length} interestCredits ${c.interestCredits.length}${c.adopted ? " ADOPTED" : ""}${c.renewedInto ? ` → renewed into …${c.renewedInto.slice(-4)} (handover estimated)` : ""}${c.renewedFrom ? ` ← from …${c.renewedFrom.slice(-4)}` : ""}`,
    );
    console.log(`transactions: ${txns.length}\ncandidates: ${found.length}\n${lines.join("\n")}\norphans: ${scan.orphans.map((o) => `…${o.reference.slice(-4)} ${o.date} ${o.principal.toFixed()}`).join("; ") || "none"}`);
    exec.close();
    expect(txns.length).toBeGreaterThan(0);
  });
});
