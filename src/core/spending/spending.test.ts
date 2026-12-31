import { describe, expect, it } from "vitest";
import type { Transaction } from "@/core/db/schema";
import { cashFlow, cashFlowTotals } from "@/core/cashflow";
import { mkAccount } from "@/core/engine/testutil";
import { D } from "@/core/model/decimal";
import { biggest, brandOf, byCategory, byMonth, byParty, categoryOf, categoryOfCode, claimSplit, ownItems, reimbursedBy, spending, spendTotal, stillOwed, type MerchantMarks, type SpendCategory } from "./index";
import { cardMerchant, paidToSomebody, partyOf, withoutPlace } from "./party";
import { payerKey } from "@/core/cashflow/payers";

let seq = 0;
function txn(accountId: string, type: Transaction["type"], tradeDate: string, amount: string, narration: string, o: Partial<Transaction> = {}): Transaction {
  return {
    id: `t${String(++seq).padStart(4, "0")}`, accountId, instrumentId: null, type, tradeDate, tradeAt: null, quantity: null, price: null, amount: D(amount), fees: D(0), taxes: D(0), currency: "INR",
    fxRateToInr: null, narration, notes: null, groupId: null, flowClass: null, importBatchId: null, sourceRowHash: null, raw: null, createdAt: "2025-01-01T00:00:00Z", ...o,
  };
}
const accounts = [
  mkAccount({ id: "bank", type: "bank", institution: "Bank One" }),
  mkAccount({ id: "card", type: "credit_card", institution: "Card Co" }),
  mkAccount({ id: "card2", type: "credit_card", institution: "Other Card" }),
];
const bank = { type: "bank" as const };
const ALL = ["2000-01-01", "2099-12-31"] as const;
const link = (out: Transaction, into: Transaction) => ({ outTxnId: out.id, inTxnId: into.id });
function run(transactions: Transaction[], links: { outTxnId: string; inTxnId: string }[] = [], marks: MerchantMarks = {}) {
  const cf = cashFlow({ accounts, transactions, links, marks: {}, rate: () => null });
  const s = spending({ accounts, transactions, links, entries: cf.entries, marks });
  // whatever the rows, the items are Cash flow's Spending and nothing else
  expect(spendTotal(s.items, ...ALL).toFixed(2)).toBe(cashFlowTotals(cf.entries, ...ALL).spending.toFixed(2));
  const categories = Object.fromEntries(byCategory(s.items, ...ALL).map((c) => [c.category, c.inr.toFixed()])) as Partial<Record<SpendCategory, string>>;
  const parties = Object.fromEntries(byParty(s, ...ALL).map((p) => [p.party.name, p.inr.toFixed()]));
  return { s, categories, parties };
}

describe("who a row was paid to", () => {
  it("reads a bank's layouts: UPI to a shop and to a person, a card swipe, a gateway, cash, a cheque", () => {
    const cases: [string, string, string][] = [
      ["UPI-BLUE CAFE-BLUECAFE.RZP@SOMEBANK-ABCD0000001-000000000001-ORDER 12", "BLUE CAFE", "merchant"],
      ["UPI-R SHARMA-9000000001@YBL-ABCD0000001-000000000001-RENT MAY", "R SHARMA", "person"],
      ["UPI-CORNER SHOP-PAYTM-00000001@PAYTM-PYTM0123456-000000000001-UPI", "CORNER SHOP", "merchant"],
      ["UPI TO MERCHANT : BLUE CAFE (000000000001)", "BLUE CAFE", "merchant"],
      ["UPI TRANSFER TO R SHARMA (000000000001)", "R SHARMA", "person"],
      ["UPI/P2M/000000000001/BLUE CAFE/SOME BANK/Lunch/APP", "BLUE CAFE", "merchant"],
      ["UPI/P2A/000000000001/R SHARMA/SOME BANK/Rent/APP", "R SHARMA", "person"],
      ["PURCHASE AT BLUE MEDICALS-LUCKNOW", "BLUE MEDICALS", "merchant"],
      ["POS 000000XXXXXX0001 BLUE BOOKS POS DEBIT", "BLUE BOOKS", "merchant"],
      ["AB12CD34EF56GH/RAZPBLUECAFE", "BLUECAFE", "merchant"],
      ["000000000001/BLUE_RAIL", "BLUE RAIL", "merchant"],
      ["BLUECAFELUCKNOWIN-05/07/18 21:54:32/5812", "BLUECAFE", "merchant"],
      ["ATW-000000XXXXXX0001-S1AB0001-LUCKNOW", "CASH FROM A MACHINE", "cash"],
      ["ATM WITHDRAWAL : HIGH ROAD-LUCKNOW", "CASH FROM A MACHINE", "cash"],
      ["SOME BANK ATM WITHDRAWAL AT HIGH ROAD", "CASH FROM A MACHINE", "cash"],
      ["TO CLG R SHARMA", "R SHARMA", "person"],
      ["000000000001-TPT-RENT MAY-R SHARMA", "R SHARMA", "person"],
      ["IMPS-000000000001-R SHARMA-ABCD-XXXXXXX0001-THANKS", "R SHARMA", "person"],
    ];
    for (const [n, name, kind] of cases) expect([n, partyOf({ narration: n, raw: null }, bank).name, partyOf({ narration: n, raw: null }, bank).kind]).toEqual([n, name, kind]);
  });
  it("a bank that prints the handle and a merchant category code: the handle is the party, the code says what it sells", () => {
    const shop = partyOf({ narration: "UPIOUT/000000000001/paytmqr0000001abc@payt m//5812", raw: null }, bank);
    expect([shop.kind, shop.code, shop.key]).toEqual(["merchant", "5812", "@PAYTMQR0000001ABC"]);
    const person = partyOf({ narration: "UPIOUT/000000000001/rsharma87-1@ok bank/0000", raw: null }, bank);
    expect([person.kind, person.code]).toEqual(["person", null]);
  });
  it("keeps the UPI handle, and reads the party from it where the bank prints a number for the name, or a payment company's checkout", () => {
    const p = (n: string) => partyOf({ narration: n, raw: null }, bank);
    expect(p("UPI-BLUE CAFE-BLUECAFE.RZP@SOMEBANK-ABCD0000001-000000000001-ORDER 12").handle).toBe("BLUECAFE.RZP@SOMEBANK");
    expect(p("UPI TRANSFER TO R SHARMA (000000000001)").handle).toBe("");
    // a number where the name goes, and a handle that begins with a company known everywhere
    const cab = p("UPI-9000000001-UBER@SOMEBANK-000000000001-CHARGE");
    expect([cab.name, cab.kind, cab.said]).toEqual(["UBER", "merchant", "CHARGE"]);
    // a number and a person's handle stay what they were; so does a handle that only has a company's letters inside it
    const person = p("UPI-9000000001-9000000001@YBL-000000000001-UPI");
    expect([person.name, person.kind]).toEqual(["9000000001", "person"]);
    expect(p("UPI-9000000001-R.UBEROI@OKBANK-000000000001-UPI").name).toBe("9000000001");
    // a name is never replaced by a handle's company
    expect(p("UPI-R SHARMA-UBER.R@OKBANK-ABCD0000001-000000000001-UPI").name).toBe("R SHARMA");
    // a payment company's checkout collecting for a merchant: "<company>pay.<merchant>@"
    const through = p("UPI-CRED-CREDPAY.BLUECAFE@SOMEBANK-ABCD0000001-000000000001-UPI");
    expect([through.name, through.kind, through.key]).toEqual(["BLUECAFE", "merchant", "BLUECAFE"]);
    expect(p("UPI-CRED-CRED.CLUB@SOMEBANK-ABCD0000001-000000000001-UPI").name).toBe("CRED");
    expect(p("UPI-BLUE CAFE-CREDPAY.OTHERSHOP@SOMEBANK-ABCD0000001-000000000001-UPI").name).toBe("BLUE CAFE");
  });
  it("a transfer that names the other side is a payment to them; the bank's own charge names nobody", () => {
    const somebody = [
      "UPI-9000000001-UBER@SOMEBANK-000000000001-CHARGE",
      "UPI-BLUE CABS-BLUECABS@SOMEBANK-ABCD0000001-000000000001-CHARGE",
      "UPI-BLUE CABS-BL******BS@SOMEBANK-ABCD0000001-000000000001-CHARGE",
      "UPI/P2M/000000000001/BLUE CABS/CHARGE/SOME BANK",
      "UPIOUT/000000000001/bluecabs@somebank/charge/4121",
      "IMPS-000000000001-R SHARMA-ABCD-XXXXXXX0001-AUDIT FEES",
      "NEFT DR-ABCD0000001-R SHARMA-NETBANK, MUM-N000000000001-PROFESSIONAL FEES",
      "UPI-R SHARMA-9000000001@YBL-ABCD0000001-000000000001-TUITION AND EXAM FEES",
      "000000000001-TPT-FEES-R SHARMA",
      "IMPS/P2A/000000000001/R SHARMA/SOME BANK/CHARGES",
    ];
    const nobody = [
      "IMPS P2P TXN CHRG 000000000001-MIR0000000001",
      "ATM / IMPS TRANSACTION CHARGE",
      "NEFT CHGS INCL ST & CESS 000000000001",
      "INST-ALERT CHG INC GST APR-JUN 2025-MIR0000000001",
      "DEBIT CARD ANNUAL FEE-MAY-25 000000XXXXXX0001-MIR0000000001",
      "SMS ALERT CHARGES",
      "GST ON SMS CHARGES",
      // only the charge's words where a name goes, and a transfer that prints a remark and no name
      "NEFT-CHARGES-000000000001",
      "RTGS/000000000001/CHGS/GST",
      "000000000001-TPT-AUDIT FEES",
      "NEFT CHARGES - SOME BANK LIMITED",
    ];
    for (const n of somebody) expect([n, paidToSomebody(n)]).toEqual([n, true]);
    for (const n of nobody) expect([n, paidToSomebody(n)]).toEqual([n, false]);
    expect(paidToSomebody(null)).toBe(false);
  });
  it("a card line: the gateway in front and the town and country behind are not the shop", () => {
    const cases: [string, string][] = [
      ["Razorpay*BLUE CAFE Bangalore", "BLUE CAFE"],
      ["PAYU*BLUE GROCER Bangalore", "BLUE GROCER"],
      ["IND*BLUESHOP HTTP://WWW.BL IN", "BLUESHOP"],
      ["BLUE SWEETS AND SNACKSLUCKNOWIN", "BLUE SWEETS AND SNACKS"],
      ["BLUE RESTAURANT PRIVAT LUCKNOW IN", "BLUE RESTAURANT PRIVAT"],
      ["BLUESHOP PAY INDIA PRIVA www.blueshop.i", "BLUESHOP PAY INDIA PRIVA"],
      ["BLUEBUS MUMBAI", "BLUEBUS"],
      ["BLUEMETER MTA SAN FRANCISC", "BLUEMETER MTA"],
      ["BLUELABS* MODEL SUB SAN FRANCISCO", "BLUELABS MODEL SUB"],
      ["BLUE CABIN", "BLUE CABIN"],
    ];
    for (const [n, name] of cases) expect([n, cardMerchant(n)]).toEqual([n, name]);
    expect(withoutPlace("GOA")).toBe("GOA");
  });
});

describe("what it was spent on", () => {
  it("a company is known under each of its names, the particular before the general", () => {
    const cases: [string, string, SpendCategory][] = [
      ["BUNDL TECHNOLOGIES PVT", "Swiggy", "food"],
      ["SWIGGY INSTAMART", "Swiggy Instamart", "groceries"],
      ["AMAZON PAY IN GROCERY", "Amazon groceries", "groceries"],
      ["AMAZON PAY INDIA PRIVA", "Amazon", "shopping"],
      ["AMAZONAWSESC", "Amazon Web Services", "software"],
      ["ONE97 COMMUNICATIONS L", "Paytm", "apps"],
      ["IRCTC_NEW", "IRCTC", "travel"],
      ["BHARTI AIRTEL LTD", "Airtel", "bills"],
    ];
    for (const [text, name, category] of cases) expect([text, brandOf(text)]).toEqual([text, { name, category }]);
    expect(brandOf("OLAF BOOKS")).toBeNull();
  });
  it("else by a word in the name, then in what was said with it, then by the bank's category code", () => {
    expect(categoryOf("SREE MEDICALS", "", null).category).toBe("health");
    expect(categoryOf("BLUE HOSPITALITY P LTD", "", null).category).toBe("food");
    expect(categoryOf("R SHARMA", "RENT MAY", null)).toEqual({ brand: null, category: "home", why: "words" });
    expect(categoryOf("BLUE CAFE", "RENT", null).category).toBe("food");
    expect(categoryOf("XYZ", "", "5411")).toEqual({ brand: null, category: "groceries", why: "code" });
    expect(categoryOf("XYZ", "", null).category).toBeNull();
    expect([categoryOfCode("5812"), categoryOfCode("4511"), categoryOfCode("0000"), categoryOfCode("12"), categoryOfCode(null)]).toEqual(["food", "travel", "people", null, null]);
  });
  it("a payment company's handle says which of its products was paid, or whom it collected for", () => {
    const cardBills = { brand: "CRED", category: "cardBills", why: "brand" };
    // a handle that says only how the money is collected leaves the company what it is
    for (const h of ["CRED.CLUB@SOMEBANK", "CREDCLUB@SOMEBANK", "CRED@SOMEBANK", "CREDCC@SOMEBANK", "CRED.BILL@SOMEBANK", "CRED.000001@SOMEBANK", ""]) expect([h, categoryOf("CRED", "", null, h)]).toEqual([h, cardBills]);
    // a more particular company in the handle
    expect(categoryOf("CRED", "", null, "CRED.FASTAG@SOMEBANK")).toEqual({ brand: "FASTag", category: "transport", why: "handle" });
    expect(categoryOf("RAZORPAY", "", null, "SWIGGY.RZP@SOMEBANK")).toEqual({ brand: "Swiggy", category: "food", why: "handle" });
    // one of its own products, with a dot or glued to its name
    expect(categoryOf("CRED", "", null, "CRED.STORE@SOMEBANK")).toEqual({ brand: "CRED", category: "shopping", why: "handle" });
    expect(categoryOf("CRED", "", null, "CREDSTORE@SOMEBANK")).toEqual({ brand: "CRED", category: "shopping", why: "handle" });
    expect(categoryOf("ONE97 COMMUNICATIONS L", "", null, "PAYTM.RENT@SOMEBANK")).toEqual({ brand: "Paytm", category: "home", why: "handle" });
    expect(categoryOf("BILLDESK", "", null, "BILLDESK.POSTPAID-MOBILE@SOMEBANK")).toEqual({ brand: "BillDesk", category: "bills", why: "handle" });
    // a shop's own collecting handle with a number says nothing more
    expect(categoryOf("PAYTM", "", null, "PAYTM-00000001@PAYTM")).toEqual({ brand: "Paytm", category: "apps", why: "brand" });
    // only a payment company is read past: anybody else is who they are, whatever their handle says
    expect(categoryOf("BLUE CAFE", "", null, "BLUECAFE.STORE@SOMEBANK").category).toBe("food");
    expect(categoryOf("SWIGGY", "", null, "SWIGGY.STORES@SOMEBANK")).toEqual({ brand: "Swiggy", category: "food", why: "brand" });
  });
});

describe("spending", () => {
  it("gathers a party however it was printed, nets a refund off it, and files it by what it sells", () => {
    const { categories, parties, s } = run([
      txn("card", "CARD_SPEND", "2025-05-01", "900", "Razorpay*Swiggy Bangalore"),
      txn("bank", "WITHDRAWAL", "2025-05-02", "300", "UPI-SWIGGY-SWIGGYUPI@SOMEBANK-ABCD0000001-000000000001-ORDER"),
      txn("card", "CARD_PAYMENT", "2025-05-03", "200", "Razorpay*Swiggy Bangalore"),
      txn("card", "CARD_SPEND", "2025-05-04", "450", "BLUE MEDICALS LUCKNOW"),
      txn("bank", "WITHDRAWAL", "2025-05-05", "2000", "ATW-000000XXXXXX0001-S1AB0001-LUCKNOW"),
      txn("bank", "WITHDRAWAL", "2025-05-06", "700", "UPI-R SHARMA-9000000001@YBL-ABCD0000001-000000000001-UPI"),
      txn("bank", "DEPOSIT", "2025-05-07", "100", "UPI-R SHARMA-9000000001@YBL-ABCD0000001-000000000002-UPI"),
      txn("bank", "FEE", "2025-05-08", "18", "SMS CHARGES"),
    ]);
    expect(parties).toEqual({ Swiggy: "1000", "BLUE MEDICALS": "450", "CASH FROM A MACHINE": "2000", "R SHARMA": "600", "Bank One other charges": "18" });
    expect(categories).toEqual({ food: "1000", health: "450", cash: "2000", people: "600", fees: "18" });
    expect(s.parties.get("=Swiggy")!.keys).toEqual(["=Swiggy"]);
  });
  it("a card's bill paid from the bank is not spending; the card's own purchases are", () => {
    const paid = txn("bank", "WITHDRAWAL", "2025-06-05", "5000", "000000000001/BILLDKCARDCO");
    const got = txn("card", "CARD_PAYMENT", "2025-06-05", "5000", "PAYMENT RECEIVED");
    const { categories } = run([txn("card", "CARD_SPEND", "2025-05-20", "5000", "BLUE BOOKS LUCKNOW"), paid, got], [link(paid, got)]);
    expect(categories).toEqual({ shopping: "5000" });
  });
  it("a bill paid through a service that kept back its cashback: the cashback is its own line", () => {
    const paid = txn("bank", "WITHDRAWAL", "2025-06-05", "4960", "UPI-CRED CLUB-CRED.CLUB@SOMEBANK-ABCD0000001-000000000001-PAYMENT");
    const got = txn("card", "CARD_PAYMENT", "2025-06-05", "5000", "PAYMENT RECEIVED");
    const { categories, parties } = run([txn("card", "CARD_SPEND", "2025-05-20", "5000", "BLUE BOOKS LUCKNOW"), paid, got], [link(paid, got)]);
    expect(categories).toEqual({ shopping: "5000", cashback: "-40" });
    expect(parties["Cashback on bills paid through an app"]).toBe("-40");
  });
  it("a bill paid to a card whose statement is not in stands in for its purchases, under its own category", () => {
    const paid = txn("bank", "WITHDRAWAL", "2025-06-05", "5000", "000000000001/BILLDKOTHERCARD");
    const other = txn("card2", "CARD_PAYMENT", "2025-06-05", "5000", "Other side of: 000000000001/BILLDKOTHERCARD", { raw: { mirrorOf: paid.id } });
    const unpaired = txn("bank", "WITHDRAWAL", "2025-07-05", "800", "CREDITCARD PAYMENT XXXX 0001 REF#AB12CD34EF56GH");
    const { categories, parties, s } = run([paid, other, unpaired], [link(paid, other)]);
    expect(categories).toEqual({ cardBills: "5800" });
    expect(parties).toEqual({ "Other Card bill": "5000", "CREDIT CARD PAYMENT": "800" });
    expect(biggest(s.items, ...ALL, 5)).toEqual([]);
  });
  it("what a card owes that none of its rows account for is that card's spending with no statement, and is no single spend", () => {
    const start = txn("card", "OPENING_BALANCE", "2025-05-01", "5000", "Opening balance before statement starting 2025-05-02", { amount: D("-5000") });
    const gap = txn("card", "OPENING_BALANCE", "2025-08-01", "310", "Opening balance before statement starting 2025-08-02", { amount: D("-310"), raw: { impliedBalance: "-5410" } });
    const shop = txn("card", "CARD_SPEND", "2025-08-02", "100", "A SHOP MUMBAI");
    const { categories, parties, s } = run([start, gap, shop]);
    expect(categories).toEqual({ cardBills: "5310", shopping: "100" });
    expect(parties).toEqual({ "Card Co: spent in months with no statement here": "5310", "A SHOP": "100" });
    expect(s.parties.get("=UNSEEN:Card Co")?.fixed).toBe(true);
    expect(biggest(s.items, ...ALL, 5).map((i) => i.inr.toFixed())).toEqual(["100"]);
  });
  it("the part of a bill that stands in for unseen purchases is card spending with no statement, whichever row has the later id", () => {
    const rows = (bankId: string, sideId: string) => {
      const spent = txn("card", "CARD_SPEND", "2025-05-04", "400", "A SHOP MUMBAI");
      const paid = txn("bank", "WITHDRAWAL", "2025-06-02", "1000", "000000000001/BILLDKCARDCO", { id: bankId });
      const other = txn("card", "CARD_PAYMENT", "2025-06-02", "1000", "Other side of: 000000000001/BILLDKCARDCO", { id: sideId, raw: { mirrorOf: bankId } });
      return run([spent, paid, other], [link(paid, other)]);
    };
    const [a, b] = [rows("zz-bank", "aa-side"), rows("aa-bank", "zz-side")];
    expect(a.categories).toEqual({ shopping: "400", cardBills: "600" });
    expect([b.categories, b.parties]).toEqual([a.categories, a.parties]);
  });
  it("a payment into a card that no account here made is its own line, a fee waiver comes off fees, cashback is cashback", () => {
    const { categories, parties } = run([
      txn("card", "CARD_SPEND", "2025-05-20", "9000", "BLUE AIRLINES MUMBAI"),
      txn("card", "FEE", "2025-05-21", "118", "FUEL SURCHARGE"),
      txn("card", "CARD_PAYMENT", "2025-05-22", "100", "FUEL SURCHARGE WAIVER EXCL TAX"),
      txn("card", "CARD_PAYMENT", "2025-05-23", "50", "CASHBACK CREDIT"),
      txn("card", "CARD_PAYMENT", "2025-06-05", "9000", "PAYMENT RECEIVED. THANK YOU"),
    ]);
    expect(categories).toEqual({ travel: "9000", fees: "18", cashback: "-50", paidForYou: "-9000" });
    expect(parties["Payments into Card Co with no bank debit here"]).toBe("-9000");
  });
  it("a credit worded \"FSW\" is a fuel surcharge waiver like the others: it comes off the card's charges, and is no cashback or refund", () => {
    const { categories, parties } = run([
      txn("card", "CARD_SPEND", "2025-05-20", "2000", "BLUE FUELS MUMBAI"),
      txn("card", "FEE", "2025-05-20", "20", "FUEL SURCHARGE"),
      txn("card", "CARD_PAYMENT", "2025-06-02", "20", "CONSOLIDATED FSW FOR MAY 2025"),
      txn("card", "CARD_PAYMENT", "2025-06-03", "5", "Consolidated FSW for the month"),
      // the letters inside another word are no waiver
      txn("card", "CARD_PAYMENT", "2025-06-04", "30", "BLUEFSWORKS MUMBAI"),
    ]);
    expect(categories.fees).toBe("-5");
    expect(parties["Card Co other charges"]).toBe("-5");
    expect(categories.cashback).toBeUndefined();
  });
  it("the owner files a party once: every row follows, under each form of its name, and a statement's own lines cannot be filed", () => {
    const rows = [
      txn("bank", "WITHDRAWAL", "2025-05-06", "28000", "UPI-R SHARMA-9000000001@YBL-ABCD0000001-000000000001-UPI"),
      txn("bank", "WITHDRAWAL", "2025-06-06", "28000", "UPI TRANSFER TO R SHARMA (000000000002)"),
      txn("bank", "WITHDRAWAL", "2025-06-07", "500", "UPI-BLUEWORKS LIMIT-BW@SOMEBANK-ABCD0000001-000000000003-UPI"),
      txn("card", "CARD_SPEND", "2025-06-08", "700", "BLUEWORKS LIMITED MUMBAI"),
      txn("bank", "FEE", "2025-06-09", "18", "SMS CHARGES"),
    ];
    expect(run(rows).categories).toEqual({ people: "56000", other: "1200", fees: "18" });
    const filed = run(rows, [], { RSHARMA: "home", BLUEWORKS: "software", "=FEES:Bank One:other": "food" });
    expect(filed.categories).toEqual({ home: "56000", software: "1200", fees: "18" });
    const party = filed.s.parties.get("RSHARMA")!;
    expect([party.marked, party.fixed, party.keys]).toEqual([true, false, ["RSHARMA"]]);
    // a name the statement cut short joined the longer one
    expect(filed.s.parties.get("BLUEWORKSLIMIT")!.keys).toEqual(["BLUEWORKS", "BLUEWORKSLIMIT"]);
    expect(filed.s.parties.get("=FEES:Bank One:other")!.fixed).toBe(true);
  });
  it("a statement's own fees are a line per kind of charge, and annual and membership fees a category of their own", () => {
    const { categories, parties, s } = run([
      txn("card", "FEE", "2025-05-20", "3000", "MEMBERSHIP FEE"),
      txn("card", "FEE", "2025-05-20", "540", "GST/IGST@18%"),
      txn("card", "FEE", "2025-05-21", "100", "FOREX MARKUP"),
      txn("card", "FEE", "2025-05-21", "18", "GST/IGST@18%"),
      txn("card", "FEE", "2025-05-22", "50", "FINANCE CHARGES"),
      // GST no fee of its day is shown for
      txn("card", "FEE", "2025-05-23", "7", "GST"),
      txn("card", "FEE", "2025-05-24", "118", "CASH ADVANCE FEE"),
      // a fee waived comes off the kind its own words name
      txn("card", "CARD_PAYMENT", "2025-05-25", "3000", "MEMBERSHIP FEE WAIVER"),
      txn("bank", "FEE", "2025-05-26", "590", "DEBIT CARD ANNUAL FEE"),
      txn("bank", "FEE", "2025-05-27", "15", "SMS ALERT CHARGES"),
    ]);
    expect(categories).toEqual({ membership: "1130", fees: "308" });
    expect(parties).toEqual({
      "Card Co annual and membership fees": "540",
      "Bank One annual and membership fees": "590",
      "Card Co forex markup": "118",
      "Card Co interest and penal charges": "50",
      "Card Co GST and other tax on fees": "7",
      "Card Co other charges": "118",
      "Bank One other charges": "15",
    });
    expect([...s.parties.values()].every((p) => p.fixed && /^=FEES:(?:Card Co|Bank One):(?:membership|forex|interest|tax|other)$/.test(p.key))).toBe(true);
  });
  it("a payment company's handle files what was paid through it, on money sent and on money back alike", () => {
    const { categories, parties } = run([
      txn("bank", "WITHDRAWAL", "2025-05-06", "5000", "UPI-CRED-CRED.CLUB@SOMEBANK-ABCD0000001-000000000001-UPI"),
      txn("bank", "WITHDRAWAL", "2025-05-07", "1000", "UPI-CRED-CRED.FASTAG@SOMEBANK-ABCD0000001-000000000002-UPI"),
      txn("bank", "WITHDRAWAL", "2025-05-08", "499", "UPI-CRED-CRED.STORE@SOMEBANK-ABCD0000001-000000000003-UPI"),
      txn("bank", "DEPOSIT", "2025-05-09", "99", "UPI-CRED-CRED.STORE@SOMEBANK-ABCD0000001-000000000004-REFUND"),
      txn("bank", "WITHDRAWAL", "2025-05-10", "250", "UPI-CRED-CREDPAY.BLUECAFE@SOMEBANK-ABCD0000001-000000000005-UPI"),
      // a number where the name goes: the cab company its handle begins with, whatever was typed with it
      txn("bank", "WITHDRAWAL", "2025-05-11", "180", "UPI-9000000001-UBER@SOMEBANK-000000000006-CHARGE"),
    ]);
    expect(categories).toEqual({ cardBills: "5000", transport: "1180", shopping: "400", other: "250" });
    expect(parties).toEqual({ CRED: "5400", FASTag: "1000", BLUECAFE: "250", Uber: "180" });
  });
  it("what the payer typed counts on money sent, never on money received", () => {
    const { categories } = run([
      txn("bank", "WITHDRAWAL", "2025-05-06", "30000", "000000000001-TPT-RENT MAY-R SHARMA"),
      txn("bank", "DEPOSIT", "2025-05-07", "2000", "000000000002-TPT-GIFT FOR YOU-K RAO"),
    ]);
    expect(categories).toEqual({ home: "30000", people: "-2000" });
  });
  it("totals by month, the biggest single amounts, and one category's parties", () => {
    const { s } = run([
      txn("card", "CARD_SPEND", "2025-05-01", "900", "BLUE CAFE LUCKNOW"),
      txn("card", "CARD_SPEND", "2025-05-20", "4000", "BLUE AIRLINES MUMBAI"),
      txn("card", "CARD_SPEND", "2025-06-02", "300", "GREEN CAFE LUCKNOW"),
    ]);
    expect(byMonth(s.items, ...ALL).map((m) => [m.month, m.inr.toFixed()])).toEqual([["2025-05", "4900"], ["2025-06", "300"]]);
    expect(byMonth(s.items, "2025-06-01", "2025-06-30").map((m) => m.inr.toFixed())).toEqual(["300"]);
    expect(biggest(s.items, ...ALL, 2).map((i) => i.inr.toFixed())).toEqual(["4000", "900"]);
    expect(byParty(s, ...ALL, "food").map((p) => [p.party.name, p.inr.toFixed(), p.count, p.first])).toEqual([["BLUE CAFE", "900", 1, "2025-05-01"], ["GREEN CAFE", "300", 1, "2025-06-02"]]);
  });
  it("does not depend on the order of the rows", () => {
    const rows = [
      txn("card", "CARD_SPEND", "2025-05-01", "900", "BLUE CAFE LUCKNOW"),
      txn("bank", "WITHDRAWAL", "2025-05-02", "300", "UPI-BLUE CAFE-BLUECAFE.RZP@SOMEBANK-ABCD0000001-000000000001-ORDER"),
      txn("bank", "WITHDRAWAL", "2025-05-06", "700", "UPI-R SHARMA-9000000001@YBL-ABCD0000001-000000000001-UPI"),
    ];
    expect(run([...rows].reverse()).s.items).toEqual(run(rows).s.items);
  });
});

describe("money a payer of income pays back", () => {
  it("is one line a payer, beside what was paid into a card for the owner, and comes off the total", () => {
    const who = "NEFT CR-ABCD0000001-NORTHPEAK PRIVATE LIMITED-A PERSON-N000000000001";
    const transactions = [
      ...["2025-04-30", "2025-05-31", "2025-06-30"].map((d) => txn("bank", "DEPOSIT", d, "100000", who)),
      txn("bank", "DEPOSIT", "2025-05-12", "9000", who),
      txn("card", "CARD_SPEND", "2025-05-02", "9000", "AN AIRLINE DELHI"),
    ];
    const cf = cashFlow({ accounts, transactions, links: [], marks: { NORTHPEAK: "incomeBack" }, rate: () => null });
    const s = spending({ accounts, transactions, links: [], entries: cf.entries, marks: {} });
    expect(spendTotal(s.items, ...ALL).toFixed(2)).toBe(cashFlowTotals(cf.entries, ...ALL).spending.toFixed(2));
    expect(spendTotal(s.items, ...ALL).toFixed()).toBe("0");
    expect(Object.fromEntries(byCategory(s.items, ...ALL).map((c) => [c.category, c.inr.toFixed()]))).toEqual({ travel: "9000", paidForYou: "-9000" });
    expect(byParty(s, ...ALL).map((p) => [p.party.name, p.party.fixed, p.inr.toFixed()])).toContainEqual(["Reimbursed by NORTHPEAK PRIVATE LIMITED", true, "-9000"]);
    // the line names its payer as Cash flow's "Who pays you" knows it, so the page can lead there; no other line names one
    expect(byParty(s, ...ALL).map((p) => reimbursedBy(p.party)).filter((k) => k !== null)).toEqual([payerKey("NORTHPEAK PRIVATE LIMITED")]);
  });
});

describe("spending that is to be reimbursed", () => {
  const who = "NEFT CR-ABCD0000001-NORTHPEAK PRIVATE LIMITED-A PERSON-N000000000001";
  const transactions = [
    ...["2025-04-30", "2025-05-31", "2025-06-30"].map((d) => txn("bank", "DEPOSIT", d, "100000", who)),
    txn("card", "CARD_SPEND", "2025-05-02", "9000", "AN AIRLINE DELHI"),
    txn("card", "CARD_SPEND", "2025-05-20", "4000", "AN AIRLINE DELHI"),
    txn("card", "CARD_SPEND", "2025-05-03", "600", "BLUE CAFE MUMBAI"),
    // the first flight is paid back the month after
    txn("bank", "DEPOSIT", "2025-06-12", "9000", who),
  ];
  const cf = cashFlow({ accounts, transactions, links: [], marks: { NORTHPEAK: "incomeBack" }, rate: () => null });
  const read = (claims: Record<string, "all" | "yes" | "no">) => spending({ accounts, transactions, links: [], entries: cf.entries, marks: {}, claims });
  const flight = (s: ReturnType<typeof read>, day: string) => s.items.find((i) => i.date === day && i.inr.gt(0))!;
  const split = (s: ReturnType<typeof read>, from: string, to: string) => Object.fromEntries(Object.entries(claimSplit(s.items, from, to)).map(([k, v]) => [k, v.toFixed()]));

  it("unmarked, everything spent is the owner's own, and what was reimbursed stands apart", () => {
    const s = read({});
    expect(s.items.some((i) => i.claim)).toBe(false);
    expect(split(s, ...ALL)).toEqual({ own: "13600", claim: "0", back: "9000" });
    // more was reimbursed than was marked: some of what it paid for is not marked
    expect(stillOwed(s.items, "2025-12-31").toFixed()).toBe("-9000");
  });

  it("one row said to be: it leaves the owner's own spending in its month, whenever it is reimbursed, and no total changes", () => {
    const plain = read({});
    const s = read({ [flight(plain, "2025-05-02").rowKey!]: "yes" });
    expect(s.items.filter((i) => i.claim).map((i) => [i.date, i.inr.toFixed(), i.rowSaid])).toEqual([["2025-05-02", "9000", "yes"]]);
    expect(split(s, "2025-05-01", "2025-05-31")).toEqual({ own: "4600", claim: "9000", back: "0" });
    expect(split(s, "2025-06-01", "2025-06-30")).toEqual({ own: "0", claim: "0", back: "9000" });
    expect(ownItems(s.items).map((i) => i.inr.toFixed())).toEqual(["600", "4000"]);
    expect(byMonth(s.items, ...ALL).map((m) => [m.month, m.inr.toFixed(), m.claim.toFixed()])).toEqual([["2025-05", "13600", "9000"], ["2025-06", "-9000", "0"]]);
    // what Cash flow counts is as it was
    expect(spendTotal(s.items, ...ALL).toFixed(2)).toBe(cashFlowTotals(cf.entries, ...ALL).spending.toFixed(2));
    // owed until it is paid back, then nothing
    expect([stillOwed(s.items, "2025-05-31").toFixed(), stillOwed(s.items, "2025-06-30").toFixed()]).toEqual(["9000", "0"]);
  });

  it("a party said to be: every row of it, but one the owner said was their own", () => {
    const plain = read({});
    const airline = plain.parties.get(flight(plain, "2025-05-02").party)!;
    const all = read(Object.fromEntries(airline.keys.map((k) => [k, "all" as const])));
    expect(all.parties.get(airline.key)!.claimAll).toBe(true);
    expect(split(all, ...ALL)).toEqual({ own: "600", claim: "13000", back: "9000" });
    const butOne = read({ ...Object.fromEntries(airline.keys.map((k) => [k, "all" as const])), [flight(plain, "2025-05-20").rowKey!]: "no" });
    expect(split(butOne, ...ALL)).toEqual({ own: "4600", claim: "9000", back: "9000" });
    expect(flight(butOne, "2025-05-20").rowSaid).toBe("no");
  });

  it("a line of the statement itself cannot be marked, and a mark depends on nothing but what the statement prints", () => {
    const s = read({});
    expect(s.items.filter((i) => i.back).map((i) => i.rowKey)).toEqual([null]);
    // the same rows under other ids and in another order (everything imported again) take the same mark
    const key = flight(s, "2025-05-02").rowKey!;
    expect(key).toMatch(/\|2025-05-02\|9000\.00$/);
    const imported = [...transactions].reverse().map((t, i) => ({ ...t, id: `again-${i}` }));
    const flow = cashFlow({ accounts, transactions: imported, links: [], marks: { NORTHPEAK: "incomeBack" }, rate: () => null });
    const again = spending({ accounts, transactions: imported, links: [], entries: flow.entries, marks: {}, claims: { [key]: "yes" } });
    expect(again.items.filter((i) => i.claim).map((i) => [i.date, i.inr.toFixed()])).toEqual([["2025-05-02", "9000"]]);
  });
});
