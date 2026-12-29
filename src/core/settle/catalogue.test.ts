// The document guides and the import plan's sources. All narrations below are synthetic.
import { describe, expect, it } from "vitest";
import { fromAddOn } from "@/addons/install";
import { ACCOUNT_TYPES, type AccountType } from "@/core/model/enums";
import { DOCUMENT_GUIDES, PLAN_GROUP_KEY, PLAN_SOURCES, guideById, holdingsGuideFor, sourceForAccount, statementGuideFor } from "./catalogue";

const REQUIRED_GUIDES = [
  "zerodha-funds-statement", "zerodha-tradebook-equity", "zerodha-tradebook-mf", "zerodha-taxpnl",
  "depository-cas", "cams-cas",
  "bank-statement-axis", "bank-statement-boi", "bank-statement-canara", "bank-statement-dbs", "bank-statement-hdfc",
  "card-statement-amex", "card-statement-axis", "card-statement-hdfc", "card-statement-icici", "card-statement-sbi",
  "fd-advice", "fd-advice-axis", "fd-advice-boi", "fd-advice-canara", "fd-advice-hdfc", "company-fd-statement", "bond-terms",
  "gold-invoice", "manual-valuation",
  "stable-bonds-report", "stable-fd-receipts", "axis-forex-statement", "wint-holdings", "ppf-statement", "epf-passbook", "nps-transactions",
  "equitylist-grants",
  "indmoney-us-statement", "digital-gold-statement", "physical-gold-list", "hdfcsec-trades", "hdfcsec-ledger",
  "account-statement",
];

const acct = (institution: string, name: string, type: AccountType) => ({ institution, name, type });

/** Which sources a narration names, by their narration words. */
const named = (narration: string) => PLAN_SOURCES.filter((s) => s.narrationWords.some((w) => w.test(narration))).map((s) => s.id);

describe("document guides", () => {
  it("has unique ids and every id the open-items engine uses", () => {
    const ids = DOCUMENT_GUIDES.map((g) => g.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of REQUIRED_GUIDES) expect(ids, id).toContain(id);
  });

  it("guideById returns the guide and throws on an unknown id", () => {
    expect(guideById("cams-cas").institution).toBe("CAMS / KFintech");
    expect(() => guideById("no-such-guide")).toThrow(/no-such-guide/);
  });

  it("never asks for a broker's holdings export: the depository CAS is the holdings check", () => {
    const brokerish = /zerodha|console|kite|hdfc\s*sec/i;
    for (const g of DOCUMENT_GUIDES) {
      const text = `${g.title} ${g.steps}`;
      if (brokerish.test(text) || brokerish.test(g.institution)) expect(text, g.id).not.toMatch(/holdings?/i);
      expect(text, g.id).not.toMatch(/portfolio\s*→\s*holdings/i);
    }
    const ids = DOCUMENT_GUIDES.map((g) => g.id);
    expect(ids.filter((id) => /(zerodha|hdfcsec).*holding/.test(id))).toEqual([]);
  });

  it("is written as the style asks: steps with arrows, a period to request, no em-dashes", () => {
    for (const g of DOCUMENT_GUIDES) {
      const text = [g.title, g.steps, g.format, g.range, ...(g.notes ?? [])].join(" ");
      expect(text, g.id).not.toMatch(/[—–]/);
      expect(g.range.length, g.id).toBeGreaterThan(0);
      expect(g.format.length, g.id).toBeGreaterThan(0);
    }
    const withArrows = DOCUMENT_GUIDES.filter((g) => g.steps.includes("→")).length;
    expect(withArrows).toBeGreaterThan(DOCUMENT_GUIDES.length * 0.8);
  });
});

describe("plan sources", () => {
  it("have unique ids, known types and groups, and guides that exist", () => {
    const ids = PLAN_SOURCES.map((s) => s.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const s of PLAN_SOURCES) {
      expect(ACCOUNT_TYPES, s.id).toContain(s.accountType);
      expect(PLAN_GROUP_KEY[s.group], s.id).toBeTruthy();
      expect(s.guides.length, s.id).toBeGreaterThan(0);
      for (const g of s.guides) expect(() => guideById(g), `${s.id} → ${g}`).not.toThrow();
    }
  });

  it("stand by kind and then by name; banks and brokers before the depository CAS, and the CAS before the bond platforms", () => {
    const at = (id: string) => PLAN_SOURCES.findIndex((s) => s.id === id);
    for (const id of ["axis-bank", "hdfc-bank", "hdfc-securities", "zerodha"]) expect(at(id), id).toBeLessThan(at("depository-cas"));
    for (const id of ["stable-bonds", "wint-wealth"]) expect(at(id), id).toBeGreaterThan(at("depository-cas"));
    // each kind stands together, its own by name
    const own = PLAN_SOURCES.filter((s) => !fromAddOn(s));
    const kinds = own.map((s) => (s.group === "fixed_income" ? s.accountType : s.group));
    expect(kinds.filter((k, i) => k !== kinds[i - 1])).toEqual([...new Set(kinds)]);
    for (const kind of new Set(kinds)) {
      const names = own.filter((_, i) => kinds[i] === kind).map((s) => s.institution);
      expect([...names].sort((a, b) => a.localeCompare(b)), kind).toEqual(names);
    }
  });

  it("have distinct display names, so '₹X sent to <institution>' never names a bank that already has an account", () => {
    const names = PLAN_SOURCES.map((s) => s.institution);
    expect(new Set(names).size).toBe(names.length);
  });

  it("list no hidden holdings-export source", () => {
    expect(PLAN_SOURCES.filter((s) => s.guides.some((g) => /holding/.test(g) && /zerodha|hdfcsec/.test(g)))).toEqual([]);
  });

  it("match an import's parser id or a suggested file name to the right source only", () => {
    const matching = (text: string) => PLAN_SOURCES.filter((s) => s.institutionMatch.test(text)).map((s) => s.id);
    expect(matching("nsdl_cdsl_cas")).toEqual(["depository-cas"]);
    expect(matching("cams_cas")).toEqual(["cams-kfintech"]);
    expect(matching("epfo_passbook")).toEqual(["epf"]);
    expect(matching("nps_protean_statement")).toEqual(["nps"]);
    expect(matching("indmoney_us_stocks")).toEqual(["indmoney-us"]);
    // a savings statement never counts as the card, nor BOI savings as BOI FDs, nor the Forex card as the credit card
    expect(matching("hdfc-savings-2020-01-to-2026-09.pdf")).toEqual(["hdfc-bank"]);
    expect(matching("hdfc_fd_summary")).toEqual(["hdfc-bank"]);
    expect(matching("boi_savings")).toEqual(["boi-savings"]);
    expect(matching("axis_forex_card_pdf")).toEqual(["axis-bank"]);
    expect(matching("hdfcsec-trades-FY2025-26.xls")).toEqual(["hdfc-securities"]);
    expect(matching("sbi-card-2026-09.pdf")).toEqual(["sbi-card"]);
    expect(matching("State Bank of India")).toEqual([]);
    // every suggested path (folder and file) names its own source's institution
    for (const s of PLAN_SOURCES) {
      const path = guideById(s.guides[0]!).saveAs;
      if (path && !path.includes("<company>")) expect(s.institutionMatch.test(path), `${s.id}: ${path}`).toBe(true);
    }
  });

  it("recognise the Stable Bonds and Wint Wealth reports by their file names", () => {
    const matching = (text: string) => PLAN_SOURCES.filter((s) => s.institutionMatch.test(text)).map((s) => s.id);
    expect(matching("stable_bonds_report")).toEqual(["stable-bonds"]);
    expect(matching("investment-report_FY25-26_Stable_Bonds_01-04-2026.xlsx")).toEqual(["stable-bonds"]);
    expect(matching("WintWealth_Report_INVESTMENT_TRANSACTIONS_ALL_TIME_0000000000.xlsx")).toEqual(["wint-wealth"]);
    expect(matching("Wint Wealth")).toEqual(["wint-wealth"]);
    expect(matching("Winter coat fund")).toEqual([]);
    // "Stable Money" names both; the account's type decides which (sourceForAccount)
    expect(matching("Stable Money")).toEqual(["stable-bonds", "stable-fds"]);
  });

  it("say which account and type each import goes into", () => {
    for (const s of PLAN_SOURCES) {
      const g = guideById(s.guides[0]!);
      expect(g.account, `${s.id} → ${g.id}`).toBeTruthy();
      expect(ACCOUNT_TYPES, `${s.id} → ${g.id}`).toContain(g.accountType);
    }
    expect(guideById("stable-bonds-report").accountType).toBe("bond_platform");
    expect(guideById("stable-fd-receipts").accountType).toBe("fd_platform");
    expect(guideById("wint-holdings").account).toBe("Wint Wealth · Bonds");
    expect(guideById("depository-cas").account).toMatch(/Zerodha · Kite-Coin.*Wint Wealth · Bonds.*CAMS KFintech · Folios/);
  });
});

describe("narration words", () => {
  it("are whole words, case-insensitive, and never stateful", () => {
    for (const s of PLAN_SOURCES) {
      for (const w of s.narrationWords) {
        expect(w.flags, `${s.id} ${w.source}`).toBe("i");
        expect(w.source.startsWith("\\b"), `${s.id} ${w.source}`).toBe(true);
        expect(w.source.endsWith("\\b"), `${s.id} ${w.source}`).toBe(true);
      }
    }
  });

  it.each([
    ["NEFT DR-UTIB0000123-SHRIRAM FINANCE LIMITED-NETBANK", "shriram-finance"],
    ["NEFT CR-YESB0000001-SHRIRAMFIN-FD INTEREST", "shriram-finance"],
    ["IMPS-412345678901-SHRIRAM TRANSPORT FINANCE CO-FD", "shriram-finance"],
    ["NEFT DR-UTIB0000123-BAJAJ FINANCE LTD-FIXED DEPOSIT", "bajaj-finance"],
    ["NEFT CR-YESB0000001-LIC HOUSING FINANCE-FD INTEREST", "lic-housing-finance"],
    ["UPI/P2M/412345678901/STABLE MONEY/ICICI BANK/bond", "stable-bonds"],
    ["UPI/P2M/412345678901/WINTWEALTH/YES BANK/bond", "wint-wealth"],
    ["NEFT DR-UTIB0000123-WINT CAPITAL PVT LTD-NETBANK", "wint-wealth"],
    ["TRANSFER TO PPF A/C 00001", "ppf-canara"],
    ["NEFT CR-SBIN0000001-EPFO-FINAL SETTLEMENT", "epf"],
    ["NEFT DR-UTIB0000123-NPS TRUST A/C PROTEAN-NETBANK", "nps"],
    ["ACH D- HDFC MUTUAL FUND-SIP 0001", "cams-kfintech"],
    ["ACH D- PPFAS MUTUAL FUND-SIP", "cams-kfintech"],
    ["IMPS-412345678901-INDWEALTH-XXXX1234-US STOCKS", "indmoney-us"],
    ["UPI/P2M/412345678901/SAFEGOLD/YES BANK/gold", "digital-gold"],
    ["PAYU*MMTC PAMP INDIA PVT LTD", "digital-gold"],
    ["NEFT DR-HDFC0000001-HDFC SECURITIES LTD-NETBANK", "hdfc-securities"],
    ["BILLDESK*AMERICAN EXPRES", "amex-card"],
    ["BILLDESKSBICARD", "sbi-card"],
    ["CC 0000XXXXXXXXXX1234 AUTOPAY SI-TAD", "hdfc-card"],
    ["BIL/BPAY/000123456789/ICICI BANK CREDIT CARD", "icici-card"],
    ["INWARD REMITTANCE-DBSSSGSGXXX-SGD TRANSFER", "dbs-singapore"],
    ["ATOMZERODHA", "zerodha"],
    ["UPI-ZERODHA BROKING LTD-zerodha1@hdfcbank-412345678901-FUNDS", "zerodha"],
    ["UPI-ICCL-icclzerodha@yespay-412345678901-COIN", "zerodha"],
  ])("%s names %s", (narration, id) => {
    expect(named(narration)).toEqual([id]);
  });

  it("covers at least eight sources with a positive narration", () => {
    expect(PLAN_SOURCES.filter((s) => s.narrationWords.length > 0).length).toBeGreaterThanOrEqual(8);
  });

  it.each([
    "UPI-SHRIRAM K-shriram.k@okaxis-PAYMENT FOR DINNER",
    "ACH D- BAJAJ FINANCE LTD-EMI 0001",
    "ACH D- LIC HOUSING FINANCE LTD-0001",
    "UPI-WINTER WEAR STORE",
    "POS AMEXPRESSO CAFE",
    "UPI-PPFASTFOOD",
    "UPI/P2M/412345678901/PPFAS ASSET MGMT/HDFC BANK/",
    "UPI-NPS SWEETS-nps.sweets@okhdfcbank-SNACKS",
    "NEFT-NPS INTERNATIONAL SCHOOL-TERM FEES",
    "PROTEAN EGOV TECHNOLOGIES-PAN APPLICATION FEE",
    "NEFT CR-HDFC0000123-EMPLOYER PVT LTD-SALARY OCT",
    "IMPS-412345678901-SBIN0001234-RENT",
    "ACH C- JUPITER WAGONS LTD-DIVIDEND",
    "UPI/P2M/412345678901/AMAZON PAY/YES BANK/",
    "NEFT/AXOIC1234/RENT PAYER/CANARA BANK/",
    "UPI-PAYER NAME-payer@boi-412345678901-BANK OF INDIA",
    "POS DIGITAL GOLDSMITH STUDIO",
    "NEFT-AMERICAN EXPORTS PVT LTD-INVOICE",
    "UPI-STABLE GROCERIES-412345678901",
    "POS ATOMIC FITNESS",
    "UPI-SAFEGUARD SECURITY SERVICES",
    "UPI-HDFC ERGO GENERAL INSURANCE-412345678901",
    "ATM WDL-DBSS0IN0811-CASH",
    "POS SBI CARDIFF SNACKS",
  ])("%s names no source", (narration) => {
    expect(named(narration)).toEqual([]);
  });
});

describe("guides for an account", () => {
  it.each([
    [acct("HDFC Bank", "Savings", "bank"), "bank-statement-hdfc", "fd-advice-hdfc"],
    [acct("Axis Bank", "Savings", "bank"), "bank-statement-axis", "fd-advice-axis"],
    [acct("Canara Bank", "Savings", "bank"), "bank-statement-canara", "fd-advice-canara"],
    [acct("Bank of India", "Savings", "bank"), "bank-statement-boi", "fd-advice-boi"],
    [acct("Jupiter", "Savings", "bank"), "bank-statement-jupiter", "fd-advice"],
    // a bank the catalogue does not know gets the general guides
    [acct("Sample Bank", "Savings", "bank"), "account-statement", "fd-advice"],
    [acct("Kotak", "Savings", "bank"), "account-statement", "fd-advice"],
    [acct("HDFC Bank", "Regalia", "credit_card"), "card-statement-hdfc", "manual-valuation"],
    [acct("Amex", "Platinum", "credit_card"), "card-statement-amex", "manual-valuation"],
    [acct("SBI Card", "SimplyCLICK", "credit_card"), "card-statement-sbi", "manual-valuation"],
    [acct("Zerodha", "Kite", "broker"), "zerodha-funds-statement", "depository-cas"],
    [acct("HDFC Securities", "Demat", "broker"), "hdfcsec-ledger", "depository-cas"],
    [acct("INDmoney", "US stocks", "broker"), "indmoney-us-statement", "indmoney-us-statement"],
    [acct("Other broker", "Demat", "broker"), "account-statement", "depository-cas"],
    [acct("CAMS", "Folios", "mf_folio_set"), "cams-cas", "cams-cas"],
    [acct("Canara Bank", "PPF", "ppf"), "ppf-statement", "ppf-statement"],
    [acct("EPFO", "Employer one", "epf"), "epf-passbook", "epf-passbook"],
    [acct("Protean", "Tier I", "nps"), "nps-transactions", "nps-transactions"],
    [acct("Stable Money", "FDs", "fd_platform"), "stable-fd-receipts", "stable-fd-receipts"],
    [acct("Stable Money", "Bonds", "bond_platform"), "stable-bonds-report", "stable-bonds-report"],
    [acct("Wint Wealth", "Bonds", "bond_platform"), "wint-holdings", "wint-holdings"],
    [acct("Shriram Finance", "FD", "fd_platform"), "company-fd-statement", "company-fd-statement"],
    [acct("Bajaj Finance", "FDs", "fd_platform"), "company-fd-statement", "company-fd-statement"],
    [acct("HDFC Bank", "FD 0001", "fd_platform"), "fd-advice-hdfc", "fd-advice-hdfc"],
    [acct("Some NBFC", "FD", "fd_platform"), "fd-advice", "fd-advice"],
    [acct("Some platform", "Bonds", "bond_platform"), "account-statement", "account-statement"],
    [acct("Acme Inc", "Options", "esop_plan"), "equitylist-grants", "equitylist-grants"],
    [acct("Paytm", "Paytm Gold", "physical"), "digital-gold-statement", "digital-gold-statement"],
    [acct("Bank Locker", "Gold", "physical"), "physical-gold-list", "manual-valuation"],
  ])("%o: statement %s, holdings %s", (account, statement, holdings) => {
    expect(statementGuideFor(account)).toBe(statement);
    expect(holdingsGuideFor(account)).toBe(holdings);
  });
});

describe("sourceForAccount", () => {
  it.each([
    [acct("HDFC Bank", "Savings", "bank"), "hdfc-bank"],
    [acct("HDFC", "Millennia", "credit_card"), "hdfc-card"],
    [acct("HDFC Securities", "Demat", "broker"), "hdfc-securities"],
    [acct("HDFC Bank", "Locker", "physical"), "physical-gold"],
    [acct("HDFC Bank", "FD 0001", "fd_platform"), "hdfc-bank"],
    [acct("Axis Bank", "Forex card", "bank"), "axis-bank"],
    [acct("Axis Bank", "Ace", "credit_card"), "axis-card"],
    [acct("Canara Bank", "Savings", "bank"), "canara-bank"],
    [acct("Canara Bank", "Retirement", "ppf"), "ppf-canara"],
    [acct("Bank of India", "Savings", "bank"), "boi-savings"],
    [acct("Bank of India", "Deposits", "fd_platform"), "boi-fds"],
    [acct("ICICI Bank", "Amazon Pay", "credit_card"), "icici-card"],
    [acct("Zerodha", "Coin", "broker"), "zerodha"],
    [acct("Shriram Finance", "FD", "fd_platform"), "shriram-finance"],
    [acct("Bajaj Finance", "FDs", "fd_platform"), "bajaj-finance"],
    [acct("Bank of India FDs", "FDs", "fd_platform"), "boi-fds"],
    [acct("Stable Money", "Bonds", "bond_platform"), "stable-bonds"],
    [acct("Stable Bonds", "Bonds", "bond_platform"), "stable-bonds"],
    [acct("Stable Money", "FDs", "fd_platform"), "stable-fds"],
    [acct("Wint Wealth", "Bonds", "bond_platform"), "wint-wealth"],
  ])("%o belongs to %s", (account, id) => {
    expect(sourceForAccount(account)?.id).toBe(id);
  });

  it("is null for an institution outside the plan, including a State Bank of India or ICICI savings account", () => {
    expect(sourceForAccount(acct("Kotak", "Savings", "bank"))).toBeNull();
    expect(sourceForAccount(acct("State Bank of India", "Savings", "bank"))).toBeNull();
    expect(sourceForAccount(acct("ICICI Bank", "Savings", "bank"))).toBeNull();
    expect(sourceForAccount(acct("Broker", "Demat", "broker"))).toBeNull();
  });
});
