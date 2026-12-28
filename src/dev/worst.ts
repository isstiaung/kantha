// The hardest realistic data for the pages, beside the demo data (seed.ts): names, banks' own narrations and amounts of the kind
// a real statement holds, never random text. No field of the app has a limit on its length (schema.ts, the forms), so the long
// values here are ones banks and funds really print. All of it is made up. Never run against real data.
import type { Db } from "@/core/db/drizzle";
import type { NewTransaction, Price } from "@/core/db/schema";
import { createFixedIncomeHolding } from "@/core/fixedincome/book";
import { D } from "@/core/model/decimal";
import { addDays, nowIso } from "@/core/model/dates";
import * as repo from "@/core/repo";
import { newId } from "@/core/repo/ids";

type Txn = Omit<repo.TransactionInput, "fees" | "taxes"> & { fees?: repo.TransactionInput["fees"]; taxes?: repo.TransactionInput["taxes"] };

/** The day the data ends: fixed, so two pictures of a page are of the same data. */
const TODAY = "2026-12-28";

async function book(db: Db, txns: readonly Txn[]): Promise<void> {
  const createdAt = nowIso();
  await repo.insertTransactions(db, txns.map((x): NewTransaction => ({ fees: D(0), taxes: D(0), ...x, id: newId(), createdAt })));
}

async function mustBeEmpty(db: Db): Promise<void> {
  if ((await repo.listAccounts(db)).length > 0) throw new Error("Database is not empty; refusing to seed");
}

export async function seedWorst(db: Db): Promise<void> {
  await mustBeEmpty(db);
  const acc = (name: string, institution: string, type: Parameters<typeof repo.createAccount>[1]["type"], more: Partial<Parameters<typeof repo.createAccount>[1]> = {}) =>
    repo.createAccount(db, { name, institution, type, currency: "INR", country: "IN", ...more });

  // the long one, the one-letter one, two that differ only at the end, another script, no opening date
  const joint = await acc("Savings Account – Joint with Aleksandra Wiśniewska-Kowalczyk (Either or Survivor) ••0001", "The Hongkong and Shanghai Banking Corporation Limited", "bank", { openedAt: "1998-04-01" });
  const j = await acc("J", "SBI", "bank");
  const nreA = await acc("NRE Savings – Exampletown Lakeside Branch – 0001", "HDFC Bank", "bank", { status: "dormant" });
  await acc("NRE Savings – Exampletown Lakeside Branch – 0002", "HDFC Bank", "bank", { status: "closed", openedAt: "2007-02-28", closedAt: "2016-02-29" });
  const hindi = await acc("बचत खाता", "भारतीय स्टेट बैंक", "bank");
  const card = await acc("American Express® Gold Card for International Travellers (Supplementary)", "American Express Banking Corp.", "credit_card");
  const broker = await acc("Demat and Trading (HUF of Christopher Alexander Montgomery III)", "ICICI Securities Limited", "broker");
  const usd = await acc("US Stocks", "Interactive Brokers LLC", "broker", { currency: "USD", country: "US" });
  const fdAcc = await acc("Fixed deposits", "Sundaram Finance", "fd_platform");
  const house = await acc("Flat 1204, Tower C, Example Lakeside Habitat, Sampleville–Exampletown Main Road, Exampletown 000001", "Property", "property");

  const ins = (name: string, kind: Parameters<typeof repo.createInstrument>[1]["kind"], more: Partial<Parameters<typeof repo.createInstrument>[1]> = {}) =>
    repo.createInstrument(db, { name, kind, currency: "INR", assetClass: "equity", geography: "india", ...more });
  const fund = await ins("Aditya Birla Sun Life Nifty Smallcap 250 Momentum Quality 100 Index Fund – Direct Plan – Growth Option (formerly Aditya Birla Sun Life Emerging Leaders Fund – Series 7)", "mf", { subClass: "Small cap index fund", isin: "INF209KB1ZZ9" });
  const idcw = await ins("Aditya Birla Sun Life Nifty Smallcap 250 Momentum Quality 100 Index Fund – Direct Plan – IDCW Reinvestment Option", "mf", { subClass: "Small cap index fund" });
  const itc = await ins("ITC", "equity", { symbol: "ITC", exchange: "NSE", isin: "INE154A01025" });
  const mrf = await ins("MRF", "equity", { symbol: "MRF", exchange: "NSE" });
  const penny = await ins("Vodafone Idea", "equity", { symbol: "IDEA", exchange: "NSE" });
  const brk = await ins("Berkshire Hathaway Inc. Class A", "equity", { symbol: "BRK.A", exchange: "NYSE", currency: "USD", geography: "us" });
  const sliver = await ins("NVR, Inc.", "equity", { symbol: "NVR", exchange: "NYSE", currency: "USD", geography: "us" });
  const shell = await ins("Example Exploration and Mining Holdings (in receivership)", "equity", { symbol: "EXPLQ", exchange: "OTC", currency: "USD", geography: "us" });
  const noPrice = await ins("7.65% Example State Development Loan 2034 (Re-issue) – Non-Competitive Bidding", "bond", { assetClass: "debt" });
  const flat = await ins("Flat 1204, Tower C, Example Lakeside Habitat, Sampleville–Exampletown Main Road, Exampletown 000001", "real_estate", { assetClass: "real_estate", liquidity: "illiquid", manualValued: true });

  const t: Txn[] = [];
  const cash = (accountId: string, type: Txn["type"], tradeDate: string, amount: string, narration: string | null, more: Partial<Txn> = {}) => t.push({ accountId, type, tradeDate, amount: D(amount), currency: "INR", narration, ...more });
  // openings from a rupee to crores
  cash(joint.id, "OPENING_BALANCE", "2024-12-31", "123456789.90", "Opening balance");
  cash(j.id, "OPENING_BALANCE", "2024-12-31", "0.01", null);
  cash(nreA.id, "OPENING_BALANCE", "2024-12-31", "1", "Opening balance");
  cash(hindi.id, "OPENING_BALANCE", "2024-12-31", "42000", "प्रारंभिक शेष");
  cash(card.id, "OPENING_BALANCE", "2024-12-31", "0", "Opening balance");
  for (let m = 0; m < 24; m++) {
    const month = `${2025 + Math.floor(m / 12)}-${String((m % 12) + 1).padStart(2, "0")}`;
    cash(joint.id, "DEPOSIT", `${month}-01`, "1845000.50", `NEFT CR-CITI0000002-NORTHWIND INDUSTRIES HOLDINGS (INDIA) PRIVATE LIMITED-ALEKSANDRA WISNIEWSKA KOWALCZYK-CITIN${month.replace("-", "")}0123456789`);
    cash(joint.id, "WITHDRAWAL", `${month}-03`, "85000", "UPI-BARTHOLOMEW.FITZGERALD-RENT@NORTHWINDINDUSTRIESHOLDINGSEXAMPLE-HDFC0000001-RENT FOR FLAT 1204 TOWER C INCL MAINTENANCE");
    cash(joint.id, "WITHDRAWAL", `${month}-09`, "19.99", "J");
    cash(card.id, "CARD_SPEND", `${month}-12`, "284599.37", "AMZN MKTP US*2K4RT91Q3 AMZN.COM/BILL WA USD 3,149.00 @ 90.38 + MARKUP");
    cash(hindi.id, "DEPOSIT", `${month}-14`, "500", "ब्याज जमा");
    cash(joint.id, "WITHDRAWAL", `${month}-20`, "0.50", "Tom & Jerry's <Café> \"Ñandú\" 🦊 SMS CHARGES");
  }
  // a refund larger than the month's spending, a payee with one letter, two rows alike in every way
  cash(card.id, "CARD_PAYMENT", TODAY, "6830384.88", "PAYMENT RECEIVED - THANK YOU");
  cash(joint.id, "WITHDRAWAL", "2026-12-27", "250", "UPI-JO-JO@UPI");
  cash(joint.id, "WITHDRAWAL", "2026-12-27", "250", "UPI-JO-JO@UPI");
  // a transfer that was sent and never found on the other side
  cash(joint.id, "WITHDRAWAL", "2026-12-26", "10000000", "RTGS DR-ICIC0000003-ICICI SECURITIES LIMITED CLIENT ACCOUNT NSE CM SEGMENT-NETBANK, MUM-ICICR52026122600987654");
  cash(broker.id, "DEPOSIT", "2025-01-02", "40000000", "Funds added");
  cash(usd.id, "DEPOSIT", "2025-01-02", "1500000", "Wire", { currency: "USD", fxRateToInr: D("85.6123") });
  cash(usd.id, "DEPOSIT", "2025-01-02", "25000", null, { currency: "USD" });

  const buy = (accountId: string, instrumentId: string, quantity: string, price: string, currency = "INR") =>
    t.push({ accountId, instrumentId, type: "BUY", tradeDate: "2025-01-06", quantity: D(quantity), price: D(price), amount: D(quantity).times(price).toDecimalPlaces(2), currency, narration: null });
  buy(broker.id, fund.id, "812345.678", "15.4321");
  buy(broker.id, idcw.id, "0.001", "15.4321");
  buy(broker.id, itc.id, "1", "452.10");
  buy(broker.id, mrf.id, "3", "129999.95");
  buy(broker.id, penny.id, "1250000", "7.85");
  buy(broker.id, noPrice.id, "1000", "100");
  buy(usd.id, brk.id, "2", "681234.56", "USD");
  buy(usd.id, sliver.id, "0.0013", "7412.36", "USD");
  buy(usd.id, shell.id, "123456789", "0.0021", "USD");
  t.push({ accountId: house.id, instrumentId: flat.id, type: "OPENING_BALANCE", tradeDate: "2015-11-23", quantity: D(1), amount: D("38750000"), currency: "INR" });
  await book(db, t);

  const prices: Price[] = [];
  const price = (instrumentId: string, date: string, p: string, currency = "INR") => prices.push({ instrumentId, date, price: D(p), currency, source: "sample" });
  for (let d = "2025-01-06"; d <= TODAY; d = addDays(d, 7)) {
    price(fund.id, d, "18.9012");
    price(itc.id, d, "431.55");
    price(mrf.id, d, "151234.05");
    price(brk.id, d, "742310.11", "USD");
    price(sliver.id, d, "7630.0251", "USD");
    price(shell.id, d, "0.00175", "USD");
  }
  // a price of last year, so the holding is marked old
  price(penny.id, "2025-03-28", "6.80");
  price(idcw.id, "2025-03-28", "14.2");
  await repo.upsertPrices(db, prices);
  await repo.upsertFxRates(db, ["2025-01-02", "2025-12-31", TODAY].flatMap((date) => [{ base: "USD", quote: "INR", date, rate: D("90.3812"), source: "sample" }]));
  await repo.addValuation(db, { accountId: house.id, instrumentId: flat.id, date: "2026-10-01", value: D("112500000"), currency: "INR", note: "Valuer's report" });

  await createFixedIncomeHolding(db, {
    accountId: fdAcc.id,
    name: "Sundaram Finance Fixed Deposit – Senior Citizen, Cumulative, 60 months",
    booking: "opening_balance",
    terms: { kind: "fd", principal: D("15000000"), rate: D("8.85"), startDate: "2024-01-31", maturityDate: "2029-01-31", compounding: "yearly", payout: "cumulative", issuer: "Sundaram Finance", unit: "deposit" },
  });
  // two that have matured and were never closed: one with three credits that may have paid it, one with none
  await createFixedIncomeHolding(db, {
    accountId: fdAcc.id,
    name: "Bajaj Finance Fixed Deposit – Senior Citizen, Cumulative, 24 months (renewed twice, FDR 0001)",
    booking: "opening_balance",
    terms: { kind: "fd", principal: D("10000000"), rate: D("8.10"), startDate: "2024-10-15", maturityDate: "2026-10-15", compounding: "yearly", payout: "cumulative", issuer: "Bajaj Finance", unit: "deposit" },
  });
  await createFixedIncomeHolding(db, {
    accountId: fdAcc.id,
    name: "FD 2",
    booking: "opening_balance",
    terms: { kind: "fd", principal: D("1000"), rate: D("6.5"), startDate: "2025-06-30", maturityDate: "2026-06-30", compounding: "quarterly", payout: "cumulative", issuer: "SBI", unit: "deposit" },
  });
  await book(db, [
    { accountId: joint.id, type: "DEPOSIT", tradeDate: "2026-10-15", amount: D("11685610.00"), currency: "INR", narration: "NEFT CR-HDFC0000060-BAJAJ FINANCE LIMITED FD MATURITY PROCEEDS-ALEKSANDRA WISNIEWSKA KOWALCZYK-HDFCN52026101500000001" },
    { accountId: j.id, type: "DEPOSIT", tradeDate: "2026-10-16", amount: D("11600000.00"), currency: "INR", narration: "J" },
    { accountId: joint.id, type: "DEPOSIT", tradeDate: "2026-12-01", amount: D("10900000.00"), currency: "INR", narration: null },
  ]);

  // the statement and the ledger disagree by crores, and by a paisa
  await repo.addCheckpoint(db, { accountId: joint.id, date: TODAY, kind: "balance", value: D("98765432.10"), currency: "INR", source: "statement" });
  await repo.addCheckpoint(db, { accountId: hindi.id, date: TODAY, kind: "balance", value: D("54000.01"), currency: "INR", source: "statement" });
  await repo.addCheckpoint(db, { accountId: broker.id, date: TODAY, kind: "holding", instrumentId: fund.id, quantity: D("812345.677"), currency: "INR", source: "statement" });

  const house2 = await repo.createGoal(db, { name: "A house in Exampletown for Mum and Dad, near Aleksandra's school and not on the main road", targetAmount: D("250000000"), targetDate: "2041-04-01", expectedReturnPct: D("11.5") });
  await repo.addGoalLink(db, { goalId: house2.id, accountId: joint.id, allocationPct: D(100) });
  await repo.addGoalLink(db, { goalId: house2.id, instrumentId: fund.id, allocationPct: D("33.33") });
  await repo.createGoal(db, { name: "J", targetAmount: D("1"), targetDate: "2026-12-31", expectedReturnPct: D(0) });
  const done = await repo.createGoal(db, { name: "Emergency fund", targetAmount: D("500000"), targetDate: "2026-06-30", expectedReturnPct: D(6) });
  await repo.addGoalLink(db, { goalId: done.id, accountId: joint.id, allocationPct: D(100) });

  const file = (filename: string, rowCount: number, accountId: string | null) =>
    repo.createImportBatch(db, { source: "generic", accountId, filename, sha256: newId().padEnd(64, "0"), storedPath: null, rowCount, params: {} });
  await file("Acct_Statement_XXXXXXXX0001_28122026_downloaded_from_netbanking_portal_FINAL (revised) v12 [password removed].xls", 12_845, joint.id);
  await file("Acct_Statement_XXXXXXXX0001_28122026_downloaded_from_netbanking_portal_FINAL (revised) v13 [password removed].xls", 1, joint.id);
  await file("a.csv", 0, j.id);
}

/** One of everything: every count on the pages is exactly 1. */
export async function seedOne(db: Db): Promise<void> {
  await mustBeEmpty(db);
  const a = await repo.createAccount(db, { name: "Demat", institution: "Zerodha", type: "broker", currency: "INR", country: "IN" });
  const i = await repo.createInstrument(db, { name: "Infosys", kind: "equity", symbol: "INFY", currency: "INR", assetClass: "equity", geography: "india" });
  await book(db, [{ accountId: a.id, instrumentId: i.id, type: "OPENING_BALANCE", tradeDate: "2026-12-01", quantity: D(1), amount: D(1500), currency: "INR" }]);
  const g = await repo.createGoal(db, { name: "Holiday", targetAmount: D(100000), targetDate: "2027-12-31", expectedReturnPct: D(8) });
  await repo.addGoalLink(db, { goalId: g.id, instrumentId: i.id, allocationPct: D(100) });
  await repo.createImportBatch(db, { source: "generic", accountId: a.id, filename: "holdings.csv", sha256: "1".repeat(64), storedPath: null, rowCount: 1, params: {} });
}

/** A long history: 40 accounts, 400 holdings, 12,845 transactions, the size of many years with several banks and brokers. */
export async function seedMany(db: Db): Promise<void> {
  await mustBeEmpty(db);
  const banks = ["HDFC Bank", "ICICI Bank", "Axis Bank", "State Bank of India", "Kotak Mahindra Bank"];
  const accounts = [];
  for (let k = 0; k < 40; k++) accounts.push(await repo.createAccount(db, { name: k % 4 === 0 ? `Demat ${k / 4 + 1}` : `Savings ••${4000 + k}`, institution: banks[k % 5]!, type: k % 4 === 0 ? "broker" : "bank", currency: "INR", country: "IN" }));
  const t: Txn[] = [];
  const prices: Price[] = [];
  for (let k = 0; k < 400; k++) {
    const i = await repo.createInstrument(db, { name: `Sample Industries ${k + 1}`, kind: "equity", symbol: `SMPL${k + 1}`, currency: "INR", assetClass: "equity", geography: "india" });
    t.push({ accountId: accounts[(k % 10) * 4]!.id, instrumentId: i.id, type: "OPENING_BALANCE", tradeDate: "2020-01-01", quantity: D(10 + k), amount: D(1000 * (k + 1)), currency: "INR" });
    prices.push({ instrumentId: i.id, date: TODAY, price: D(100 + k), currency: "INR", source: "sample" });
  }
  const own = accounts.filter((_, k) => k % 4 !== 0);
  for (let k = 0; t.length < 12_845; k++) {
    const a = own[k % own.length]!;
    t.push({ accountId: a.id, type: k % 9 === 0 ? "DEPOSIT" : "WITHDRAWAL", tradeDate: addDays("2020-01-02", k % 2550), amount: D(k % 9 === 0 ? 90_000 : 100 + (k % 977)), currency: "INR", narration: `UPI-SHOP ${k % 211}-SHOP${k % 211}@UPI-${100000 + k}` });
  }
  await book(db, t);
  await repo.upsertPrices(db, prices);
}
