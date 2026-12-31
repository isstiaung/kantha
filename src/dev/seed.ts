// Deterministic sample data for UI work and screenshots. Never run against real data.
import type { Db } from "@/core/db/drizzle";
import { D } from "@/core/model/decimal";
import { benchmarkInstrumentInput } from "@/core/analytics/benchmarkChoice";
import { createFixedIncomeHolding } from "@/core/fixedincome/book";
import { addDays, daysBetween, eachMonthEnd, type IsoDate } from "@/core/model/dates";
import * as repo from "@/core/repo";
import { confirmTransfer } from "@/core/transfers";
import type { Account, FxRate, Instrument, Price } from "@/core/db/schema";
import { cardFactsParam, type CardFacts } from "@/core/importers/cards/facts";
import type { Dec } from "@/core/model/decimal";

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

/** The same day of the month after `day`'s. */
function nextMonth(day: IsoDate): IsoDate {
  return `${monthsBefore(day, -1).slice(0, 7)}${day.slice(7)}`;
}

/** One statement of a sample card: the rows it lists, by their place among the transactions. */
interface Sheet {
  card: Account;
  /** The reader such a statement is read with. */
  source: string;
  date: IsoDate;
  covers: { from: IsoDate; to: IsoDate };
  rows: number[];
}

/** What a sample card's statement prints, from what it lists: `n` counts the card's statements from 0. */
type Prints = (sheet: Sheet, n: number, rows: readonly { narration: string; amount: Dec; points: Dec | null }[]) => CardFacts;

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
  // four more cards, so that Cards shows each thing a statement may print: points beside each purchase with a bonus table,
  // a summary with cashback, a balance alone, and nothing. The first card's statements print what it earned in rupees
  const rewardsCard = await repo.createAccount(db, { name: "Rewards card ••0003", institution: "HDFC Bank", type: "credit_card", currency: "INR", country: "IN" });
  const cashbackCard = await repo.createAccount(db, { name: "Cashback card ••0004", institution: "SBI Card", type: "credit_card", currency: "INR", country: "IN" });
  const travelCard = await repo.createAccount(db, { name: "Travel card ••0005", institution: "Axis Bank", type: "credit_card", currency: "INR", country: "IN" });
  const chargeCard = await repo.createAccount(db, { name: "Charge card ••0006", institution: "American Express", type: "credit_card", currency: "INR", country: "IN" });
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

  // card statements: each card row is listed on the statement that closes next, and carries the points printed beside it
  const sheets = new Map<string, Sheet>();
  const printedBeside = new Map<number, string>();
  /** A row of a card whose statements close on day `closes` of a month; `points` is what its statement prints beside it. */
  const onCard = (card: Account, source: string, closes: number, x: Parameters<typeof t>[0], points?: string) => {
    t(x);
    const at = txns.length - 1;
    const date = x.tradeDate <= monthStart(x.tradeDate, closes) ? monthStart(x.tradeDate, closes) : nextMonth(monthStart(x.tradeDate, closes));
    const key = `${card.id} ${date}`;
    let sheet = sheets.get(key);
    if (!sheet) sheets.set(key, (sheet = { card, source, date, covers: { from: addDays(monthsBefore(date, 1).slice(0, 8) + date.slice(8), 1), to: date }, rows: [] }));
    sheet.rows.push(at);
    if (points !== undefined) printedBeside.set(at, points);
  };
  /** A card's bill paid from the bank: the two sides, linked. */
  const billPaid = (card: Account, source: string, closes: number, day: IsoDate, amount: Dec, name: string) => {
    t({ accountId: bank.id, type: "WITHDRAWAL", tradeDate: day, amount, currency: "INR", narration: `CREDIT CARD PAYMENT ${name}` });
    onCard(card, source, closes, { accountId: card.id, type: "CARD_PAYMENT", tradeDate: addDays(day, 1), amount, currency: "INR", narration: "PAYMENT RECEIVED - THANK YOU" });
    linkLastTwo();
  };
  const HDFC = "hdfc_card_pdf", SBI = "sbi_card_pdf", AXIS = "axis_card_pdf", AMEX = "amex_card_pdf", ICICI = "icici_card_pdf";
  /** What each new card's rows of a month came to, which its bill of the next month pays. */
  const owed = new Map<string, Dec>();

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
    // this card's statements print, beside each purchase, what it earned in rupees: 2% on books and shopping, 1% on the rest
    for (let k = 0; k < 4; k++) {
      const amount = D((cardSpend / 4).toFixed(2));
      onCard(card, ICICI, 22, { accountId: card.id, type: "CARD_SPEND", tradeDate: monthStart(m, 2 + k * 6), amount, currency: "INR", narration: ["SAMPLE AIRLINES", "SAMPLE HOTELS", "SAMPLE BOOKS", "FLIPKART"][k]! }, amount.times(k < 2 ? "0.01" : "0.02").toFixed(2));
    }
    if (i > 0) {
      const pay = D((36_000 + rand() * 20_000).toFixed(2));
      billPaid(card, ICICI, 22, monthStart(m, 15), pay, "ICICI");
    }

    // the cards' own rows: purchases, a refund now and then, fees, a waiver and cashback, and each bill paid from the bank
    const spendOn = (c: Account, source: string, closes: number, day: number, type: "CARD_SPEND" | "CARD_PAYMENT" | "FEE", amount: number | string, narration: string, points?: string) => {
      const dec = D(amount);
      onCard(c, source, closes, { accountId: c.id, type, tradeDate: monthStart(m, day), amount: dec, currency: "INR", narration }, points);
      owed.set(c.id, (owed.get(c.id) ?? D(0)).plus(type === "CARD_PAYMENT" ? dec.neg() : dec));
    };
    const payBill = (c: Account, source: string, closes: number, day: number, name: string) => {
      const due = owed.get(c.id) ?? D(0);
      if (i > 0 && due.gt(0)) billPaid(c, source, closes, monthStart(m, day), due, name);
      owed.set(c.id, D(0));
    };
    /** Four points for every ₹150, as a statement prints them beside a purchase. */
    const per150 = (amount: number) => String(Math.floor(amount / 150) * 4);

    // points beside each purchase: fuel and bills earn none, and the statement says so with a zero
    payBill(rewardsCard, HDFC, 21, 19, "HDFC");
    const flights = 12_400 + 150 * (i % 6);
    spendOn(rewardsCard, HDFC, 21, 3, "CARD_SPEND", flights, "SAMPLE AIRLINES", per150(flights));
    spendOn(rewardsCard, HDFC, 21, 9, "CARD_SPEND", 5_300, "SAMPLE GROCERS", per150(5_300));
    spendOn(rewardsCard, HDFC, 21, 12, "CARD_SPEND", 2_500, "SAMPLE FUELS", "0");
    spendOn(rewardsCard, HDFC, 21, 15, "CARD_SPEND", 2_150, "CITY POWER", "0");
    if (i % 8 === 3) spendOn(rewardsCard, HDFC, 21, 18, "CARD_PAYMENT", 3_000, "SAMPLE AIRLINES", "- 80");
    if (i % 12 === 5) {
      spendOn(rewardsCard, HDFC, 21, 10, "FEE", 2_500, "ANNUAL MEMBERSHIP FEE");
      spendOn(rewardsCard, HDFC, 21, 10, "FEE", 450, "IGST @18%");
    }
    if (i === 17) spendOn(rewardsCard, HDFC, 21, 16, "CARD_PAYMENT", 2_950, "ANNUAL MEMBERSHIP FEE REVERSAL");

    // a summary only: the fuel surcharge comes back as one waiver, and 1% of the rest as cashback
    payBill(cashbackCard, SBI, 26, 13, "SBI CARD");
    const groceries = 6_400 + 20 * i;
    spendOn(cashbackCard, SBI, 26, 4, "CARD_SPEND", groceries, "SAMPLE GROCERS");
    spendOn(cashbackCard, SBI, 26, 10, "CARD_SPEND", 3_000, "SAMPLE FUELS");
    spendOn(cashbackCard, SBI, 26, 10, "FEE", 30, "FUEL SURCHARGE");
    spendOn(cashbackCard, SBI, 26, 18, "CARD_SPEND", 2_150, "CITY POWER");
    spendOn(cashbackCard, SBI, 26, 24, "CARD_PAYMENT", 30, i % 2 === 0 ? "CONSOLIDATED FSW FOR THE MONTH" : "FUEL SURCHARGE WAIVER");
    spendOn(cashbackCard, SBI, 26, 25, "CARD_PAYMENT", D(groceries + 2_150).times("0.01").toFixed(2), "CASHBACK CREDIT");

    // a balance only: a purchase abroad with its markup, and once a year a fee that is waived
    payBill(travelCard, AXIS, 21, 11, "AXIS");
    if (i % 2 === 0) spendOn(travelCard, AXIS, 21, 5, "CARD_SPEND", 9_800, "SAMPLE AIRLINES");
    spendOn(travelCard, AXIS, 21, 9, "CARD_SPEND", 1_450, "SAMPLE CAFE");
    if (i % 4 === 1) {
      spendOn(travelCard, AXIS, 21, 17, "CARD_SPEND", 5_200, "SAMPLE BOOKSHOP LONDON GBR");
      spendOn(travelCard, AXIS, 21, 17, "FEE", 182, "FOREX MARKUP FEE");
      spendOn(travelCard, AXIS, 21, 17, "FEE", "32.76", "IGST @18%");
    }
    if (i % 12 === 2) {
      spendOn(travelCard, AXIS, 21, 3, "FEE", 1_000, "ANNUAL FEE");
      spendOn(travelCard, AXIS, 21, 3, "FEE", 180, "IGST @18%");
      spendOn(travelCard, AXIS, 21, 14, "CARD_PAYMENT", 1_180, "ANNUAL FEE WAIVER");
    }
    if (i % 7 === 4) spendOn(travelCard, AXIS, 21, 20, "CARD_PAYMENT", 2_300, "SAMPLE AIRLINES");

    // statements that print nothing about rewards, of a card the app ships its issuer's rule for (cards/rules): its points are
    // worked out. A yearly fee, and a late payment charge once in a while
    payBill(chargeCard, AMEX, 25, 21, "AMEX");
    spendOn(chargeCard, AMEX, 25, 7, "CARD_SPEND", 7_250, "SAMPLE DEPARTMENT STORE");
    spendOn(chargeCard, AMEX, 25, 19, "CARD_SPEND", 2_300 + 40 * (i % 5), "SAMPLE RESTAURANT");
    if (i % 12 === 0) {
      spendOn(chargeCard, AMEX, 25, 2, "FEE", 4_500, "ANNUAL MEMBERSHIP FEE");
      spendOn(chargeCard, AMEX, 25, 2, "FEE", 810, "IGST @18%");
    }
    if (i % 13 === 6) {
      spendOn(chargeCard, AMEX, 25, 23, "FEE", 500, "LATE PAYMENT FEE");
      spendOn(chargeCard, AMEX, 25, 23, "FEE", 90, "IGST @18%");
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

  // what each card's statements print. A statement that is not out by `end` is not imported: its rows are there without it
  let balance = D(0); // the rewards card's points
  let smile = D(0), smileInAll = D(0), cashbackInAll = D(0), waivedInAll = D(0); // the cashback card's
  let edge = D(0); // the travel card's
  const sumOf = (values: readonly Dec[]) => values.reduce((a, v) => a.plus(v), D(0));
  const prints: Record<string, Prints> = {
    // what was earned in rupees, all of it moved on to a balance held elsewhere
    [card.id]: (sheet, _n, rows) => {
      const earned = sumOf(rows.map((r) => r.points ?? D(0)));
      return { date: sheet.date, product: "Sample Shopping Credit Card", rewards: [{ programme: "Amazon Pay balance", unit: "money", earned, redeemed: earned }] };
    },
    // a points summary and a table of bonus points; one statement's earned figure is not what its lines add up to, one prints
    // a correction without its sign, and one prints no figures at all
    [rewardsCard.id]: (sheet, n, rows) => {
      const beside = sumOf(rows.map((r) => r.points ?? D(0)));
      const flights = sumOf(rows.filter((r) => r.narration === "SAMPLE AIRLINES").map((r) => r.points ?? D(0)));
      const bonus = [{ label: "Travel_5X_Bonus", points: flights.times(2) }, ...(n % 6 === 4 ? [{ label: "Milestone_Marker", points: D(1) }] : []), ...(n === 9 ? [{ label: "Travel_5X_Bonus Reversal", points: D(40) }] : [])];
      const bonusTotal = sumOf(bonus.map((b) => b.points)).minus(n === 9 ? 80 : 0);
      const earned = beside.plus(bonusTotal);
      const redeemed = n % 9 === 8 && balance.gte(6_000) ? D(6_000) : D(0);
      const adjusted = n % 14 === 13 ? D(100) : D(0);
      const opening = balance;
      balance = opening.plus(earned).minus(redeemed).minus(adjusted);
      const product = "Sample Rewards Credit Card";
      if (n === 12) return { date: sheet.date, product };
      return { date: sheet.date, product, rewards: [{ programme: "Reward Points", unit: "points", opening, earned: n === 7 ? earned.plus(60) : earned, redeemed, adjusted, closing: balance, expiring: n % 14 === 12 ? D(100) : D(0), bonus, bonusTotal }] };
    },
    [cashbackCard.id]: (sheet, n, rows) => {
      const spent = sumOf(rows.filter((r) => /GROCERS|POWER/.test(r.narration)).map((r) => r.amount));
      const earned = spent.div(100).floor();
      const redeemed = n % 10 === 9 && smile.gte(500) ? D(500) : D(0);
      const opening = smile;
      smile = opening.plus(earned).minus(redeemed);
      smileInAll = smileInAll.plus(earned);
      const cashback = sumOf(rows.filter((r) => r.narration === "CASHBACK CREDIT").map((r) => r.amount));
      const waived = sumOf(rows.filter((r) => /FSW|WAIVER/.test(r.narration)).map((r) => r.amount));
      cashbackInAll = cashbackInAll.plus(cashback);
      waivedInAll = waivedInAll.plus(waived);
      return {
        date: sheet.date,
        product: "Sample Cashback Card",
        rewards: [{ programme: "Shop & Smile", unit: "points", opening, earned, redeemed, closing: smile, earnedInAll: smileInAll }],
        given: [{ kind: "cashback", amount: cashback, inAll: cashbackInAll }, { kind: "fuelWaiver", amount: waived, inAll: waivedInAll }],
      };
    },
    // a balance as of three days before the statement, and now and then a statement with the box left empty
    [travelCard.id]: (sheet, n, rows) => {
      edge = edge.plus(sumOf(rows.filter((r) => /AIRLINES|CAFE|BOOKSHOP/.test(r.narration)).map((r) => r.amount.div(125).floor().times(2))));
      if (n % 11 === 10 && edge.gte(1_000)) edge = edge.minus(1_000);
      const product = "Sample Travel Credit Card";
      return n % 9 === 5 ? { date: sheet.date, product } : { date: sheet.date, product, rewards: [{ programme: "eDGE Reward Points", unit: "points", closing: edge, balanceOn: addDays(sheet.date, -3) }] };
    },
    // the card's name alone, which changed once
    [chargeCard.id]: (sheet, n) => ({ date: sheet.date, product: n < 14 ? "Gold Card" : "Platinum Card" }),
  };
  const counted = new Map<string, number>();
  for (const sheet of [...sheets.values()].sort((a, b) => a.date.localeCompare(b.date) || a.card.id.localeCompare(b.card.id))) {
    if (sheet.date > end) continue;
    const n = counted.get(sheet.card.id) ?? 0;
    counted.set(sheet.card.id, n + 1);
    const rows = sheet.rows.map((at) => ({ narration: txns[at]!.narration ?? "", amount: txns[at]!.amount, points: printedBeside.has(at) ? D(printedBeside.get(at)!.replace(/\s/g, "")) : null }));
    const last4 = sheet.card.name.slice(-4);
    const batch = await repo.createImportBatch(db, {
      source: sheet.source,
      accountId: sheet.card.id,
      filename: `card_${last4}_statement_${sheet.date}.pdf`,
      sha256: `${last4}${sheet.date.replace(/-/g, "")}`.padEnd(64, "0"),
      storedPath: null,
      rowCount: sheet.rows.length,
      params: { covers: sheet.covers, card: cardFactsParam(prints[sheet.card.id]!(sheet, n, rows)) },
    });
    for (const at of sheet.rows) {
      const beside = printedBeside.get(at);
      txns[at] = { ...txns[at]!, importBatchId: batch.id, ...(beside !== undefined ? { raw: { "Reward Points": beside } } : {}) };
    }
  }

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
