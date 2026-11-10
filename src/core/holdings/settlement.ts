// Fund redemptions a broker's platform pays straight to the bank.
//
// A mutual fund sold through a broker's fund platform (Zerodha Coin) is redeemed by the fund house; the money reaches the
// investor through the clearing corporation, either via the broker's funds (paid out later with other money) or directly
// to the bank account registered with the fund. The tradebook books the sale's proceeds on the broker's cash either way.
// When the proceeds went straight to the bank, the broker's cash is overstated by them and the bank credit reads as income.
// Two cases are already right: a credit that names the clearing corporation or the broker gets its other side as a transfer,
// and proceeds that stayed with the broker are paid out with the rest of its cash. What is left is a bank credit that
// carries no name at all (a bare NEFT reference) and equals the sale's proceeds: the sale amount less the 0.001% securities
// transaction tax an equity-oriented fund's redemption pays, rounded to the paisa. Such a credit, within a week after the
// sale, unpaired, is that sale's settlement: the broker gets a WITHDRAWAL of exactly the bank's figure on the credit's date,
// linked to it as a transfer, and the difference (the tax, or a paisa of rounding) is a TAX row on the broker the same day.

import { eq, or } from "drizzle-orm";
import type { Db } from "@/core/db/drizzle";
import { transferLinks, type Transaction } from "@/core/db/schema";
import { buildPositionBook } from "@/core/engine/positions";
import { tbillMaturity } from "@/core/importers/zerodha/ledger";
import { D, ZERO, type Dec } from "@/core/model/decimal";
import { addDays, today, type IsoDate } from "@/core/model/dates";
import * as repo from "@/core/repo";
import { confirmTransfer, unlinkTransfer } from "@/core/transfers";
import { resizeAdjustments } from "@/core/importers/opening";

export const SETTLEMENT_DAYS = 7;
/** STT on an equity fund's redemption (0.001%) plus a paisa or two of rounding between the NAV × units and the bank's figure. */
export function settlementTolerance(proceeds: Dec): Dec {
  const t = proceeds.times("0.00002").plus("0.03");
  return t.gt("0.05") ? t : D("0.05");
}

/** A narration with no party in it: digits, separators and the rail's own words. */
export function namesNoParty(narration: string | null): boolean {
  const text = (narration ?? "").toUpperCase().replace(/\b(NEFT|IMPS|RTGS|CR|CREDIT|INB|NET|TRF|TRANSFER|REF|NO|UTR)\b/g, " ");
  return !/[A-Z]{3,}/.test(text);
}

export interface SettlementResult {
  linked: number;
  lines: string[];
  /** Broker accounts whose cash changed (their reconstruction stands on it). */
  accounts: string[];
}

export async function settleRedemptionsPaidToBank(db: Db): Promise<SettlementResult> {
  const [accounts, instruments, txns, links] = await Promise.all([repo.listAccounts(db), repo.listInstruments(db), repo.allTransactions(db), db.select({ outTxnId: transferLinks.outTxnId, inTxnId: transferLinks.inTxnId }).from(transferLinks)]);
  const fundIds = new Set(instruments.filter((i) => i.kind === "mf").map((i) => i.id));
  const nameOf = new Map(instruments.map((i) => [i.id, i.symbol ?? i.name]));
  const brokers = new Set(accounts.filter((a) => a.type === "broker").map((a) => a.id));
  const banks = new Set(accounts.filter((a) => a.type === "bank").map((a) => a.id));
  const linked = new Set<string>();
  for (const l of links) {
    linked.add(l.outTxnId);
    linked.add(l.inTxnId);
  }
  const settledSale = new Set(txns.map((t) => (t.raw as Record<string, unknown> | null)?.settles).filter((x): x is string => typeof x === "string"));
  const used = new Set<string>();
  // a payout already standing for one sale is not another's (two redemptions with the same proceeds)
  const usedPayout = new Set<string>();
  const out: SettlementResult = { linked: 0, lines: [], accounts: [] };
  // a fund event's payout says itself where its money went
  const sales = txns.filter((t) => brokers.has(t.accountId) && t.type === "SELL" && t.instrumentId && fundIds.has(t.instrumentId) && !settledSale.has(t.id) && (t.raw as Record<string, unknown> | null)?.fundEvent === undefined).sort((a, b) => a.tradeDate.localeCompare(b.tradeDate));
  for (const sale of sales) {
    const proceeds = sale.amount.minus(sale.fees).minus(sale.taxes);
    const last = addDays(sale.tradeDate, SETTLEMENT_DAYS);
    const tol = settlementTolerance(proceeds);
    const near = (t: Transaction) => t.tradeDate >= sale.tradeDate && t.tradeDate <= last && t.amount.minus(proceeds).abs().lte(tol);
    // already paid out with its other side (a credit naming the clearing corporation got a mirror), by a payout no other
    // sale has taken
    const paidOut = txns.find((t) => {
      if (t.accountId !== sale.accountId || t.type !== "WITHDRAWAL" || t.instrumentId !== null || !linked.has(t.id) || usedPayout.has(t.id) || !near(t)) return false;
      const settles = (t.raw as Record<string, unknown> | null)?.settles;
      return settles === undefined || settles === sale.id;
    });
    if (paidOut) {
      usedPayout.add(paidOut.id);
      continue;
    }
    const credits = txns.filter((t) => banks.has(t.accountId) && t.type === "DEPOSIT" && t.instrumentId === null && t.flowClass === null && !linked.has(t.id) && !used.has(t.id) && near(t) && namesNoParty(t.narration));
    if (credits.length === 0) continue;
    // the nearest in amount, then in time; two credits that fit equally well are not ours to choose between
    credits.sort((a, b) => a.amount.minus(proceeds).abs().comparedTo(b.amount.minus(proceeds).abs()) || a.tradeDate.localeCompare(b.tradeDate));
    const best = credits[0]!;
    if (credits.length > 1 && credits[1]!.amount.eq(best.amount) && credits[1]!.tradeDate === best.tradeDate) continue;
    used.add(best.id);
    const name = nameOf.get(sale.instrumentId!) ?? "fund";
    const raw = { settles: sale.id, settlement: "redemption_to_bank", standsOn: best.id };
    const wd = await repo.createTransaction(db, { accountId: sale.accountId, instrumentId: null, type: "WITHDRAWAL", tradeDate: best.tradeDate, quantity: null, price: null, amount: best.amount, fees: ZERO, taxes: ZERO, currency: best.currency, narration: `Redemption of ${name} (sold ${sale.tradeDate}) paid by the fund house straight to the bank`, raw });
    const residual = proceeds.minus(best.amount).toDecimalPlaces(2);
    if (!residual.isZero()) {
      await repo.createTransaction(db, { accountId: sale.accountId, instrumentId: sale.instrumentId, type: "TAX", tradeDate: best.tradeDate, quantity: null, price: null, amount: residual, fees: ZERO, taxes: ZERO, currency: best.currency, narration: residual.gt(0) ? `STT on the redemption of ${name} (${proceeds.toFixed(2)} sold, ${best.amount.toFixed(2)} paid)` : `Rounding on the redemption of ${name} (${proceeds.toFixed(2)} sold, ${best.amount.toFixed(2)} paid)`, raw });
    }
    await confirmTransfer(db, { fromTxnId: wd.id, toTxnId: best.id, confidence: "high", note: "fund redemption paid to the bank" });
    // rows written outside an import: the account's statement adjustments are sized again
    await resizeAdjustments(db, sale.accountId, best.tradeDate);
    usedPayout.add(wd.id);
    out.linked++;
    out.lines.push(`${name}: ${best.amount.toFixed(2)} sold ${sale.tradeDate} reached the bank on ${best.tradeDate}`);
    if (!out.accounts.includes(sale.accountId)) out.accounts.push(sale.accountId);
  }
  return out;
}

/** Who pays a security's face to the bank at maturity: the depository or the RBI (not a clearing house: the fund rails pay as one). */
const MATURITY_PAYER_RE = /DEPOSITORY|\bCDSL\b|\bNSDL\b|\bRBI\b|RESERVE BANK|TREASURY/i;

/**
 * A T-bill held past the day its code says it matures (91T150224: 15 Feb 2024) has matured: its units go at face, ₹100 a
 * unit, on that day. The face came back into the account when the funds statement shows it credited there (a line naming the
 * code); otherwise it went to the bank registered with the depository, and a WITHDRAWAL carries it there (linked to the bank's
 * credit by `linkMaturitiesPaidToBank`). Written again whenever what is held or the evidence changes; nothing when the bill is no
 * longer held (its purchase deleted). Returns the lines for the import's done card.
 */
export async function matureTreasuryBills(db: Db, asOf: IsoDate = today()): Promise<string[]> {
  const [accounts, instruments, batches] = await Promise.all([repo.listAccounts(db), repo.listInstruments(db), repo.listImportBatches(db)]);
  const lines: string[] = [];
  const paidHere = new Set<string>();
  for (const b of batches) for (const o of (Array.isArray(b.params.orders) ? b.params.orders : []) as Record<string, unknown>[]) if (o.credit === true && typeof o.code === "string") paidHere.add(`${b.accountId}|${o.code}`);
  const bills = instruments.filter((i) => tbillMaturity(i.symbol ?? "") !== null);
  if (bills.length === 0) return lines;
  for (const account of accounts.filter((a) => a.type === "broker")) {
    const txns = (await repo.listTransactions(db, { accountId: account.id }, { limit: 1_000_000, offset: 0 })).rows;
    for (const bill of bills) {
      const code = bill.symbol!.toUpperCase();
      const maturity = tbillMaturity(code)!;
      const ours = txns.filter((t) => (t.raw as Record<string, unknown> | null)?.tbill === code);
      const others = txns.filter((t) => !ours.includes(t));
      const held = buildPositionBook(others, addDays(maturity, -1)).positions().find((p) => p.accountId === account.id && p.instrumentId === bill.id)?.quantity ?? ZERO;
      const toBank = !paidHere.has(`${account.id}|${code}`);
      const due = maturity <= asOf && held.gt(0);
      const want = due ? [`MATURITY|${held.toFixed()}`, ...(toBank ? [`WITHDRAWAL|${held.times(100).toFixed()}`] : [])] : [];
      const have = ours.map((t) => `${t.type}|${t.type === "MATURITY" ? t.quantity?.toFixed() : t.amount.toFixed()}`).sort();
      if (JSON.stringify(have) === JSON.stringify([...want].sort())) continue;
      for (const t of ours) {
        const [link] = await db.select().from(transferLinks).where(or(eq(transferLinks.outTxnId, t.id), eq(transferLinks.inTxnId, t.id)));
        if (link) await unlinkTransfer(db, link.id);
        await repo.deleteTransaction(db, t.id);
      }
      if (due) {
        const face = held.times(100);
        const name = bill.name;
        await repo.createTransaction(db, { accountId: account.id, instrumentId: bill.id, type: "MATURITY", tradeDate: maturity, quantity: held, price: D(100), amount: face, fees: ZERO, taxes: ZERO, currency: account.currency, narration: `${name}: ${held.toFixed()} units matured at face`, raw: { tbill: code } });
        if (toBank) await repo.createTransaction(db, { accountId: account.id, instrumentId: null, type: "WITHDRAWAL", tradeDate: maturity, quantity: null, price: null, amount: face, fees: ZERO, taxes: ZERO, currency: account.currency, narration: `${name}: the face value paid to the bank account registered with the depository`, raw: { tbill: code, maturity: "true" } });
        lines.push(`${name}: ${held.toFixed()} units matured on ${maturity} for ${face.toFixed(2)}${toBank ? ", paid to the bank" : ""}`);
      }
      // rows written outside an import: the account's statement adjustments are sized again
      await resizeAdjustments(db, account.id, due ? maturity : (ours[0]?.tradeDate ?? maturity));
    }
  }
  return lines;
}

/**
 * A security's face paid to the bank at maturity (a T-bill the broker's funds statement shows bought): the broker's
 * WITHDRAWAL the statement's reader wrote for it is the other side of the bank's credit of exactly that amount, on that day or up
 * to five days later. Linked only when one credit fits. Returns the lines for the import's done card.
 */
export async function linkMaturitiesPaidToBank(db: Db): Promise<string[]> {
  const [accounts, txns, links] = await Promise.all([repo.listAccounts(db), repo.allTransactions(db), db.select({ outTxnId: transferLinks.outTxnId, inTxnId: transferLinks.inTxnId }).from(transferLinks)]);
  const banks = new Set(accounts.filter((a) => a.type === "bank").map((a) => a.id));
  const brokers = new Set(accounts.filter((a) => a.type === "broker").map((a) => a.id));
  const linked = new Set(links.flatMap((l) => [l.outTxnId, l.inTxnId]));
  const lines: string[] = [];
  for (const w of txns) {
    if (!brokers.has(w.accountId) || w.type !== "WITHDRAWAL" || linked.has(w.id) || (w.raw as Record<string, unknown> | null)?.maturity !== "true") continue;
    const last = addDays(w.tradeDate, 5);
    // the bank's credit says who paid it: the depository or the RBI, or the security's own code (a round face
    // value is too common an amount to go on alone)
    const code = String((w.raw as Record<string, unknown> | null)?.tbill ?? "");
    const payer = (n: string | null) => MATURITY_PAYER_RE.test(n ?? "") || (code !== "" && (n ?? "").toUpperCase().includes(code));
    const fits = txns.filter((t) => banks.has(t.accountId) && t.type === "DEPOSIT" && t.instrumentId === null && t.flowClass === null && !linked.has(t.id) && t.currency === w.currency && t.amount.eq(w.amount) && t.tradeDate >= w.tradeDate && t.tradeDate <= last && payer(t.narration));
    if (fits.length !== 1) continue;
    await confirmTransfer(db, { fromTxnId: w.id, toTxnId: fits[0]!.id, confidence: "high", note: "matured security's face paid to the bank" });
    linked.add(w.id).add(fits[0]!.id);
    lines.push(`${w.narration ?? "A maturity"}: reached the bank on ${fits[0]!.tradeDate}`);
  }
  return lines;
}
