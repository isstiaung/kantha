import { describe, it, expect } from "vitest";
import { checkpointFromRows, toNewTransactions } from "./toTransactions";
import { hashRows } from "./hash";
import { applyMapping, suggestMapping } from "./generic/mapping";
import { parseFile } from "./generic/parseFile";
import { fixtureBytes } from "./generic/fixtures";
import { D } from "@/core/model/decimal";
import type { CanonicalRow } from "./types";

function row(p: Partial<CanonicalRow> & { tradeDate: string }): CanonicalRow {
  return { type: "DEPOSIT", amount: D(1), fees: D(0), taxes: D(0), currency: "INR", rowIndex: 0, raw: {}, ...p };
}

describe("toNewTransactions", () => {
  it("fills the insert shape from hdfc_like rows", async () => {
    const grid = parseFile(fixtureBytes("hdfc_like.csv"), "hdfc_like.csv");
    const rows = applyMapping(grid, suggestMapping(grid, { accountType: "bank", currency: "INR" }), { accountType: "bank" }).rows;
    const hashes = await hashRows("generic", "acct-1", rows);
    let n = 0;
    const txns = toNewTransactions(
      rows.map((r, i) => ({ row: r, hash: hashes[i]! })),
      { accountId: "acct-1", importBatchId: "batch-1", now: "2024-05-01T00:00:00.000Z", makeId: () => `t${++n}` },
    );
    expect(txns).toHaveLength(12);
    expect(txns[0]).toMatchObject({
      id: "t1", accountId: "acct-1", instrumentId: null, type: "WITHDRAWAL", tradeDate: "2024-04-01",
      quantity: null, price: null, currency: "INR", narration: "UPI-GROCERY MART-grocery@upi-UPI-409112345678-PAYMENT",
      importBatchId: "batch-1", sourceRowHash: hashes[0], createdAt: "2024-05-01T00:00:00.000Z",
    });
    expect(txns[0]?.amount.toFixed()).toBe("1250");
    expect(txns[0]?.fees.toFixed()).toBe("0");
    expect(txns[0]?.taxes.toFixed()).toBe("0");
    // the source row's cells, and its place in its day as printed: the balance before it and after it
    expect(txns[0]?.raw).toEqual({ ...rows[0]?.raw, printedBalance: { before: rows[0]!.balance!.plus(1250).toFixed(), after: rows[0]!.balance!.toFixed() } });
    expect(new Set(txns.map((t) => t.id)).size).toBe(12);
  });

  it("resolves instruments through instrumentIdFor", () => {
    const r = row({ tradeDate: "2024-04-01", type: "BUY", quantity: D(10), price: D("1500.5"), instrumentRef: { symbol: "INFY" } });
    const [t] = toNewTransactions([{ row: r, hash: "h" }], {
      accountId: "a", importBatchId: "b", now: "n", makeId: () => "id",
      instrumentIdFor: (ref) => (ref.symbol === "INFY" ? "inst-infy" : null),
    });
    expect(t).toMatchObject({ instrumentId: "inst-infy", type: "BUY" });
    expect(t?.quantity?.toFixed()).toBe("10");
    expect(t?.price?.toFixed()).toBe("1500.5");
  });
});

describe("checkpointFromRows", () => {
  it("picks the balance of the last row on the latest date (chronological statement)", () => {
    const rows = [
      row({ tradeDate: "2024-04-01", balance: D(100) }),
      row({ tradeDate: "2024-04-03", balance: D(200) }),
      row({ tradeDate: "2024-04-03", balance: D(250) }),
      row({ tradeDate: "2024-04-02", balance: D(150) }), // out of order, still not the latest
    ];
    expect(checkpointFromRows(rows)).toEqual({ date: "2024-04-03", balance: D(250) });
  });

  it("handles newest-first statements by taking the first row of the latest date", () => {
    const rows = [
      row({ tradeDate: "2024-04-03", balance: D(250) }),
      row({ tradeDate: "2024-04-03", balance: D(200) }),
      row({ tradeDate: "2024-04-01", balance: D(100) }),
    ];
    expect(checkpointFromRows(rows)).toEqual({ date: "2024-04-03", balance: D(250) });
  });

  it("a row without a balance in the middle is passed over; rows after the last printed balance move it; null when no row has one", () => {
    expect(checkpointFromRows([row({ tradeDate: "2024-04-02" }), row({ tradeDate: "2024-04-03", balance: D(7) })])).toEqual({
      date: "2024-04-03", balance: D(7),
    });
    // newest first, and the newest row prints no balance: the closing balance is the last printed one and that row (a deposit
    // of 1), so the next statement's opening balance joins it (period.test.ts has the account-closing case)
    expect(checkpointFromRows([row({ tradeDate: "2024-04-05" }), row({ tradeDate: "2024-04-03", balance: D(7) })])).toEqual({
      date: "2024-04-05", balance: D(8),
    });
    expect(checkpointFromRows([row({ tradeDate: "2024-04-05" })])).toBeNull();
    expect(checkpointFromRows([])).toBeNull();
  });

  it("works on the HDFC-like fixture", () => {
    const grid = parseFile(fixtureBytes("hdfc_like.csv"), "hdfc_like.csv");
    const rows = applyMapping(grid, suggestMapping(grid, { accountType: "bank", currency: "INR" }), { accountType: "bank" }).rows;
    expect(checkpointFromRows(rows)?.date).toBe("2024-04-30");
    expect(checkpointFromRows(rows)?.balance.toFixed()).toBe("151912.44");
  });
});
