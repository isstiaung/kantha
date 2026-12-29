// Deterministic sample data for UI work and screenshots. Never run against real data.
import type { Db } from "@/core/db/drizzle";
import { D } from "@/core/model/decimal";
import { benchmarkInstrumentInput } from "@/core/analytics/benchmarkChoice";
import { createFixedIncomeHolding } from "@/core/fixedincome/book";
import { addDays, daysBetween, eachMonthEnd, type IsoDate } from "@/core/model/dates";
import * as repo from "@/core/repo";
import { confirmTransfer } from "@/core/transfers";
import type { FxRate, Instrument, Price } from "@/core/db/schema";

/** Tiny seeded PRNG so the demo is identical every run. */
function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

function monthStart(iso: IsoDate, day: number): IsoDate {
  return `${iso.slice(0, 7)}-${String(day).padStart(2, "0")}`;
}

/** The first day of the month `back` months before the day's own. */
function monthsBefore(day: IsoDate, back: number): IsoDate {
  const at = Number(day.slice(0, 4)) * 12 + Number(day.slice(5, 7)) - 1 - back;
  return `${Math.floor(at / 12)}-${String((at % 12) + 1).padStart(2, "0")}-01`;
}

/**
 * 34 months of made-up life up to `end`, its last prices of that very day. The dev server keeps one fixed end, so its pages look the
 * same every run; the online demo ends today, so nothing on it is ever old.
 */
export async function seedDemo(db: Db, end: IsoDate = "2026-10-25"): Promise<void> {
  if ((await repo.listAccounts(db)).length > 0) throw new Error("Database is not empty; refusing to seed");
  const rand = rng(42);
  const start = monthsBefore(end, 33);
  const dayBefore = addDays(start, -1);
  const months = eachMonthEnd(start, end);

  const bank = await repo.createAccount(db, { name: "Savings ••0001", institution: "State Bank of India", type: "bank", currency: "INR", country: "IN", openedAt: "2018-01-01" });
  const zerodha = await repo.createAccount(db, { name: "Demat", institution: "Zerodha", type: "broker", currency: "INR", country: "IN" });
  const us = await repo.createAccount(db, { name: "US Stocks", institution: "Interactive Brokers", type: "broker", currency: "USD", country: "US" });
  const card = await repo.createAccount(db, { name: "Credit card ••0002", institution: "ICICI Bank", type: "credit_card", currency: "INR", country: "IN" });
  const epf = await repo.createAccount(db, { name: "EPF", institution: "EPFO", type: "epf", currency: "INR", country: "IN" });

  const infy = await repo.createInstrument(db, { kind: "equity", name: "Infosys", symbol: "INFY", isin: "INE009A01021", exchange: "NSE", currency: "INR", assetClass: "equity", subClass: "India direct", geography: "india", identifiers: { yahoo: "INFY.NS" } });
  const nifty = await repo.createInstrument(db, { kind: "etf", name: "Nippon Nifty 50 BeES", symbol: "NIFTYBEES", exchange: "NSE", currency: "INR", assetClass: "equity", subClass: "India ETF", geography: "india", identifiers: { yahoo: "NIFTYBEES.NS" } });
  const flexi = await repo.createInstrument(db, { kind: "mf", name: "UTI Flexi Cap Fund – Direct Growth", currency: "INR", assetClass: "equity", subClass: "Flexi cap MF", geography: "india", identifiers: { amfi: "120662" } });
  const gold = await repo.createInstrument(db, { kind: "etf", name: "Nippon Gold BeES", symbol: "GOLDBEES", exchange: "NSE", currency: "INR", assetClass: "gold", subClass: "Gold ETF", geography: "india" });
  const aapl = await repo.createInstrument(db, { kind: "equity", name: "Apple Inc.", symbol: "AAPL", exchange: "NASDAQ", currency: "USD", assetClass: "equity", subClass: "US direct", geography: "us", identifiers: { yahoo: "AAPL" } });
  // what Returns compares the portfolio with; its prices follow the Nifty fund's
  const niftyIndex = await repo.createInstrument(db, benchmarkInstrumentInput("nifty50"));

  const txns: repo.TransactionInput[] = [];
  const t = (x: Omit<repo.TransactionInput, "fees" | "taxes"> & { fees?: repo.TransactionInput["fees"]; taxes?: repo.TransactionInput["taxes"] }) =>
    txns.push({ fees: D(0), taxes: D(0), ...x });

  /** A transfer between two own accounts, linked once both rows are in, as Transfers' confirm does. */
  const pairs: [out: number, into: number][] = [];
  const linkLastTwo = () => pairs.push([txns.length - 2, txns.length - 1]);

  // opening balances
  t({ accountId: bank.id, type: "OPENING_BALANCE", tradeDate: dayBefore, amount: D(412_350), currency: "INR", narration: "Opening balance" });
  t({ accountId: zerodha.id, instrumentId: infy.id, type: "OPENING_BALANCE", tradeDate: dayBefore, quantity: D(40), amount: D(52_000), currency: "INR" });

  // prices / fx – drifting upward with noise from month to month, and straight between, every few days so that none is ever old
  const priceRows: Price[] = [];
  const fxRows: FxRate[] = [];
  const pendingValuations: Promise<unknown>[] = [];
  const walk = (start: number, drift: number, vol: number) => {
    let p = start;
    return () => {
      p = p * (1 + drift + (rand() - 0.5) * vol);
      return p;
    };
  };
  const pInfy = walk(1550, 0.006, 0.08), pNifty = walk(240, 0.008, 0.05), pFlexi = walk(68, 0.009, 0.04), pGold = walk(55, 0.012, 0.04), pAapl = walk(185, 0.007, 0.07);
  let usd = 83.1;

  let last: { date: IsoDate; usd: number; epf: number; px: number[] } | null = null;
  const seriesTo = (date: IsoDate, usdNow: number, epfNow: number, now: readonly (readonly [inst: Instrument, price: number, currency: string])[]) => {
    const px = now.map(([, p]) => p);
    const from = last ?? { date: dayBefore, usd: usdNow, epf: epfNow, px };
    const days = daysBetween(from.date, date);
    for (let d = last ? 1 : 0; d <= days; d++) {
      if (d % 5 !== 0 && d !== days) continue;
      const at = (a: number, b: number) => a + ((b - a) * d) / days;
      const day = addDays(from.date, d);
      const rate = at(from.usd, usdNow);
      pendingValuations.push(repo.addValuation(db, { accountId: epf.id, date: day, value: D(at(from.epf, epfNow).toFixed(0)), currency: "INR", note: "EPFO passbook" }));
      fxRows.push({ base: "USD", quote: "INR", date: day, rate: D(rate.toFixed(4)), source: "demo" });
      now.forEach(([inst, p, currency], k) => priceRows.push({ instrumentId: inst.id, date: day, price: D(at(from.px[k]!, p).toFixed(4)), currency, source: "demo" }));
    }
    last = { date, usd: usdNow, epf: epfNow, px };
  };

  months.forEach((m, i) => {
    usd = usd * (1 + 0.0015 + (rand() - 0.5) * 0.01);
    const px = { infy: pInfy(), nifty: pNifty(), flexi: pFlexi(), gold: pGold(), aapl: pAapl() };
    seriesTo(m, usd, 1_480_000 + i * 11_000, [[infy, px.infy, "INR"], [nifty, px.nifty, "INR"], [flexi, px.flexi, "INR"], [gold, px.gold, "INR"], [aapl, px.aapl, "USD"], [niftyIndex, px.nifty * 90, "INR"]]);

    // salary in, spending out, card cycle
    t({ accountId: bank.id, type: "DEPOSIT", tradeDate: monthStart(m, 1), amount: D(285_000), currency: "INR", narration: `NEFT CR-DEMO0000001-ACME TECHNOLOGIES PVT LTD-DEMO USER-DEMON${m.replace(/-/g, "")}` });
    for (let k = 0; k < 6; k++) {
      t({ accountId: bank.id, type: "WITHDRAWAL", tradeDate: monthStart(m, 3 + k * 4), amount: D((1200 + rand() * 9000).toFixed(2)), currency: "INR", narration: `UPI-${["SAMPLE KITCHEN", "SAMPLE GROCERS", "CITY CABS", "AMAZON", "CITY POWER", "SAMPLE CAFE"][k]}-${m.replace(/-/g, "")}${k}`, flowClass: "outflow" });
    }
    const cardSpend = 38_000 + rand() * 20_000;
    for (let k = 0; k < 4; k++) t({ accountId: card.id, type: "CARD_SPEND", tradeDate: monthStart(m, 2 + k * 6), amount: D((cardSpend / 4).toFixed(2)), currency: "INR", narration: ["SAMPLE AIRLINES", "SAMPLE HOTELS", "SAMPLE BOOKS", "FLIPKART"][k] });
    if (i > 0) {
      const pay = D((36_000 + rand() * 20_000).toFixed(2));
      t({ accountId: bank.id, type: "WITHDRAWAL", tradeDate: monthStart(m, 15), amount: pay, currency: "INR", narration: "CREDIT CARD PAYMENT ICICI" });
      t({ accountId: card.id, type: "CARD_PAYMENT", tradeDate: monthStart(m, 16), amount: pay, currency: "INR", narration: "PAYMENT RECEIVED - THANK YOU" });
      linkLastTwo();
    }

    // SIP + lumpsum into Zerodha
    t({ accountId: bank.id, type: "WITHDRAWAL", tradeDate: monthStart(m, 5), amount: D(60_000), currency: "INR", narration: "ZERODHA BROKING LTD" });
    t({ accountId: zerodha.id, type: "DEPOSIT", tradeDate: monthStart(m, 5), amount: D(60_000), currency: "INR", narration: "Funds added" });
    linkLastTwo();
    t({ accountId: zerodha.id, instrumentId: nifty.id, type: "BUY", tradeDate: monthStart(m, 6), quantity: D(100), price: D(px.nifty.toFixed(2)), amount: D((100 * px.nifty).toFixed(2)), fees: D(12.5), taxes: D(2.4), currency: "INR" });
    t({ accountId: zerodha.id, instrumentId: flexi.id, type: "BUY", tradeDate: monthStart(m, 6), quantity: D((25_000 / px.flexi).toFixed(3)), price: D(px.flexi.toFixed(4)), amount: D(25_000), currency: "INR" });
    if (i % 3 === 0) t({ accountId: zerodha.id, instrumentId: gold.id, type: "BUY", tradeDate: monthStart(m, 7), quantity: D(150), price: D(px.gold.toFixed(2)), amount: D((150 * px.gold).toFixed(2)), fees: D(8), currency: "INR" });
    if (i % 6 === 2) t({ accountId: bank.id, instrumentId: infy.id, type: "DIVIDEND", tradeDate: monthStart(m, 20), amount: D(40 * 18), taxes: D(0), currency: "INR", narration: "ACH C- INFOSYS LTD DIV", flowClass: "income" });

    // quarterly remittance to the US broker, buy AAPL
    if (i % 3 === 1) {
      const usdAmt = 1200;
      t({ accountId: bank.id, type: "WITHDRAWAL", tradeDate: monthStart(m, 10), amount: D((usdAmt * usd * 1.01).toFixed(2)), fees: D(500), currency: "INR", narration: "OUTWARD REMITTANCE INTERACTIVE BROKERS LRS" });
      t({ accountId: us.id, type: "DEPOSIT", tradeDate: monthStart(m, 12), amount: D(usdAmt), currency: "USD", narration: "Funds received", fxRateToInr: D(usd.toFixed(4)) });
      linkLastTwo();
      t({ accountId: us.id, instrumentId: aapl.id, type: "BUY", tradeDate: monthStart(m, 13), quantity: D((usdAmt / px.aapl).toFixed(4)), price: D(px.aapl.toFixed(2)), amount: D(usdAmt), currency: "USD", fxRateToInr: D(usd.toFixed(4)) });
    }
  });

  // the last month stops at `end`; a transfer that arrives after it has not left yet either
  const future = new Set(txns.flatMap((x, i) => (x.tradeDate > end ? [i] : [])));
  for (const [out, into] of pairs) if (future.has(into)) future.add(out);
  const ids = new Map<number, string>();
  for (const [i, x] of txns.entries()) if (!future.has(i)) ids.set(i, (await repo.createTransaction(db, x)).id);
  for (const [out, into] of pairs) if (!future.has(out)) await confirmTransfer(db, { fromTxnId: ids.get(out)!, toTxnId: ids.get(into)!, madeBy: "you" });
  await Promise.all(pendingValuations);
  await repo.upsertPrices(db, priceRows);
  await repo.upsertFxRates(db, fxRows);

  // an FD opened about a year before the end, with two more to run, and something to save for
  await createFixedIncomeHolding(db, {
    accountId: bank.id,
    name: "SBI FD, 36 months",
    booking: "buy",
    terms: { kind: "fd", principal: D(500_000), rate: D("6.75"), startDate: monthStart(monthsBefore(end, 12), 12), maturityDate: monthStart(monthsBefore(end, -24), 12), compounding: "quarterly", payout: "cumulative", issuer: "State Bank of India", unit: "deposit" },
  });
  const goal = await repo.createGoal(db, { name: "Down payment on a flat", targetAmount: D(7_500_000), targetDate: monthsBefore(end, -60), expectedReturnPct: D(10) });
  await repo.addGoalLink(db, { goalId: goal.id, instrumentId: nifty.id, allocationPct: D(100) });
  await repo.addGoalLink(db, { goalId: goal.id, instrumentId: flexi.id, allocationPct: D(100) });
}
