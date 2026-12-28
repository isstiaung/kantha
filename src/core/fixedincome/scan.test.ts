import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import type { Transaction } from "@/core/db/schema";
import { D, ZERO } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { buildPositionBook } from "@/core/engine/positions";
import { adoptClosure, adoptDeposit, impliedFdRate, referenceMatches, scanDeposits, scanDepositsDetailed, scanUnassignedInterest } from "./scan";
import { rdValueOn, unitValueOn } from "./accrual";
import { serialiseTerms, termsOf } from "./terms";

let seq = 0;
function row(accountId: string, tradeDate: string, type: Transaction["type"], amount: string, narration: string): Transaction {
  return {
    id: `t${++seq}`,
    accountId,
    instrumentId: null,
    type,
    tradeDate,
    tradeAt: null,
    quantity: null,
    price: null,
    amount: D(amount),
    fees: ZERO,
    taxes: ZERO,
    currency: "INR",
    fxRateToInr: null,
    narration,
    notes: null,
    groupId: null,
    flowClass: null,
    importBatchId: null,
    sourceRowHash: null,
    raw: null,
    createdAt: "2026-01-01T00:00:00Z",
  };
}

const A = "hdfc";
const statement = [
  row(A, "2017-04-18", "WITHDRAWAL", "20000", "FD BOOKED THROUGH NET-50300012345678"),
  row(A, "2017-09-08", "WITHDRAWAL", "1500", "IB RD OPENING DR-50400098765432"),
  row(A, "2017-10-10", "WITHDRAWAL", "1500", "50400098765432- RD INSTALLMENT-OCT 2017"),
  row(A, "2017-11-10", "WITHDRAWAL", "1500", "50400098765432- RD INSTALLMENT-NOV 2017"),
  row(A, "2018-07-05", "DEPOSIT", "20000", "IB FD PREMAT PRINCIPAL-50300012345678"),
  row(A, "2018-07-05", "DEPOSIT", "1654", "IB FD PREMAT INT PAID-50300012345678"),
  row(A, "2018-09-08", "DEPOSIT", "4575", "MATURED RD. TRANSFER CR 50400098765432"),
  row(A, "2020-06-18", "WITHDRAWAL", "1", "POS 411111XXXXXX1111 SAMPLE STORE"),
  row(A, "2023-06-21", "WITHDRAWAL", "100000", "FD THROUGH MOBILE-50300055555555:A N OTHER"),
  row(A, "2024-06-21", "DEPOSIT", "107200", "PRIN AND INT AUTO_REDEEM 50300055555555"),
  row(A, "2025-03-27", "WITHDRAWAL", "50000", "FD BOOKED THROUGH NET-50300077777777"),
];

describe("scanDeposits", () => {
  it("groups bookings, instalments and closures by deposit number and derives the terms", () => {
    const found = scanDeposits(statement);
    expect(found.map((c) => [c.reference, c.kind, c.closedDate])).toEqual([
      ["50300012345678", "fd", "2018-07-05"],
      ["50400098765432", "rd", "2018-09-08"],
      ["50300055555555", "fd", "2024-06-21"],
      ["50300077777777", "fd", null],
    ]);
    const fd1 = found[0]!;
    expect(fd1.principal.toFixed()).toBe("20000");
    expect(fd1.maturityAmount?.toFixed()).toBe("20000");
    expect(fd1.interestTotal.toFixed()).toBe("1654");
    expect(fd1.impliedRatePct?.toNumber()).toBeGreaterThan(6);
    expect(fd1.impliedRatePct?.toNumber()).toBeLessThan(7.5);

    const rd = found[1]!;
    expect(rd.instalment?.toFixed()).toBe("1500");
    expect(rd.months).toBe(3);
    expect(rd.principal.toFixed()).toBe("4500");
    expect(rd.interestTotal.toFixed()).toBe("75");
    expect(rd.impliedRatePct).not.toBeNull();

    const combined = found[2]!;
    expect(combined.interestTotal.toFixed()).toBe("7200"); // principal + interest paid together
    expect(combined.impliedRatePct?.toNumber()).toBeCloseTo(7.02, 0);

    const open = found[3]!;
    expect(open.maturityAmount).toBeNull();
    expect(open.impliedRatePct).toBeNull();
  });

  it("implied FD rate inverts quarterly compounding", () => {
    // 1,00,000 at 7% quarterly for exactly one year = 1,07,186
    expect(impliedFdRate(D(100000), D("107186"), D(1))?.toNumber()).toBeCloseTo(7, 1);
    expect(impliedFdRate(D(100000), D(100000), D("0.01"))).toBeNull();
  });

  it("RD accrual compounds each instalment from its own date and prices per rupee", () => {
    const t = termsOf({ kind: "fd", identifiers: { kind: "rd", instalment: "5000", months: "12", rate: "7", startDate: "2024-01-10", maturityDate: "2025-01-10", compounding: "quarterly", payout: "cumulative" } })!;
    expect(t.kind).toBe("rd");
    expect(t.principal.toFixed()).toBe("60000");
    expect(unitValueOn(t, "2024-01-09").toFixed()).toBe("1");
    const mid = rdValueOn(t, "2024-07-10");
    expect(mid.toNumber()).toBeGreaterThan(35000); // 7 instalments paid plus a little interest
    expect(mid.toNumber()).toBeLessThan(35800);
    const end = rdValueOn(t, "2025-01-10");
    expect(end.toNumber()).toBeGreaterThan(62000);
    expect(end.toNumber()).toBeLessThan(62600);
  });
});

describe("adoptDeposit", () => {
  it("retypes the statement rows in place so cash is unchanged and the holding closes with the interest as its gain", async () => {
    const { db } = await testDb();
    const account = await repo.createAccount(db, { name: "Savings", institution: "HDFC Bank", type: "bank", currency: "INR", country: "IN", status: "active", openedAt: null, closedAt: null, identifiers: {}, notes: null });
    const ids: string[] = [];
    for (const r of statement.slice(0, 7)) {
      const { id: _id, createdAt: _c, ...input } = r;
      ids.push((await repo.createTransaction(db, { ...input, accountId: account.id })).id);
    }
    const all = (await repo.listTransactions(db, { accountId: account.id }, { limit: 100, offset: 0 })).rows;
    const cashBefore = all.reduce((s, t) => s.plus(t.type === "DEPOSIT" ? t.amount : t.amount.neg()), ZERO);

    const found = scanDeposits(all);
    const fd = found.find((c) => c.reference === "50300012345678")!;
    const result = await adoptDeposit(db, fd, { issuer: "HDFC Bank" });
    expect(result.retyped).toBe(3);
    expect(result.priceRows).toBeGreaterThan(400);

    const after = (await repo.listTransactions(db, { accountId: account.id }, { limit: 100, offset: 0 })).rows;
    const book = buildPositionBook(after);
    const cash = book.positions().find((p) => p.instrumentId === null && p.accountId === account.id)!;
    expect(cash.quantity.toFixed()).toBe(cashBefore.toFixed());
    const holding = book.positions().find((p) => p.instrumentId === result.instrument.id)!;
    expect(holding.quantity.toFixed()).toBe("0"); // matured
    expect(holding.realizedNative.toFixed()).toBe("0"); // principal came back as principal; the 1,654 is an INTEREST row on the instrument
    const interest = after.find((t) => t.type === "INTEREST" && t.instrumentId === result.instrument.id);
    expect(interest?.amount.toFixed()).toBe("1654");

    // scanning again shows it as adopted, not offered twice
    expect(scanDeposits(after).find((c) => c.reference === "50300012345678")?.adopted).toBe(true);
    void ids;
  });
});

describe("scanUnassignedInterest", () => {
  it("collects consolidated quarterly interest credits that carry no deposit number", () => {
    const rows = [
      row(A, "2023-07-01", "INTEREST", "3912", "INTEREST PAID TILL 30-JUN-2023"),
      row(A, "2023-10-01", "INTEREST", "5174", "INTEREST PAID TILL 30-SEP-2023"),
      row(A, "2023-10-02", "INTEREST", "10", "CREDIT INTEREST CAPITALISED"),
    ];
    expect(scanUnassignedInterest(rows).map((t) => t.amount.toFixed())).toEqual(["3912", "5174"]);
  });
});

describe("renewal chaining", () => {
  const rows = [
    row(A, "2020-02-14", "WITHDRAWAL", "9000", "RD THROUGH MOBILE-50400000000021 :A N OTHER"),
    ...Array.from({ length: 11 }, (_, i) => row(A, `${2020 + Math.floor((2 + i) / 12)}-${String(((2 + i) % 12) + 1).padStart(2, "0")}-14`, "WITHDRAWAL", "9000", `50400000000021- RD INSTALLMENT-M${i}`)),
    row(A, "2022-01-21", "DEPOSIT", "115635", "IB FD PREMAT PRINCIPAL-50300000000022"),
    row(A, "2022-01-21", "INTEREST", "2030", "IB FD PREMAT INT PAID-50300000000022"),
    row(A, "2022-01-21", "DEPOSIT", "999999", "IB FD PREMAT PRINCIPAL-50300033330000"), // too big to be the RD: stays an orphan
  ];

  it("emits the RD and the FD it became as two legs with an estimated handover, and keeps unpaired closures as orphans", () => {
    const scan = scanDepositsDetailed(rows);
    expect(scan.candidates.map((c) => c.reference)).toEqual(["50400000000021", "50300000000022"]);
    const rd = scan.candidates[0]!;
    expect(rd.kind).toBe("rd");
    expect(rd.renewedInto).toBe("50300000000022");
    expect(rd.closureEstimated).toBe(true);
    expect(rd.closedDate).toBe("2021-08-14"); // of the tenures, 18 months gives the two legs believable rates closest to each other
    expect(rd.maturityAmount?.toFixed()).toBe("115635");
    expect(rd.interestTotal.toFixed()).toBe("7635");
    expect(rd.impliedRatePct?.toNumber()).toBeGreaterThan(6);
    expect(rd.impliedRatePct?.toNumber()).toBeLessThan(7.5);
    const fd = scan.candidates[1]!;
    expect(fd.kind).toBe("fd");
    expect(fd.renewedFrom).toBe("50400000000021");
    expect(fd.startDate).toBe("2021-08-14");
    expect(fd.closedDate).toBe("2022-01-21");
    expect(fd.principal.toFixed()).toBe("115635");
    expect(fd.interestTotal.toFixed()).toBe("2030");
    expect(fd.impliedRatePct?.toNumber()).toBeGreaterThan(3);
    expect(fd.impliedRatePct?.toNumber()).toBeLessThan(4.5);
    expect(scan.orphans.map((o) => o.reference)).toEqual(["50300033330000"]);
  });

  it("adopting either leg books both: the handover nets to zero cash and each leg closes on its own", async () => {
    const { db } = await testDb();
    const account = await repo.createAccount(db, { name: "Savings", institution: "HDFC Bank", type: "bank", currency: "INR", country: "IN", status: "active", openedAt: null, closedAt: null, identifiers: {}, notes: null });
    for (const r of rows) {
      const { id: _id, createdAt: _c, ...input } = r;
      await repo.createTransaction(db, { ...input, accountId: account.id });
    }
    const before = (await repo.listTransactions(db, { accountId: account.id }, { limit: 100, offset: 0 })).rows;
    const cashBefore = before.reduce((s, t) => s.plus(["DEPOSIT", "INTEREST"].includes(t.type) ? t.amount : t.amount.neg()), ZERO);
    const scan = scanDepositsDetailed(before);
    const fdLeg = scan.candidates.find((c) => c.renewedFrom)!;
    const rdLeg = scan.candidates.find((c) => c.renewedInto)!;
    const result = await adoptDeposit(db, fdLeg, { issuer: "HDFC Bank" }, rdLeg); // from the second leg on purpose
    expect(result.partner).toBeDefined();

    const after = (await repo.listTransactions(db, { accountId: account.id }, { limit: 100, offset: 0 })).rows;
    const book = buildPositionBook(after);
    const cash = book.positions().find((p) => p.instrumentId === null && p.accountId === account.id)!;
    expect(cash.quantity.toFixed()).toBe(cashBefore.toFixed());
    const positions = book.positions().filter((p) => p.instrumentId !== null);
    expect(positions).toHaveLength(2);
    expect(positions.every((p) => p.quantity.isZero())).toBe(true); // both matured
    const handovers = after.filter((t) => t.groupId?.startsWith("renewal:"));
    expect(handovers.map((t) => [t.type, t.amount.toFixed(), t.tradeDate]).sort()).toEqual([
      ["BUY", "115635", "2021-08-14"],
      ["MATURITY", "115635", "2021-08-14"],
    ]);
    const rdInst = book.positions().find((p) => p.instrumentId === result.partner!.instrument.id)!;
    expect(rdInst.realizedNative.toFixed()).toBe("7635"); // RD gain realised at the handover
    expect(scanDepositsDetailed(after).candidates.every((c) => c.adopted)).toBe(true);
  });
});

describe("known deposits", () => {
  it("matches a masked printed number and books on the existing instrument with its printed terms", async () => {
    const { db } = await testDb();
    const account = await repo.createAccount(db, { name: "Savings", institution: "Axis Bank", type: "bank", currency: "INR", country: "IN", status: "active", openedAt: null, closedAt: null, identifiers: {}, notes: null });
    const booking = statement.find((r) => r.narration?.includes("50300077777777"))!;
    const { id: _id, createdAt: _c, ...input } = booking;
    await repo.createTransaction(db, { ...input, accountId: account.id });
    const printed = await repo.createInstrument(db, {
      kind: "fd",
      name: "FD 77777 · Axis Bank",
      symbol: "FD-77777",
      isin: null,
      exchange: null,
      currency: "INR",
      assetClass: "debt",
      subClass: "FD",
      geography: "india",
      liquidity: "locked",
      identifiers: serialiseTerms({ kind: "fd", principal: D(50000), rate: D("7.25"), startDate: "2025-03-27", maturityDate: "2026-03-27", compounding: "quarterly", payout: "cumulative", reference: "50300XXXX77777", unit: "deposit" }),
      priceSource: "accrual",
      manualValued: true,
      notes: null,
    });
    const all = (await repo.listTransactions(db, { accountId: account.id }, { limit: 100, offset: 0 })).rows;
    const [c] = scanDeposits(all, [printed]);
    expect(c!.known?.instrumentId).toBe(printed.id);
    expect(c!.known?.ratePct.toFixed()).toBe("7.25");
    expect(c!.adopted).toBe(false);
    const result = await adoptDeposit(db, c!, {});
    expect(result.instrument.id).toBe(printed.id);
    const t = termsOf(result.instrument)!;
    expect(t.rate.toFixed()).toBe("7.25");
    expect(t.maturityDate).toBe("2026-03-27");
    expect(t.reference).toBe("50300077777777");
    expect((await repo.listInstruments(db)).filter((i) => i.kind === "fd")).toHaveLength(1);
  });
  it("masked numbers match digit for digit outside the mask", () => {
    expect(referenceMatches("50300077777777", "50300XXXX77777")).toBe(true);
    expect(referenceMatches("50300077777777", "50300XXXX77778")).toBe(false);
    expect(referenceMatches("50300077777777", "5030XXXX77777")).toBe(false);
    expect(referenceMatches("50300077777777", "50300077777777")).toBe(true);
    expect(referenceMatches("50300077777777", "50300077777778")).toBe(false);
  });
});

const AX = "axis";
const axisStatement = [
  row(AX, "2019-01-24", "WITHDRAWAL", "85000", "FIXED DEPOSIT VIA NET BANKING (123456789)"),
  row(AX, "2019-01-24", "WITHDRAWAL", "45000", "INB-TD/913012345678901/A N OTHER"),
  row(AX, "2019-01-24", "WITHDRAWAL", "2000", "INB-RD/913012345678902/A N OTHER"),
  row(AX, "2019-02-24", "WITHDRAWAL", "2000", "DEBIT VIA SI TO- RD/913012345678902/A N OTHER"),
  row(AX, "2019-03-24", "WITHDRAWAL", "2000", "DEBIT VIA SI-TRFR TO 913012345678902,TRF TO RD (D12345678)"),
  row(AX, "2019-04-24", "WITHDRAWAL", "2000", "RD/913012345678902/A N OTHER"),
  row(AX, "2020-07-24", "DEPOSIT", "94186", "TD TO A N OTHER 913012345678903"),
  row(AX, "2020-07-24", "DEPOSIT", "8270", "MBB-RD/913012345678902/24-07-2020/A N OTHER"),
  row(AX, "2022-01-24", "DEPOSIT", "55089", "MBB-TD/913012345678901/24-01-2022/A N OTHER"),
];

describe("Axis narrations", () => {
  it("reads Axis bookings, instalments and closures", () => {
    const scan = scanDepositsDetailed(axisStatement.filter((r) => !/NET BANKING|TD TO/.test(r.narration ?? "")));
    expect(scan.orphans).toEqual([]);
    expect(scan.candidates.map((c) => [c.reference, c.kind, c.bookings.length, c.closedDate, c.maturityAmount?.toFixed()])).toEqual([
      ["913012345678901", "fd", 1, "2022-01-24", "55089"],
      ["913012345678902", "rd", 4, "2020-07-24", "8270"],
    ]);
    const fd = scan.candidates[0]!;
    expect(fd.impliedRatePct?.toFixed(1)).toBe("6.8");
  });

  it("ties a booking without a number to its printed deposit by date and principal, and to its closure by number", async () => {
    const { db } = await testDb();
    const printed = await repo.createInstrument(db, {
      kind: "fd",
      name: "FD 78903 · Axis Bank",
      symbol: "FD-78903",
      isin: null,
      exchange: null,
      currency: "INR",
      assetClass: "debt",
      subClass: "FD",
      geography: "india",
      liquidity: "locked",
      identifiers: serialiseTerms({ kind: "fd", principal: D(85000), rate: D("6.9"), startDate: "2019-01-24", maturityDate: "2020-07-24", compounding: "quarterly", payout: "cumulative", reference: "91301XXXXX78903", unit: "deposit" }),
      priceSource: "accrual",
      manualValued: true,
      notes: null,
    });
    const scan = scanDepositsDetailed(axisStatement, [printed]);
    expect(scan.orphans).toEqual([]);
    const c = scan.candidates.find((x) => x.known)!;
    expect(c.reference).toBe("913012345678903");
    expect(c.known?.instrumentId).toBe(printed.id);
    expect(c.closedDate).toBe("2020-07-24");
    expect(c.renewedInto).toBeUndefined();
    expect(c.impliedRatePct?.toFixed(1)).toBe("6.9");
    expect(scan.candidates.filter((x) => x.renewedFrom)).toEqual([]);
  });
});

describe("late closures", () => {
  it("an older Axis closure ('TO FOR <number>') is read, and when its deposit is already booked and open it is offered as that deposit's closure", async () => {
    const { db } = await testDb();
    const account = await repo.createAccount(db, { name: "Savings", institution: "Axis Bank", type: "bank", currency: "INR", country: "IN", status: "active", openedAt: null, closedAt: null, identifiers: {}, notes: null });
    const rows = [
      row(account.id, "2019-01-24", "WITHDRAWAL", "85000", "FIXED DEPOSIT VIA NET BANKING (123456789)"),
      row(account.id, "2020-07-24", "DEPOSIT", "94186", "TO FOR 913012345678903"),
    ];
    for (const r of rows) {
      const { id: _id, createdAt: _c, ...input } = r;
      await repo.createTransaction(db, { ...input });
    }
    const printed = await repo.createInstrument(db, {
      kind: "fd", name: "FD 78903 · Axis Bank", symbol: "FD-78903", isin: null, exchange: null, currency: "INR", assetClass: "debt", subClass: "FD", geography: "india", liquidity: "locked",
      identifiers: serialiseTerms({ kind: "fd", principal: D(85000), rate: D("6.9"), startDate: "2019-01-24", maturityDate: "2020-07-24", compounding: "quarterly", payout: "cumulative", reference: "91301XXXXX78903", unit: "deposit" }),
      priceSource: "accrual", manualValued: true, notes: null,
    });
    // the user adds the deposit before the closure narration is known to the scanner: book it open
    let all = (await repo.listTransactions(db, { accountId: account.id }, { limit: 100, offset: 0 })).rows;
    const open = scanDepositsDetailed(all.filter((t) => t.type === "WITHDRAWAL"), [printed]).candidates[0]!;
    expect(open.known?.instrumentId).toBe(printed.id);
    await adoptDeposit(db, open, {});
    // now the closure is recognised: it names the booked, still-open deposit
    all = (await repo.listTransactions(db, { accountId: account.id }, { limit: 100, offset: 0 })).rows;
    const scan = scanDepositsDetailed(all, await repo.listInstruments(db));
    expect(scan.candidates[0]!.adopted).toBe(true);
    expect(scan.candidates[0]!.closedDate).toBeNull();
    expect(scan.orphans).toHaveLength(1);
    expect(scan.orphans[0]!.closes?.instrumentId).toBe(printed.id);
    expect(scan.candidates.some((c) => c.renewedInto)).toBe(false);
    const r = await adoptClosure(db, scan.orphans[0]!, printed.id);
    expect(r.retyped).toBe(1);
    all = (await repo.listTransactions(db, { accountId: account.id }, { limit: 100, offset: 0 })).rows;
    const book = buildPositionBook(all);
    expect(book.positions().find((p) => p.instrumentId === printed.id)!.quantity.toFixed()).toBe("0");
    expect(scanDepositsDetailed(all, await repo.listInstruments(db)).candidates[0]!.closedDate).toBe("2020-07-24");
  });
});

describe("late closures under the same number", () => {
  it("an added RD whose closure credit is recognised later is offered that credit as its closure", async () => {
    const { db } = await testDb();
    const account = await repo.createAccount(db, { name: "Savings", institution: "Axis Bank", type: "bank", currency: "INR", country: "IN", status: "active", openedAt: null, closedAt: null, identifiers: {}, notes: null });
    const rows = [
      row(account.id, "2019-08-05", "WITHDRAWAL", "2000", "DEBIT VIA SI TO- RD/913012345678902/A N OTHER"),
      row(account.id, "2019-09-05", "WITHDRAWAL", "2000", "DEBIT VIA SI TO- RD/913012345678902/A N OTHER"),
      row(account.id, "2021-02-05", "DEPOSIT", "4130", "TO FOR 913012345678902"),
    ];
    for (const r of rows) {
      const { id: _id, createdAt: _c, ...input } = r;
      await repo.createTransaction(db, { ...input });
    }
    let all = (await repo.listTransactions(db, { accountId: account.id }, { limit: 100, offset: 0 })).rows;
    const open = scanDepositsDetailed(all.filter((t) => t.type === "WITHDRAWAL")).candidates[0]!;
    await adoptDeposit(db, open, { ratePct: D(7), maturityDate: "2021-02-05" });
    all = (await repo.listTransactions(db, { accountId: account.id }, { limit: 100, offset: 0 })).rows;
    const scan = scanDepositsDetailed(all, await repo.listInstruments(db));
    expect(scan.candidates[0]!.adopted).toBe(true);
    expect(scan.orphans).toHaveLength(1);
    expect(scan.orphans[0]!.closes?.name).toContain("RD");
    await adoptClosure(db, scan.orphans[0]!, scan.orphans[0]!.closes!.instrumentId);
    all = (await repo.listTransactions(db, { accountId: account.id }, { limit: 100, offset: 0 })).rows;
    const pos = buildPositionBook(all).positions().find((p) => p.instrumentId !== null)!;
    expect(pos.quantity.toFixed()).toBe("0");
    expect(scanDepositsDetailed(all, await repo.listInstruments(db)).orphans).toEqual([]);
  });
});

describe("Canara narrations", () => {
  it("reads a term deposit funded from the savings account, which the statement then never mentions again", () => {
    const CN = "canara";
    // one term-deposit account, three deposits in it: a later row's trailing ":2" or ":3" tells them apart
    const scan = scanDepositsDetailed([
      row(CN, "2020-01-13", "WITHDRAWAL", "8000", "TD1234567890123 TD. Payin Casa Xfer.:"),
      row(CN, "2020-06-23", "WITHDRAWAL", "12000", "TD1234567890123 TD. Payin Casa Xfer.:2"),
      row(CN, "2021-02-03", "WITHDRAWAL", "9500", "TD1234567890123 TD. Payin Casa Xfer.:3"),
      row(CN, "2021-08-17", "WITHDRAWAL", "312.5", "SAMPLESTOREINDIAPRIVAMUMBAIIN-17/08/21 10:15:30"),
    ]);
    expect(scan.orphans).toEqual([]);
    expect(scan.candidates.map((c) => [c.reference, c.kind, c.principal.toFixed(), c.startDate, c.closedDate, c.bookings.length])).toEqual([
      ["1234567890123-1", "fd", "8000", "2020-01-13", null, 1],
      ["1234567890123-2", "fd", "12000", "2020-06-23", null, 1],
      ["1234567890123-3", "fd", "9500", "2021-02-03", null, 1],
    ]);
  });
});
