// Transfer-pair scoring. Pure TS: no DB, no Tauri, no DOM.
//
// A transfer is an outflow in one account (a cash WITHDRAWAL; a card payment seen from the
// bank is just a WITHDRAWAL) paired with an inflow in another (a cash DEPOSIT, or CARD_PAYMENT
// on the card account). Pairs are scored 0..1 from date distance, amount agreement and
// narration hints. One-to-many settlement (one card payment clearing several bank debits) is
// out of scope for v1: every link is exactly one outflow to one inflow.

import type { Account, Transaction } from "@/core/db/schema";
import type { FxIndex } from "@/core/engine/market";
import { ONE, type Dec } from "@/core/model/decimal";
import { daysBetween } from "@/core/model/dates";
import { FUND_RAIL_RE } from "@/core/reconcile/balance";
import { remittanceOf, remittanceRefs } from "./remittanceText";
import { t } from "@/strings";

export const DEFAULT_MAX_DAYS = 3;
export const DEFAULT_FX_TOLERANCE_PCT = 1.5;
/** Pairs at or above this score are safe to link without review. */
export const AUTO_CONFIRM_SCORE = 0.9;

const INR = "INR";

// Weights: date and amount carry the evidence; hints break ties and lift 1-day offsets over the line.
const W_DATE = 0.4;
const W_AMOUNT = 0.4;
const W_HINT = 0.2;
/** Applied when either leg has more than one candidate partner: an ambiguous pair should not auto-link. */
const AMBIGUITY_FACTOR = 0.9;
/** The most an ambiguous pair scores: one step (as the Transfers page shows scores) below the bar the app links at by itself. */
const RIVALLED_CEILING = AUTO_CONFIRM_SCORE - 0.01;

export type AmountMatch = "exact" | "net_of_fees" | "with_cashback" | "fx";
export type SuggestionConfidence = "high" | "medium" | "low";

export interface TransferSuggestion {
  from: Transaction;
  to: Transaction;
  fromAccount: Account;
  toAccount: Account;
  /** 0..1 */
  score: number;
  confidence: SuggestionConfidence;
  /** to.tradeDate − from.tradeDate in days; negative when the inflow posted first. */
  dayGap: number;
  amountMatch: AmountMatch;
  /** Percentage deviation from the FX-implied amount; null for same-currency pairs. */
  fxDeviationPct: number | null;
  /** Human-readable reasons the hint score was awarded. */
  hints: string[];
}

export interface MatchOptions {
  maxDays: number;
  fxTolerancePct: number;
}

/** A cash leg: no instrument, or no quantity (in-kind transfers are matched on quantity, not here). */
export function isCashLeg(t: Transaction): boolean {
  return t.instrumentId === null || t.quantity === null || t.quantity.isZero();
}

export function isOutflowLeg(t: Transaction): boolean {
  return t.type === "WITHDRAWAL" && isCashLeg(t);
}

export function isInflowLeg(t: Transaction): boolean {
  return (t.type === "DEPOSIT" && isCashLeg(t)) || t.type === "CARD_PAYMENT";
}

export function confidenceFor(score: number): SuggestionConfidence {
  if (score >= AUTO_CONFIRM_SCORE) return "high";
  if (score >= 0.6) return "medium";
  return "low";
}

/** 1 on the same day, falling linearly to just above 0 at maxDays. */
export function dateScore(gapDays: number, maxDays: number): number {
  const gap = Math.abs(gapDays);
  if (gap > maxDays) return 0;
  return 1 - gap / (maxDays + 1);
}

/** 1 base = ? INR as recorded on the leg; INR legs are 1 by definition. */
function legRateToInr(t: Transaction): Dec | null {
  if (t.currency === INR) return ONE;
  return t.fxRateToInr;
}

export interface AmountResult {
  match: AmountMatch;
  score: number;
  fxDeviationPct: number | null;
}

/**
 * Same currency: amounts must agree exactly, or net of the fees recorded on either leg.
 * Different currencies: the inflow must sit within `fxTolerancePct` of the outflow converted at
 * the legs' own fxRateToInr when they carry it, else the fx_rates rate on the outflow date.
 */
export function matchAmount(out: Transaction, inn: Transaction, fx: FxIndex, fxTolerancePct: number): AmountResult | null {
  if (out.currency === inn.currency) {
    if (inn.amount.eq(out.amount)) return { match: "exact", score: 1, fxDeviationPct: null };
    const netOfOutFees = !out.fees.isZero() && inn.amount.eq(out.amount.minus(out.fees));
    const netOfInFees = !inn.fees.isZero() && inn.amount.plus(inn.fees).eq(out.amount);
    if (netOfOutFees || netOfInFees) return { match: "net_of_fees", score: 0.9, fxDeviationPct: null };
    return null;
  }

  // the rate the money actually changed at, when the legs carry it (a remittance's printed rate), before the market's: a
  // bank's rate sits a percent or two off the market's. A bank row that prints the other leg's currency at its rate says first
  // what arrived: the printed amount (money out) or the money sent at the printed rate (money in)
  const printed = printedExpectation(out, inn);
  if (printed) return fxResult(inn.amount, printed, fxTolerancePct);
  const outInr = legRateToInr(out);
  const inInr = legRateToInr(inn);
  const own = outInr !== null && inInr !== null && !inInr.isZero() ? outInr.div(inInr) : null;
  const rate = own ?? fx.rate(out.currency, inn.currency, out.tradeDate);
  if (rate === null) return null;
  return fxResult(inn.amount, out.amount.times(rate), fxTolerancePct);
}

/** The inflow's amount the remittance one of the legs prints in the other's currency says, or null. */
function printedExpectation(out: Transaction, inn: Transaction): Dec | null {
  const sent = remittanceOf(out);
  if (sent && sent.currency === inn.currency) return sent.amount;
  const received = remittanceOf(inn);
  if (received && received.currency === out.currency) return out.amount.times(received.rate);
  return null;
}

function fxResult(actual: Dec, expected: Dec, fxTolerancePct: number): AmountResult | null {
  if (expected.isZero()) return null;
  const deviation = actual.minus(expected).abs().div(expected).times(100).toNumber();
  if (deviation > fxTolerancePct) return null;
  // Dead-on conversion scores 1; at the edge of tolerance 0.5.
  return { match: "fx", score: 1 - 0.5 * (deviation / fxTolerancePct), fxDeviationPct: deviation };
}

/** The most of a card bill a bill-payment service's own cashback makes up. */
export const BILL_CASHBACK_MAX_PCT = 1;

/**
 * A card bill paid through a service that pays card bills, which added a cashback of its own: the card received the
 * whole bill, the bank paid a little less. Only where both lines say what they are (the bank's goes to such a service, the
 * card's is its bill being paid) and the bank's sum is short of the card's by no more than `BILL_CASHBACK_MAX_PCT` of it.
 */
function billPaidWithCashback(out: Transaction, inn: Transaction, toAccount: Account): AmountResult | null {
  if (out.currency !== inn.currency || toAccount.type !== "credit_card" || inn.type !== "CARD_PAYMENT") return null;
  const short = inn.amount.minus(out.amount);
  if (!short.gt(0) || short.gt(inn.amount.times(BILL_CASHBACK_MAX_PCT).div(100))) return null;
  if (!isCardBillPaid(inn.narration) || !paysCardBills(out.narration)) return null;
  return { match: "with_cashback", score: 0.9, fxDeviationPct: null };
}

// -- Narration hints -----------------------------------------------------------

// Words of the language and of the compass that banks and card issuers are named with, and that shops, streets and people are
// named with as much: "EXPRESS CORNER PARKING" is not American Express, "FIRST CHOICE" not a bank called First anything.
// The list is by a rule, not by anybody's statements: the English words in the names of India's scheduled commercial
// banks and of the large international banks, card issuers and brokers.
const ORDINARY_WORDS = [
  "american", "express", "first", "national", "state", "union", "central", "standard", "chartered", "federal", "city", "south", "north", "east", "west", "indian", "overseas", "united", "international", "global", "universal", "capital", "one", "direct", "interactive", "brokers", "general", "trust", "commercial", "development", "credit", "savings", "cooperative", "rural", "urban", "housing", "home", "industrial", "postal", "post", "office", "people", "citizens", "royal", "new", "discover",
];
// words many institutions share, never one's name on their own: "Shriram Finance" is named by "shriram", never by the "FINANCE" in
// another lender's payout; nor is a payments app's wallet named by "UPI-ADD MONEY TO WALLET", a top-up of another one
const GENERIC_WORDS = new Set(["bank", "ltd", "limited", "pvt", "private", "the", "card", "india", "of", "and", "co", "inc", "securities", "broking", "finance", "financial", "money", "wealth", "services", "small", "corporation", "company", "wallet", ...ORDINARY_WORDS]);

/** Payment gateways that print their name glued to the payee's ("ATOMZERODHA", "BILLDESKHDFC"). */
// "razp" is Razorpay as a netbanking debit prints it: "<ref>/RAZPBSEINDIACOM", "<ref>/RAZPSWIGGY"
// "billdk" is BillDesk as a netbanking debit prints it: "<ref>/BILLDKAMERICANEXPRES", "<ref>/BILLDKMSEDCL"
const GATEWAY_PREFIXES = ["atom", "razorpay", "razp", "billdesk", "billdk", "payu", "ccavenue", "cashfree", "juspay", "instamojo"];
const GATEWAY_RE = new RegExp(`\\b(?:${GATEWAY_PREFIXES.join("|")})(?=[a-z]{3,})`, "g");
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Does a narration name this institution as a counterparty of ours? Bank names inside the other
 * party's details do not count: the bank half of a UPI handle ("cred.club@axisb"), an IFSC code
 * ("HDFC0000123"), an IMPS bank code with a masked account ("/HDFC/XXXXXX0001"). A UPI merchant
 * payment ("UPI/P2M/<ref>/<merchant>/…") is read by its merchant field alone: a broker collects
 * through a merchant handle, so "Zerodha Broking Ltd" there names it, while the bank printed after
 * it is the merchant's and nobody's of ours. Tokens match whole words, with two readings of the
 * other party's own identifiers: the user half of a UPI handle names the institution when it
 * starts with it ("zerodha1@hdfcbank", "zerodha.payment@…", but not "sbicard@…" for SBI), and a
 * payment gateway's name glued in front is peeled off ("ATOMZERODHA").
 */
/** The merchant field of a UPI merchant payment, or null when the narration is not one. */
export function p2mMerchant(text: string): string | null {
  const m = text.match(/\bupi\/p2m\/[^/]*\/([^/]*)/i);
  return m ? m[1]!.trim() : null;
}

export function narrationNamesInstitution(narration: string | null | undefined, institution: string, accountType?: Account["type"]): boolean {
  const handles: string[] = [];
  const merchant = p2mMerchant(narration ?? "");
  const lower = (merchant ?? narration ?? "").toLowerCase();
  const strip = (x: string) => x.replace(/\b[a-z]{4}0[a-z0-9]{6}\b/g, " ").replace(/[/-][a-z]{2,6}[/-]x{4,}\d*/g, " ").replace(GATEWAY_RE, "$& ");
  const text = strip(
    lower.replace(/(\S+)@\S+/g, (_, local: string) => {
      handles.push(local.replace(/^[^a-z0-9]+/, ""));
      return " ";
    }),
  );
  // the same with each handle's own half left where it stood: a bank that joins the payee's name to the handle with a hyphen
  // ("UPI-BLUE WEALTH-handle@bank") leaves the name's last word on the handle, and a name of two words is read across the two
  const joined = strip(lower.replace(/(\S+)@\S+/g, "$1 "));
  const own = new Set(institution.toLowerCase().split(/[^a-z0-9]+/));
  // "HDFC CREDIT CARD", "SBI CARD": the bank's card, never a deposit account at that bank
  const cardIsOwn = accountType === undefined || accountType === "credit_card";
  const tokens = institutionTokens(institution);
  const words = institution.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  // A name made only of words that are anybody's ("American Express", "Bank of India", "First National Bank") is named by all
  // of them together, in order, printed apart or as one and cut short where the bank's field ends ("AMERICAN EXPRESS CR",
  // "AMERICANEXPRES"); never by one of them
  if (words.length >= 2 && !words.some((w) => w.length >= 3 && !GENERIC_WORDS.has(w))) {
    // what kind of company it is, at the end, a narration may leave off ("FIRST NATIONAL" for First National Bank), down to two words
    const core = [...words];
    while (core.length > 2 && FORM_WORDS.has(core[core.length - 1]!)) core.pop();
    for (const m of joined.matchAll(wholeName(core, true))) if (!groupCompanyAfter(joined.slice(m.index + m[0].length), own, cardIsOwn)) return true;
    return false;
  }
  // a name of several words of its own printed as one, cut short by the field ("KOTAKMAHINDR")
  if (tokens.length >= 2 && wholeName(tokens, false).test(text)) return true;
  return tokens.some((tok) => {
    // a name kept as one word that the bank prints as two or three ("SampleWealth", "SAMPLE WEALTH"): a long one only, for
    // a short one could be made of anyone's words
    const apart = tok.length >= SPLIT_NAME_MIN ? splitForm(joined, tok) : null;
    if (apart !== null && !splitForm(text, tok)) return true;
    const t = tok.length >= SPLIT_NAME_MIN ? (splitForm(text, tok) ?? escapeRe(tok)) : escapeRe(tok);
    // "CANARA ROBECO MUTUAL FUND", "HDFC LIFE", "SBI FUNDS MANAGEMENT": the bank's name inside a group company's names the company
    for (const m of text.matchAll(new RegExp(`\\b${t}\\b`, "g"))) if (!groupCompanyAfter(text.slice(m.index + m[0].length), own, cardIsOwn)) return true;
    // "upi-…-zerodha1@hdfcbank": the party's handle is theirs; a token at its start followed by a digit, a separator or nothing
    return handles.some((h) => new RegExp(`^${t}(?:[0-9._-]|$)`).test(h) || new RegExp(`(?:^|[._-])${t}(?:[0-9._-]|$)`).test(h));
  });
}

/** The least of a name's last word that still reads as it when the field cut it short. */
const CUT_WORD_MIN = 3;
/**
 * A name of two or more words as a bank prints it: the words in order, in one run or (`apart`) with anything but letters
 * between them, the last whole or cut short by the field's width ("americanexpres", "american express cr" for American Express); never the start of a longer word.
 */
function wholeName(tokens: readonly string[], apart: boolean): RegExp {
  const last = tokens[tokens.length - 1]!;
  const cuts = Array.from({ length: Math.max(1, last.length - CUT_WORD_MIN + 1) }, (_, i) => escapeRe(last.slice(0, last.length - i)));
  const between = apart ? "[^a-z0-9]*" : "";
  return new RegExp(`\\b${tokens.slice(0, -1).map(escapeRe).join(between)}${between}(?:${cuts.join("|")})(?![a-z0-9])`, "g");
}
/** Words for the kind of company, which a narration may leave off the end of a name. */
const FORM_WORDS = new Set(["bank", "ltd", "limited", "pvt", "private", "co", "inc", "corporation", "company", "card", "cards"]);

const SPLIT_NAME_MIN = 8;
/** `token` as `text` prints it over two or three whole words, as a pattern; null when it does not. */
function splitForm(text: string, token: string): string | null {
  const words = text.split(/[^a-z0-9]+/).filter(Boolean);
  for (let i = 0; i < words.length; i++)
    for (let n = 2; n <= 3 && i + n <= words.length; n++) {
      const run = words.slice(i, i + n);
      if (run.join("") === token) return run.map(escapeRe).join("[^a-z0-9]+");
    }
  return null;
}

/**
 * Words that, right after a bank's name, make it a group company's: a fund house, an insurer, a securities or pension arm
 * ("CANARA ROBECO", "HDFC MUTUAL FUND", "SBI FUNDS MANAGEMENT", "ICICI PRUDENTIAL", "ICICI LOMBARD", "KOTAK SECURITIES",
 * "HDFC LIFE", "AXIS MAX LIFE", "CANARA HSBC LIFE"). Such a narration is money to or from that company, never the bank account.
 */
const GROUP_COMPANY_WORDS = ["robeco", "hsbc", "max", "mutual", "mf", "amc", "asset", "assets", "fund", "funds", "prudential", "pru", "lombard", "life", "securities", "sec", "ergo", "general", "insurance", "pension", "trustee", "trustees", "capital", "cap", "direct", "investments"];
/** Words that, right after a bank's name, make it the bank's credit card ("HDFC CREDIT CARD", "SBI CARD", "AXIS CARDS"): only a card account answers to them. Whole words only ("HDFC CAR LOAN" is not a card). */
const CARD_WORDS = ["credit", "card", "cards"];
/** Words a group company's name may put between the bank's and its line of business ("KOTAK MAHINDRA ASSET MANAGEMENT"). */
const GROUP_BRIDGE_WORDS = new Set(["mahindra"]);

/** Whether the text right after a bank's name reads as a group company's line of business that `own` (the account's institution words) does not share. */
function groupCompanyAfter(rest: string, own: ReadonlySet<string>, cardIsOwn = true): boolean {
  const words = rest.split(/[^a-z0-9]+/).filter(Boolean).slice(0, 3);
  let w = words[0];
  if (w !== undefined && GROUP_BRIDGE_WORDS.has(w)) w = words[1];
  if (w === undefined) return false;
  if (CARD_WORDS.includes(w)) return !cardIsOwn;
  // a cut-short word ("MUTUA", "SECURIT") counts from three letters on
  const group = GROUP_COMPANY_WORDS.find((g) => g === w || (w!.length >= 3 && g.startsWith(w!)));
  return group !== undefined && !own.has(group) && !own.has(w);
}

/**
 * Other names an account goes by in bank narrations: what the user typed into the account's
 * "also named in narrations as" box, plus what the app knows about the institution — Zerodha's Coin
 * pays for mutual funds through BSE StAR MF, so the bank shows Indian Clearing Corporation.
 */
export const BUILTIN_NARRATION_NAMES: Readonly<Record<string, readonly string[]>> = {
  // "BSE India": a fund order paid by netbanking goes to BSE's own page ("<ref>/RAZPBSEINDIACOM")
  zerodha: ["Indian Clearing Corp", "BSE StAR MF", "ICCL", "BSE India"],
};

export function accountNarrationNames(account: Pick<Account, "institution" | "identifiers">): string[] {
  return [...ownNarrationNames(account), ...builtinNarrationNames(account)];
}

function ownNarrationNames(account: Pick<Account, "identifiers">): string[] {
  return (account.identifiers?.narrationNames ?? "")
    .split(/[,;\n]/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 3);
}

function builtinNarrationNames(account: Pick<Account, "institution">): string[] {
  return institutionTokens(account.institution).flatMap((tok) => BUILTIN_NARRATION_NAMES[tok] ?? []);
}

/**
 * A phrase as it may appear in a narration: words in order, separators optional ("bsestarmfrzp"), the
 * last word possibly cut short or run into the next ("CLEARINGCORPOR", "ICCLZERODHA") when the phrase
 * has several words, a long last one, or is one the app itself vouches for; a single short name the
 * user typed ("Demo") must stand as a whole word, or it would claim every "DEMOCRAT".
 */
function phraseRe(phrase: string, trusted: boolean): RegExp | null {
  const words = phrase.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  if (words.length === 0) return null;
  const last = words[words.length - 1]!;
  const openEnded = trusted || words.length >= 2 || last.length >= 6;
  return new RegExp(`\\b${words.map(escapeRe).join("[^a-z0-9]*")}${openEnded ? "" : "\\b"}`);
}

/** Accounts that collect money through a UPI merchant handle: a merchant payment can name these, never a bank. */
const MERCHANT_COLLECTING_TYPES: ReadonlySet<string> = new Set(["broker", "mf_folio_set", "fd_platform", "bond_platform", "nps", "physical"]);
/** What a merchant field says when the bill it collects is a card's: "HDFC BANK CREDIT CARD", "SBI CARDS AND PAYMENT", "ICICI CC". */
/** A UPI handle with the party's own half ("SAMPLE12-3@OKHDFCBANK", "cred.club@axisb"): the bank after the @ is the app's, nobody's account. */
const UPI_HANDLE_RE = /[A-Za-z0-9._]+(?:-\d+)?@[A-Za-z][A-Za-z0-9.]*/g;

const CARD_BILL_RE = /\b(?:credit|cards?|cc)\b/i;

/**
 * Whether a UPI merchant payment can be a bill paid to this card. A card's issuer collects bills as a merchant, so the
 * merchant field names the card when it names the issuer: always for an issuer that is no bank ("AMERICAN EXPRESS CRE"); for
 * a bank's card only when the field says card too, since a bank collects much else that way (a loan, a toll tag).
 */
function merchantFieldCanNameCard(merchant: string, account: Pick<Account, "institution" | "identifiers">): boolean {
  return !issuerIsBank(account) || CARD_BILL_RE.test(merchant);
}

/** Whether a card's issuer goes by a bank's name: the bank itself ("Sample Bank"), or its card company named after it ("SBI Card"). */
function issuerIsBank(account: Pick<Account, "institution" | "identifiers">): boolean {
  if (bankNamed(account) !== null) return true;
  const bare = account.institution.replace(/\b(?:credit|cards?)\b/gi, " ").replace(/\s+/g, " ").trim();
  return bare !== account.institution.trim() && bare.length > 0 && bankNamed({ institution: bare, identifiers: {} }) !== null;
}

/** A line that says a credit card is being paid: "CREDITCARD PAYMENT", "CC PAYMENT", "CARD BILL". */
const CARD_PAID_RE = /credit\s*card|\bcard\s*(?:payment|bill)|\bcc\s*(?:payment|bill)/i;

/** A line that says a bill is being paid and not of what kind: a bank's own "IB BILLPAY", "BILL PAY", "BILLPAYMENT". */
const BILL_PAY_RE = /\bbill\s*pay/i;

/**
 * Whether a line pays a credit card and prints this card's number the way a bank masks one ("CREDITCARD PAYMENT XXXX 1234",
 * "CC PAYMENT ****1234"): any number the card has had. Four digits inside a reference or after nothing at all name no card.
 * A bank's own bill-pay line says no "card" and prints the number whole as a card's is masked, its first digits, four or more
 * X or * and its last four ("IB BILLPAY DR-ABCDXY-123456XXXXXX1234"): a number of that shape after a bill-pay word is the card's too.
 */
export function paysCardByNumber(narration: string | null | undefined, account: Pick<Account, "identifiers">): boolean {
  const text = (narration ?? "").replace(UPI_HANDLE_RE, " ");
  const tails = [account.identifiers?.last4 ?? "", ...(account.identifiers?.card_numbers ?? "").split(",")].map((x) => x.trim()).filter((x) => /^\d{4}$/.test(x));
  if (CARD_PAID_RE.test(text) && tails.some((tail) => new RegExp(`[x*]{2,}[\\s-]*${tail}(?![0-9])`, "i").test(text))) return true;
  return BILL_PAY_RE.test(text) && tails.some((tail) => new RegExp(`(?<![0-9a-z])\\d{2,}[x*]{4,}${tail}(?![0-9])`, "i").test(text));
}

/** What was already answered, by what of the account the answer depends on and then by narration. */
const namesAnswered = new Map<string, Map<string, boolean>>();
let namesKept = 0;
const NAMES_KEPT_MAX = 400_000;
type NamedAccount = Pick<Account, "institution" | "identifiers"> & { type?: Account["type"]; name?: string; notes?: string | null };
const accountKeys = new WeakMap<object, { institution: string; identifiers: unknown; type: unknown; name: unknown; notes: unknown; key: string }>();
function accountKey(a: NamedAccount): string {
  const had = accountKeys.get(a);
  if (had && had.institution === a.institution && had.identifiers === a.identifiers && had.type === a.type && had.name === a.name && had.notes === a.notes) return had.key;
  const key = JSON.stringify([a.institution, a.type, a.name, a.notes, a.identifiers]);
  accountKeys.set(a, { institution: a.institution, identifiers: a.identifiers, type: a.type, name: a.name, notes: a.notes, key });
  return key;
}

/**
 * `narrationNamesInstitution` for an account: its institution, or any of its other narration names. Asked for every row
 * against every account, several times over, so each answer is kept: it depends on nothing but the two.
 */
export function narrationNamesAccount(narration: string | null | undefined, account: NamedAccount): boolean {
  if (!narration) return readNamesAccount(narration, account);
  const key = accountKey(account);
  let answers = namesAnswered.get(key);
  if (!answers) namesAnswered.set(key, (answers = new Map()));
  const had = answers.get(narration);
  if (had !== undefined) return had;
  const names = readNamesAccount(narration, account);
  if (namesKept >= NAMES_KEPT_MAX) {
    namesAnswered.clear();
    namesAnswered.set(key, (answers = new Map()));
    namesKept = 0;
  }
  answers.set(narration, names);
  namesKept++;
  return names;
}

function readNamesAccount(narration: string | null | undefined, account: NamedAccount): boolean {
  // "UPI/P2M/…/ICICI LOMBARD…/ICICI BANK LTD" is a premium to a group company, not money into an ICICI savings account
  const paid = p2mMerchant(narration ?? "");
  if (paid !== null && account.type !== undefined && !MERCHANT_COLLECTING_TYPES.has(account.type) && !(account.type === "credit_card" && merchantFieldCanNameCard(paid, account))) return false;
  // a line that pays a credit card and prints the card's own number, masked, names that card and no other
  if (account.type === "credit_card" && paysCardByNumber(narration, account)) return true;
  // a bank's name alone is an account at the bank, its cash machine ("TO ATM/…/SAMPLE BANK") or what it collects for others
  // ("SAMPLE MERCHANT SERVICES"), never its card: a line that pays the card says card too (so does a UPI merchant field)
  const bankOnly = account.type === "credit_card" && issuerIsBank(account) && !CARD_BILL_RE.test((narration ?? "").replace(UPI_HANDLE_RE, " "));
  if (!bankOnly && narrationNamesInstitution(narration, account.institution, account.type)) return true;
  const extra = [...ownNarrationNames(account).map((n) => ({ n, trusted: false })), ...builtinNarrationNames(account).map((n) => ({ n, trusted: true }))];
  if (extra.length === 0) return false;
  const handles: string[] = [];
  const merchant = p2mMerchant(narration ?? "");
  const text = (merchant ?? narration ?? "")
    .toLowerCase()
    .replace(/(\S+)@\S+/g, (_, local: string) => {
      handles.push(local.replace(/^[^a-z0-9]+/, ""));
      return " ";
    })
    // a gateway's name glued in front is peeled off here too ("RAZPBSEINDIACOM")
    .replace(GATEWAY_RE, "$& ");
  return extra.some(({ n, trusted }) => {
    const re = phraseRe(n, trusted);
    return re !== null && (re.test(text) || handles.some((h) => re.test(h)));
  });
}

/** Distinctive words of an institution name, e.g. "HDFC Bank" → ["hdfc"], "Bank of India" → ["bank of india"]. */
export function institutionTokens(institution: string): string[] {
  const words = institution
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 3 && !GENERIC_WORDS.has(w));
  if (words.length > 0) return words;
  // Everything was generic ("Bank of India"): match the whole phrase instead.
  const phrase = institution.toLowerCase().replace(/\s+/g, " ").trim();
  return phrase.length >= 3 ? [phrase] : [];
}

/**
 * Card / account last-4. Reads a future `accounts.identifiers.last4` when present; until that
 * column exists it falls back to a trailing 4-digit group in the account name ("Savings ••5678")
 * or a "last 4 1234" note.
 */
export function accountLast4(a: Account): string | null {
  const ids = (a as { identifiers?: unknown }).identifiers;
  if (ids && typeof ids === "object") {
    const v = (ids as Record<string, unknown>)["last4"];
    if (typeof v === "string" && /^\d{4}$/.test(v)) return v;
  }
  const fromName = /(\d{4})\s*$/.exec(a.name);
  if (fromName?.[1]) return fromName[1];
  if (a.notes) {
    const fromNotes = /last\s*4\D{0,4}(\d{4})/i.exec(a.notes);
    if (fromNotes?.[1]) return fromNotes[1];
  }
  return null;
}

/** Every number tail an account goes by: its own, and the earlier ones of a card that was given a new number. */
export function accountTails(a: Account): string[] {
  const own = accountLast4(a);
  const earlier = (a.identifiers?.card_numbers ?? "").split(",").map((s) => s.trim()).filter((s) => /^\d{4}$/.test(s));
  return [...new Set([...(own ? [own] : []), ...earlier])];
}

const TRANSFER_KEYWORDS = /\b(NEFT|IMPS|RTGS|UPI|ACH|FUND\s*TRANSFER|AUTOPAY|AUTO\s*PAY|CC\s*PAYMENT|CARD\s*PAYMENT|REMITTANCE|LRS|ZERODHA|INDMONEY|CRED)\b/i;

// -- What a narration says about the other side ----------------------------------------------------------------------------

/**
 * Indian banks by IFSC prefix (the first four letters of a branch code) and the names a narration prints for them. A bank
 * that merged keeps its code in old narrations and names its successor (`into`): an account at the successor answers to both
 * (Syndicate → Canara, Lakshmi Vilas → DBS). `roots` are lower-case letters only; a root that is an everyday word on its own
 * carries "bank" ("yesbank", "indianbank").
 */
const BANKS: readonly { name: string; codes: readonly string[]; roots: readonly string[]; into?: string }[] = [
  { name: "HDFC Bank", codes: ["HDFC"], roots: ["hdfc"] },
  { name: "Axis Bank", codes: ["UTIB"], roots: ["axis", "utibank"] },
  { name: "ICICI Bank", codes: ["ICIC"], roots: ["icici"] },
  { name: "State Bank of India", codes: ["SBIN"], roots: ["sbi", "statebankofindia"] },
  { name: "Canara Bank", codes: ["CNRB"], roots: ["canara"] },
  { name: "Syndicate Bank", codes: ["SYNB"], roots: ["syndicatebank"], into: "Canara Bank" },
  { name: "Kotak Mahindra Bank", codes: ["KKBK"], roots: ["kotak", "kotakmahindra"] },
  { name: "IndusInd Bank", codes: ["INDB"], roots: ["indusind"] },
  { name: "Yes Bank", codes: ["YESB"], roots: ["yesbank"] },
  { name: "IDFC First Bank", codes: ["IDFB"], roots: ["idfc", "idfcfirst"] },
  { name: "Federal Bank", codes: ["FDRL"], roots: ["federalbank"] },
  { name: "Punjab National Bank", codes: ["PUNB"], roots: ["pnb", "punjabnational"] },
  { name: "Oriental Bank of Commerce", codes: ["ORBC"], roots: ["orientalbankofcommerce"], into: "Punjab National Bank" },
  { name: "United Bank of India", codes: ["UTBI"], roots: ["unitedbankofindia"], into: "Punjab National Bank" },
  { name: "Bank of Baroda", codes: ["BARB"], roots: ["bankofbaroda"] },
  { name: "Vijaya Bank", codes: ["VIJB"], roots: ["vijayabank"], into: "Bank of Baroda" },
  { name: "Dena Bank", codes: ["BKDN"], roots: ["denabank"], into: "Bank of Baroda" },
  { name: "Union Bank of India", codes: ["UBIN"], roots: ["unionbankofindia", "unionbank"] },
  { name: "Andhra Bank", codes: ["ANDB"], roots: ["andhrabank"], into: "Union Bank of India" },
  { name: "Corporation Bank", codes: ["CORP"], roots: ["corporationbank"], into: "Union Bank of India" },
  { name: "Indian Bank", codes: ["IDIB"], roots: ["indianbank"] },
  { name: "Allahabad Bank", codes: ["ALLA"], roots: ["allahabadbank"], into: "Indian Bank" },
  { name: "Indian Overseas Bank", codes: ["IOBA"], roots: ["iob", "indianoverseas"] },
  { name: "Bank of India", codes: ["BKID"], roots: ["bankofindia"] },
  { name: "Central Bank of India", codes: ["CBIN"], roots: ["centralbankofindia"] },
  { name: "UCO Bank", codes: ["UCBA"], roots: ["ucobank"] },
  { name: "Bank of Maharashtra", codes: ["MAHB"], roots: ["bankofmaharashtra"] },
  { name: "Punjab & Sind Bank", codes: ["PSIB"], roots: ["punjabandsind", "punjabsind"] },
  { name: "IDBI Bank", codes: ["IBKL"], roots: ["idbi"] },
  { name: "Karur Vysya Bank", codes: ["KVBL"], roots: ["kvb", "karurvysya"] },
  { name: "City Union Bank", codes: ["CIUB"], roots: ["cityunion"] },
  { name: "Tamilnad Mercantile Bank", codes: ["TMBL"], roots: ["tamilnadmercantile"] },
  { name: "South Indian Bank", codes: ["SIBL"], roots: ["southindianbank"] },
  { name: "Karnataka Bank", codes: ["KARB"], roots: ["karnatakabank"] },
  { name: "RBL Bank", codes: ["RATN"], roots: ["rbl", "ratnakar"] },
  { name: "AU Small Finance Bank", codes: ["AUBL"], roots: ["aubank", "ausmallfinance"] },
  { name: "Equitas Small Finance Bank", codes: ["ESFB"], roots: ["equitas"] },
  { name: "Ujjivan Small Finance Bank", codes: ["UJVN"], roots: ["ujjivan"] },
  { name: "Unity Small Finance Bank", codes: ["UNBA"], roots: ["unitysmallfinance"] },
  { name: "Suryoday Small Finance Bank", codes: ["SURY"], roots: ["suryoday"] },
  { name: "ESAF Small Finance Bank", codes: ["ESMF"], roots: ["esaf"] },
  { name: "Jana Small Finance Bank", codes: ["JSFB"], roots: ["janasmallfinance"] },
  { name: "Utkarsh Small Finance Bank", codes: ["UTKS"], roots: ["utkarsh"] },
  { name: "Bandhan Bank", codes: ["BDBL"], roots: ["bandhanbank"] },
  { name: "DBS Bank", codes: ["DBSS"], roots: ["dbs"] },
  { name: "Lakshmi Vilas Bank", codes: ["LAVB"], roots: ["lakshmivilas"], into: "DBS Bank" },
  { name: "Dhanlaxmi Bank", codes: ["DLXB"], roots: ["dhanlaxmi"] },
  { name: "Jammu & Kashmir Bank", codes: ["JAKA"], roots: ["jkbank", "jammuandkashmir"] },
  { name: "DCB Bank", codes: ["DCBL"], roots: ["dcbbank"] },
  { name: "CSB Bank", codes: ["CSBK"], roots: ["csbbank", "catholicsyrian"] },
  { name: "Saraswat Bank", codes: ["SRCB"], roots: ["saraswat"] },
  { name: "NKGSB Co-op Bank", codes: ["NKGS"], roots: ["nkgsb"] },
  { name: "Tamil Nadu State Apex Co-op Bank", codes: ["TNSC"], roots: [] },
  { name: "Standard Chartered", codes: ["SCBL"], roots: ["standardchartered"] },
  { name: "Citibank", codes: ["CITI"], roots: ["citi", "citibank"] },
  { name: "HSBC", codes: ["HSBC"], roots: ["hsbc"] },
  { name: "Deutsche Bank", codes: ["DEUT"], roots: ["deutsche"] },
  { name: "Barclays", codes: ["BARC"], roots: ["barclays"] },
  { name: "Airtel Payments Bank", codes: ["AIRP"], roots: ["airtelpayments"] },
  { name: "Paytm Payments Bank", codes: ["PYTM"], roots: ["paytmpayments"] },
  { name: "Fino Payments Bank", codes: ["FINO"], roots: ["finopayments"] },
  { name: "India Post Payments Bank", codes: ["IPOS"], roots: ["indiapostpayments", "ippb"] },
  { name: "Jio Payments Bank", codes: ["JIOP"], roots: ["jiopayments"] },
  { name: "NSDL Payments Bank", codes: ["NSPB"], roots: ["nsdlpayments"] },
];
const BANK_BY_CODE = new Map<string, number>(BANKS.flatMap((b, i) => b.codes.map((c) => [c, i] as [string, number])));
const BANK_SUCCESSOR = new Map(BANKS.filter((b) => b.into).map((b) => [b.name, b.into!]));
/** Whether a bank a narration names is this account's bank, or one that merged into it. */
const isBankOf = (named: string, bank: string) => named === bank || BANK_SUCCESSOR.get(named) === bank;
/** What may follow a bank's name in a narration field: "HDFC BANK LTD", "INDUSIND BANK LIMITE" (cut short). */
const BANK_NAME_TAILS = ["banklimited", "bankltd", "limited", "ltd"];
const compact = (s: string) => s.toLowerCase().replace(/[^a-z]/g, "");
const stripBankTail = (s: string) => s.replace(/(?:banklimited|bankltd|bank|limited|ltd)$/, "");

/** The bank a narration field ("HDFC BANK LTD", "STATE BANK OF INDIA (SBI)", "KOTAKMAH", "/HDFC/") is the name of, if exactly one. */
function bankOfField(field: string): number | null {
  const f = compact(field.replace(/\([^)]*\)/g, " "));
  if (f.length < 3) return null;
  const hits = new Set<number>();
  BANKS.forEach((b, i) => {
    for (const r of b.roots) {
      const rest = f.startsWith(r) ? f.slice(r.length) : null;
      // the name, then nothing or the start of "bank limited"; or the name itself cut short by the statement's column width
      if ((rest !== null && (rest === "" || BANK_NAME_TAILS.some((t) => t.startsWith(rest)))) || (f.length >= 7 && r.startsWith(f))) hits.add(i);
    }
  });
  return hits.size === 1 ? [...hits][0]! : null;
}

/**
 * The bank an account of ours is, when it is a bank account the table knows: by its institution or one of the names the
 * user gave it. Cards, brokers and platforms keep money with whichever bank they like, so a bank code says nothing of them.
 */
export function bankOfAccount(account: Pick<Account, "institution" | "identifiers" | "type">): string | null {
  return account.type === "bank" ? bankNamed(account) : null;
}

/** The bank an account's institution (or a name the user gave it) is, whatever kind of account it is: a card's issuing bank. */
function bankNamed(account: Pick<Account, "institution" | "identifiers">): string | null {
  for (const name of [account.institution, ...ownNarrationNames(account)]) {
    const n = stripBankTail(compact(name));
    if (n.length < 2) continue;
    const i = BANKS.findIndex((b) => b.roots.some((r) => stripBankTail(r) === n) || b.codes.includes(n.toUpperCase()));
    if (i >= 0) return BANKS[i]!.name;
  }
  return null;
}


/**
 * The banks a narration names as the other party's: an IFSC ("CNRB0001234", or cut short at the end of the narration), an IMPS
 * bank code before a masked account ("-CNRB-XXXXXXX1234", "/HDFC/XXXX0001"), or a field that is a bank's name ("/HDFC BANK LTD",
 * ",STATE BANK OF INDIA (SBI),", "/KOTAKMAH/", Canara's "UPI/CR/…/HDFC/…"). A narration prints the counterparty's bank, never
 * the account's own, in every layout seen (HDFC, Axis, Canara).
 */
export function counterpartyBanks(narration: string | null | undefined): Set<string> {
  const text = (narration ?? "").replace(UPI_HANDLE_RE, " ");
  const found = new Set<number>();
  for (const m of text.matchAll(/(?<![A-Za-z0-9])([A-Za-z]{4})0([A-Za-z0-9]{6}(?![A-Za-z0-9])|[A-Za-z0-9]{0,5}\s*$)/g)) {
    // a UPI app's routing code is not the payee's bank: PhonePe's YESB0YBLUPI, a merchant route HDFC0MERUPI (a branch part
    // that reads UPI, or carries no digit, is no branch)
    const branch = (m[2] ?? "").trim().toUpperCase();
    if (branch.length === 6 && (branch.includes("UPI") || !/\d/.test(branch))) continue;
    const i = BANK_BY_CODE.get(m[1]!.toUpperCase());
    if (i !== undefined) found.add(i);
  }
  for (const m of text.matchAll(/(?:^|[-/\s])([A-Za-z]{4})[-/]X{3,}/gi)) {
    const i = BANK_BY_CODE.get(m[1]!.toUpperCase());
    if (i !== undefined) found.add(i);
  }
  for (const field of text.split(/[/,]/)) {
    const i = bankOfField(field);
    if (i !== null) found.add(i);
  }
  return new Set([...found].map((i) => BANKS[i]!.name));
}

/** A reversal, refund, return or chargeback: the undoing of an earlier movement, never money from another account of ours. */
const REVERSAL_RE = /(?<![a-z])(?:rev|rvsl|reversal|reversed|refund|refunded|rfnd|chargeback|chgbk)(?![a-z])|(?<![a-z])(?:upi|neft|imps|rtgs)[\s/-]*ret(?:urn|urned)?(?![a-z])/i;
export function isReversal(narration: string | null | undefined): boolean {
  return REVERSAL_RE.test(narration ?? "");
}

/**
 * A payment to or from a merchant: a UPI merchant payment (Axis "UPI/P2M/…", "UPI TO MERCHANT"), a card or POS purchase
 * ("POS …", Axis "PURCHASE AT …", Canara "<MERCHANT><CITY>IN-dd/mm/yy hh:mm:ss"), a payment gateway debit (HDFC "<ref>/<MERCHANT>").
 * A merchant is not a bank account, so between two bank accounts such a leg is never a transfer.
 */
const MERCHANT_RE = /^\s*(?:UPI\/P2M\/|UPI (?:TO|FROM) MERCHANT\b|POS\b|\.?DC INTL POS|PURCHASE AT\b|\d{6,}\/[A-Za-z])|-Purchase\s*$/i;
const CARD_POS_RE = /[A-Za-z]IN-\d{2}\/\d{2}\/\d{2} \d{2}:\d{2}/;
export function paysMerchant(narration: string | null | undefined): boolean {
  const n = narration ?? "";
  return MERCHANT_RE.test(n) || CARD_POS_RE.test(n);
}

/** The other party a narration names, in the layouts the banks print: HDFC UPI / IMPS / NEFT, Axis UPI / NEFT, Canara UPI / NEFT. */
const PARTY_RES: readonly RegExp[] = [
  /^UPI-([^-@]+)-\S*@/i, // HDFC: UPI-<name>-<handle>@<app>-<IFSC>-<ref>-<remark>
  /^IMPS-\d+-([^-]+)-[A-Za-z]{4}-X{3,}/i, // HDFC: IMPS-<ref>-<name>-<bank>-<masked account>
  /^NEFT (?:DR|CR)-[A-Za-z]{4}0[A-Za-z0-9]{6}-([^-]+)-/i, // HDFC, Canara: NEFT DR-<IFSC>-<name>-…
  /^UPI\/P2[AM]\/\d+\/([^/]+)\//i, // Axis: UPI/P2A/<ref>/<name>/…
  /^UPI\/(?:CR|DR)\/\d+\/([^/]+)\//i, // Canara: UPI/CR/<ref>/<name>/<bank>/…
  /^UPI TRANSFER (?:TO|FROM) (.+?)\s*\(/i, // Axis (older)
  /^UPI (?:TO|FROM) MERCHANT\s*:?\s*(?:TO:)?\s*(.+?)\s*\(/i,
  /^NEFT TRANSFER (?:TO|FROM) (.+?)\s*\(/i,
  /^NEFT\/[^/]+\/([^/]+)\//i, // Axis: NEFT/<UTR>/<name>/<bank>/
];
/** Words that name nobody in particular: company forms, rails, honorifics. */
const PARTY_NOISE = ["private", "limited", "ltd", "pvt", "india", "indian", "the", "and", "services", "service", "technologies", "technology", "software", "solutions", "payments", "payment", "bank", "enterprises", "corporation", "corp", "company", "internet", "online", "mrs", "miss", "smt", "shri", "sri", "upi", "neft", "imps", "transfer", "from", "merchant", "self", "account", "money", "fund", "funds"];

function partyWords(narration: string | null | undefined): string[] {
  const n = narration ?? "";
  for (const re of PARTY_RES) {
    const m = n.match(re);
    if (!m) continue;
    // a cut-short word ("PRIVA", "LIMITE") is the noise word it starts
    const words = m[1]!.toLowerCase().split(/[^a-z]+/).filter((w) => w.length >= 3 && !/^x+$/.test(w) && !PARTY_NOISE.some((p) => p.startsWith(w)));
    return words;
  }
  return [];
}

/**
 * Whether the two narrations name two different parties: each names someone, and no word of one is (the start of) a word of
 * the other. A transfer between our own accounts names us on both sides ("A B SAMPL" / "A B SAMPLE HOLDER"); a payment to
 * one person and a credit from another are two movements.
 */
export function namesDifferentParties(a: string | null | undefined, b: string | null | undefined): boolean {
  const wa = partyWords(a);
  const wb = partyWords(b);
  if (wa.length === 0 || wb.length === 0) return false;
  return !wa.some((x) => wb.some((y) => x.startsWith(y) || y.startsWith(x)));
}

/**
 * A reference both narrations print: the same payment seen from both ends. A UPI / IMPS RRN of twelve digits or more, or a
 * bank's own reference of letters and digits mixed, twelve characters or more ("REF#AB12CD34EF56GH"). A masked number
 * ("123456XXXXXX1111") is an account, not a payment.
 */
export function sharedReference(a: string | null | undefined, b: string | null | undefined): string | null {
  const refs = (s: string | null | undefined) => {
    const text = (s ?? "").replace(UPI_HANDLE_RE, " ");
    const mixed = (text.toUpperCase().match(/\b(?=[A-Z0-9]*\d)(?=[A-Z0-9]*[A-Z])[A-Z0-9]{12,}\b/g) ?? []).filter((r) => !/X{3,}/.test(r) && (r.match(/\d/g) ?? []).length >= 2);
    return new Set([...(text.match(/(?<!\d)\d{12,}(?!\d)/g) ?? []), ...mixed]);
  };
  const rb = refs(b);
  for (const r of refs(a)) if (rb.has(r)) return r;
  return null;
}

/**
 * A reference one leg's source gives it (`raw.reference`: the owner's reference) that the other leg carries too, as its
 * own id or printed whole in its narration (a bank printing the UPI reference the owner wrote down): the same movement seen from
 * both ends, as a shared reference is. Ids shorter than 8 characters say too little to be one.
 */
export function sharedOwnReference(a: Pick<Transaction, "raw" | "narration">, b: Pick<Transaction, "raw" | "narration">): string | null {
  const id = (t: Pick<Transaction, "raw">) => {
    const v = (t.raw as Record<string, unknown> | null)?.reference;
    return typeof v === "string" && v.trim().length >= 8 ? v.trim() : null;
  };
  const printed = (x: string, t: Pick<Transaction, "narration">) => new RegExp(`(?<![0-9a-z])${escapeRe(x)}(?![0-9a-z])`, "i").test(t.narration ?? "");
  const ia = id(a);
  const ib = id(b);
  if (ia && ib) return ia.toLowerCase() === ib.toLowerCase() ? ia : null;
  if (ia && printed(ia, b)) return ia;
  if (ib && printed(ib, a)) return ib;
  return null;
}

/**
 * The reference a remittance debit prints (`remittanceRefs`: "010125ABC01111", read also as "ABC01111") that the other leg carries
 * too, as its own reference or printed whole in its narration: the owner's record of where the money went, by the bank's
 * reference.
 */
export function sharedRemittanceRef(a: Pick<Transaction, "raw" | "narration" | "amount" | "currency">, b: Pick<Transaction, "raw" | "narration" | "amount" | "currency">): string | null {
  for (const [bank, other] of [[a, b], [b, a]] as const) {
    if (!remittanceOf(bank)) continue;
    const v = (other.raw as Record<string, unknown> | null)?.reference;
    const id = typeof v === "string" ? v.trim().toLowerCase() : null;
    for (const ref of remittanceRefs(bank.narration)) {
      if (id === ref.toLowerCase() || new RegExp(`(?<![0-9a-z])${escapeRe(ref)}(?![0-9a-z])`, "i").test(other.narration ?? "")) return ref;
    }
  }
  return null;
}

/**
 * The reference that makes two legs one movement, whatever else either could pair with: a reference both carry or a
 * remittance's reference the other carries. Such a leg is no other row's partner (`bindByReference`).
 */
export function bindingReference(out: Transaction, inn: Transaction): string | null {
  return sharedOwnReference(out, inn) ?? sharedRemittanceRef(out, inn);
}

/**
 * The rupee rate a linked leg takes from its other side: a rupee bank row that prints a remittance in the other
 * leg's currency, the two carrying one reference (`bindingReference`), gives that leg the printed rate, so its rupee cost is what
 * was paid. Which leg and the rate, or null. Whether the leg already has a rate of its own is the caller's to check.
 */
export function printedRateFor(out: Transaction, inn: Transaction): { leg: Transaction; rate: Dec } | null {
  if (bindingReference(out, inn) === null) return null;
  for (const [bank, other] of [[out, inn], [inn, out]] as const) {
    if (bank.currency !== INR) continue;
    const r = remittanceOf(bank);
    if (r && r.currency === other.currency) return { leg: other, rate: r.rate };
  }
  return null;
}

/**
 * Two legs that carry one id (`bindingReference`) are that movement: every other suggestion with either of them goes, so an
 * amount and a date that happen to fit another row never stand beside it. Legs bound to nothing are left as they are.
 */
export function bindByReference(suggestions: TransferSuggestion[]): TransferSuggestion[] {
  const bound = new Set<string>();
  const binding = new Set<TransferSuggestion>();
  for (const s of suggestions) {
    if (bindingReference(s.from, s.to) === null) continue;
    binding.add(s);
    bound.add(s.from.id).add(s.to.id);
  }
  if (bound.size === 0) return suggestions;
  return suggestions.filter((s) => binding.has(s) || (!bound.has(s.from.id) && !bound.has(s.to.id)));
}

/** Whether a narration prints these last four digits as a number of their own (a masked "XXXX5678", "…5678", "A/C 5678"), not inside a longer one (an RRN "456780012345"). */
export function carriesLast4(text: string, last4: string): boolean {
  return new RegExp(`(?<![0-9])${escapeRe(last4)}(?![0-9])`).test(text);
}

/** A card's credit the issuer gives, not one paid in: cashback, a fee waiver, a credit adjustment, reward points encashed. */
const CARD_OWN_CREDIT_RE = /CASH\s*BACK|\bWAIVER\b|\bWAIVED\b|CREDIT\s+ADJUSTMENT|\bREWARDS?\b/i;

/**
 * A bank's line for money sent to a service that pays card bills for the holder: a bill-payment app (CRED and its
 * company and handles, Amazon's), a line that says card payment or bill pay ("PHONEPECARDPAYMENT", "CC PAYMENT", "IB BILLPAY"),
 * the bill-payment network (BBPS). Such a line names the service, never the card.
 */
const CARD_BILL_SERVICE_RE = /\bcred(?:\s*club\d*|club\d*|cc)?\b|dreamplug|card\s*payment|cc\s*payment|credit\s*card\s*(?:bill|payment)|\bbbps\b|\bbill\s*pay\b|\bbillpay\b|\bamazon\b/;
export function paysCardBills(narration: string | null | undefined): boolean {
  return CARD_BILL_SERVICE_RE.test((narration ?? "").toLowerCase().replace(GATEWAY_RE, "$& "));
}

/** A card's line for its bill being paid ("PAYMENT RECEIVED", "IMPS PMT", "ONLINE PYMT RECD", "NETBANKING TRANSFER", "BBPS Payment received"), as against a refund, a cashback or a reversal. */
const CARD_BILL_PAID_RE = /\bPAYMENT\b|\bPMT\b|\bPYMT\b|\bPAYMT\b|\bTRANSFER\b|\bBBPS\b|AUTO\s*PAY|AUTO\s*DEBIT/i;
export function isCardBillPaid(narration: string | null | undefined): boolean {
  const n = narration ?? "";
  return CARD_BILL_PAID_RE.test(n) && !CARD_OWN_CREDIT_RE.test(n) && !isReversal(n);
}

export interface HintResult {
  score: number;
  hints: string[];
}

/** Does this leg's narration point at that account: its name, or its bank's code as the only bank it names? */
function legNamesAccount(narration: string | null, account: Account): "account" | "bank" | null {
  if (narrationNamesAccount(narration, account)) return "account";
  const bank = bankOfAccount(account);
  const banks = counterpartyBanks(narration);
  if (bank !== null && banks.size === 1 && isBankOf([...banks][0]!, bank)) return "bank";
  return null;
}

/** The word a narration uses for a payment between accounts ("NEFT", "ACH"), and the hint that says so. */
function transferKeyword(out: Transaction, inn: Transaction): string | null {
  const kw = TRANSFER_KEYWORDS.exec(out.narration ?? "") ?? TRANSFER_KEYWORDS.exec(inn.narration ?? "");
  return kw ? kw[1]!.toUpperCase() : null;
}
const keywordHint = (word: string): string => t("transfers.hints.narrationSays", { word });

export function narrationHints(out: Transaction, inn: Transaction, fromAccount: Account, toAccount: Account): HintResult {
  const hints: string[] = [];
  let score = 0;
  const outText = (out.narration ?? "").toLowerCase();
  const inText = (inn.narration ?? "").toLowerCase();

  const outNames = legNamesAccount(out.narration, toAccount);
  if (outNames) {
    hints.push(outNames === "account" ? t("transfers.hints.fromNamesAccount", { institution: toAccount.institution }) : t("transfers.hints.fromNamesBank", { institution: toAccount.institution }));
    score += 0.6;
  }
  const inNames = legNamesAccount(inn.narration, fromAccount);
  if (inNames) {
    hints.push(inNames === "account" ? t("transfers.hints.toNamesAccount", { institution: fromAccount.institution }) : t("transfers.hints.toNamesBank", { institution: fromAccount.institution }));
    score += 0.6;
  }
  const toLast4 = accountTails(toAccount).find((n) => carriesLast4(outText, n));
  if (toLast4) {
    hints.push(t("transfers.hints.fromCarriesDigits", { account: toAccount.name, digits: toLast4 }));
    score += 0.6;
  }
  const fromLast4 = accountTails(fromAccount).find((n) => carriesLast4(inText, n));
  if (fromLast4) {
    hints.push(t("transfers.hints.toCarriesDigits", { account: fromAccount.name, digits: fromLast4 }));
    score += 0.6;
  }
  // a bill paid through a service that pays card bills: the bank names the service, the card says it was paid
  if (!outNames && !toLast4 && toAccount.type === "credit_card" && inn.type === "CARD_PAYMENT" && isCardBillPaid(inn.narration) && paysCardBills(out.narration)) {
    hints.push(t("transfers.hints.cardBillService"));
    // both lines speak here, the bank's and the card's: with the payment's own keyword it holds a day apart, as such a
    // service often pays the card the day after it is paid
    score += 0.7;
  }
  const ref = sharedReference(out.narration, inn.narration);
  const own = ref ? null : bindingReference(out, inn);
  if (ref) {
    hints.push(t("transfers.hints.sharedReference", { tail: ref.slice(-4) }));
    score += 0.6;
  } else if (own) {
    hints.push(t("transfers.hints.sameReference", { tail: own.slice(-4) }));
    score += 0.6;
  }
  const kw = transferKeyword(out, inn);
  if (kw) {
    hints.push(keywordHint(kw));
    score += 0.3;
  }
  return { score: Math.min(1, score), hints };
}

/**
 * Why two legs cannot be one transfer between these accounts, whatever their dates and amounts say, or null:
 * - a reversal / refund / return / chargeback undoes an earlier movement in its own account (unless it names the other account:
 *   a card's credit balance refunded to the bank);
 * - a merchant payment never moves money between two bank accounts;
 * - a narration that names the other party's bank names the account the money went to or came from: when the candidate is a
 *   bank account of ours at another bank, it is somebody else's;
 * - two narrations that name two different parties are two movements.
 */

export function pairContradiction(out: Transaction, inn: Transaction, fromAccount: Account, toAccount: Account): string | null {
  if (isReversal(inn.narration) && !narrationNamesAccount(inn.narration, fromAccount)) return t("transfers.reasons.toIsReversal");
  if (isReversal(out.narration) && !narrationNamesAccount(out.narration, toAccount)) return t("transfers.reasons.fromIsReversal");
  if (toAccount.type === "credit_card" && CARD_OWN_CREDIT_RE.test(inn.narration ?? "") && !narrationNamesAccount(inn.narration, fromAccount)) return t("transfers.reasons.cardOwnCredit");
  // money collected through the mutual-fund rails buys fund units: it reaches a broker's or a registrar's account, never a pension,
  // a deposit or another bank account, whatever sum arrives there the same week
  if (FUND_RAIL_RE.test(out.narration ?? "") && toAccount.type !== "broker" && toAccount.type !== "mf_folio_set") return t("transfers.reasons.fundPurchase");
  if (toAccount.type === "bank" && paysMerchant(out.narration)) return t("transfers.reasons.fromPaysShop");
  if (fromAccount.type === "bank" && paysMerchant(inn.narration)) return t("transfers.reasons.toFromShop");
  // the same payment reference on both legs is one payment: a bank code or a name read off either narration does not undo that
  if (sharedReference(out.narration, inn.narration) || bindingReference(out, inn)) return null;
  const toBank = bankOfAccount(toAccount);
  const outBanks = counterpartyBanks(out.narration);
  if (toBank !== null && outBanks.size > 0 && ![...outBanks].some((b) => isBankOf(b, toBank))) return t("transfers.reasons.fromOtherBank", { banks: [...outBanks].join(" / "), institution: toAccount.institution });
  const fromBank = bankOfAccount(fromAccount);
  const inBanks = counterpartyBanks(inn.narration);
  if (fromBank !== null && inBanks.size > 0 && ![...inBanks].some((b) => isBankOf(b, fromBank))) return t("transfers.reasons.toOtherBank", { banks: [...inBanks].join(" / "), institution: fromAccount.institution });
  if (namesDifferentParties(out.narration, inn.narration)) return t("transfers.reasons.differentNames");
  return null;
}

// -- Pair scoring ----------------------------------------------------------------

export type PairJudgement = { ok: true; suggestion: TransferSuggestion } | { ok: false; reason: string };

/** Score a pair, or say why it is not one. */
export function judgePair(out: Transaction, inn: Transaction, fromAccount: Account, toAccount: Account, fx: FxIndex, opts: MatchOptions): PairJudgement {
  if (out.accountId === inn.accountId) return { ok: false, reason: t("transfers.reasons.sameAccount") };
  const gap = daysBetween(out.tradeDate, inn.tradeDate);
  const dScore = dateScore(gap, opts.maxDays);
  if (dScore === 0) return { ok: false, reason: t("transfers.reasons.tooFarApart", { count: Math.abs(gap), max: opts.maxDays }) };
  const amount = matchAmount(out, inn, fx, opts.fxTolerancePct) ?? billPaidWithCashback(out, inn, toAccount);
  if (!amount) return { ok: false, reason: t("transfers.reasons.amountsDiffer") };
  const contradiction = pairContradiction(out, inn, fromAccount, toAccount);
  if (contradiction) return { ok: false, reason: contradiction };
  const hint = narrationHints(out, inn, fromAccount, toAccount);
  const score = W_DATE * dScore + W_AMOUNT * amount.score + W_HINT * hint.score;
  return {
    ok: true,
    suggestion: {
      from: out,
      to: inn,
      fromAccount,
      toAccount,
      score,
      confidence: confidenceFor(score),
      dayGap: gap,
      amountMatch: amount.match,
      fxDeviationPct: amount.fxDeviationPct,
      hints: hint.hints,
    },
  };
}

export function scorePair(out: Transaction, inn: Transaction, fromAccount: Account, toAccount: Account, fx: FxIndex, opts: MatchOptions): TransferSuggestion | null {
  const j = judgePair(out, inn, fromAccount, toAccount, fx, opts);
  return j.ok ? j.suggestion : null;
}

/**
 * How far a leg's best partner must lead the next before the narration has settled which it is: a naming hint is worth 0.12
 * of the score, a day's distance 0.10, so only narration evidence, never the date alone, makes a clear winner.
 */
export const CLEAR_WIN_MARGIN = 0.11;

/** Two legs that would book the same thing: one account, day, type, amount and currency. */
function interchangeable(a: Transaction, b: Transaction): boolean {
  return a.accountId === b.accountId && a.tradeDate === b.tradeDate && a.type === b.type && a.currency === b.currency && a.amount.eq(b.amount);
}

/**
 * Scale down every suggestion whose outflow or inflow has a rival partner within CLEAR_WIN_MARGIN of it (a loser always has
 * one), then sort best-first: the counterpart whose date and narration fit best comes first, and a clear winner keeps its score.
 */
export function penaliseAmbiguity(suggestions: TransferSuggestion[]): TransferSuggestion[] {
  const byLeg = new Map<string, TransferSuggestion[]>();
  for (const s of suggestions) for (const id of [s.from.id, s.to.id]) byLeg.set(id, [...(byLeg.get(id) ?? []), s]);
  // the strongest other partner of this leg (`partner` is the pair's other leg) within CLEAR_WIN_MARGIN of the pair. A partner
  // interchangeable with this pair's own is no rival: the same account, day, type, amount and currency, so whichever of the two
  // is linked the ledger is the same (two equal transfers between the same accounts on one day)
  const rivalled = (s: TransferSuggestion, leg: Transaction, partner: Transaction): boolean =>
    (byLeg.get(leg.id) ?? []).some((r) => {
      if (r === s) return false;
      const other = r.from.id === leg.id ? r.to : r.from;
      if (other.id === partner.id || interchangeable(other, partner)) return false;
      return r.score > s.score - CLEAR_WIN_MARGIN;
    });
  const out = suggestions.map((s) => {
    if (!rivalled(s, s.from, s.to) && !rivalled(s, s.to, s.from)) return s;
    // an ambiguous pair never links itself: a perfect pair with a rival as good would land exactly on the bar, and which of
    // the two Confirm all took would then depend on the order the rows were stored in
    const score = Math.min(s.score * AMBIGUITY_FACTOR, RIVALLED_CEILING);
    return { ...s, score, confidence: confidenceFor(score), hints: [...s.hints, t("transfers.hints.sharedTransaction")] };
  });
  // equal pairs are ordered by what the rows print, ids last, so the list reads the same whatever order rows were stored in
  const content = (s: TransferSuggestion) => [s.from.tradeDate, s.to.tradeDate, s.fromAccount.institution, s.fromAccount.name, s.toAccount.institution, s.toAccount.name, s.from.narration ?? "", s.to.narration ?? "", s.to.amount.toFixed()].join("|");
  out.sort((a, b) => b.score - a.score || Math.abs(a.dayGap) - Math.abs(b.dayGap) || b.hints.length - a.hints.length || content(a).localeCompare(content(b)) || a.from.id.localeCompare(b.from.id) || a.to.id.localeCompare(b.to.id));
  return out;
}

/** Greedy best-first selection so no leg is used twice. */
export function pickDisjoint(sorted: readonly TransferSuggestion[], minScore: number): TransferSuggestion[] {
  const used = new Set<string>();
  const picked: TransferSuggestion[] = [];
  for (const s of sorted) {
    if (s.score < minScore) continue;
    if (used.has(s.from.id) || used.has(s.to.id)) continue;
    used.add(s.from.id);
    used.add(s.to.id);
    picked.push(s);
  }
  return picked;
}

// -- Existing links under today's rules ------------------------------------------------------------------------------------

export interface LinkAssessment {
  /** The pair's score under today's rules; 0 when a rule says it is not a transfer. */
  score: number;
  /** Why it falls short; empty when it would confirm itself. */
  reasons: string[];
}

/** Re-judge a linked pair as if it were a fresh suggestion: below AUTO_CONFIRM_SCORE it may not be a transfer between own accounts. */
export function assessLink(out: Transaction, inn: Transaction, fromAccount: Account, toAccount: Account, fx: FxIndex, opts: MatchOptions = { maxDays: DEFAULT_MAX_DAYS, fxTolerancePct: DEFAULT_FX_TOLERANCE_PCT }): LinkAssessment {
  const j = judgePair(out, inn, fromAccount, toAccount, fx, opts);
  if (!j.ok) return { score: 0, reasons: [j.reason] };
  const s = j.suggestion;
  if (s.score >= AUTO_CONFIRM_SCORE) return { score: s.score, reasons: [] };
  // every hint but the narration's word for a payment, which names no account
  const kw = transferKeyword(out, inn);
  const keyword = kw ? keywordHint(kw) : null;
  const named = s.hints.filter((h) => h !== keyword);
  return { score: s.score, reasons: [named.length === 0 ? t("transfers.reasons.nothingTies") : t("transfers.reasons.onlyHints", { hints: named.join("; ") })] };
}
