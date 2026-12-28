// A card's bill paid from a bank account is one transfer, however the bank prints the payee: BillDesk glued in front of
// the issuer's name and cut short (HDFC netbanking), or the issuer as a UPI merchant (Axis). Unpaired, the payment would count
// as spending on top of the card's purchases.
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { D, ZERO } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { isCardBillPaid, narrationNamesAccount, narrationNamesInstitution, paysCardBills, sharedReference } from "./match";
import { autoConfirm, listTransferLinks, mirrorAll, replaceMirrorsWithRows, suggestMirrors, suggestTransfers, unplacedTransfers } from "./index";

describe("a narration that names a card's issuer", () => {
  const amex = { institution: "American Express", identifiers: {} as Record<string, string>, type: "credit_card" as const };
  const bankCard = { institution: "HDFC Bank", identifiers: {} as Record<string, string>, type: "credit_card" as const };
  const cardCo = { institution: "SBI Card", identifiers: {} as Record<string, string>, type: "credit_card" as const };

  it("reads a name of several words printed as one behind the gateway's, cut short by the field", () => {
    expect(narrationNamesInstitution("CHDFAB1CD234EF/BILLDKAMERICANEXPRES", "American Express")).toBe(true);
    expect(narrationNamesInstitution("CHDFAB1CD234EF/BILLDKAMERICANEXP", "American Express")).toBe(true);
    expect(narrationNamesInstitution("1234567890/AMERICANEXPRESS", "American Express")).toBe(true);
    // the same gateway in front of somebody else, and a longer word that only starts the same
    expect(narrationNamesInstitution("CHDFAB1CD234EF/BILLDKMSEDCL", "American Express")).toBe(false);
    expect(narrationNamesInstitution("CHDFAB1CD234EF/BILLDKAMERICANEXPO", "American Express")).toBe(false);
    expect(narrationNamesInstitution("CHDFAB1CD234EF/BILLDKAMERICANEX", "American Express")).toBe(false);
    // the gateway's short form is peeled like its long one
    expect(narrationNamesInstitution("CHDFAB1CD234EF/BILLDKZERODHA", "Zerodha")).toBe(true);
  });

  it("a UPI merchant payment names a card by its issuer: a card company always, a bank only when the field says card", () => {
    expect(narrationNamesAccount("UPI/P2M/123456789012/AMERICAN EXPRESS CRE/Pay/HDFC BANK LTD", amex)).toBe(true);
    expect(narrationNamesAccount("UPI/P2M/123456789012/SBI CARDS AND PAYMEN/Pay/HDFC BANK LTD", cardCo)).toBe(true);
    expect(narrationNamesAccount("UPI/P2M/123456789012/HDFC BANK CREDIT CARD/Pay/HDFC BANK LTD", bankCard)).toBe(true);
    // a bank collects much else as a merchant; the bank printed last is the merchant's own
    expect(narrationNamesAccount("UPI/P2M/123456789012/HDFC BANK FASTAG/Pay/HDFC BANK LTD", bankCard)).toBe(false);
    expect(narrationNamesAccount("UPI/P2M/123456789012/A SHOP/Pay/HDFC BANK LTD", bankCard)).toBe(false);
    expect(narrationNamesAccount("UPI/P2M/123456789012/A SHOP/Pay/HDFC BANK LTD", amex)).toBe(false);
    // and never the bank's savings account
    expect(narrationNamesAccount("UPI/P2M/123456789012/HDFC BANK CREDIT CARD/Pay/HDFC BANK LTD", { ...bankCard, type: "bank" })).toBe(false);
  });
});

describe("card bills paid from a bank", () => {
  it("each payment pairs itself with the bank's debit of the day; a debit with no payment on the card stays unpaired", async () => {
    const { db } = await testDb();
    const hdfc = await repo.createAccount(db, { name: "Savings", institution: "HDFC Bank", type: "bank", currency: "INR", country: "IN" });
    const axis = await repo.createAccount(db, { name: "Savings", institution: "Axis Bank", type: "bank", currency: "INR", country: "IN" });
    const charge = await repo.createAccount(db, { name: "Gold Card", institution: "American Express", type: "credit_card", currency: "INR", country: "IN", identifiers: { last4: "1111" } });
    const credit = await repo.createAccount(db, { name: "Blue Card", institution: "American Express", type: "credit_card", currency: "INR", country: "IN", identifiers: { last4: "2222" } });
    const mk = (accountId: string, type: "WITHDRAWAL" | "CARD_PAYMENT", tradeDate: string, amount: string, narration: string) =>
      repo.createTransaction(db, { accountId, instrumentId: null, type, tradeDate, quantity: null, price: null, amount: D(amount), fees: ZERO, taxes: ZERO, currency: "INR", narration });
    const paid = "PAYMENT RECEIVED. THANK YOU";
    const a = await mk(hdfc.id, "WITHDRAWAL", "2026-07-15", "143208.37", "DHDFAB1CD234EF/BILLDKAMERICANEXPRES");
    const b = await mk(axis.id, "WITHDRAWAL", "2026-09-24", "58340", "UPI/P2M/629312345678/AMERICAN EXPRESS CRE/Pay/HDFC BANK LTD");
    const c = await mk(hdfc.id, "WITHDRAWAL", "2026-07-13", "73614.58", "UPI-AMERICAN EXPRESS CR-BILLDESKPG.AMEXCC@HDFCBANK-HDFC0MERUPI-622212345678-PAY");
    const pa = await mk(charge.id, "CARD_PAYMENT", "2026-07-15", "143208.37", paid);
    const pb = await mk(charge.id, "CARD_PAYMENT", "2026-09-24", "58340", paid);
    const pc = await mk(credit.id, "CARD_PAYMENT", "2026-07-13", "73614.58", paid);
    // a bill paid to a card whose statement is not in: nothing on either card to pair it with
    const lone = await mk(hdfc.id, "WITHDRAWAL", "2026-08-21", "96452.81", "DHDFGH5IJ678KL/BILLDKAMERICANEXPRES");
    // an electricity bill through the same gateway for the same sum as a card payment names no card: offered, never paired unasked
    const power = await mk(hdfc.id, "WITHDRAWAL", "2026-11-23", "4321", "EHDFMN9OP012QR/BILLDKMSEDCL");
    await mk(credit.id, "CARD_PAYMENT", "2026-11-23", "4321", paid);

    expect((await autoConfirm(db)).linked.length).toBe(3);
    const links = (await listTransferLinks(db)).map((l) => `${l.link.outTxnId}>${l.link.inTxnId}`).sort();
    expect(links).toEqual([`${a.id}>${pa.id}`, `${b.id}>${pb.id}`, `${c.id}>${pc.id}`].sort());
    const left = await suggestTransfers(db);
    expect(left.some((s) => s.from.id === lone.id)).toBe(false);
    expect(left.filter((s) => s.from.id === power.id).map((s) => s.confidence)).toEqual(["medium"]);
  }, 60_000);
});

describe("a card bill paid through a service that pays card bills", () => {
  it("knows the bank's line for such a service, and the card's line for a bill paid", () => {
    for (const n of ["UPI-CRED-CRED@AXISB-UTIB0000001-123456789012-PAY", "UPI-CRED CLUB-CRED.CLUB@AXISB-UTIB0000001-123456789012", "UPI TO MERCHANT : CREDCLUB1 (123456789012)", "UPI-CRED-CREDCC@YESBANK-YESB0000001-1234", "UPI-DREAMPLUG TECHNOLOGI-CRED@AXISB-UTIB0000001", "UPI-PHONEPECARDPAYMENT-PHONEPECARDPAYMENT@YBL", "IB BILLPAY DR-HDFCAB-123456XXXXXX0000", "K4ABCDEFGH1234/PAYUAMAZON", "BBPS/CC BILL/123456"]) expect([n, paysCardBills(n)]).toEqual([n, true]);
    for (const n of ["UPI-A PERSON-PERSON1@OKAXIS-UTIB0000001-123456789012-RENT", "ATW-123456XXXXXX0000-S1ABCD01-CITY", "UPI-CREDIT SOCIETY-SOC@BANK", "NEFT DR-ABCD0000001-A PERSON-N000000000001", "POS 123456XXXXXX0000 A STORE"]) expect([n, paysCardBills(n)]).toEqual([n, false]);
    for (const n of ["PAYMENT RECEIVED. THANK YOU", "IMPS PMT 123456789012 5678 (Ref# 0000000000000000000)", "NETBANKING TRANSFER (Ref# 00000000000000)", "TELE TRANSFER CREDIT (Ref# ST000000000000)", "BBPS Payment received", "BPPY CC PAYMENT DP000000000000AAAAA (Ref# 0)"]) expect([n, isCardBillPaid(n)]).toEqual([n, true]);
    for (const n of ["GATEWAY*A STORE BANGALORE", "A STAY PAYMENTS LONDON", "CASHBACK ON BILL PAYMENT", "REVERSAL OF PAYMENT CHARGE", "A STORE REFUND"]) expect([n, isCardBillPaid(n)]).toEqual([n, false]);
  });

  it("the payment pairs itself with the debit to the service; a refund of the same sum, or a debit to a person, does not", async () => {
    const { db } = await testDb();
    const bank = await repo.createAccount(db, { name: "Savings", institution: "Sample Bank", type: "bank", currency: "INR", country: "IN" });
    const card = await repo.createAccount(db, { name: "Blue Card", institution: "Other Bank", type: "credit_card", currency: "INR", country: "IN", identifiers: { last4: "2222", card_numbers: "1111,2222" } });
    const mk = (accountId: string, type: "WITHDRAWAL" | "CARD_PAYMENT", tradeDate: string, amount: string, narration: string) =>
      repo.createTransaction(db, { accountId, instrumentId: null, type, tradeDate, quantity: null, price: null, amount: D(amount), fees: ZERO, taxes: ZERO, currency: "INR", narration });
    const a = await mk(bank.id, "WITHDRAWAL", "2025-02-17", "15236", "UPI-CRED-CRED@AXISB-UTIB0000001-123456789012-PAY");
    const pa = await mk(card.id, "CARD_PAYMENT", "2025-02-18", "15236", "IMPS PMT 123456789012 5678 (Ref# 000000000000000)");
    // paid from the bank's own bill-pay, which prints the number the card had then
    const b = await mk(bank.id, "WITHDRAWAL", "2024-02-14", "57290", "IB TRANSFER DR-OTHRAB-123456XXXXXX1111");
    const pb = await mk(card.id, "CARD_PAYMENT", "2024-02-14", "57290", "NETBANKING TRANSFER (Ref# 00000000000000)");
    // a refund on the card for the sum of a debit to the service: not a bill paid
    const c = await mk(bank.id, "WITHDRAWAL", "2025-05-10", "999", "UPI-CRED-CRED@AXISB-UTIB0000001-123456789013-PAY");
    await mk(card.id, "CARD_PAYMENT", "2025-05-10", "999", "GATEWAY*A STORE BANGALORE");
    // money to a person for the sum of a bill paid by someone else
    const d = await mk(bank.id, "WITHDRAWAL", "2025-06-10", "5000", "UPI-A PERSON-PERSON1@OKAXIS-UTIB0000001-123456789014-RENT");
    await mk(card.id, "CARD_PAYMENT", "2025-06-10", "5000", "PAYMENT RECEIVED 000DP000000000000AAAAA");

    // the bank's own reference printed on both lines, the card crediting it a day later
    const e = await mk(bank.id, "WITHDRAWAL", "2024-05-06", "721", "CREDITCARD PAYMENT XXXX 2222 REF#AB12CD34EF56GH");
    const pe = await mk(card.id, "CARD_PAYMENT", "2024-05-07", "721", "MB PAYMENT #AB12CD34EF56GH");

    expect((await autoConfirm(db)).linked.length).toBe(3);
    expect((await listTransferLinks(db)).map((l) => `${l.link.outTxnId}>${l.link.inTxnId}`).sort()).toEqual([`${a.id}>${pa.id}`, `${b.id}>${pb.id}`, `${e.id}>${pe.id}`].sort());
    const left = await suggestTransfers(db);
    expect(left.filter((s) => [c.id, d.id].includes(s.from.id)).map((s) => s.confidence)).toEqual(["medium", "medium"]);
  }, 60_000);
});

describe("a bank's name alone never names its card", () => {
  const card = { institution: "ICICI Bank", identifiers: {}, type: "credit_card" as const };
  const amex = { institution: "American Express", identifiers: {}, type: "credit_card" as const };
  it("cash from the bank's machine, or a merchant it collects for, is not a bill paid to the card", () => {
    for (const n of ["TO ATM/1234/ICICI BANK 123 A TOWN", "UPI-ICICI MERCHANT SERVI-ABC.123456@ICICI-ICIC0000001-123456789012", "NEFT DR-ICIC0000001-A PERSON-ICICI BANK", "ACH D- ICICI BANK LTD-000000000001"]) expect([n, narrationNamesAccount(n, card)]).toEqual([n, false]);
  });
  it("a line that says card as well is", () => {
    for (const n of ["EABCD1234EF56G/ICICI BANK CREDIT CA", "BILLPAY ICICI BANK CARD 000000", "BBPS ICICI CC BILL"]) expect([n, narrationNamesAccount(n, card)]).toEqual([n, true]);
  });
  it("nor does it name the bank's card company", () => {
    const sbi = { institution: "SBI Card", identifiers: {}, type: "credit_card" as const };
    for (const n of ["By Clg,A TOWN ACCOUNTS SECTION,STATE BANK OF INDIA (SBI),", "UPI-NETC SBI FASTAG-SBIEPAY.NETCFT-123456@SBI-SBIN0000001-123456789012-COL", "UPI TO MERCHANT : NETC SBI (123456789012)"]) expect([n, narrationNamesAccount(n, sbi)]).toEqual([n, false]);
    expect(narrationNamesAccount("BILLPAY SBI CARD 000000", sbi)).toBe(true);
  });
  it("an issuer that is no bank is named by its name alone", () => {
    expect(narrationNamesAccount("ACH D- AMERICAN EXPRESS-000000000001", amex)).toBe(true);
  });
});

describe("a bank's own reference on both lines", () => {
  it("letters and digits mixed count; a masked number or a word does not", () => {
    expect(sharedReference("CREDITCARD PAYMENT XXXX 2222 REF#AB12CD34EF56GH", "MB PAYMENT #AB12CD34EF56GH")).toBe("AB12CD34EF56GH");
    expect(sharedReference("IB BILLPAY DR-OTHRAB-123456XXXXXX1111", "PAID 123456XXXXXX1111")).toBeNull();
    expect(sharedReference("ACKNOWLEDGEMENT1 OF A THING", "ACKNOWLEDGEMENT1")).toBeNull();
    expect(sharedReference("UPI-A-123456789012-PAY", "RRN 123456789012")).toBe("123456789012");
  });
});

describe("a card bill paid through a service that added its own cashback", () => {
  it("pairs itself when the bank paid a little less than the card received; not when it paid more, or much less, or to a person", async () => {
    const { db } = await testDb();
    const bank = await repo.createAccount(db, { name: "Savings", institution: "Sample Bank", type: "bank", currency: "INR", country: "IN" });
    const card = await repo.createAccount(db, { name: "Blue Card", institution: "Other Bank", type: "credit_card", currency: "INR", country: "IN", identifiers: { last4: "2222" } });
    const mk = (accountId: string, type: "WITHDRAWAL" | "CARD_PAYMENT", tradeDate: string, amount: string, narration: string) =>
      repo.createTransaction(db, { accountId, instrumentId: null, type, tradeDate, quantity: null, price: null, amount: D(amount), fees: ZERO, taxes: ZERO, currency: "INR", narration });
    const CRED = (ref: string) => `UPI-CRED CLUB-CRED.CLUB@AXISB-UTIB0000001-${ref}-PAYMENT ON CRED`;
    const a = await mk(bank.id, "WITHDRAWAL", "2025-04-09", "71385", CRED("123456789001"));
    const pa = await mk(card.id, "CARD_PAYMENT", "2025-04-09", "71402", "TELE TRANSFER CREDIT (Ref# ST000000000001)");
    // paid more than the card received: no cashback does that
    await mk(bank.id, "WITHDRAWAL", "2025-06-07", "20010", CRED("123456789002"));
    await mk(card.id, "CARD_PAYMENT", "2025-06-07", "20000", "TELE TRANSFER CREDIT (Ref# ST000000000002)");
    // short by more than a cashback is
    await mk(bank.id, "WITHDRAWAL", "2025-07-07", "19000", CRED("123456789003"));
    await mk(card.id, "CARD_PAYMENT", "2025-07-07", "20000", "TELE TRANSFER CREDIT (Ref# ST000000000003)");
    // a little less, but to a person
    await mk(bank.id, "WITHDRAWAL", "2025-08-07", "9990", "UPI-A PERSON-PERSON1@OKAXIS-UTIB0000001-123456789004-RENT");
    await mk(card.id, "CARD_PAYMENT", "2025-08-07", "10000", "TELE TRANSFER CREDIT (Ref# ST000000000004)");

    expect((await autoConfirm(db)).linked.length).toBe(1);
    expect((await listTransferLinks(db)).map((l) => `${l.link.outTxnId}>${l.link.inTxnId}`)).toEqual([`${a.id}>${pa.id}`]);
    expect(await suggestTransfers(db)).toEqual([]);
  }, 60_000);
});

describe("a line that pays a credit card and prints its number names that card", () => {
  const card = { institution: "Sample Bank", identifiers: { last4: "2222", card_numbers: "1111,2222" } as Record<string, string>, type: "credit_card" as const };
  const other = { institution: "Sample Bank", identifiers: { last4: "3333" } as Record<string, string>, type: "credit_card" as const };

  it("by the number it has now or had before, masked; not by four digits elsewhere, nor without the word card", () => {
    expect(narrationNamesAccount("CREDITCARD PAYMENT XXXX 2222 REF#AB12CD34EF56GH", card)).toBe(true);
    expect(narrationNamesAccount("CreditCard Payment XXXX 1111 Ref#AB12CD34EF56GH", card)).toBe(true);
    expect(narrationNamesAccount("CC PAYMENT ****2222", card)).toBe(true);
    expect(narrationNamesAccount("CREDITCARD PAYMENT XXXX 2222 REF#AB12CD34EF56GH", other)).toBe(false);
    // the digits inside a reference, a longer number, a line that pays no card
    expect(narrationNamesAccount("CREDITCARD PAYMENT REF#AB2222CD34EF56", card)).toBe(false);
    expect(narrationNamesAccount("CREDITCARD PAYMENT XXXX 22225 REF#AB12CD", card)).toBe(false);
    expect(narrationNamesAccount("NEFT DR-ABCD0000001-A PERSON-XXXX 2222", card)).toBe(false);
    // and never a bank account that happens to end the same
    expect(narrationNamesAccount("CREDITCARD PAYMENT XXXX 2222 REF#AB12CD34EF56GH", { ...card, type: "bank" })).toBe(false);
  });

  it("a bill paid after the card's last statement before a gap gets its other side on the card; one a statement shows does not", async () => {
    const { db } = await testDb();
    const bank = await repo.createAccount(db, { name: "Savings", institution: "Sample Bank", type: "bank", currency: "INR", country: "IN" });
    const mine = await repo.createAccount(db, { name: "Credit Card", institution: "Sample Bank", type: "credit_card", currency: "INR", country: "IN", identifiers: { last4: "2222" } });
    await repo.createAccount(db, { name: "Other Credit Card", institution: "Sample Bank", type: "credit_card", currency: "INR", country: "IN", identifiers: { last4: "3333" } });
    const mk = (accountId: string, type: "WITHDRAWAL" | "CARD_PAYMENT" | "CARD_SPEND", tradeDate: string, amount: string, narration: string) =>
      repo.createTransaction(db, { accountId, instrumentId: null, type, tradeDate, quantity: null, price: null, amount: D(amount), fees: ZERO, taxes: ZERO, currency: "INR", narration });
    await mk(mine.id, "CARD_SPEND", "2024-08-11", "946", "A SHOP LUCKNOW");
    const paid = await mk(bank.id, "WITHDRAWAL", "2024-09-09", "946", "CreditCard Payment XXXX 2222 Ref#AB12CD34EF56GH");
    // the same kind of line for a bill the card's own statement shows: that pair is found, nothing is created
    const shown = await mk(bank.id, "WITHDRAWAL", "2024-07-18", "1257", "CREDITCARD PAYMENT XXXX 2222 REF#ZZ12CD34EF56GH");
    const got = await mk(mine.id, "CARD_PAYMENT", "2024-07-18", "1257", "MB PAYMENT #ZZ12CD34EF56GH");
    expect((await autoConfirm(db)).linked.length).toBe(1);
    expect((await suggestMirrors(db)).map((m) => [m.leg.id, m.toAccount.id])).toEqual([[paid.id, mine.id]]);
    expect(await mirrorAll(db)).toBe(1);
    const links = (await listTransferLinks(db)).map((l) => [l.link.outTxnId, l.in.accountId, l.in.amount.toFixed()]);
    expect(links).toContainEqual([paid.id, mine.id, "946"]);
    expect(links).toContainEqual([shown.id, mine.id, "1257"]);
    expect(links.find((l) => l[0] === shown.id)).toEqual([shown.id, mine.id, "1257"]);
    expect((await listTransferLinks(db)).find((l) => l.link.outTxnId === shown.id)!.link.inTxnId).toBe(got.id);
  }, 60_000);
});

describe("a bill that names an issuer with several cards is the card's that owes it", () => {
  async function setup() {
    const { db } = await testDb();
    const bank = await repo.createAccount(db, { name: "Savings", institution: "Sample Bank", type: "bank", currency: "INR", country: "IN" });
    const one = await repo.createAccount(db, { name: "Gold Card", institution: "American Express", type: "credit_card", currency: "INR", country: "IN", identifiers: { last4: "1111" } });
    const two = await repo.createAccount(db, { name: "Blue Card", institution: "American Express", type: "credit_card", currency: "INR", country: "IN", identifiers: { last4: "2222" } });
    const mk = (accountId: string, type: "WITHDRAWAL" | "CARD_PAYMENT" | "CARD_SPEND", tradeDate: string, amount: string, narration: string) =>
      repo.createTransaction(db, { accountId, instrumentId: null, type, tradeDate, quantity: null, price: null, amount: D(amount), fees: ZERO, taxes: ZERO, currency: "INR", narration });
    const pay = (tradeDate: string, amount: string) => mk(bank.id, "WITHDRAWAL", tradeDate, amount, "CHDFAB1CD234EF/BILLDKAMERICANEXPRES");
    return { db, one, two, mk, pay };
  }

  it("a bill paid before either card's statements begin is the card's whose statements start from a balance owed", async () => {
    const { db, one, two, mk, pay } = await setup();
    // one starts mid-history, owing 700; two starts at nothing
    await repo.createTransaction(db, { accountId: one.id, instrumentId: null, type: "OPENING_BALANCE", tradeDate: "2025-06-01", quantity: null, price: null, amount: D("-700"), fees: ZERO, taxes: ZERO, currency: "INR", narration: "Opening balance before statement starting 2025-06-02", raw: { impliedBalance: "-700" } });
    await mk(one.id, "CARD_SPEND", "2025-06-02", "100", "A SHOP MUMBAI");
    await mk(two.id, "CARD_SPEND", "2025-08-02", "100", "A SHOP MUMBAI");
    const early = [await pay("2025-03-05", "1000"), await pay("2025-04-05", "1200")];
    expect((await suggestMirrors(db)).map((m) => [m.leg.id, m.toAccount.id])).toEqual(early.map((b) => [b.id, one.id]));
    expect(await unplacedTransfers(db)).toEqual([]);
    // with both cards starting from a balance owed, the owner says which
    const { db: both, one: a, two: b, pay: pay2 } = await setup();
    for (const c of [a, b]) await repo.createTransaction(both, { accountId: c.id, instrumentId: null, type: "OPENING_BALANCE", tradeDate: "2025-06-01", quantity: null, price: null, amount: D("-700"), fees: ZERO, taxes: ZERO, currency: "INR", narration: "Opening balance", raw: { impliedBalance: "-700" } });
    await pay2("2025-03-05", "1000");
    expect(await suggestMirrors(both)).toEqual([]);
    expect((await unplacedTransfers(both)).map((u) => u.candidates.length)).toEqual([2]);
  }, 60_000);

  it("the one card owing that amount, to the rupee; a card that owes nothing is not being paid", async () => {
    const { db, one, two, mk, pay } = await setup();
    await mk(one.id, "CARD_SPEND", "2025-05-04", "1500.34", "A SHOP MUMBAI");
    await mk(two.id, "CARD_SPEND", "2025-04-04", "900", "A SHOP MUMBAI");
    await mk(two.id, "CARD_PAYMENT", "2025-04-20", "900", "PAYMENT RECEIVED");
    const paid = await pay("2025-06-02", "1500.24");
    expect((await suggestMirrors(db)).map((m) => [m.leg.id, m.toAccount.id])).toEqual([[paid.id, one.id]]);
    expect(await unplacedTransfers(db)).toEqual([]);
    expect(await mirrorAll(db)).toBe(1);
    expect((await listTransferLinks(db)).map((l) => [l.link.outTxnId, l.in.accountId, l.in.amount.toFixed()])).toEqual([[paid.id, one.id, "1500.24"]]);
  }, 60_000);

  it("part of the bill of the only card that owes; with both owing, the one owing that amount", async () => {
    const { db, one, mk, pay } = await setup();
    await mk(one.id, "CARD_SPEND", "2025-05-04", "1500", "A SHOP MUMBAI");
    const part = await pay("2025-06-02", "600");
    expect((await suggestMirrors(db)).map((m) => [m.leg.id, m.toAccount.id])).toEqual([[part.id, one.id]]);
    const { db: both, one: big, two: small, mk: mk2, pay: pay2 } = await setup();
    await mk2(big.id, "CARD_SPEND", "2025-05-04", "1500", "A SHOP MUMBAI");
    await mk2(small.id, "CARD_SPEND", "2025-05-05", "700", "A SHOP MUMBAI");
    const whole = await pay2("2025-06-10", "700");
    expect((await suggestMirrors(both)).map((m) => [m.leg.id, m.toAccount.id])).toEqual([[whole.id, small.id]]);
  }, 60_000);

  it("two cards that both fit, or more paid than the only card owing owes: the owner says which", async () => {
    const { db, one, two, mk, pay } = await setup();
    await mk(one.id, "CARD_SPEND", "2025-05-04", "1500", "A SHOP MUMBAI");
    await mk(two.id, "CARD_SPEND", "2025-05-05", "1500", "A SHOP MUMBAI");
    const same = await pay("2025-06-02", "1500");
    const between = await pay("2025-06-03", "1000");
    expect(await suggestMirrors(db)).toEqual([]);
    expect((await unplacedTransfers(db)).map((u) => [u.leg.id, u.candidates.length])).toEqual([[same.id, 2], [between.id, 2]]);
    const { db: other, one: only, mk: mk2, pay: pay2 } = await setup();
    await mk2(only.id, "CARD_SPEND", "2025-05-04", "1500", "A SHOP MUMBAI");
    const over = await pay2("2025-06-02", "4000");
    expect(await suggestMirrors(other)).toEqual([]);
    expect((await unplacedTransfers(other)).map((u) => u.leg.id)).toEqual([over.id]);
  }, 60_000);
});

describe("bills the narration does not settle are placed the same whether read together or one import at a time", () => {
  async function setup() {
    const { db } = await testDb();
    const bank = await repo.createAccount(db, { name: "Savings", institution: "Sample Bank", type: "bank", currency: "INR", country: "IN" });
    const one = await repo.createAccount(db, { name: "Gold Card", institution: "American Express", type: "credit_card", currency: "INR", country: "IN", identifiers: { last4: "1111" } });
    const two = await repo.createAccount(db, { name: "Blue Card", institution: "American Express", type: "credit_card", currency: "INR", country: "IN", identifiers: { last4: "2222" } });
    const mk = (accountId: string, type: "WITHDRAWAL" | "CARD_PAYMENT" | "CARD_SPEND", tradeDate: string, amount: string, narration: string) =>
      repo.createTransaction(db, { accountId, instrumentId: null, type, tradeDate, quantity: null, price: null, amount: D(amount), fees: ZERO, taxes: ZERO, currency: "INR", narration });
    const pay = (tradeDate: string, amount: string, ref = "CHDFAB1CD234EF") => mk(bank.id, "WITHDRAWAL", tradeDate, amount, `${ref}/BILLDKAMERICANEXPRES`);
    const state = async () => ({
      placed: (await listTransferLinks(db)).map((l) => [l.out.tradeDate, l.in.accountId === one.id ? "one" : "two", l.in.amount.toFixed()]).sort(),
      asked: (await unplacedTransfers(db)).map((u) => u.leg.tradeDate).sort(),
    });
    return { db, bank, one, two, mk, pay, state };
  }
  const PAYS: [string, string][] = [["2025-06-02", "3000"], ["2025-07-02", "4000"], ["2025-08-02", "5000"], ["2025-09-02", "6000"]];

  it("each other side offered takes its sum off what the card owes for the bills after it", async () => {
    // one pass, as a folder import or a replay runs it; entered newest first, so the order of the rows is not the order of the days
    const a = await setup();
    await a.mk(a.one.id, "CARD_SPEND", "2025-05-04", "10000", "A SHOP MUMBAI");
    for (const [d, amt] of [...PAYS].reverse()) await a.pay(d, amt, `CHDF${d.replace(/-/g, "")}AB`);
    expect(await mirrorAll(a.db)).toBe(2);
    // month by month, as the statements arrive
    const b = await setup();
    await b.mk(b.one.id, "CARD_SPEND", "2025-05-04", "10000", "A SHOP MUMBAI");
    for (const [d, amt] of PAYS) {
      await b.pay(d, amt, `CHDF${d.replace(/-/g, "")}AB`);
      await mirrorAll(b.db);
    }
    // 3,000 and 4,000 of the 10,000 owed; 5,000 and then 6,000 are more than the 3,000 left: the owner's to place
    const want = { placed: [["2025-06-02", "one", "3000"], ["2025-07-02", "one", "4000"]], asked: ["2025-08-02", "2025-09-02"] };
    expect(await a.state()).toEqual(want);
    expect(await b.state()).toEqual(want);
  }, 120_000);

  it("a card left owing the paise a bill rounded off has no bill to pay: the other card's part payment is its own", async () => {
    const { db, one, two, mk, pay } = await setup();
    await mk(one.id, "CARD_SPEND", "2025-04-04", "1500.40", "A SHOP MUMBAI");
    await mk(one.id, "CARD_PAYMENT", "2025-04-20", "1500", "PAYMENT RECEIVED. THANK YOU");
    await mk(two.id, "CARD_SPEND", "2025-05-05", "5000", "A SHOP MUMBAI");
    const part = await pay("2025-06-10", "3000");
    expect((await suggestMirrors(db)).map((m) => [m.leg.id, m.toAccount.id])).toEqual([[part.id, two.id]]);
  }, 60_000);
});

describe("a bill the app placed on one card, which another card's statement then shows paid", () => {
  async function setup() {
    const { db } = await testDb();
    const bank = await repo.createAccount(db, { name: "Savings", institution: "Sample Bank", type: "bank", currency: "INR", country: "IN" });
    const one = await repo.createAccount(db, { name: "Gold Card", institution: "American Express", type: "credit_card", currency: "INR", country: "IN", identifiers: { last4: "1111" } });
    const two = await repo.createAccount(db, { name: "Blue Card", institution: "American Express", type: "credit_card", currency: "INR", country: "IN", identifiers: { last4: "2222" } });
    const mk = (accountId: string, type: "WITHDRAWAL" | "CARD_PAYMENT" | "CARD_SPEND", tradeDate: string, amount: string, narration: string) =>
      repo.createTransaction(db, { accountId, instrumentId: null, type, tradeDate, quantity: null, price: null, amount: D(amount), fees: ZERO, taxes: ZERO, currency: "INR", narration });
    const created = async () => (await repo.allTransactions(db)).filter((t) => (t.raw as Record<string, unknown> | null)?.mirrorOf !== undefined).map((t) => t.accountId);
    return { db, bank, one, two, mk, created };
  }

  it("the statement's own line takes the bank's debit, and the created side goes", async () => {
    const { db, bank, one, two, mk, created } = await setup();
    await mk(one.id, "CARD_SPEND", "2025-05-04", "1500", "A SHOP MUMBAI");
    const paid = await mk(bank.id, "WITHDRAWAL", "2025-06-02", "600", "CHDFAB1CD234EF/BILLDKAMERICANEXPRES");
    // the second card has no rows yet, so the first is the only one owing: its side is created
    expect(await mirrorAll(db)).toBe(1);
    expect(await created()).toEqual([one.id]);
    // the second card's statement arrives: 600 bought in May, and the 600 received on 3 June
    const bought = await mk(two.id, "CARD_SPEND", "2025-05-20", "600", "ANOTHER SHOP MUMBAI");
    const got = await mk(two.id, "CARD_PAYMENT", "2025-06-03", "600", "PAYMENT RECEIVED. THANK YOU");
    expect(await replaceMirrorsWithRows(db, two.id, [bought, got])).toBe(1);
    expect(await created()).toEqual([]);
    expect((await listTransferLinks(db)).map((l) => [l.out.id, l.in.id])).toEqual([[paid.id, got.id]]);
    // and nothing is created again for it
    expect(await mirrorAll(db)).toBe(0);
  }, 60_000);

  it("not when the bank's line prints the first card's own number, nor when a debit paired with nothing could be the line's", async () => {
    const { db, bank, one, two, mk } = await setup();
    await mk(one.id, "CARD_SPEND", "2025-05-04", "600", "A SHOP MUMBAI");
    const byNumber = await mk(bank.id, "WITHDRAWAL", "2025-06-02", "600", "CREDITCARD PAYMENT XXXX 1111 AMERICAN EXPRESS REF#AB12CD34EF56GH");
    expect(await mirrorAll(db)).toBe(1);
    const got = await mk(two.id, "CARD_PAYMENT", "2025-06-03", "600", "PAYMENT RECEIVED. THANK YOU");
    expect(await replaceMirrorsWithRows(db, two.id, [got])).toBe(0);
    expect((await listTransferLinks(db)).map((l) => [l.out.id, l.in.accountId])).toEqual([[byNumber.id, one.id]]);

    const b = await setup();
    await b.mk(b.one.id, "CARD_SPEND", "2025-05-04", "1500", "A SHOP MUMBAI");
    await b.mk(b.bank.id, "WITHDRAWAL", "2025-06-02", "600", "CHDFAB1CD234EF/BILLDKAMERICANEXPRES");
    expect(await mirrorAll(b.db)).toBe(1);
    // a second debit of the same sum, which the owner declined to place on the first card: it is free, and may be the line's own
    await b.mk(b.bank.id, "WITHDRAWAL", "2025-06-04", "600", "UPI-AMERICAN EXPRESS CR-BILLDESKPG.AMEXCC@SAMPLEBANK-ABCD0000001-123456789001-PAY");
    const line = await b.mk(b.two.id, "CARD_PAYMENT", "2025-06-04", "600", "PAYMENT RECEIVED. THANK YOU");
    expect(await replaceMirrorsWithRows(b.db, b.two.id, [line])).toBe(0);
    expect(await b.created()).toEqual([b.one.id]);
  }, 60_000);
});

describe("a bill paid by a line that does not name the card to the app", () => {
  const card = { institution: "Sample Bank", identifiers: { last4: "4321", card_numbers: "8765,4321" } as Record<string, string>, type: "credit_card" as const };

  it("the bank's own bill-pay line prints the card's number behind a mask, first digits and all", () => {
    expect(narrationNamesAccount("IB BILLPAY DR-SAMPBW-123456XXXXXX4321", card)).toBe(true);
    expect(narrationNamesAccount("IB BILLPAY DR-SAMPBW-123456XXXXXX8765", card)).toBe(true);
    expect(narrationNamesAccount("BILL PAY DR 1234******4321", card)).toBe(true);
    // another card's number, a number that only ends the same, four digits inside a reference, a bill with no number
    expect(narrationNamesAccount("IB BILLPAY DR-SAMPBW-123456XXXXXX9999", card)).toBe(false);
    expect(narrationNamesAccount("IB BILLPAY DR-SAMPBW-123456XXXXXX43215", card)).toBe(false);
    expect(narrationNamesAccount("IB BILLPAY DR-SAMPBW-REF1234564321", card)).toBe(false);
    expect(narrationNamesAccount("IB BILLPAY DR-SAMPBW-POWER BOARD", card)).toBe(false);
    // a debit card swiped at a shop is no bill being paid, and a bank account that ends the same is no card
    expect(narrationNamesAccount("POS 123456XXXXXX4321 A SHOP", card)).toBe(false);
    expect(narrationNamesAccount("IB BILLPAY DR-SAMPBW-123456XXXXXX4321", { ...card, type: "bank" })).toBe(false);
  });

  it("\"ONLINE PYMT RECD\" on a card is its bill being paid", () => {
    expect(isCardBillPaid("ONLINE PYMT RECD-DABCD1EFGH2JKL (Ref# ST000000000001)")).toBe(true);
    expect(isCardBillPaid("PAYMT RECEIVED")).toBe(true);
    expect(isCardBillPaid("A SHOP MUMBAI REFUND")).toBe(false);
  });

  async function own() {
    const { db } = await testDb();
    const bank = await repo.createAccount(db, { name: "Savings", institution: "Sample Bank", type: "bank", currency: "INR", country: "IN" });
    const mine = await repo.createAccount(db, { name: "Credit Card", institution: "Sample Bank", type: "credit_card", currency: "INR", country: "IN", identifiers: { last4: "4321" } });
    const mk = (accountId: string, type: "WITHDRAWAL" | "CARD_PAYMENT" | "CARD_SPEND", tradeDate: string, amount: string, narration: string) =>
      repo.createTransaction(db, { accountId, instrumentId: null, type, tradeDate, quantity: null, price: null, amount: D(amount), fees: ZERO, taxes: ZERO, currency: "INR", narration });
    await mk(mine.id, "CARD_SPEND", "2025-05-04", "5000", "A SHOP MUMBAI");
    const service = (tradeDate: string, amount: string) => mk(bank.id, "WITHDRAWAL", tradeDate, amount, "UPI-CRED CLUB-CRED.CLUB@SOMEBANK-ABCD0000001-123456789001-PAYMENT ON CRED");
    const placed = async () => (await suggestMirrors(db)).map((m) => [m.leg.amount.toFixed(), m.toAccount.id]);
    return { db, bank, mine, mk, service, placed };
  }

  it("the bank's bill-pay line after the card's latest statement gets its other side on the card", async () => {
    const { db, bank, mine, mk } = await own();
    const paid = await mk(bank.id, "WITHDRAWAL", "2025-06-02", "5000", "IB BILLPAY DR-SAMPBW-123456XXXXXX4321");
    expect(await mirrorAll(db)).toBe(1);
    expect((await listTransferLinks(db)).map((l) => [l.out.id, l.in.accountId, l.in.amount.toFixed()])).toEqual([[paid.id, mine.id, "5000"]]);
  }, 60_000);

  it("a bill-payment service's line is the bill of the one card owing that sum: to the rupee, or more by the service's cashback", async () => {
    const exact = await own();
    await exact.service("2025-06-02", "5000.40");
    expect(await exact.placed()).toEqual([["5000.4", exact.mine.id]]);
    const less = await own();
    await less.service("2025-06-02", "4950");
    expect(await less.placed()).toEqual([["4950", less.mine.id]]);
    expect(await mirrorAll(less.db)).toBe(1);
    // more than the cashback short, more than the card owes, a part of the bill, a few rupees: nothing is read into the line
    for (const sum of ["4949", "5002", "2500", "9"]) {
      const not = await own();
      await not.service("2025-06-02", sum);
      expect([sum, await not.placed()]).toEqual([sum, []]);
      expect(await unplacedTransfers(not.db)).toEqual([]);
    }
  }, 120_000);

  it("two cards owing that sum, or a card that shows the day itself: nothing is created", async () => {
    const two = await own();
    const other = await repo.createAccount(two.db, { name: "Other Credit Card", institution: "Card Co", type: "credit_card", currency: "INR", country: "IN", identifiers: { last4: "9999" } });
    await two.mk(other.id, "CARD_SPEND", "2025-05-06", "5000", "A SHOP MUMBAI");
    await two.service("2025-06-02", "5000");
    expect(await two.placed()).toEqual([]);
    // the card's own row days from the payment: it shows those days, and would show the payment
    const seen = await own();
    await seen.mk(seen.mine.id, "CARD_SPEND", "2025-05-30", "100", "A SHOP MUMBAI");
    await seen.service("2025-06-02", "5100");
    expect(await seen.placed()).toEqual([]);
  }, 60_000);

  it("the second of two such bills sees the first one's sum taken off, in one pass as in two", async () => {
    const a = await own();
    await a.service("2025-06-05", "5000");
    await a.service("2025-06-02", "5000");
    expect((await suggestMirrors(a.db)).map((m) => m.leg.tradeDate)).toEqual(["2025-06-02"]);
    expect(await mirrorAll(a.db)).toBe(1);
    expect(await suggestMirrors(a.db)).toEqual([]);
  }, 60_000);
});

