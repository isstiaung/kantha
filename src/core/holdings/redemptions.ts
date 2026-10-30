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

import { eq, or } from "drizzle-orm";
import type { Db } from "@/core/db/drizzle";
import { transferLinks, type Instrument, type ReportedIncomeRow, type Transaction } from "@/core/db/schema";
import { buildPositionBook } from "@/core/engine/positions";
import { termsOf } from "@/core/fixedincome/terms";
import { D, ZERO, type Dec } from "@/core/model/decimal";
import { addDays } from "@/core/model/dates";
import * as repo from "@/core/repo";
import { confirmTransfer, unlinkTransfer } from "@/core/transfers";
import { couponFromSymbol } from "./reconstruct";

const NICE_FACES = [100, 1000, 5000, 10000, 100000, 1000000].map((n) => D(n));
/** Fractions of the face a scheduled part-redemption returns. */
const FRACTIONS = [D(1), D("0.5"), D("0.25"), D("0.75"), D(1).div(3), D(2).div(3), D("0.2"), D("0.4"), D("0.6"), D("0.8")];
const RAIL_WORDS = new Set(["NEFT", "IMPS", "RTGS", "CR", "DR", "CREDIT", "LIMITED", "LTD", "PVT", "PRIVATE", "INDIA", "SERVICES", "SERVICE", "THE", "AND", "OF", "INB", "TRF"]);

/** The words of a narration that can name a payer: letters only, four or more of them, no rail or company-form words. */
export function partyWords(narration: string | null): Set<string> {
  return new Set((narration ?? "").toUpperCase().split(/[^A-Z]+/).filter((w) => w.length >= 4 && !RAIL_WORDS.has(w)));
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
  const attributed = txns.filter((t) => accountType.get(t.accountId) === "bank" && t.instrumentId && (t.type === "INTEREST" || t.type === "COUPON"));
  const payersSeen = new Set(attributed.map((t) => t.instrumentId));
  let common: Set<string> | null = null;
  if (payersSeen.size >= 2) {
    for (const t of attributed) {
      const w = partyWords(t.narration);
      common = common === null ? w : new Set([...(common as Set<string>)].filter((x) => w.has(x)));
    }
  }

  const paidLines = new Set<string>();
  for (const inst of bonds) {
    const coupons = attributed.filter((t) => t.instrumentId === inst.id);
    if (coupons.length === 0) continue;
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
    if (words.length === 0) continue;
    const lines = income.filter((r) => r.instrumentId === inst.id && r.quantity && r.perUnit).sort((a, b) => a.date.localeCompare(b.date));
    const couponRate = couponFromSymbol(inst.symbol);
    const maturityYear = maturityYearFromSymbol(inst.symbol);
    // any account that holds bonds: a broker's demat, or a platform's account sharing it
    const holders = [...new Set(txns.filter((t) => t.instrumentId === inst.id && HOLDER_TYPES.has(accountType.get(t.accountId) ?? "")).map((t) => t.accountId))];
    for (const accountId of holders) {
      const own = () => txns.filter((t) => t.accountId === accountId);
      const face = faceOf(inst, own().filter((t) => t.instrumentId === inst.id && (t.type === "BUY" || t.type === "DEPOSIT") && t.quantity?.gt(0)));
      if (!face) continue;
      const candidates = txns
        .filter((t) => accountType.get(t.accountId) === "bank" && t.type === "DEPOSIT" && t.instrumentId === null && t.flowClass === null && !linked.has(t.id) && !alreadyRedeemed.has(t.id) && words.every((w) => partyWords(t.narration).has(w)))
        .sort((a, b) => a.tradeDate.localeCompare(b.tradeDate));
      for (const credit of candidates) {
        const held = buildPositionBook(own(), credit.tradeDate).positions().find((p) => p.instrumentId === inst.id)?.quantity ?? ZERO;
        if (held.lte(0)) continue;
        const whole = held.times(face);
        // the largest coupon this bond paid on what is held, with room for a longer period: what may ride with the principal
        const biggestCoupon = lines.reduce((m, r) => (r.perUnit!.gt(m) ? r.perUnit! : m), ZERO).times(held).times("1.25").plus(1);
        const halfYear = couponRate ? whole.times(couponRate).div(100).div(2) : ZERO;
        const maxCoupon = halfYear.gt(biggestCoupon) ? halfYear : biggestCoupon;
        // every fraction the amount fits, the closest fit first (the coupon riding with it is the smallest), and the first the
        // evidence bears out
        const fits = FRACTIONS.map((f) => ({ f, rest: credit.amount.minus(whole.times(f)) })).filter((x) => x.rest.gte(0) && x.rest.lte(maxCoupon)).sort((a, b) => a.rest.comparedTo(b.rest));
        const proven = (f: Dec): boolean => {
          if (f.eq(1)) return maturityYear === null || Number(credit.tradeDate.slice(0, 4)) >= maturityYear; // not before the year it matures
          // a part-redemption shows in the next coupon: per unit, it falls by the fraction returned
          const before = lines.filter((r) => r.date <= credit.tradeDate).at(-1);
          const after = lines.find((r) => r.date > credit.tradeDate);
          if (!before || !after) return false;
          const expected = before.perUnit!.times(D(1).minus(f));
          return after.perUnit!.minus(expected).abs().lte(expected.times("0.15"));
        };
        const fraction = fits.find((x) => proven(x.f))?.f ?? null;
        if (!fraction) continue;
        const units = held.times(fraction);
        const principal = whole.times(fraction).toDecimalPlaces(2);
        const coupon = credit.amount.minus(principal);
        const name = inst.symbol ?? inst.name;
        const what = fraction.eq(1) ? "redeemed" : `part-redeemed (${fraction.times(100).toDecimalPlaces(2).toFixed()}% of the face)`;
        const raw = { redeems: credit.id, standsOn: credit.id, redemption: fraction.eq(1) ? "full" : "partial", faceFraction: fraction.toFixed(6) };
        await repo.createTransaction(db, { accountId, instrumentId: inst.id, type: "MATURITY", tradeDate: credit.tradeDate, quantity: units, price: face, amount: principal, fees: ZERO, taxes: ZERO, currency: credit.currency, narration: `${name} ${what}: ${units.toFixed()} units at face ${face.toFixed()} paid to the bank on ${credit.tradeDate}`, raw });
        if (coupon.gt(0)) {
          const row = await repo.createTransaction(db, { accountId, instrumentId: inst.id, type: "INTEREST", tradeDate: credit.tradeDate, quantity: null, price: null, amount: coupon, fees: ZERO, taxes: ZERO, currency: credit.currency, narration: `${name}: coupon of ${coupon.toFixed(2)} paid with the principal`, raw });
          // the reported coupon it pays (gross; the bank pays it net of TDS)
          // the line it pays is this account's own (another demat's coupon on the same bond is that one's)
          const pays = lines.find((r: ReportedIncomeRow) => r.accountId === accountId && r.matchedTxnId === null && !paidLines.has(r.id) && r.date <= credit.tradeDate && r.date >= addDays(credit.tradeDate, -60) && coupon.minus(r.amount).abs().lte(r.amount.times("0.11").plus(1)));
          if (pays) {
            await repo.setReportedIncomeMatch(db, pays.id, { txnId: row.id, priorType: "INTEREST" });
            paidLines.add(pays.id);
          }
        }
        const wd = await repo.createTransaction(db, { accountId, instrumentId: null, type: "WITHDRAWAL", tradeDate: credit.tradeDate, quantity: null, price: null, amount: credit.amount, fees: ZERO, taxes: ZERO, currency: credit.currency, narration: `${name}: principal${coupon.gt(0) ? " and coupon" : ""} paid to the bank`, raw });
        await confirmTransfer(db, { fromTxnId: wd.id, toTxnId: credit.id, confidence: "high", note: "bond principal paid to the bank" });
        alreadyRedeemed.add(credit.id);
        linked.add(credit.id);
        txns = await repo.allTransactions(db);
        out.booked++;
        out.lines.push(`${name}: ${units.toFixed()} units ${what} for ${principal.toFixed(2)}${coupon.gt(0) ? ` with a coupon of ${coupon.toFixed(2)}` : ""}, credited ${credit.tradeDate}`);
        if (!out.accounts.includes(accountId)) out.accounts.push(accountId);
      }
    }
  }
  return out;
}
