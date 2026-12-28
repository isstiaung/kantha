import { describe, expect, it } from "vitest";
import { accountNarrationNames, bankOfAccount, counterpartyBanks, isReversal, namesDifferentParties, narrationNamesAccount, narrationNamesInstitution, paysMerchant, sharedReference } from "./match";

describe("narrationNamesInstitution", () => {
  it("matches the institution as a whole word, never inside the bank half of a UPI handle, an IFSC or an IMPS code", () => {
    expect(narrationNamesInstitution("UPI-ZERODHA BROKING LTD-ZERODHABROKING@HDFCBANK-HDFC0000001-123", "Zerodha")).toBe(true);
    expect(narrationNamesInstitution("UPI-ZERODHA BROKING LTD-ZERODHABROKING@HDFCBANK-HDFC0000001-123", "HDFC Bank")).toBe(false);
    expect(narrationNamesInstitution("UPI-CRED-CRED.CLUB@AXISB-AXIS0000123-CARD PAYMENT", "Axis Bank")).toBe(false);
    expect(narrationNamesInstitution("IMPS-123456-FRIEND/HDFC/XXXXXX0001", "HDFC Bank")).toBe(false);
    // a merchant payment is read by its merchant field: the broker's collect handle is a merchant, the bank after it is the merchant's
    expect(narrationNamesInstitution("UPI/P2M/123456/Zerodha Broking Ltd /aB1cDe/HDFC BANK LTD", "Zerodha")).toBe(true);
    expect(narrationNamesInstitution("UPI/P2M/123456/Zerodha Broking Ltd /aB1cDe/HDFC BANK LTD", "HDFC Bank")).toBe(false);
    expect(narrationNamesInstitution("UPI/P2M/123456/SWIGGY/abc/HDFC BANK LTD", "HDFC Bank")).toBe(false);
    expect(narrationNamesInstitution("NEFT CR-ZERODHA BROKING LIMITED-PAYOUT", "Zerodha")).toBe(true);
  });
  it("reads the user half of a UPI handle as the other party", () => {
    expect(narrationNamesInstitution("UPI-123456-ZERODHA1@HDFCBANK-789-COIN DEPOSIT 42", "Zerodha")).toBe(true);
    expect(narrationNamesInstitution("UPI-123456-ZERODHA.PAYMENT@ICICI-789", "Zerodha")).toBe(true);
    expect(narrationNamesInstitution("UPI-123456-PAY.ZERODHA@ICICI-789", "Zerodha")).toBe(true);
    expect(narrationNamesInstitution("UPI-123456-ZERODHA1@HDFCBANK-789-COIN DEPOSIT 42", "HDFC Bank")).toBe(false);
    // a handle that merely starts with the token's letters is someone else
    expect(narrationNamesInstitution("UPI-SBICARD@SBI-123-CARD BILL", "SBI")).toBe(false);
    expect(narrationNamesInstitution("UPI-SBICARD@SBI-123-CARD BILL", "State Bank of India")).toBe(false);
    expect(narrationNamesInstitution("UPI-ZERODHABROKING@HDFCBANK-123", "Zerodha")).toBe(false);
  });
  it("peels a payment gateway's name off the payee", () => {
    expect(narrationNamesInstitution("1234567890/ATOMZERODHA", "Zerodha")).toBe(true);
    expect(narrationNamesInstitution("BILLDESKHDFC CARD PAYMENT", "HDFC Bank")).toBe(true);
    expect(narrationNamesInstitution("RAZORPAYSOFTWARE PVT LTD", "Zerodha")).toBe(false);
    expect(narrationNamesInstitution("ATOMIC HABITS BOOKSTORE", "Atom")).toBe(false);
  });
  it("does not read \"wallet\" as naming one app's wallet: a top-up of another is not money into it", () => {
    expect(narrationNamesInstitution("UPI-ADD MONEY TO WALLET-PAYAPP@OKBANK-123456", "Samplepay Wallet")).toBe(false);
    expect(narrationNamesAccount("UPI-ADD MONEY TO WALLET-PAYAPP@OKBANK-123456", { institution: "Samplepay Wallet", identifiers: {}, type: "bank" })).toBe(false);
    // the distinctive word still names it
    expect(narrationNamesInstitution("ACH D- SAMPLEPAY-123456", "Samplepay Wallet")).toBe(true);
    // a name that is nothing but generic words still matches as a whole phrase
    expect(narrationNamesInstitution("UPI-ADD MONEY TO WALLET-123", "Wallet")).toBe(true);
  });
});

describe("narrationNamesAccount", () => {
  const zerodha = { institution: "Zerodha", identifiers: {} as Record<string, string> };
  it("knows the clearing corporation Coin pays through", () => {
    expect(narrationNamesAccount("UPI-INDIANCLEARINGCORPOR-BSESTARMFRZP@ICICI-ICIC0DC0001-123", zerodha)).toBe(true);
    expect(narrationNamesAccount("UPI-INDIAN CLEARING CORP-ICCLZERODHA@YESPAY-YESB0YESUPI-123", zerodha)).toBe(true);
    expect(narrationNamesAccount("UPI-INDIAN CLEARING CORP-ICCLZERODHA@YESPAY-YESB0YESUPI-123", { institution: "HDFC Bank", identifiers: {} })).toBe(false);
    expect(narrationNamesAccount("UPI-INDIAN OIL-IOCL@SBI-123", zerodha)).toBe(false);
    expect(narrationNamesAccount("UPI/P2M/123/ICCL ZERODHA /fGhIjK/HDFC BANK LTD", zerodha)).toBe(true);
    expect(narrationNamesAccount("UPI/P2M/123/SWIGGY/abc/HDFC BANK LTD", zerodha)).toBe(false);
  });
  it("takes the user's own names, comma-separated, as phrases", () => {
    const groww = { institution: "Groww", identifiers: { narrationNames: "Nextbillion Technology, BSE StAR MF" } };
    expect(narrationNamesAccount("NEFT DR-NEXTBILLION TECHNOLOGY PVT LTD", groww)).toBe(true);
    expect(narrationNamesAccount("UPI-BSESTARMFRZP@ICICI-123", groww)).toBe(true);
    expect(narrationNamesAccount("UPI-NEXT DOOR CAFE-123", groww)).toBe(false);
    expect(accountNarrationNames(groww)).toEqual(["Nextbillion Technology", "BSE StAR MF"]);
    expect(accountNarrationNames(zerodha)).toEqual(["Indian Clearing Corp", "BSE StAR MF", "ICCL", "BSE India"]);
  });
});

describe("a word many institutions share never names one", () => {
  const sample = { institution: "Sample Finance", identifiers: {}, type: "fd_platform" as const };
  it("another lender's payout is not Sample Finance's", () => {
    expect(narrationNamesAccount("NEFT CR-SBIN0000ABC-OTHER FINANCE LIMITED-A TOWN", sample)).toBe(false);
    expect(narrationNamesAccount("NEFT CR-ICIC0000001-EXAMPLE FINANCE PRIVATE LIMITED-T", sample)).toBe(false);
    expect(narrationNamesAccount("NEFT/OTHR00001/ZENITH SMALL FINANCE BANK", sample)).toBe(false);
  });
  it("its own name still does", () => {
    expect(narrationNamesAccount("NEFT CR-UTIB0000001-SAMPLE FINANCE LTD.ERSTWHILE SAMPL", sample)).toBe(true);
    expect(narrationNamesAccount("PAYMENT TO SAMPLE MONEY", { institution: "Sample Money", identifiers: {} })).toBe(true);
    expect(narrationNamesAccount("NEFT CR-PLANET MONEY", { institution: "Sample Money", identifiers: {} })).toBe(false);
  });
});

describe("narrationNamesAccount: a short single name stands as a whole word", () => {
  it("does not claim longer words that start with it", () => {
    const acct = { institution: "Kotak", identifiers: { narrationNames: "Demo" } };
    expect(narrationNamesAccount("NEFT CR-DEMOCRAT ENTERPRISES", acct)).toBe(false);
    expect(narrationNamesAccount("UPI-DEMOS TRUST", acct)).toBe(false);
    expect(narrationNamesAccount("IMPS-DEMO-REPAY", acct)).toBe(true);
    const long = { institution: "Kotak", identifiers: { narrationNames: "Nextbillion" } };
    expect(narrationNamesAccount("NEFT CR-NEXTBILLIONTECH", long)).toBe(true);
  });
});

describe("a bank's name inside a group company's names the company, not the bank", () => {
  it("fund houses, insurers and securities arms of a bank do not name the user's account at that bank", () => {
    expect(narrationNamesInstitution("CANARA ROBECO MUTUA-123456EQ", "Canara")).toBe(false);
    expect(narrationNamesInstitution("O/MF-CANARA ROBECO-CRFINGP -123456", "Canara")).toBe(false);
    expect(narrationNamesInstitution("NEFT CR-HDFC0000123-HDFC MUTUAL FUND-HOLDER", "HDFC Bank")).toBe(false);
    expect(narrationNamesInstitution("NEFT CR-SBIN0000ABC-SBI FUNDS MANAGEMENTPRIVATE LIMITE-HOLDER", "SBI")).toBe(false);
    expect(narrationNamesInstitution("1234567 AXIS MF 12345 / MC-GP", "Axis Bank")).toBe(false);
    expect(narrationNamesInstitution("ACH D- AXIS MUTUAL FUND-SIP", "Axis")).toBe(false);
    expect(narrationNamesInstitution("ACH D- ICICI PRUDENTIAL LIFE-PREMIUM", "ICICI Bank")).toBe(false);
    expect(narrationNamesInstitution("NEFT DR-ICIC0000001-ICICI LOMBARD GIC-POLICY", "ICICI Bank")).toBe(false);
    expect(narrationNamesInstitution("NEFT CR-KKBK0000123-KOTAK SECURITIES LTD-PAYOUT", "Kotak")).toBe(false);
    expect(narrationNamesInstitution("NEFT CR-KKBK0000123-KOTAK MAHINDRA ASSET MANAGEMENT-REDEMPTION", "Kotak Mahindra Bank")).toBe(false);
    expect(narrationNamesInstitution("ACH D- HDFC LIFE INSURANCE-PREMIUM", "HDFC")).toBe(false);
    expect(narrationNamesInstitution("ACH D- CANARA HSBC LIFE-PREMIUM", "Canara")).toBe(false);
    // the bank itself still counts, before "BANK" or alone
    expect(narrationNamesInstitution("NEFT CR-A N OTHER-KOTAK MAHINDRA BANK", "Kotak")).toBe(true);
    expect(narrationNamesInstitution("FUND TRANSFER TO HDFC BANK SAVINGS", "HDFC")).toBe(true);
    expect(narrationNamesInstitution("TRANSFER TO CANARA SB", "Canara")).toBe(true);
    // an account at the group company itself is named by it
    expect(narrationNamesInstitution("NEFT DR-HDFC0000123-HDFC MUTUAL FUND-SIP", "HDFC Mutual Fund")).toBe(true);
    expect(narrationNamesInstitution("NEFT CR-KKBK0000123-KOTAK SECURITIES LTD-PAYOUT", "Kotak Securities")).toBe(true);
    // the same for an account and the health check that uses it
    expect(narrationNamesAccount("CANARA ROBECO MUTUA-123456EQ", { institution: "Canara", identifiers: {}, type: "bank" })).toBe(false);
  });
  it("an IMPS bank code before a masked account names the counterparty's bank, with a hyphen as with a slash", () => {
    expect(narrationNamesInstitution("IMPS-412345678901-A N OTHER-HDFC-XXXXXXXX0001-RENT", "HDFC Bank")).toBe(false);
    expect(narrationNamesInstitution("IMPS-412345678901-A N OTHER-CNRB-XXXXXXXX0001-RENT", "Canara")).toBe(false);
  });
});

describe("what a narration says about the other side of a transfer", () => {
  it("counterpartyBanks reads IFSC codes, IMPS bank codes and bank-name fields, never the bank half of a UPI handle", () => {
    expect([...counterpartyBanks("IMPS-412345678901-A N OTHER-CNRB-XXXXXXXXX1234-MONTHLY")]).toEqual(["Canara Bank"]);
    expect([...counterpartyBanks("IMPS-123456-FRIEND/HDFC/XXXXXX0001")]).toEqual(["HDFC Bank"]);
    expect([...counterpartyBanks("UPI-A FRIEND-AFRIEND1@OKAXIS-UTIB0001234-412345678901-FOR")]).toEqual(["Axis Bank"]);
    expect([...counterpartyBanks("UPI-A FRIEND-AFRIEND1@OKSBI-INDB0000123-412345678901-UPI")]).toEqual(["IndusInd Bank"]);
    expect([...counterpartyBanks("NEFT DR-NKGS0000123-A MERCHANT PVT LTD-NETBANK, MUM-N123456789")]).toEqual(["NKGSB Co-op Bank"]);
    // an IFSC cut short by the statement's column width, at the very end
    expect([...counterpartyBanks("UPI-SHOP-SHOP.RZP@RXAIRTEL-AIRP000")]).toEqual(["Airtel Payments Bank"]);
    expect([...counterpartyBanks("UPI/P2A/412345678901/A FRIEND/Paymen/HDFC BANK LTD")]).toEqual(["HDFC Bank"]);
    expect([...counterpartyBanks("UPI/P2A/412345678901/A FRIEND/UPI/INDUSIND BANK LIMITE")]).toEqual(["IndusInd Bank"]);
    expect([...counterpartyBanks("UPI/CR/412345678901/A FRIEND/HDFC/afriend-2@okaxis/self tf//AXI0a0")]).toEqual(["HDFC Bank"]);
    expect([...counterpartyBanks("By Clg,A TOWN ACCOUNTS SECTION,STATE BANK OF INDIA (SBI),")]).toEqual(["State Bank of India"]);
    expect([...counterpartyBanks("IMPS/P2A/412345678901/PENNYVER/KOTAKMAH/STABLEFI/1")]).toEqual(["Kotak Mahindra Bank"]);
    expect([...counterpartyBanks("UPI/P2A/412345678901/A FRIEND/INDIAN OV/UPI")]).toEqual(["Indian Overseas Bank"]);
    // nothing: a handle's bank, an ATM terminal id, a wordless credit
    expect(counterpartyBanks("UPI-CRED-CRED.CLUB@AXISB-PAYMENT ON CRED").size).toBe(0);
    expect(counterpartyBanks("ATM Cash-ABCD0012-SOMEWHERE-12/03/16 11:22:33").size).toBe(0);
    expect(counterpartyBanks("MB-IMPS CREDIT 123456- 14/06/17 10:20:30").size).toBe(0);
  });
  it("bankOfAccount knows a bank account by its institution or its narration names; a card or broker has no bank", () => {
    expect(bankOfAccount({ institution: "HDFC", identifiers: {}, type: "bank" })).toBe("HDFC Bank");
    expect(bankOfAccount({ institution: "Axis Bank", identifiers: {}, type: "bank" })).toBe("Axis Bank");
    expect(bankOfAccount({ institution: "State Bank of India", identifiers: {}, type: "bank" })).toBe("State Bank of India");
    expect(bankOfAccount({ institution: "Yes Bank", identifiers: {}, type: "bank" })).toBe("Yes Bank");
    expect(bankOfAccount({ institution: "Sample Neobank", identifiers: { narrationNames: "Federal Bank" }, type: "bank" })).toBe("Federal Bank");
    expect(bankOfAccount({ institution: "Sample Neobank", identifiers: {}, type: "bank" })).toBeNull();
    expect(bankOfAccount({ institution: "HDFC", identifiers: {}, type: "credit_card" })).toBeNull();
  });
  it("isReversal: reversals, refunds, returns and chargebacks, glued or spaced", () => {
    for (const n of ["REV-UPI-412345678901-AFRIEND@OKAXIS-12-UPI", "Rev-IRCTCNEWPORTALDelhiDLIN-08/05/18 12:34:56", "REFUND-TR DT 09/05/2019SEQ 1234", "UPIRET-412345-1", "UPI/RET/412345/17.06.2021", "NEFT RETURN-ACCOUNT CLOSED-A MERCHANT", "ECARD 1234 RVSL DT-12/05/16", "UPI-PHONEPE-PHONEPEMERCHANT@YESBANK-YESB0000001-1-PHONEPE REVERSAL", "CHARGEBACK CREDIT 1234", "DR CRD PUR 0612 1234******4321 0510REV"])
      expect(isReversal(n)).toBe(true);
    for (const n of ["UPI-REVSAMPLE X-REVSAMPLE9@OKSBI-SBIN0001234-1-UPI", "CREDITCARD PAYMENT XXXX 4321 REF#AB123CD4", "PREVIOUS MONTH RENT", "UPI-A FRIEND-AF@OKAXIS-1-RETURN GIFT"]) expect(isReversal(n)).toBe(false);
  });
  it("paysMerchant: UPI merchant payments, card and POS purchases, gateway debits", () => {
    for (const n of ["UPI/P2M/412345678901/A SHOP/abc/HDFC BANK LTD", "UPI TO MERCHANT : A SHOP (412345678901)", "UPI FROM MERCHANT TO: 123(456)", "1234567890/IRCTC_NEW", "POS 4XXXXXX4321 A STORE POSDEBIT", "www.shop.inMumbaiIN-21/04/17 11:22:33", "PURCHASE AT A STORE-A TOWN"]) expect(paysMerchant(n)).toBe(true);
    for (const n of ["UPI/P2A/412345678901/A FRIEND/UPI/HDFC BANK LTD", "IMPS-412345678901-A FRIEND-CNRB-XXXX1234-RENT", "MB-IMPS CREDIT 123456- 14/06/17 10:20:30", "NEFT CR-YESB0000001-ZERODHA BROKING LTD-PAYOUT"]) expect(paysMerchant(n)).toBe(false);
  });
  it("namesDifferentParties: both name someone and no word of one starts a word of the other", () => {
    expect(namesDifferentParties("UPI-ASHOK EXAMPLE-ASHOKE1@OKICICI-NA-412345678901-PAY", "UPI TRANSFER FROM BETA TES (412345678901)")).toBe(true);
    expect(namesDifferentParties("NEFT DR-NKGS0000123-ACME RETAIL PRIVATE LIMITED-NETBANK, MUM-N1", "UPI/P2A/412345678901/OTHER TRADERS PRIVATE LIMITED/x/HDFC BANK LTD")).toBe(true);
    // the user on both sides, once cut short
    expect(namesDifferentParties("UPI TRANSFER TO M N SAMPLEH (412345678901)", "UPI-M N SAMPLEHOLDER-MNS1@OKAXIS-UTIB0001234-412345678901-FOR")).toBe(false);
    expect(namesDifferentParties("UPI-SAMPLEHOLDER M N-MNS1-7@OKHDFCBANK-CNRB0001234-412345678901-", "UPI/CR/412345678901/M N SAMPLEH/HDFC/mns1-4@okaxis/self")).toBe(false);
    // one side names nobody: no verdict
    expect(namesDifferentParties("IMPS-412345678901-ASHOK EXAMPLE-CNRB-XXXX1234-MONTHLY", "MB-IMPS CREDIT 123456- 14/06/17 10:20:30")).toBe(false);
    expect(namesDifferentParties("UPI-412345678901-ASHOK@OKAXIS-PAY-1-GIFT", "UPI TRANSFER FROM BETA TES (1)")).toBe(false);
  });
  it("sharedReference: the same 12-digit UPI / IMPS reference on both legs, not a phone number inside a handle", () => {
    expect(sharedReference("UPI/P2A/412345678901/A FRIEND/Paymen/HDFC BANK LTD", "UPI-A FRIEND-AF@AXL-UTIB0001234-412345678901-PAYMENT")).toBe("412345678901");
    expect(sharedReference("UPI-A-919876543210@YBL-YESB0YBLUPI-1-PAY", "UPI/CR/2/A/HDFC/919876543210@ybl/x")).toBeNull();
    expect(sharedReference("IMPS-412345678901-A-CNRB-XXXX1-M", "MB-IMPS CREDIT 512345678901- 14/06/17")).toBeNull();
  });
});

describe("a name of several words is named by them together, never by one", () => {
  const amex = "American Express";
  it("apart, as one, cut short by the field, or with its last word joined to the payee's handle", () => {
    expect(narrationNamesInstitution("UPI-AMERICAN EXPRESS CR-BILLDESKPG.CARDCC@SOMEBANK-ABCD0000001-123456789012-PAY", amex)).toBe(true);
    expect(narrationNamesInstitution("UPI-AMERICAN EXPRESS-ABCD1234567890@SC-ABCD0000036-123456789012-PAY", amex)).toBe(true);
    expect(narrationNamesInstitution("CHDFAB1CD234EF/BILLDKAMERICANEXPRES", amex)).toBe(true);
    expect(narrationNamesInstitution("UPI/P2M/123456789012/AMERICAN EXPRESS CRE/Pay/SOME BANK LTD", amex)).toBe(true);
    expect(narrationNamesInstitution("NEFT DR-ABCD0000001-FIRST NATIONAL-A PERSON", "First National Bank")).toBe(true);
  });
  it("one of its words is anybody's", () => {
    expect(narrationNamesInstitution("UPI-EXPRESS CORNER PARKI-EXPRESSPARKING.12345678@SOMEBANK-ABCD0000001-123456789012-PAY", amex)).toBe(false);
    expect(narrationNamesInstitution("UPI/P2A/123456789012/A Shop Com/SOME BANK /express/", amex)).toBe(false);
    expect(narrationNamesInstitution("POS 123456XXXXXX1234 AMERICAN TOURISTER", amex)).toBe(false);
    expect(narrationNamesInstitution("UPI-FIRST CHOICE STORES-FIRSTCHOICE@SOMEBANK-ABCD0000001-123456789012-PAY", "First National Bank")).toBe(false);
    // the words in order but a longer word begun
    expect(narrationNamesInstitution("NEFT DR-ABCD0000001-AMERICAN EXPRESSWAYS-A PERSON", amex)).toBe(false);
  });
  it("a name kept as one word, printed as two with the second joined to the handle", () => {
    expect(narrationNamesInstitution("UPI-BLUE WEALTHY-SOMEWATER.CF.BRK@VALIDBANK-ABCD0MERUPI-123456789012-ORDERID AB123456", "BlueWealthy")).toBe(true);
    expect(narrationNamesInstitution("UPI-BLUE STORES-WEALTHY.SHOP@VALIDBANK-ABCD0MERUPI-123456789012-ORDERID AB123456", "BlueWealthy")).toBe(false);
  });
});
