// Bonds whose principal came back to the bank.
//
// A bond held in a demat pays its coupons and, at maturity or on a scheduled part-redemption, its principal straight to the
// bank account registered with the depository. No broker report lists a redemption (it is not a sale), so without this rule
// the bond stays in net worth after its money has arrived, and the bank credit reads as income. The evidence is in hand:
//   - the payer: the bank credits already attributed to the bond's coupons say who pays it ("ACME FINSERV LIMITED",
//     "CENTRAL DEPOSITORY SERVICES … G"); a principal credit comes from the same payer;
//   - the amount: a principal credit is the face value of the units redeemed plus, often, the last coupon (net of TDS);
//   - the proof for a part-redemption: the coupon per unit reported after it falls by the fraction redeemed (950.00 → 475.00
//     after half the face came back). A full redemption needs no later coupon: a credit of the whole face value (plus at most
//     one coupon) from the bond's payer, on or after the year its symbol says it matures, is its end.
// The broker account gets a MATURITY row for the units redeemed at their face value, an INTEREST row for the coupon inside
// the credit (matched to the reported line it pays, when one is unmatched), and a WITHDRAWAL of the whole credit linked to
// the bank's row as a transfer, so the broker's cash is unchanged, the bond is gone and the bank's credit is internal. Rows
// carry `raw.redeems` (the bank row) and go if that row does.
//
// A bond held on a bond platform has no broker reporting its coupons and no coupon credits attributed to it. Its payer is
// then named by the bond itself (the issuer's distinctive words: "NORTHLINE" in "NORTHLINESERVICES") or by the platform holding
// it ("ACORN" for Acorn Wealth), and a part-redemption is proven by its terms: a bond that repays principal in instalments (principalFrequency)
// pays, with each instalment, the coupon its rate and frequency expect on the units held (gross, or net of 10% TDS). The
// instalments are equal, so the k-th from last returns 1/k of what is still held; a bond repaid at maturity is never
// part-redeemed this way.

import { eq, or } from "drizzle-orm";
import type { Db } from "@/core/db/drizzle";
import { transferLinks, type Instrument, type Transaction } from "@/core/db/schema";
import { buildPositionBook } from "@/core/engine/positions";
import { carriesPayoutMark } from "@/core/fixedincome/paidToBank";
import { termsOf, type FixedIncomeTerms } from "@/core/fixedincome/terms";
import { monthsPerPeriod, periodEnds, periodsPerYear, yearFraction } from "@/core/fixedincome/accrual";
import { D, ZERO, type Dec } from "@/core/model/decimal";
import { exactPercent, unitsText } from "@/core/model/labels";
import { addDays } from "@/core/model/dates";
import * as repo from "@/core/repo";
import { confirmTransfer, unlinkTransfer } from "@/core/transfers";
import { resizeAdjustments } from "@/core/importers/opening";
import { t } from "@/strings";
import { money } from "@/strings/format";
import { couponFromSymbol } from "./reconstruct";
import { sharingDemat } from "./demat";

const NICE_FACES = [100, 1000, 5000, 10000, 100000, 1000000].map((n) => D(n));
/** Fractions of the face a scheduled part-redemption returns. */
const FRACTIONS = [D(1), D("0.5"), D("0.25"), D("0.75"), D(1).div(3), D(2).div(3), D("0.2"), D("0.4"), D("0.6"), D("0.8")];
const RAIL_WORDS = new Set(["NEFT", "IMPS", "RTGS", "CR", "DR", "CREDIT", "LIMITED", "LTD", "PVT", "PRIVATE", "INDIA", "SERVICES", "SERVICE", "THE", "AND", "OF", "INB", "TRF"]);

/** The words of a narration that can name a payer: letters only, four or more of them, no rail or company-form words. */
export function partyWords(narration: string | null): Set<string> {
  return new Set((narration ?? "").toUpperCase().split(/[^A-Z]+/).filter((w) => w.length >= 4 && !RAIL_WORDS.has(w)));
}

/** Words of a bond's or a platform's name too common to name a payer on their own. */
const GENERIC_NAME_WORDS = new Set(["CAPITAL", "FINANCE", "FINANCIAL", "FINANCIALS", "FINSERV", "FINVEST", "MICROFINANCE", "MICRO", "CREDIT", "WEALTH", "BOND", "BONDS", "SECURED", "UNSECURED", "SERIES", "TRANCHE", "NCDS", "INVESTMENTS", "INVESTMENT", "HOLDINGS", "VENTURES", "TECHNOLOGIES", "SOLUTIONS", "CORPORATION", "COMPANY", "ENTERPRISES", "LEASING", "FUND", "FUNDS", "TRUST", "BANK", "MONEY", "HOUSING", "HOME", "LOANS", "LENDING", "RETAIL", "GROUP", "INDUSTRIES", "MARKET", "MARKETS"]);

/** The distinctive words of a name that can name a payer on a bank credit (issuer "Northline Services Private Limited" → NORTHLINE). */
export function nameWords(name: string | null | undefined): string[] {
  return [...partyWords(name ?? null)].filter((w) => !GENERIC_NAME_WORDS.has(w));
}

/** A narration names a payer word, even run together with the next ("NORTHLINESERVICES"). */
export function narrationNames(narration: string | null, word: string): boolean {
  return (narration ?? "").toUpperCase().replace(/[^A-Z]+/g, " ").split(" ").some((w) => w.includes(word));
}

/** The coupon a bond's terms expect on `held` units for the period ending around `date`: one period's on a periodic bond, accrued since start otherwise. */
export function expectedCoupon(t: FixedIncomeTerms, held: Dec, date: string): Dec {
  const face = t.faceValue ?? t.principal;
  const rate = (t.couponRate ?? t.rate).div(100);
  const f = t.couponFrequency ?? "yearly";
  const perUnit = f === "at_maturity" ? face.times(rate).times(yearFraction(t.startDate, date < t.maturityDate ? date : t.maturityDate)) : face.times(rate).div(periodsPerYear(f));
  return perUnit.times(held);
}

/** On an amortising bond, how many equal instalments are still due on `date` (the one paid that day included); null if it repays at maturity. */
export function instalmentsLeft(t: FixedIncomeTerms, date: string): number | null {
  const f = t.principalFrequency;
  if (!f || f === "at_maturity") return null;
  const due = periodEnds(t.startDate, t.maturityDate, monthsPerPeriod(f));
  if (due.at(-1) !== t.maturityDate) due.push(t.maturityDate);
  // a credit arrives a few days after its due date
  return due.filter((d) => d >= addDays(date, -20)).length;
}

/** A bond's maturity year from its symbol: "1200SFL26" → 2026, "725GS2026" → 2026. */
export function maturityYearFromSymbol(symbol: string | null | undefined): number | null {
  const s = (symbol ?? "").toUpperCase();
  const four = s.match(/(20\d{2})$/);
  if (four) return Number(four[1]);
  const two = s.match(/[A-Z](\d{2})$/);
  return two ? 2000 + Number(two[1]) : null;
}

function faceOf(inst: Instrument, acquisitions: readonly Transaction[]): Dec | null {
  const t = termsOf(inst);
  if (t?.faceValue) return t.faceValue;
  // the price a unit was acquired at, when it is a face value a bond is issued at (the reconstruction books it so)
  for (const a of acquisitions) {
    const p = a.price ?? (a.quantity && !a.quantity.isZero() ? a.amount.div(a.quantity) : null);
    const nice = p ? NICE_FACES.find((n) => p.minus(n).abs().div(n).lte("0.02")) : undefined;
    if (nice) return nice;
  }
  return null;
}

const Dec_min = (a: Dec, b: Dec): Dec => (a.lt(b) ? a : b);

export interface RedemptionResult {
  booked: number;
  lines: string[];
  accounts: string[];
}

const HOLDER_TYPES = new Set<string>(["broker", "bond_platform", "fd_platform"]);

/** Remove redemption rows whose bank credit is gone (its import was deleted), then book the redemptions the evidence shows. */
export async function bookBondRedemptions(db: Db): Promise<RedemptionResult> {
  const out: RedemptionResult = { booked: 0, lines: [], accounts: [] };
  let txns = await repo.allTransactions(db);
  const ids = new Set(txns.map((t) => t.id));
  // a redemption is booked where the bond is held: one whose account no longer held the units that day (the bond turned out to sit
  // in a platform account sharing the demat) goes too, and is booked again in the holder below
  const heldBefore = (t: Transaction): Dec =>
    buildPositionBook(txns.filter((x) => x.id !== t.id && x.accountId === t.accountId), t.tradeDate).positions().find((p) => p.instrumentId === t.instrumentId)?.quantity ?? ZERO;
  const moved = new Set<string>();
  for (const t of txns) {
    const redeems = (t.raw as Record<string, unknown> | null)?.redeems;
    if (t.type === "MATURITY" && typeof redeems === "string" && t.quantity !== null && heldBefore(t).lt(t.quantity)) moved.add(redeems);
  }
  for (const t of txns) {
    const redeems = (t.raw as Record<string, unknown> | null)?.redeems;
    // the whole redemption goes (its units, the coupon paid with them, the money sent to the bank), so it can be booked again
    if (typeof redeems === "string" && (!ids.has(redeems) || moved.has(redeems))) {
      const [link] = await db.select().from(transferLinks).where(or(eq(transferLinks.outTxnId, t.id), eq(transferLinks.inTxnId, t.id)));
      if (link) await unlinkTransfer(db, link.id);
      await repo.deleteTransaction(db, t.id);
      if (!out.accounts.includes(t.accountId)) out.accounts.push(t.accountId);
    }
  }
  txns = await repo.allTransactions(db);
  const [accounts, instruments, income, linkRows] = await Promise.all([repo.listAccounts(db), repo.listInstruments(db), repo.listReportedIncome(db), db.select({ outTxnId: transferLinks.outTxnId, inTxnId: transferLinks.inTxnId }).from(transferLinks)]);
  const linked = new Set(linkRows.flatMap((l) => [l.outTxnId, l.inTxnId]));
  const accountType = new Map(accounts.map((a) => [a.id, a.type]));
  const bonds = instruments.filter((i) => i.kind === "bond");
  const alreadyRedeemed = new Set(txns.map((t) => (t.raw as Record<string, unknown> | null)?.redeems).filter((x): x is string => typeof x === "string"));
  // words every attributed coupon credit shares whoever pays it (the owner's name, the bank's own) say nothing about the payer
  // (a credit typed from the holding's own terms is no report's word on who pays: left out, so this rule reads
  // the same whether or not that one has run)
  const attributed = txns.filter((t) => accountType.get(t.accountId) === "bank" && t.instrumentId && (t.type === "INTEREST" || t.type === "COUPON") && !carriesPayoutMark(t));
  const payersSeen = new Set(attributed.map((t) => t.instrumentId));
  let common: Set<string> | null = null;
  if (payersSeen.size >= 2) {
    for (const t of attributed) {
      const w = partyWords(t.narration);
      common = common === null ? w : new Set([...(common as Set<string>)].filter((x) => w.has(x)));
    }
  }

  const accountById = new Map(accounts.map((a) => [a.id, a]));
  for (const inst of bonds) {
    const coupons = attributed.filter((t) => t.instrumentId === inst.id);
    const terms = termsOf(inst);
    // no coupon credit names the payer: a bond with terms is named by its issuer, or the platform holding it (below)
    const byName = coupons.length === 0 && terms && (terms.couponRate ?? terms.rate).gt(0) ? [...new Set([...nameWords(terms.issuer), ...nameWords(inst.name)])] : null;
    if (coupons.length === 0 && !byName) continue;
    let payer: Set<string> | null = null;
    for (const c of coupons) {
      const w = partyWords(c.narration);
      payer = payer === null ? w : new Set([...(payer as Set<string>)].filter((x) => w.has(x)));
    }
    const shared: Set<string> = common ?? new Set<string>();
    // two bonds paid by one agent (a depository paying every G-sec) share all their words: then the amount alone tells them apart
    const own: string[] = [...(payer ?? new Set<string>())];
    const distinct = own.filter((w) => !shared.has(w));
    const words = distinct.length > 0 ? distinct : own;
    if (!byName && words.length === 0) continue;
    const lines = income.filter((r) => r.instrumentId === inst.id && r.quantity && r.perUnit).sort((a, b) => a.date.localeCompare(b.date));
    const couponRate = couponFromSymbol(inst.symbol) ?? terms?.couponRate ?? null;
    const maturityYear = maturityYearFromSymbol(inst.symbol) ?? (terms ? Number(terms.maturityDate.slice(0, 4)) : null);
    // without reported coupons, the terms tell what coupon rides with the principal
    const byTerms = lines.length === 0 && terms && (terms.couponRate ?? terms.rate).gt(0) ? terms : null;
    // any account that holds bonds: a broker's demat, or a platform's account sharing it
    const holders = [...new Set(txns.filter((t) => t.instrumentId === inst.id && HOLDER_TYPES.has(accountType.get(t.accountId) ?? "")).map((t) => t.accountId))];
    for (const accountId of holders) {
      const own = () => txns.filter((t) => t.accountId === accountId);
      const face = faceOf(inst, own().filter((t) => t.instrumentId === inst.id && (t.type === "BUY" || t.type === "DEPOSIT") && t.quantity?.gt(0)));
      if (!face) continue;
      const holder = accountById.get(accountId);
      const platformWords = holder && holder.type !== "broker" ? nameWords(holder.institution) : [];
      const paidBy = (narration: string | null): boolean =>
        byName ? [...byName, ...platformWords].some((w) => narrationNames(narration, w)) : words.every((w) => partyWords(narration).has(w));
      const candidates = txns
        .filter((t) => accountType.get(t.accountId) === "bank" && t.type === "DEPOSIT" && t.instrumentId === null && t.flowClass === null && !linked.has(t.id) && !alreadyRedeemed.has(t.id) && paidBy(t.narration))
        .sort((a, b) => a.tradeDate.localeCompare(b.tradeDate));
      for (const credit of candidates) {
        const held = buildPositionBook(own(), credit.tradeDate).positions().find((p) => p.instrumentId === inst.id)?.quantity ?? ZERO;
        if (held.lte(0)) continue;
        const whole = held.times(face);
        // the largest coupon this bond paid on what is held, with room for a longer period: what may ride with the principal
        const biggestCoupon = lines.reduce((m, r) => (r.perUnit!.gt(m) ? r.perUnit! : m), ZERO).times(held).times("1.25").plus(1);
        const halfYear = couponRate ? whole.times(couponRate).div(100).div(2) : ZERO;
        const expected = byTerms ? expectedCoupon(byTerms, held, credit.tradeDate) : ZERO;
        const maxCoupon = [halfYear, biggestCoupon, expected.times("1.25").plus(1)].reduce((m, x) => (x.gt(m) ? x : m));
        const left = byTerms ? instalmentsLeft(byTerms, credit.tradeDate) : null;
        const fractions = left && left > 1 && !FRACTIONS.some((f) => f.eq(D(1).div(left))) ? [...FRACTIONS, D(1).div(left)] : FRACTIONS;
        // how far a coupon is from the one the terms expect, gross or net of 10% TDS (relative)
        const offExpected = (rest: Dec): Dec => (expected.gt(0) ? Dec_min(rest.minus(expected).abs(), rest.minus(expected.times("0.9")).abs()).div(expected) : rest);
        // every fraction the amount fits, the closest fit first (the coupon riding with it is the smallest, or the nearest to
        // what the terms expect), and the first the evidence bears out
        const fits = fractions
          .map((f) => ({ f, rest: credit.amount.minus(whole.times(f)) }))
          .filter((x) => x.rest.gte(0) && x.rest.lte(maxCoupon))
          .sort((a, b) => (byTerms ? offExpected(a.rest).comparedTo(offExpected(b.rest)) : a.rest.comparedTo(b.rest)));
        const proven = (f: Dec, rest: Dec): boolean => {
          if (f.eq(1)) {
            if (maturityYear !== null && Number(credit.tradeDate.slice(0, 4)) < maturityYear) return false; // not before the year it matures
            return left === null || left <= 1; // an amortising bond is repaid whole only by its last instalment
          }
          if (byTerms) {
            // an instalment of a bond that repays in instalments, carrying the coupon its terms expect on what was held
            return left !== null && offExpected(rest).lte("0.15");
          }
          // a part-redemption shows in the next coupon: per unit, it falls by the fraction returned
          const before = lines.filter((r) => r.date <= credit.tradeDate).at(-1);
          const after = lines.find((r) => r.date > credit.tradeDate);
          if (!before || !after) return false;
          const expected = before.perUnit!.times(D(1).minus(f));
          return after.perUnit!.minus(expected).abs().lte(expected.times("0.15"));
        };
        const fraction = fits.find((x) => proven(x.f, x.rest))?.f ?? null;
        if (!fraction) continue;
        // a third of three units is one unit, not 0.99999…
        const units = held.times(fraction).toDecimalPlaces(8);
        const principal = whole.times(fraction).toDecimalPlaces(2);
        const coupon = credit.amount.minus(principal);
        const name = inst.symbol ?? inst.name;
        const what = fraction.eq(1) ? "redeemed" : `part-redeemed (${fraction.times(100).toDecimalPlaces(2).toFixed()}% of the face)`;
        const raw = { redeems: credit.id, standsOn: credit.id, redemption: fraction.eq(1) ? "full" : "partial", faceFraction: fraction.toFixed(6) };
        await repo.createTransaction(db, { accountId, instrumentId: inst.id, type: "MATURITY", tradeDate: credit.tradeDate, quantity: units, price: face, amount: principal, fees: ZERO, taxes: ZERO, currency: credit.currency, narration: `${name} ${what}: ${units.toFixed()} units at face ${face.toFixed()} paid to the bank on ${credit.tradeDate}`, raw });
        if (coupon.gt(0)) {
          await repo.createTransaction(db, { accountId, instrumentId: inst.id, type: "INTEREST", tradeDate: credit.tradeDate, quantity: null, price: null, amount: coupon, fees: ZERO, taxes: ZERO, currency: credit.currency, narration: `${name}: coupon of ${coupon.toFixed(2)} paid with the principal`, raw });
        }
        const wd = await repo.createTransaction(db, { accountId, instrumentId: null, type: "WITHDRAWAL", tradeDate: credit.tradeDate, quantity: null, price: null, amount: credit.amount, fees: ZERO, taxes: ZERO, currency: credit.currency, narration: `${name}: principal${coupon.gt(0) ? " and coupon" : ""} paid to the bank`, raw });
        await confirmTransfer(db, { fromTxnId: wd.id, toTxnId: credit.id, confidence: "high", note: "bond principal paid to the bank" });
        // rows written outside an import: the account's statement adjustments are sized again
        await resizeAdjustments(db, accountId, credit.tradeDate);
        alreadyRedeemed.add(credit.id);
        linked.add(credit.id);
        txns = await repo.allTransactions(db);
        out.booked++;
        const values = { name, units: unitsText(units), principal: money(principal, credit.currency), date: credit.tradeDate };
        const percent = exactPercent(fraction.times(100));
        const couponShown = money(coupon, credit.currency);
        if (fraction.eq(1)) out.lines.push(coupon.gt(0) ? t("core.holdings.bondRedeemedCoupon", { ...values, coupon: couponShown }) : t("core.holdings.bondRedeemed", { ...values }));
        else out.lines.push(coupon.gt(0) ? t("core.holdings.bondPartRedeemedCoupon", { ...values, percent, coupon: couponShown }) : t("core.holdings.bondPartRedeemed", { ...values, percent }));
        if (!out.accounts.includes(accountId)) out.accounts.push(accountId);
      }
    }
  }
  await matchRedemptionLines(db);
  return out;
}

/**
 * The reported lines a booked redemption answers. The report of the account whose demat holds the bond (the holder's own,
 * or the broker's whose demat a platform's account shares) lists the coupon paid with the principal, and often the
 * redemption itself as a line of the principal with or without that coupon. The coupon's line is matched to the INTEREST row
 * booked with the redemption (within 11% + ₹1 of it: gross against net of TDS; dated up to 60 days before the credit), the
 * redemption's to the MATURITY row (at least the principal, more by at most a coupon; dated from 30 days before the credit to
 * 120 after, the nearest first). Neither is then money the bank never showed. Run after every booking and on every open, so
 * a redemption booked before the report came in is answered once it does; a match goes when its row does.
 */
export async function matchRedemptionLines(db: Db): Promise<number> {
  const [txns, accounts, income] = await Promise.all([repo.allTransactions(db), repo.listAccounts(db), repo.allReportedIncome(db)]);
  const accountById = new Map(accounts.map((a) => [a.id, a]));
  const rawOf = (t: Transaction) => (t.raw as Record<string, unknown> | null) ?? {};
  const taken = new Set(income.map((r) => r.matchedTxnId).filter((x): x is string => x !== null));
  const free = new Set(income.filter((r) => r.matchedTxnId === null).map((r) => r.id));
  const days = (a: string, b: string) => Math.abs((Date.parse(a) - Date.parse(b)) / 86_400_000);
  let matched = 0;
  const redemptions = txns.filter((t) => t.type === "MATURITY" && typeof rawOf(t).redeems === "string" && t.instrumentId !== null).sort((a, b) => a.tradeDate.localeCompare(b.tradeDate) || a.id.localeCompare(b.id));
  for (const m of redemptions) {
    const holder = accountById.get(m.accountId);
    if (!holder) continue;
    const reporters = new Set([m.accountId, ...sharingDemat(accounts, holder).map((a) => a.id)]);
    const lines = () => income.filter((r) => r.instrumentId === m.instrumentId && reporters.has(r.accountId) && free.has(r.id));
    const interest = txns.find((t) => t.type === "INTEREST" && t.accountId === m.accountId && rawOf(t).redeems === rawOf(m).redeems);
    if (interest && !taken.has(interest.id)) {
      const pays = lines().find((r) => r.date <= m.tradeDate && r.date >= addDays(m.tradeDate, -60) && interest.amount.minus(r.amount).abs().lte(r.amount.times("0.11").plus(1)));
      if (pays) {
        await repo.setReportedIncomeMatch(db, pays.id, { txnId: interest.id, priorType: "INTEREST" });
        free.delete(pays.id);
        taken.add(interest.id);
        matched++;
      }
    }
    if (!taken.has(m.id)) {
      // what may ride with the principal in the report's line: the coupon paid with it, gross
      const ride = (interest ? interest.amount.times("1.25") : ZERO).plus(1);
      const states = lines()
        .filter((r) => r.amount.gte(m.amount) && r.amount.minus(m.amount).lte(ride) && r.date >= addDays(m.tradeDate, -30) && r.date <= addDays(m.tradeDate, 120))
        .sort((a, b) => days(a.date, m.tradeDate) - days(b.date, m.tradeDate) || a.id.localeCompare(b.id))[0];
      if (states) {
        await repo.setReportedIncomeMatch(db, states.id, { txnId: m.id, priorType: "MATURITY" });
        free.delete(states.id);
        taken.add(m.id);
        matched++;
      }
    }
  }
  return matched;
}
