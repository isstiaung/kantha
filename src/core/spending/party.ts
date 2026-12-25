// Who a row's money went to or came from, read from the statement's own text. Pure; knows nobody in particular.
//
// A bank prints the other side in a layout of its own; a card prints the merchant, often behind a payment gateway's name and
// with its town and country glued on. The reading here gives one name per party however it was printed, and what else the
// line says about it: whether it is a shop or a person, the merchant category code, what the payer typed, the UPI handle.
//
// A transfer that names the other side is a payment to them, whatever was typed with it: `paidToSomebody` is what an
// import asks before it takes a line with "charges" or "fees" in it for the bank's own charge.

import type { Account, Transaction } from "@/core/db/schema";
import { payerKey, payerOf } from "@/core/cashflow/payers";
import { brandOfHandle, handleWords, paidThrough } from "./categories";

export type PartyKind = "merchant" | "person" | "cash" | "unknown";

export interface Party {
  /** The name as printed, tidied. */
  name: string;
  /** What names are compared by: letters and digits, without legal form. */
  key: string;
  kind: PartyKind;
  /** Merchant category code, where the bank prints one. */
  code: string | null;
  /** What else the line says: the payer's own remark, the category the issuer printed. */
  said: string;
  /** The UPI handle the money went to or came from, where the bank prints one; else "". Nobody typed it: it is the other side's own. */
  handle: string;
}

/** Gateways and aggregators printed in front of the shop's name on a card line ("RAZORPAY*SHOP", "PAY*SHOP", "IND*SHOP"). */
const CARD_GATEWAYS = new Set(["RAZORPAY", "RAZ", "RZP", "PAYU", "PAY", "PAYTM", "PTM", "CASHFREE", "CCAVENUE", "CCA", "BILLDESK", "BD", "INSTAMOJO", "JUSPAY", "PHONEPE", "IND", "TCB", "SQ", "SP", "TST", "PP", "PAYPAL", "PADDLE.NET", "PADDLE", "STRIPE", "WWW", "EBS", "ATOM", "PINELABS", "MSW", "EZETAP", "MSWIPE"]);
/** Gateways a bank glues in front of the payee in a netbanking debit ("<ref>/RAZPSWIGGY", "<ref>/BILLDKMSEDCL"). */
const GLUED_GATEWAY = /^(?:RAZORPAY|RAZP|BILLDESK|BILLDK|PAYTM|PAYU|CCAVENUE|CASHFREE|JUSPAY|INSTAMOJO|ATOM)(?=[A-Z]{3})/;

/**
 * Towns printed after a merchant's name, as cards and debit-card lines print them; longer names first. The list is by a rule,
 * not by anybody's statements: India's urban areas of a million people or more, state capitals and the large satellite towns
 * with their other spellings, and the world's large cities.
 */
const PLACES = [
  "THIRUVANANTHAPURAM", "TIRUCHIRAPPALLI", "VISAKHAPATNAM", "GREATER NOIDA", "SECUNDERABAD", "BHUBANESWAR", "SAN FRANCISCO", "KUALA LUMPUR", "NAVI MUMBAI", "LOS ANGELES", "GANDHINAGAR", "MALAPPURAM", "JAMSHEDPUR", "VIJAYAWADA", "COIMBATORE", "PONDICHERRY", "PUDUCHERRY", "CHANDIGARH", "AURANGABAD", "TRIVANDRUM", "ALLAHABAD", "PRAYAGRAJ", "KOZHIKODE", "NEW DELHI", "AHMEDABAD", "BENGALURU", "BANGALORE", "BANGLORE", "HYDERABAD", "FARIDABAD", "GHAZIABAD", "MANGALORE", "MANGALURU", "SINGAPORE", "MELBOURNE", "AMSTERDAM", "ABU DHABI", "HONG KONG", "NEW YORK", "VADODARA", "VARANASI", "GURUGRAM", "GUWAHATI", "DEHRADUN", "AMRITSAR", "LUDHIANA", "JABALPUR", "SRINAGAR", "THRISSUR", "GURGAON", "KOLKATA", "LUCKNOW", "CHENNAI", "MADURAI", "GWALIOR", "DHANBAD", "ASANSOL", "JODHPUR", "KOLLAM", "KANNUR", "MEERUT", "RAIPUR", "RANCHI", "RAJKOT", "NASHIK", "MUMBAI", "MYSORE", "MYSURU", "NAGPUR", "INDORE", "BHOPAL", "JAIPUR", "KANPUR", "COCHIN", "TRICHY", "PANAJI", "SHIMLA", "SURAT", "PATNA", "KOCHI", "THANE", "NOIDA", "DELHI", "AGRA", "KOTA", "PUNE", "GOA", "LONDON", "DUBLIN", "SYDNEY", "DUBAI", "BANGKOK", "TOKYO", "PARIS", "BERLIN", "SEATTLE", "TORONTO",
];
const PLACE_GLUED = new RegExp(`(?:${PLACES.map((p) => p.replace(/ /g, " ?")).join("|")})$`);
/** State and country codes printed after the town ("MUMBAIMAHIN", "DELHIDLIN", "CHENNAI TN IN"). */
const AFTER_TOWN = /\s?(?:MAH|KAR|TN|DL|MH|KA|TS|AP|KL|UP|HR|GJ|WB|RJ)?\s?(?:IN|IND|INDIA|GB|US|USA|SG|AU|AE)$/;

/** A merchant's name without the town, state and country a card line carries after it, and without web address scraps. */
export function withoutPlace(printed: string): string {
  let s = printed.toUpperCase().replace(/\s+/g, " ").trim();
  s = s.replace(/\s(?:WWW\.|HTTPS?:)\S*/g, " ").replace(/\s+/g, " ").trim();
  const bare = s.replace(AFTER_TOWN, "").trim();
  const town = PLACE_GLUED.exec(bare);
  if (town && town.index > 2) return bare.slice(0, town.index).replace(/[\s,.-]+$/, "");
  // a town cut short by the field ("SAN FRANCISC", "TIRUCHIRAPPA"), as the last word or two
  const words = s.split(" ");
  for (const n of [2, 1]) {
    if (words.length <= n) continue;
    const end = words.slice(-n).join(" ");
    if (end.length >= 6 && PLACES.some((p) => p.startsWith(end))) return words.slice(0, -n).join(" ").replace(/[\s,.-]+$/, "");
  }
  // a country code alone counts only as a word of its own: "…DELHI IN", never the end of a name
  return s.replace(/\s(?:IN|IND)$/, "").replace(/[\s,.-]+$/, "");
}

/** A card line's merchant: the gateway in front peeled off, the place behind taken away. */
export function cardMerchant(narration: string): string {
  let s = narration.replace(/\s+/g, " ").trim();
  const star = /^([A-Za-z][A-Za-z.]*)\s?\*\s*(.+)$/.exec(s);
  if (star) s = CARD_GATEWAYS.has(star[1]!.toUpperCase()) ? star[2]! : `${star[1]} ${star[2]}`;
  return withoutPlace(s).replace(/^[\s,.#-]+/, "") || s.toUpperCase();
}

const key = (name: string): string => payerKey(name) ?? name.toUpperCase().replace(/[^A-Z0-9]/g, "");

const party = (name: string, kind: PartyKind, said = "", code: string | null = null, handle = ""): Party => {
  const n = name.toUpperCase().replace(/\s+/g, " ").trim();
  return { name: n || "NOT NAMED", key: key(n) || "NOTNAMED", kind, code, said: said.toUpperCase().replace(/\s+/g, " ").trim(), handle: handle.toUpperCase().replace(/\s/g, "") };
};

export const CASH: Party = { name: "CASH FROM A MACHINE", key: "CASH", kind: "cash", code: null, said: "", handle: "" };

/** A UPI handle that is a shop's: a collecting handle a payment company gave it, never a person's own. */
const SHOP_HANDLE = /\.RZP@|\.PAYU@|\.CCA@|^CCA\.|PAYTMQR|^PAYTM-|BHARATPE|@OKBIZ|^GPAY-|@PTYBL|@YAPL|\.EZETAP|PINELABS|VYAPAR|MERCHANT|@HDFCBANK$|\.SWG@|^Q\d+@|EAZYPAY|@FBPE|@IBL$|BILLDESK|JUSPAY|@APL$/;

const CASH_RE = /^(?:ATM\b|ATW-|NWD-|EAW-|TO ATM\b|CWDR\b)|\bATM[ -]?(?:CASH|WITHDRAWAL|WDL)\b|\bCASH ?(?:WITHDRAWAL|WDL)\b/;

interface Layout {
  re: RegExp;
  read: (m: RegExpExecArray) => Party;
}

/**
 * A UPI line that prints a name and a handle. A person, unless the handle is a shop's or the bank says it is a merchant
 * (`shop`). The handle is kept, and names the party in two cases: the bank printed a number where the name goes and
 * the handle begins with a company known everywhere; or the name is a payment company's and the handle is its checkout's
 * for a merchant ("<company>pay.<merchant>@").
 */
const upi = (name: string, handle: string, remark: string, shop = false): Party => {
  const h = handle.toUpperCase().replace(/\s/g, "");
  const named = payerKey(name) === null && brandOfHandle(h) ? handleWords(h) : paidThrough(name, h);
  return party(named ?? name, named !== null || shop || SHOP_HANDLE.test(h) ? "merchant" : "person", remark, null, h);
};

const BANK_LAYOUTS: readonly Layout[] = [
  // HDFC: UPI-<name>-<handle>@<app>-<IFSC>-<ref>-<remark>; the IFSC of a collecting handle is the bank's merchant code
  { re: /^UPI-(.+?)-(\S+?@[A-Z0-9.]+)(?:-([A-Z]{4}0[A-Z0-9]{6}))?(?:-\d+)?(?:-(.*))?$/, read: (m) => upi(m[1]!, m[2]!, m[4] ?? "", /MERUPI|0DC0|APLUPI|YBLUPI/.test(m[3] ?? "") && !/^\d{10}@/.test(m[2]!)) },
  { re: /^UPI (?:TO|FROM) MERCHANT\s*:?\s*(?:TO:)?\s*(.+?)\s*(?:\(|$)/, read: (m) => party(m[1]!, "merchant") },
  { re: /^UPI TRANSFER (?:TO|FROM) (.+?)\s*(?:\(|$)/, read: (m) => party(m[1]!, "person") },
  { re: /^UPI\/P2M\/\d+\/([^/]+)(?:\/[^/]*\/(.*))?/, read: (m) => party(m[1]!, "merchant", (m[2] ?? "").split("/")[0] ?? "") },
  { re: /^UPI\/P2A\/\d+\/([^/]+)(?:\/[^/]*\/(.*))?/, read: (m) => party(m[1]!, "person", (m[2] ?? "").split("/")[0] ?? "") },
  { re: /^UPI\/(?:CR|DR)\/\d+\/([^/]+)/, read: (m) => party(m[1]!, "unknown") },
  // a bank that prints the handle and the merchant category code, and no name: "UPIOUT/<ref>/<handle>/<remark>/<code>"
  {
    re: /^UPI ?(?:OUT|IN)\/\d+\/(.+?)(?:\/(.*?))?\/\s*(\d{4})$/,
    read: (m) => {
      const handle = m[1]!.replace(/\s/g, "");
      const person = m[3] === "0000" && !SHOP_HANDLE.test(handle);
      return { ...party(handle.split("@")[0]!.replace(/[._-]?\d{5,}.*$/, "") || handle, person ? "person" : "merchant", "", m[3] === "0000" ? null : m[3]!, handle), key: `@${handle.split("@")[0]}` };
    },
  },
  { re: /^(?:E-COMMERCE )?PURCHASE AT (.+?)(?:-[^-]*)?$/, read: (m) => party(withoutPlace(m[1]!), "merchant") },
  { re: /^(?:POS|TO ECM)\/\d+\/(.*?)\\(.+?)(?:\/[\d:]+)?$/, read: (m) => party((/[A-Z]{4}/.test(m[1]!) && !/^\d/.test(m[1]!) ? m[1]! : m[2]!).replace(/\+/g, " "), "merchant") },
  { re: /^(?:CRV )?(?:ME DC SI|\.?DC INTL POS|POS)\s+[\dX*]{8,}\s+(.+?)(?:\s+POS DEBIT)?$/, read: (m) => party(withoutPlace(m[1]!), "merchant") },
  // a netbanking debit through a gateway: "<reference>/<GATEWAY><PAYEE>"
  { re: /^(?=[A-Z0-9]*\d)[A-Z0-9]{6,}\/([A-Z][A-Z0-9_. ]+)$/, read: (m) => party(m[1]!.replace(GLUED_GATEWAY, "").replace(/_/g, " "), "merchant") },
  { re: /^REFUND[-/]\s*([^/]+)/, read: (m) => party(m[1]!, "merchant") },
  { re: /^CREDIT ?CARD PAYMENT\b/, read: () => party("CREDIT CARD PAYMENT", "unknown") },
  // a debit card line: "<MERCHANT><TOWN>IN-dd/mm/yy hh:mm:ss[/code]"
  { re: /^(?:REV-)?(.+?)-\d{2}\/\d{2}\/\d{2} \d{2}:\d{2}:\d{2}(?:\/(\d{4}))?$/, read: (m) => party(withoutPlace(m[1]!), "merchant", "", m[2] ?? null) },
  // a transfer that carries only what the payer typed: "<ref>-TPT-<remark>[-<name>]"
  { re: /^\w+\s*-TPT-(.*)$/, read: (m) => { const parts = m[1]!.split("-"); const name = parts.length > 1 ? parts.pop()! : ""; return party(name || parts.join(" "), "person", parts.join(" ")); } },
  { re: /^CHQ PAID-.*-([^-]+)$/, read: (m) => party(m[1]!, "person") },
  // a cheque cleared: "TO CLG <name>"
  { re: /^(?:TO|BY) CLG\b[\s:-]*(?:TO CLG\b)?\s*(.*)$/, read: (m) => party(m[1]! || "CHEQUE", "person") },
];

const LEGAL_END = /(?:PRIVATE|PVT|LIMITED|LTD|LLP|PRIVA|PRIVAT|LIMI|LIMIT|LIMITE)\.?$/;

/** The other side of a row: of a card line its merchant, of a bank line whom the bank's layout names. */
export function partyOf(t: Pick<Transaction, "narration" | "raw">, account: Pick<Account, "type">): Party {
  const text = (t.narration ?? "").replace(/\s+/g, " ").trim();
  const upper = text.toUpperCase();
  const raw = (t.raw as Record<string, unknown> | null) ?? {};
  if (account.type === "credit_card") {
    const printed = typeof raw["Merchant Category"] === "string" ? (raw["Merchant Category"] as string) : "";
    return party(cardMerchant(text), "merchant", printed);
  }
  if (CASH_RE.test(upper)) return CASH;
  for (const l of BANK_LAYOUTS) {
    const m = l.re.exec(upper);
    if (m) return l.read(m);
  }
  const p = payerOf(text);
  if (p.name) return party(p.name, p.upi ? "person" : LEGAL_END.test(p.name) ? "merchant" : "person", upper);
  // no layout names anybody: the line's own words, without its numbers
  const words = upper.replace(/\S*\d{4,}\S*/g, " ").replace(/[^A-Z ]+/g, " ").split(" ").filter((w) => w.length >= 2).slice(0, 5).join(" ");
  return party(words, "unknown", upper);
}

/** The layouts of a transfer to or from somebody: a rail (UPI, IMPS, NEFT, RTGS, a third-party transfer) and then its fields. */
const TRANSFER = /^(?:UPI[-/]|UPI ?(?:OUT|IN)\/|UPI (?:TRANSFER )?(?:TO|FROM) |(?:NEFT|RTGS|IMPS)(?: (?:CR|DR))?[-/]|(?:NEFT|RTGS|IMPS) TRANSFER (?:TO|FROM) |THIRD PARTY TRANSFER (?:TO|FROM)[- ]|TRF\/|\w+\s*-TPT-)/;
/** A UPI handle in a UPI line: somebody's address, whatever stands where the name goes. */
const UPI_HANDLE = /^UPI.*[A-Z0-9*]@[A-Z]/;
/** Words that say a charge and name nobody: a line with only these where the name goes is the bank's own. */
const CHARGE_WORDS = /^(?:FEES?|CHARGES?|CHRGS?|CHGS?|CHG|COMMISSION|GST|[CSI]GST|TAX|CESS|PENALTY|INTEREST)$/;

/**
 * Whether a bank line is a transfer that names the other side: one of the layouts of a rail, with a name or a UPI
 * handle in it. Such a line is a payment to that party, and the words typed with it ("charge", "audit fees") are the
 * payer's, not the bank's. The bank's own charge for a transfer names nobody ("IMPS P2P TXN CHRG", "NEFT CHGS INCL ST"),
 * or has only the charge's words where a name goes.
 */
export function paidToSomebody(narration: string | null): boolean {
  const text = (narration ?? "").toUpperCase().replace(/\s+/g, " ").trim();
  if (!TRANSFER.test(text)) return false;
  if (UPI_HANDLE.test(text)) return true;
  const name = payerOf(text).name;
  return name !== null && !name.split(/[^A-Z0-9]+/).filter(Boolean).every((w) => CHARGE_WORDS.test(w) || w.length < 3);
}
