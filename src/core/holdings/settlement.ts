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
import { OVERNIGHT_FUND, overnightReturns, tbillMaturity } from "@/core/importers/zerodha/ledger";
import { D, ZERO, type Dec } from "@/core/model/decimal";
import { unitsText } from "@/core/model/labels";
import { addDays, today, type IsoDate } from "@/core/model/dates";
import * as repo from "@/core/repo";
import { confirmTransfer, declinePair, isKeptLink, listDeclined, listRejectedPairs, pairKey, PENSION_LINK_NOTE, rowIdentity, unlinkTransfer } from "@/core/transfers";
import { resizeAdjustments } from "@/core/importers/opening";
import { t } from "@/strings";
import { money } from "@/strings/format";
import { fundHouseNames, narrationNamesHouse } from "./fundHouse";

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
  const sales = txns.filter((t) => brokers.has(t.accountId) && t.type === "SELL" && t.instrumentId && fundIds.has(t.instrumentId) && !settledSale.has(t.id) && (t.raw as Record<string, unknown> | null)?.fundEvent === undefined && (t.raw as Record<string, unknown> | null)?.overnightOf === undefined).sort((a, b) => a.tradeDate.localeCompare(b.tradeDate));
  for (const sale of sales) {
    const proceeds = sale.amount.minus(sale.fees).minus(sale.taxes);
    const last = addDays(sale.tradeDate, SETTLEMENT_DAYS);
    const tol = settlementTolerance(proceeds);
    const near = (t: Transaction) => t.tradeDate >= sale.tradeDate && t.tradeDate <= last && t.amount.minus(proceeds).abs().lte(tol);
    // already paid out with its other side (a credit naming the clearing corporation got a mirror), by a payout no other
    // sale has taken
    const paidOut = txns.find((t) => {
      if (t.accountId !== sale.accountId || t.type !== "WITHDRAWAL" || t.instrumentId !== null || !linked.has(t.id) || usedPayout.has(t.id) || !near(t)) return false;
      // money parked overnight in a folio is no sale's payout
      if ((t.raw as Record<string, unknown> | null)?.overnightPut !== undefined) return false;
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
    out.lines.push(t("core.holdings.saleReachedBank", { name: nameOf.get(sale.instrumentId!) ?? t("core.holdings.aFund"), amount: money(best.amount, best.currency), sold: sale.tradeDate, date: best.tradeDate }));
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
        const values = { name, units: unitsText(held), date: maturity, amount: money(face, account.currency) };
        lines.push(toBank ? t("core.holdings.billMaturedToBank", { ...values }) : t("core.holdings.billMatured", { ...values }));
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
    lines.push(t("core.holdings.maturityReachedBank", { what: w.narration ?? t("core.holdings.aMaturity"), date: fits[0]!.tradeDate }));
  }
  return lines;
}

/**
 * The pairs the user unlinked or said are not a transfer, as `pairKey(rowIdentity(from), rowIdentity(to))`: a rule here that
 * links two rows on its own evidence does not link such a pair again (as Confirm all does not).
 */
async function refusedPairs(db: Db): Promise<(from: Transaction, to: Transaction) => boolean> {
  const [declined, rejected] = await Promise.all([listDeclined(db), listRejectedPairs(db)]);
  const keys = new Set([...declined.pairs, ...rejected].map(([a, b]) => pairKey(a, b)));
  return (from, to) => keys.has(pairKey(rowIdentity(from), rowIdentity(to)));
}

export const FOLIO_PURCHASE_NOTE = "fund purchase paid by the bank";
export const FOLIO_REDEMPTION_NOTE = "fund redemption paid to the bank";

/** A bank narration that says a mutual fund is on the other end ("O/MF-AXIS MF", "RELIANCE MUTUAL FUND", "UTI REDN GROWTH"). */
const FUND_WORDS_RE = /MF(?![A-Za-z])|MUTUAL|\bREDN\b|REDEMPTION/i;

/**
 * A largest pairing of wants with the rows that fit them (augmenting paths): each want tries its rows in the order `fitsOf`
 * gives them, and a row already taken is given up when its taker can take another. Two purchases and two payments are both
 * paired whenever some way of pairing both exists, whichever is looked at first. The result follows from the order of the
 * wants and of each want's rows alone, so the callers order both by what the statements print, never by a row's id.
 */
export function largestPairing<W, R>(wants: readonly W[], fitsOf: (w: W) => readonly R[], idOf: (r: R) => string): Map<W, R> {
  const takenBy = new Map<string, W>();
  const rowOf = new Map<string, R>();
  const tryPair = (w: W, seen: Set<string>): boolean => {
    for (const r of fitsOf(w)) {
      const id = idOf(r);
      if (seen.has(id)) continue;
      seen.add(id);
      const holder = takenBy.get(id);
      if (holder === undefined || tryPair(holder, seen)) {
        takenBy.set(id, w);
        rowOf.set(id, r);
        return true;
      }
    }
    return false;
  };
  for (const w of wants) tryPair(w, new Set());
  const out = new Map<W, R>();
  for (const [id, w] of takenBy) out.set(w, rowOf.get(id)!);
  return out;
}

/** What a statement prints of a row, for putting rows in an order that an import in another order, or a re-import, repeats. */
const printedKey = (t: Transaction): string => `${t.tradeDate}|${t.narration ?? ""}|${t.sourceRowHash ?? ""}`;
const byPrinted = (a: Transaction, b: Transaction): number => {
  const [x, y] = [printedKey(a), printedKey(b)];
  return x < y ? -1 : x > y ? 1 : a.id.localeCompare(b.id);
};
/** Days a bank's debit runs ahead of the allotment it pays for, and a redemption's credit behind the sale. */
export const FOLIO_PURCHASE_DAYS = 5;

/**
 * A fund folio's money is the bank's: the money a purchase needed (its companion row) is the bank's debit of
 * exactly what it cost, made up to five days before the allotment (or the day after), and a redemption's proceeds are the
 * bank's credit of exactly that figure within a week after. The bank's row has to say a fund is on the other end. Rows that
 * name the scheme's own fund house (the first word of its name) are paired first, the nearest in time; then a purchase or
 * redemption left with exactly one such bank row, which no other folio row could take, is paired with it (a fund house that
 * has since changed its name). Anything less certain stays a suggestion on Transfers. Returns the lines for the import's done card.
 */
export async function linkFolioMoneyWithBank(db: Db): Promise<string[]> {
  const [accounts, instruments, txns, links] = await Promise.all([repo.listAccounts(db), repo.listInstruments(db), repo.allTransactions(db), db.select().from(transferLinks)]);
  const folios = new Set(accounts.filter((a) => a.type === "mf_folio_set").map((a) => a.id));
  if (folios.size === 0) return [];
  const banks = new Set(accounts.filter((a) => a.type === "bank").map((a) => a.id));
  // the links this rule made, and the user has not kept, are worked out again from the rows as they are now: a purchase
  // paired with the one fund payment that fitted takes the payment that names its house when that statement comes in later,
  // so the result does not depend on the order of the imports
  const mine: (typeof links)[number][] = [];
  for (const l of links) if ((l.note === FOLIO_PURCHASE_NOTE || l.note === FOLIO_REDEMPTION_NOTE) && !(await isKeptLink(db, l))) mine.push(l);
  const remade = new Set(mine.flatMap((l) => [l.outTxnId, l.inTxnId]));
  const linked = new Set(links.flatMap((l) => [l.outTxnId, l.inTxnId]).filter((id) => !remade.has(id)));
  const refused = await refusedPairs(db);
  const byId = new Map(txns.map((t) => [t.id, t]));
  const nameOf = new Map(instruments.map((i) => [i.id, i.name]));
  const rawOf = (t: Transaction) => (t.raw as Record<string, unknown> | null) ?? {};
  // every fund the investor has, here or in a demat account: a payment that names another of their houses is that fund's
  const funds = instruments.filter((i) => i.kind === "mf").map((i) => fundHouseNames(i.name));
  interface Want {
    row: Transaction;
    trade: Transaction;
    house: string[];
    fits: Transaction[];
  }
  const bankRows = txns.filter((t) => banks.has(t.accountId) && t.instrumentId === null && !linked.has(t.id) && (t.type === "WITHDRAWAL" || t.type === "DEPOSIT") && FUND_WORDS_RE.test(t.narration ?? ""));
  const wants: Want[] = [];
  for (const row of txns) {
    if (!folios.has(row.accountId) || linked.has(row.id) || typeof rawOf(row).cashless !== "string") continue;
    const trade = byId.get(rawOf(row).cashless as string);
    if (!trade || (trade.type !== "BUY" && trade.type !== "SELL")) continue;
    const buy = row.type === "DEPOSIT";
    const [from, to] = buy ? [addDays(trade.tradeDate, -FOLIO_PURCHASE_DAYS), addDays(trade.tradeDate, 1)] : [trade.tradeDate, addDays(trade.tradeDate, SETTLEMENT_DAYS)];
    const fits = bankRows.filter((t) => t.type === (buy ? "WITHDRAWAL" : "DEPOSIT") && t.currency === row.currency && t.amount.eq(row.amount) && t.tradeDate >= from && t.tradeDate <= to && !(buy ? refused(t, row) : refused(row, t)));
    if (fits.length > 0) wants.push({ row, trade, house: fundHouseNames(nameOf.get(trade.instrumentId ?? "") ?? ""), fits });
  }
  const pairs: { from: string; to: string; note: string; line: string }[] = [];
  const taken = new Set<string>();
  const days = (a: IsoDate, b: IsoDate) => Math.abs((Date.parse(a) - Date.parse(b)) / 86_400_000);
  const pair = (w: Want, bank: Transaction) => {
    const buy = w.row.type === "DEPOSIT";
    taken.add(bank.id).add(w.row.id);
    const name = nameOf.get(w.trade.instrumentId ?? "") ?? t("core.holdings.aFund");
    pairs.push({
      from: buy ? bank.id : w.row.id,
      to: buy ? w.row.id : bank.id,
      note: buy ? FOLIO_PURCHASE_NOTE : FOLIO_REDEMPTION_NOTE,
      line: buy
        ? t("core.holdings.purchaseLeftBank", { name, amount: money(w.row.amount, w.row.currency), bought: w.trade.tradeDate, date: bank.tradeDate })
        : t("core.holdings.redemptionReachedBank", { name, amount: money(w.row.amount, w.row.currency), redeemed: w.trade.tradeDate, date: bank.tradeDate }),
    });
  };
  const names = (w: Want, t: Transaction) => w.house.length > 0 && narrationNamesHouse(t.narration, w.house);
  // in the order the statements give: by the trade's day, then the scheme's name and what the registrar printed of the trade
  const wantKey = (w: Want) => `${w.trade.tradeDate}|${nameOf.get(w.trade.instrumentId ?? "") ?? ""}|${w.trade.narration ?? ""}|${w.trade.sourceRowHash ?? ""}`;
  wants.sort((a, b) => (wantKey(a) < wantKey(b) ? -1 : wantKey(a) > wantKey(b) ? 1 : a.row.id.localeCompare(b.row.id)));
  // the rows that name the scheme's own fund house, by the name it has now or had then: nearest in time first, and as many
  // purchases paired as can be (a payment two purchases could take goes where both end up paid)
  const namedOf = (w: Want) => w.fits.filter((t) => names(w, t)).sort((a, b) => days(a.tradeDate, w.trade.tradeDate) - days(b.tradeDate, w.trade.tradeDate) || byPrinted(a, b));
  const chosen = largestPairing(wants, namedOf, (t) => t.id);
  const used = new Set([...chosen.values()].map((t) => t.id));
  for (const w of wants) {
    const bank = chosen.get(w);
    if (!bank) continue;
    // never one of two rows as near as each other, when nothing else waits for the second: which of them paid is not known
    if (namedOf(w).some((t) => t.id !== bank.id && !used.has(t.id) && days(t.tradeDate, w.trade.tradeDate) === days(bank.tradeDate, w.trade.tradeDate))) continue;
    pair(w, bank);
  }
  // then the one fund payment left for the one purchase left (a house renamed since, by a name not known here): never a
  // payment that names the house of another fund the investor has
  for (const w of wants) {
    if (taken.has(w.row.id)) continue;
    const left = w.fits.filter((t) => !taken.has(t.id) && !funds.some((other) => !other.some((h) => w.house.includes(h)) && narrationNamesHouse(t.narration, other)));
    if (left.length !== 1) continue;
    const others = wants.filter((o) => o !== w && !taken.has(o.row.id) && o.fits.some((t) => t.id === left[0]!.id));
    if (others.length > 0) continue;
    pair(w, left[0]!);
  }
  const lines: string[] = [];
  const stands = new Set(pairs.map((p) => pairKey(p.from, p.to)));
  for (const l of mine) if (!stands.has(pairKey(l.outTxnId, l.inTxnId))) await unlinkTransfer(db, l.id);
  const made = new Set(mine.map((l) => pairKey(l.outTxnId, l.inTxnId)));
  for (const p of pairs) {
    if (made.has(pairKey(p.from, p.to))) continue;
    await confirmTransfer(db, { fromTxnId: p.from, toTxnId: p.to, confidence: "high", note: p.note });
    lines.push(p.line);
  }
  return lines;
}

/** A broker's ledger line for money back from its overnight fund, as its reader writes it: "…: return on <what went in>". */
const OVERNIGHT_RETURN_RE = /^overnight liquid fund redemption\b.*: return on (\d+(?:\.\d+)?)$/i;
/** How long before the broker's ledger shows the money back the registrar may date the redemption. */
export const OVERNIGHT_FOLIO_DAYS = 3;
export const OVERNIGHT_FOLIO_NOTE = "broker's overnight fund, as the registrar lists it";

/**
 * A broker's overnight parking that the registrar's statement lists too. The broker's ledger shows the money going into
 * its overnight fund and coming back, and its reader keeps the return as INTEREST (a FEE when less came back). The registrar
 * shows the same money as a folio of the investor's own under the broker's code: a purchase of exactly what went in and, a
 * day on, a redemption of exactly what came back. With both imported the return would count twice, and the folio's money
 * would come from and go to nowhere. So where a folio shows such a purchase and redemption, the folio keeps the
 * fund and its return, and the broker's side becomes the two movements the ledger printed: what went in leaves the broker
 * for the folio (a row written here), and the line for the money back reads as all of it arriving (`raw.overnightFolio`
 * keeps what it was). Each is linked with the folio's own money row. The row written here is dated the folio's
 * purchase when the folio held the units overnight (bought on an earlier day than redeemed: that night the money is the
 * folio's units, not the broker's cash too); a statement that dates both on one day leaves the night to the ledger, and the
 * row is dated the day the money is back, so the broker's cash is what it was on every day. Several folios that fit move the
 * same money to the paisa: the oldest line takes the oldest. A folio's money row that a bank row took before the ledger was
 * in is taken back, unless the user kept that link; a pair the user unlinked is not made again. A pairing whose other
 * side is gone is undone: the line is the return again. Returns the lines for the import's done card and the brokers whose cash rows changed.
 */
export async function linkOvernightFoliosWithBroker(db: Db): Promise<{ lines: string[]; accounts: string[] }> {
  const accounts = await repo.listAccounts(db);
  const brokers = new Set(accounts.filter((a) => a.type === "broker").map((a) => a.id));
  const folios = new Set(accounts.filter((a) => a.type === "mf_folio_set").map((a) => a.id));
  const rawOf = (t: Transaction) => (t.raw as Record<string, unknown> | null) ?? {};
  const wasOf = (t: Transaction): { type: "INTEREST" | "FEE"; amount: string } | null => {
    const w = rawOf(t).overnightFolio as { type?: unknown; amount?: unknown } | undefined;
    return w && (w.type === "INTEREST" || w.type === "FEE") && typeof w.amount === "string" ? { type: w.type, amount: w.amount } : null;
  };
  const changed = new Set<string>();
  let txns = await repo.allTransactions(db);
  let links = await db.select().from(transferLinks);
  const linkOf = (id: string) => links.find((l) => l.outTxnId === id || l.inTxnId === id);
  const declined = (await listDeclined(db)).pairs;
  // a pairing one side of which is gone is undone
  const outs = txns.filter((t) => typeof rawOf(t).overnightPut === "string");
  const standing = new Set<string>();
  for (const r of txns) {
    const was = wasOf(r);
    if (!was) continue;
    const out = outs.find((o) => rawOf(o).overnightPut === r.id);
    if (out && linkOf(out.id) && linkOf(r.id)) {
      standing.add(out.id);
      continue;
    }
    const link = linkOf(r.id);
    // the user unlinked the money going in: the row written for it goes, so the decline is kept on the pair that stays
    if (link && out && declined.some(([from]) => from === out.id)) await declinePair(db, link.outTxnId, r.id);
    if (link) await unlinkTransfer(db, link.id);
    const { overnightFolio: _gone, ...raw } = rawOf(r);
    await repo.updateTransaction(db, r.id, { type: was.type, amount: D(was.amount), raw });
    changed.add(r.accountId);
  }
  for (const o of outs) {
    if (standing.has(o.id)) continue;
    const link = linkOf(o.id);
    if (link) await unlinkTransfer(db, link.id);
    await repo.deleteTransaction(db, o.id);
    changed.add(o.accountId);
  }
  if (folios.size === 0 || brokers.size === 0) return { lines: [], accounts: [...changed] };
  if (changed.size > 0) {
    txns = await repo.allTransactions(db);
    links = await db.select().from(transferLinks);
  }
  const linked = new Set(links.flatMap((l) => [l.outTxnId, l.inTxnId]));
  const refused = await refusedPairs(db);
  // the folio's money row a bank row took on the fund's name and the amount before the broker's ledger was in: the
  // ledger's two amounts to the paisa say more, so that link gives way, unless the user kept it
  const givesWay = new Map<string, string>();
  for (const l of links) {
    if ((l.note !== FOLIO_PURCHASE_NOTE && l.note !== FOLIO_REDEMPTION_NOTE) || (await isKeptLink(db, l))) continue;
    givesWay.set(l.outTxnId, l.id).set(l.inTxnId, l.id);
  }
  /** The money row the folio keeps for a trade, while nothing but such a link has taken it. */
  const moneyOf = (trade: Transaction) => txns.find((t) => t.accountId === trade.accountId && rawOf(t).cashless === trade.id && (!linked.has(t.id) || givesWay.has(t.id)));
  const taken = new Set<string>();
  const lines: string[] = [];
  const returns = txns
    .filter((t) => brokers.has(t.accountId) && (t.type === "INTEREST" || t.type === "FEE") && t.instrumentId === null && !linked.has(t.id) && OVERNIGHT_RETURN_RE.test(t.narration ?? ""))
    .sort((a, b) => a.tradeDate.localeCompare(b.tradeDate) || a.id.localeCompare(b.id));
  for (const r of returns) {
    const put = D((r.narration ?? "").match(OVERNIGHT_RETURN_RE)![1]!);
    const back = r.type === "INTEREST" ? put.plus(r.amount) : put.minus(r.amount);
    const found: { buy: Transaction; sale: Transaction; moneyIn: Transaction; moneyOut: Transaction }[] = [];
    for (const sale of txns) {
      if (!folios.has(sale.accountId) || sale.type !== "SELL" || !sale.instrumentId || taken.has(sale.id) || sale.currency !== r.currency) continue;
      if (sale.tradeDate > r.tradeDate || sale.tradeDate < addDays(r.tradeDate, -OVERNIGHT_FOLIO_DAYS)) continue;
      if (!sale.amount.minus(sale.fees).minus(sale.taxes).eq(back)) continue;
      const moneyOut = moneyOf(sale);
      if (!moneyOut || !moneyOut.amount.eq(back) || refused(moneyOut, r)) continue;
      for (const buy of txns) {
        if (buy.accountId !== sale.accountId || buy.type !== "BUY" || buy.instrumentId !== sale.instrumentId || taken.has(buy.id) || rawOf(buy).folio !== rawOf(sale).folio) continue;
        if (buy.tradeDate > sale.tradeDate || buy.tradeDate < addDays(sale.tradeDate, -SETTLEMENT_DAYS) || !buy.amount.plus(buy.fees).plus(buy.taxes).eq(put)) continue;
        const moneyIn = moneyOf(buy);
        if (moneyIn && moneyIn.amount.eq(put)) found.push({ buy, sale, moneyIn, moneyOut });
      }
    }
    if (found.length === 0) continue;
    // several that fit move the same money to the paisa (two equal parkings days apart): the oldest line takes the oldest
    found.sort((a, b) => a.sale.tradeDate.localeCompare(b.sale.tradeDate) || a.buy.tradeDate.localeCompare(b.buy.tradeDate) || String(rawOf(a.sale).folio ?? "").localeCompare(String(rawOf(b.sale).folio ?? "")) || a.sale.id.localeCompare(b.sale.id));
    const { buy, sale, moneyIn, moneyOut } = found[0]!;
    for (const row of [moneyIn, moneyOut]) {
      const linkId = givesWay.get(row.id);
      if (!linkId || !linked.has(row.id)) continue;
      const l = links.find((x) => x.id === linkId)!;
      await unlinkTransfer(db, l.id);
      for (const id of [l.outTxnId, l.inTxnId]) {
        linked.delete(id);
        givesWay.delete(id);
      }
    }
    await repo.updateTransaction(db, r.id, { type: "DEPOSIT", amount: back, raw: { ...rawOf(r), overnightFolio: { type: r.type, amount: r.amount.toFixed() } } });
    const out = await repo.createTransaction(db, {
      accountId: r.accountId, instrumentId: null, type: "WITHDRAWAL", tradeDate: buy.tradeDate < sale.tradeDate ? buy.tradeDate : r.tradeDate, quantity: null, price: null, amount: put, fees: ZERO, taxes: ZERO, currency: r.currency,
      narration: `Overnight liquid fund investment of ${put.toFixed(2)}: into the folio the registrar lists it in`,
      raw: { overnightPut: r.id, standsOn: r.id },
    });
    await confirmTransfer(db, { fromTxnId: out.id, toTxnId: moneyIn.id, confidence: "high", note: OVERNIGHT_FOLIO_NOTE });
    await confirmTransfer(db, { fromTxnId: moneyOut.id, toTxnId: r.id, confidence: "high", note: OVERNIGHT_FOLIO_NOTE });
    for (const id of [r.id, buy.id, sale.id, moneyIn.id, moneyOut.id]) taken.add(id);
    for (const id of [r.id, moneyIn.id, moneyOut.id]) linked.add(id);
    changed.add(r.accountId);
    lines.push(t("core.holdings.overnightFolio", { put: money(put, r.currency), bought: buy.tradeDate, back: money(back, r.currency), date: r.tradeDate }));
  }
  return { lines, accounts: [...changed] };
}

/** A bank narration that says the pension system is on the other end ("…-NPS CONTRIBUTION", "NATIONAL PENSION SYS-ENPS", "NPS TRUST", "…-PROTEAN …"). */
const PENSION_WORDS_RE = /\bE?NPS\b|NPS\s*TRUST|NPSTRUST|NATIONAL\s+PENSION|\bPROTEAN\b/i;
/** A narration that says NPS and means a school of those initials, or its fees. */
const NOT_PENSION_RE = /\bSCHOOL\b|NATIONAL\s+PUBLIC/i;
/** A standing instruction collected from the account: how a monthly contribution is taken when no narration names the scheme. */
const MANDATE_DEBIT_RE = /\bN?ACH\b|\bECS\b|\bSI\b/i;
/** Days a bank's debit runs ahead of the contribution it pays for. */
export const CONTRIBUTION_DAYS = 7;
/** What a point of presence or the gateway keeps of a contribution: 0.5% and tax, at least ₹30 and tax; so 1% of it, or ₹40 if more. */
export function contributionCharges(contribution: Dec): Dec {
  const rel = contribution.times("0.01");
  return rel.gt(40) ? rel : D(40);
}

/**
 * A pension contribution is the bank's debit that paid it. The NPS statement shows what reached the account; the bank
 * shows what left: the same, or more by what the point of presence or the payment gateway kept (₹10,000 paid, ₹9,940
 * invested; ₹5,050 paid, ₹5,000 invested). A contribution is paired with a bank debit made up to seven days before it, of
 * the contribution or more by at most `contributionCharges`: first the debits whose narration says the pension system, the
 * nearest in time and as many paired as can be; then, for a contribution no such debit fits, the one mandate collection
 * (ACH, ECS) of the contribution and a charge, from a collector that paid at least two contributions so. The
 * difference becomes the payment's fees (the bank row reads amount = the contribution, fees = the charge: the same money
 * left the bank), so the two sides carry the same amount and the charge is an expense, not money in transit. A payment whose
 * pairing is gone (an import deleted, the link removed) gets its figure back. Returns the lines for the import's done card.
 */
export async function linkPensionContributionsWithBank(db: Db): Promise<string[]> {
  const [accounts, links] = await Promise.all([repo.listAccounts(db), db.select().from(transferLinks)]);
  const pensions = new Set(accounts.filter((a) => a.type === "nps").map((a) => a.id));
  const banks = new Set(accounts.filter((a) => a.type === "bank").map((a) => a.id));
  // the links this rule made, and the user has not kept, are worked out again from the rows as they are now: a contribution
  // paired with a mandate collection takes the debit that says the pension system when that statement comes in later
  const mine: (typeof links)[number][] = [];
  const keptOfMine: (typeof links)[number][] = [];
  for (const l of links) if (l.note === PENSION_LINK_NOTE) ((await isKeptLink(db, l)) ? keptOfMine : mine).push(l);
  const remade = new Set(mine.flatMap((l) => [l.outTxnId, l.inTxnId]));
  const linked = new Set(links.flatMap((l) => [l.outTxnId, l.inTxnId]).filter((id) => !remade.has(id)));
  const rawOf = (t: Transaction) => (t.raw as Record<string, unknown> | null) ?? {};
  const txns = await repo.allTransactions(db);
  const byId = new Map(txns.map((t) => [t.id, t]));
  const refused = await refusedPairs(db);
  // what the subscriber paid in themselves: a share the statement says the employer paid never left the subscriber's bank
  const ownMoney = (t: Transaction) => {
    const employer = rawOf(t).employer;
    return typeof employer !== "string" || employer.trim() === "" || !/[1-9]/.test(employer);
  };
  const debits = txns.filter((t) => banks.has(t.accountId) && t.type === "WITHDRAWAL" && t.instrumentId === null && !linked.has(t.id));
  const contributions = txns
    .filter((t) => pensions.has(t.accountId) && t.type === "DEPOSIT" && t.instrumentId === null && !linked.has(t.id) && rawOf(t).mirrorOf === undefined && rawOf(t).cashless === undefined && ownMoney(t))
    .sort(byPrinted);
  const taken = new Set<string>();
  const pairs: { b: Transaction; c: Transaction; charge: Dec }[] = [];
  const paidBy = (b: Transaction) => b.amount.plus(b.fees);
  // nearest before the contribution first; rows of one day in the order the bank printed them
  const fitsOf = (c: Transaction) =>
    debits
      .filter((b) => {
        if (taken.has(b.id) || b.currency !== c.currency || b.tradeDate > c.tradeDate || b.tradeDate < addDays(c.tradeDate, -CONTRIBUTION_DAYS) || refused(b, c)) return false;
        return paidBy(b).gte(c.amount) && paidBy(b).minus(c.amount).lte(contributionCharges(c.amount));
      })
      .sort((a, b) => b.tradeDate.localeCompare(a.tradeDate) || byPrinted(a, b));
  const pair = (c: Transaction, b: Transaction) => {
    pairs.push({ b, c, charge: paidBy(b).minus(c.amount) });
    taken.add(b.id).add(c.id);
  };
  const saysPension = (b: Transaction) => PENSION_WORDS_RE.test(b.narration ?? "") && !NOT_PENSION_RE.test(b.narration ?? "");
  // the debits that say the pension system: nearest before the contribution first, and as many contributions paired as can
  // be (two contributions days apart each take a payment, the older payment the older contribution)
  const namedOf = (c: Transaction) => fitsOf(c).filter(saysPension);
  const chosen = largestPairing(contributions, namedOf, (b) => b.id);
  const used = new Set([...chosen.values()].map((b) => b.id));
  for (const c of contributions) {
    const b = chosen.get(c);
    if (!b) continue;
    // two of one day for different sums, and nothing else waiting for the second: which of them paid is not known
    if (namedOf(c).some((o) => o.id !== b.id && !used.has(o.id) && o.tradeDate === b.tradeDate && !paidBy(o).eq(paidBy(b)))) continue;
    pair(c, b);
  }
  // then, for a contribution nothing names, a mandate collection (ACH, ECS) of the contribution and a charge on top: the one
  // that fits and no other contribution could take, and only from a collector that paid at least two contributions so. A
  // collection of the round sum itself is as likely a fund's instalment, a premium or a loan's, however often it recurs: the
  // charge within what the pension system's gateways keep is what tells this one from those
  const collector = (b: Transaction) => `${b.accountId}|${(b.narration ?? "").toUpperCase().split(/[^A-Z0-9]+/).filter((w) => /^[A-Z]+$/.test(w)).join(" ")}`;
  const once: { c: Transaction; b: Transaction }[] = [];
  for (const c of contributions) {
    if (taken.has(c.id)) continue;
    const mandates = fitsOf(c).filter((b) => MANDATE_DEBIT_RE.test(b.narration ?? "") && !FUND_WORDS_RE.test(b.narration ?? "") && paidBy(b).gt(c.amount));
    if (mandates.length !== 1) continue;
    const others = contributions.filter((o) => o !== c && !taken.has(o.id) && fitsOf(o).some((b) => b.id === mandates[0]!.id));
    if (others.length > 0) continue;
    once.push({ c, b: mandates[0]! });
  }
  const times = new Map<string, number>();
  for (const { b } of once) times.set(collector(b), (times.get(collector(b)) ?? 0) + 1);
  // a pairing the user kept is one the collector paid: keeping one of two does not leave the other a single fit
  for (const l of keptOfMine) {
    const b = byId.get(l.outTxnId);
    if (b && MANDATE_DEBIT_RE.test(b.narration ?? "") && !saysPension(b)) times.set(collector(b), (times.get(collector(b)) ?? 0) + 1);
  }
  for (const { c, b } of once) if ((times.get(collector(b)) ?? 0) >= 2 && !taken.has(b.id) && !taken.has(c.id)) pair(c, b);

  const stands = new Set(pairs.map((p) => pairKey(p.b.id, p.c.id)));
  for (const l of mine) if (!stands.has(pairKey(l.outTxnId, l.inTxnId))) await unlinkTransfer(db, l.id);
  // a payment split for a pairing that is gone is whole again: only a pairing of this rule's (made now, or kept by the user)
  // keeps a payment split, never some other link the row has since been given
  const split = new Set([...pairs.map((p) => p.b.id), ...keptOfMine.map((l) => l.outTxnId)]);
  for (const t of txns) {
    if (typeof rawOf(t).contributionCharge !== "string" || split.has(t.id)) continue;
    const { contributionCharge: _gone, ...raw } = rawOf(t);
    await repo.updateTransaction(db, t.id, { amount: t.amount.plus(t.fees), fees: ZERO, raw });
  }
  const lines: string[] = [];
  const made = new Set(mine.map((l) => pairKey(l.outTxnId, l.inTxnId)));
  for (const { b, c, charge } of pairs) {
    if (!b.amount.eq(c.amount) || !b.fees.eq(charge)) await repo.updateTransaction(db, b.id, { amount: c.amount, fees: charge, raw: { ...rawOf(b), contributionCharge: charge.toFixed() } });
    if (made.has(pairKey(b.id, c.id))) continue;
    await confirmTransfer(db, { fromTxnId: b.id, toTxnId: c.id, confidence: "high", note: PENSION_LINK_NOTE });
    const values = { amount: money(c.amount, c.currency), date: c.tradeDate, left: b.tradeDate };
    lines.push(charge.gt(0) ? t("core.holdings.pensionContributionCharges", { ...values, charges: money(charge, b.currency) }) : t("core.holdings.pensionContribution", { ...values }));
  }
  return lines;
}

/**
 * Money swept into a broker's overnight fund in one funds statement and back in the next. The file that shows it going in
 * books it as units held at cost, a rupee each; the file that shows it back keeps what came back with its import. Once both are
 * in, each redemption takes the oldest investment still out on its day: (put in on an earlier day, within a week, back within 1% of it): the units are sold at what was put in, and the rest is
 * the fund's return, INTEREST as within one file (a FEE when less came back). Written again whenever either side changes, and
 * gone when either import is. Returns the lines for the import's done card.
 */
export async function settleOvernightFunds(db: Db): Promise<string[]> {
  return (await settleOvernight(db)).lines;
}

/** `settleOvernightFunds`, with the accounts whose cash it changed (a broker's reconstruction stands on its cash). */
export async function settleOvernight(db: Db): Promise<{ lines: string[]; accounts: string[] }> {
  const changed: string[] = [];
  const lines = await settleOvernightInto(db, changed);
  return { lines, accounts: changed };
}

async function settleOvernightInto(db: Db, changed: string[]): Promise<string[]> {
  const fund = (await repo.listInstruments(db)).find((i) => i.symbol === OVERNIGHT_FUND.symbol && i.kind === "mf");
  if (!fund) return [];
  const [accounts, batches] = await Promise.all([repo.listAccounts(db), repo.listImportBatches(db)]);
  const lines: string[] = [];
  const rawOf = (t: Transaction) => (t.raw as Record<string, unknown> | null) ?? {};
  for (const account of accounts.filter((a) => a.type === "broker")) {
    const txns = (await repo.listTransactions(db, { accountId: account.id }, { limit: 1_000_000, offset: 0 })).rows;
    const ours = txns.filter((t) => rawOf(t).overnightOf !== undefined);
    const puts = txns.filter((t) => t.type === "BUY" && t.instrumentId === fund.id && rawOf(t).overnight === "investment" && t.quantity !== null).sort((a, b) => a.tradeDate.localeCompare(b.tradeDate) || a.amount.comparedTo(b.amount));
    if (ours.length === 0 && puts.length === 0) continue;
    // the same line in two imports of one file is one line
    const backs = new Map<string, { date: IsoDate; amount: Dec }>();
    for (const b of batches) {
      if (b.accountId !== account.id || !Array.isArray(b.params.overnight)) continue;
      for (const o of b.params.overnight as Record<string, unknown>[]) if (typeof o.date === "string" && typeof o.amount === "string") backs.set(`${o.date}|${o.amount}`, { date: o.date, amount: D(o.amount) });
    }
    const taken = new Set<string>();
    const pairs: { put: Transaction; back: { date: IsoDate; amount: Dec } }[] = [];
    for (const back of [...backs.values()].sort((a, b) => a.date.localeCompare(b.date) || a.amount.comparedTo(b.amount))) {
      // never an investment of its own day, nor one a missing file's redemption belongs to (overnightReturns)
      const put = puts.find((p) => !taken.has(p.id) && overnightReturns({ date: p.tradeDate, amount: p.amount }, back));
      if (!put) continue;
      taken.add(put.id);
      pairs.push({ put, back });
    }
    const want: { type: "SELL" | "INTEREST" | "FEE"; date: IsoDate; amount: Dec; put: Transaction }[] = [];
    for (const { put, back } of pairs) {
      want.push({ type: "SELL", date: back.date, amount: put.amount, put });
      const gain = back.amount.minus(put.amount);
      if (!gain.isZero()) want.push({ type: gain.gt(0) ? "INTEREST" : "FEE", date: back.date, amount: gain.abs(), put });
    }
    const key = (type: string, date: string, amount: Dec, putId: unknown) => `${type}|${date}|${amount.toFixed()}|${String(putId)}`;
    const have = ours.map((t) => key(t.type, t.tradeDate, t.amount, rawOf(t).overnightOf)).sort();
    if (JSON.stringify(have) === JSON.stringify(want.map((w) => key(w.type, w.date, w.amount, w.put.id)).sort())) continue;
    changed.push(account.id);
    for (const t of ours) await repo.deleteTransaction(db, t.id);
    for (const w of want) {
      const sell = w.type === "SELL";
      await repo.createTransaction(db, {
        accountId: account.id,
        instrumentId: sell ? fund.id : null,
        type: w.type,
        tradeDate: w.date,
        quantity: sell ? w.put.quantity : null,
        price: sell ? D(1) : null,
        amount: w.amount,
        fees: ZERO,
        taxes: ZERO,
        currency: account.currency,
        narration: sell ? `Overnight liquid fund redemption: the ${w.put.amount.toFixed(2)} put in on ${w.put.tradeDate}` : `Overnight liquid fund redemption: return on ${w.put.amount.toFixed(2)} put in on ${w.put.tradeDate}`,
        raw: { overnightOf: w.put.id },
      });
    }
    for (const { put, back } of pairs) lines.push(t("core.holdings.overnightReturn", { put: money(put.amount, account.currency), date: put.tradeDate, back: money(back.amount, account.currency), backDate: back.date }));
    // rows written outside an import: the account's statement adjustments are sized again
    const first = [...ours.map((t) => t.tradeDate), ...want.map((w) => w.date)].sort()[0];
    if (first) await resizeAdjustments(db, account.id, first);
  }
  return lines;
}
