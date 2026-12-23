// What a bank row's own text says about where money went, for Cash flow. The rules read words banks and
// governments print everywhere; none knows anybody in particular. Pure.

import { payerOf } from "./payers";

/** Income tax or GST paid to the government, or refunded by it. A bank's GST on its own charge is part of that charge, not this. */
const TAX_TEXT = /\bCBDT\b|\bCBIC\b|\bINCOME ?TAX(?:ES)?\b|\bITD ?TAX\b|\b(?:ADVANCE|DIRECT|SELF ASSESSMENT) TAX\b|\bOLTAS\b|\bTIN[ /-]?NSDL\b|\bGST ?(?:COLLECTION|TAX PAYMENT|PAYMENT|CHALLAN|REFUND)\b|^GST\/.*\bCIN\b|\bGOODS AND SERVICES? T(?:AX)?\b/;
export const isTaxText = (narration: string | null): boolean => TAX_TEXT.test(party(narration));

/** A card purchase whose merchant is the tax department itself, by its whole name: a shop that only has the letters in its name is a shop. */
const TAX_PAYEE = /^(?:CBDT|CBIC|INCOME ?TAX(?: ?(?:DEPARTMENT|DEPT))?|ITD ?TAX|OLTAS|TIN ?NSDL)(?: ?(?:E ?PAY|PAYMENTS?|ONLINE|TAX))*$/;
export const isTaxPayee = (merchant: string): boolean => TAX_PAYEE.test(clean(merchant));

/** A fund house, broker or clearing corporation: a payment to one buys investments, a credit from one is an investment sold. */
// "MF" as a word of its own is how banks abbreviate it: "O/MF-SAMPLE MF -AB12"
const INVESTMENT_HOUSE = /\bMUTUAL? ?(?:FUNDS?\b|-|$)|\bMUTUA\b|\bMF\b|\bCLEARING CORP|\bSTOCK ?BROK|\bBROKING\b|\bSECURITIES\b/;
export const isInvestmentHouse = (narration: string | null): boolean => INVESTMENT_HOUSE.test(party(narration));

/** An EPF balance moved between the owner's EPF accounts: years of contributions at once, neither this year's pay nor spent. */
const EPF_MOVED = /\bTRANSFER(?:RED)?[ -]*(?:IN|OUT|FROM|TO)\b|\b(?:OLD|PREVIOUS|PAST) (?:ACCOUNT|A\/C|MEMBER|EMPLOYER|EMPLOYMENT|ESTABLISHMENT|ACCUMULATION)/;
export const isEpfMoved = (narration: string | null): boolean => EPF_MOVED.test(clean(narration));

/** The text that says who the other side is: of a UPI payment only their name, for the rest is a remark anyone can type. */
const party = (s: string | null): string => {
  const p = payerOf(s);
  return p.upi ? clean(p.name) : clean(s);
};
const clean = (s: string | null): string => (s ?? "").toUpperCase().replace(/\s+/g, " ").trim();
