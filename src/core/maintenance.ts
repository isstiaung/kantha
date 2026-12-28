// One-off data maintenance, run after migrations on every open. Each task is keyed by the
// rule that made it necessary and runs once per database; a fresh or reset database records them
// as done the first time through. Tasks must be idempotent and must not need the user.

import { attributeInterestPaidToBank } from "@/core/fixedincome/payouts";
import { eq } from "drizzle-orm";
import type { Db } from "@/core/db/drizzle";
import { checkpoints, importBatches } from "@/core/db/schema";
import { healDeposits, isFixedIncomeKind, priceBondsFromEvidence, rebuildAccrualPrices, termsOf } from "@/core/fixedincome";
import { closeState } from "@/core/model/closeState";
import { today } from "@/core/model/dates";
import { kindFromIsin, rekindFundsFromEvidence } from "@/core/importers/resolve";
import { BANK_TYPE_RULES } from "@/core/importers/presets/builtin";
import { attributeReportedIncome } from "@/core/income";
import { writeOffOnClose } from "@/core/importers/opening";
import { dropMirrorsAfterClosing, dropMirrorsDisprovedByStatements, linkInKindPurchases } from "@/core/transfers";
import { linkFolioMoneyWithBank, linkMaturitiesPaidToBank, linkOvernightFoliosWithBroker, linkPensionContributionsWithBank, matureTreasuryBills, settleOvernight, settleRedemptionsPaidToBank } from "@/core/holdings/settlement";
import { balanceCashlessAccounts } from "@/core/holdings/cashless";
import { settleRemittances } from "@/core/transfers/remittances";
import { applyFundEvents } from "@/core/fundevents";
import { bookBondRedemptions } from "@/core/holdings/redemptions";
import { reconstructAfterLedgerChange } from "@/core/holdings/reconstruct";
import { zerodhaTradebook, tradebookTradeAtFromRaw } from "@/core/importers/zerodha/tradebook";
import { rehashStoredRows } from "@/core/importers/rehash";
import { finishImports } from "@/core/importers/finishImports";
import { refreshFromStoredCopies } from "@/core/importers/recorded";
import { rebuildAllStatementPrices } from "@/core/market/statementPrices";
import * as repo from "@/core/repo";
import { t } from "@/strings";
import { carriesPayoutMark, PAYOUT_PRINTED } from "@/core/fixedincome/paidToBank";
import { resizeAdjustments } from "@/core/importers/opening";
import { reclassAll } from "@/core/importers/reclass";
import { finishCutShortDecisions } from "@/core/decisions/journal";
import { resolveInstrument, type InstrumentRef } from "@/core/decisions/refs";
import { withTerms } from "@/core/fixedincome/terms";
import { paidToSomebody } from "@/core/spending/party";

export const MAINTENANCE_DONE_KEY = "maintenance.done";

export interface MaintenanceTask {
  key: string;
  /** What it does, in the words Settings shows when it could not run; the line above each is the rule in the code's own terms. */
  readonly what: string;
  /** Runs on every open, not once (a deposit's rolling maturity). */
  every?: boolean;
  run: (db: Db) => Promise<void>;
}

/** A bank row imported as a fee that the tax-challan rule of today reads as a payment to the government becomes a withdrawal. */
async function retypeTaxPayments(db: Db): Promise<void> {
  const banks = new Set((await repo.listAccounts(db)).filter((a) => a.type === "bank").map((a) => a.id));
  const rule = BANK_TYPE_RULES.find((r) => r.type === "WITHDRAWAL" && r.direction === "debit");
  if (!rule) return;
  const re = new RegExp(rule.pattern, "i");
  for (const t of await repo.allTransactions(db)) if (banks.has(t.accountId) && t.type === "FEE" && t.instrumentId === null && re.test(t.narration ?? "")) await repo.updateTransaction(db, t.id, { type: "WITHDRAWAL" });
}

export const MAINTENANCE_TASKS: readonly MaintenanceTask[] = [
  {
    key: "finish-imports",
    every: true,
    // first, before anything reads the ledger: an import cut off by the app closing is undone, or the steps that follow it are run
    get what() {
      return t("settings.maintenance.tasks.unfinishedImports");
    },
    run: finishImports,
  },
  {
    key: "finish-decisions",
    every: true,
    // a decision the app was closed in the middle of, safe to apply twice, is finished before the user can choose anything newer
    get what() {
      return t("settings.maintenance.tasks.unfinishedDecisions");
    },
    run: finishCutShortDecisions,
  },
  {
    key: "accrual-anchors",
    // rebuild every deposit's accrual series so it passes through the bank's printed month-end values and keeps full precision for rupee units
    get what() {
      return t("settings.maintenance.tasks.depositValues");
    },
    run: async (db) => {
      for (const i of await repo.listInstruments(db)) if (isFixedIncomeKind(i.kind)) await rebuildAccrualPrices(db, i);
    },
  },
  {
    key: "roll-auto-renew",
    every: true,
    // move each auto-renewing deposit whose term has run out into its next term and extend its accrual series
    get what() {
      return t("settings.maintenance.tasks.renewDeposits");
    },
    run: async (db) => {
      const asOf = today();
      for (const i of await repo.listInstruments(db)) {
        const t = isFixedIncomeKind(i.kind) ? termsOf(i) : null;
        if (t?.autoRenew && t.maturityDate <= asOf) await rebuildAccrualPrices(db, i, asOf);
      }
    },
  },
  {
    key: "statement-prices",
    every: true,
    // price each instrument no source covers (an NPS scheme) from the NAVs and values its own statements print; an import deleted since takes its prices with it
    get what() {
      return t("settings.maintenance.tasks.statementPrices");
    },
    run: async (db) => {
      await rebuildAllStatementPrices(db);
    },
  },
  {
    key: "drop-disproved-mirrors",
    every: true,
    // remove created transfer counterparts that a statement of that account covers and does not show (a mirror created after the statement that disproves it)
    get what() {
      return t("settings.maintenance.tasks.disprovedOtherSides");
    },
    run: async (db) => {
      await dropMirrorsDisprovedByStatements(db);
    },
  },
  {
    key: "settle-redemptions",
    every: true,
    // pair each fund redemption with the bare bank credit that paid it, retire bonds whose principal reached the bank, and rebuild the broker's reconstruction when its cash changed
    get what() {
      return t("settings.maintenance.tasks.redemptions");
    },
    run: async (db) => {
      // money back from the overnight fund in a later file than it went in; an import deleted since takes its return with it
      const o = await settleOvernight(db);
      const r = await settleRedemptionsPaidToBank(db);
      for (const accountId of new Set([...o.accounts, ...r.accounts])) await reconstructAfterLedgerChange(db, accountId);
      const b = await bookBondRedemptions(db);
      for (const accountId of b.accounts) await reconstructAfterLedgerChange(db, accountId);
      // a T-bill whose maturity day has passed since the last import has matured
      await matureTreasuryBills(db);
      await linkMaturitiesPaidToBank(db);
      // bonds the reconstruction or a redemption changed are priced from their evidence
      await priceBondsFromEvidence(db);
    },
  },
  {
    key: "fund-events",
    every: true,
    // write each fund event's ledger rows (payouts, side pockets, mergers), rewrite those whose event or ledger changed, and remove the rows of events that are gone
    get what() {
      return t("settings.maintenance.tasks.fundEvents");
    },
    run: async (db) => {
      await applyFundEvents(db);
    },
  },
  {
    key: "cashless-accounts",
    every: true,
    // an account that holds things, not money (gold in a locker), keeps no cash: each purchase gets the money arriving from outside, each sale the proceeds leaving
    get what() {
      return t("settings.maintenance.tasks.accountsWithoutCash");
    },
    run: async (db) => {
      await balanceCashlessAccounts(db);
      // a broker's overnight parking the registrar lists as a folio is one thing
      for (const brokerId of (await linkOvernightFoliosWithBroker(db)).accounts) await reconstructAfterLedgerChange(db, brokerId);
      // a folio's purchases and redemptions are the bank's own debits and credits
      await linkFolioMoneyWithBank(db);
      // a pension contribution is the bank's debit that paid it
      await linkPensionContributionsWithBank(db);
    },
  },
  {
    key: "remittances",
    every: true,
    // a bank's outward remittance's charge is a fee; a deposit an earlier version made from a remittance unasked becomes the owner's chosen other side if they linked it, else goes (declined where they rejected it)
    get what() {
      return t("settings.maintenance.tasks.remittances");
    },
    run: async (db) => {
      await settleRemittances(db);
    },
  },
  {
    key: "close-dated-accounts",
    every: true,
    // an account with a closing date that has passed is closed: its status follows and the balance still on its ledger is written off the next day
    get what() {
      return t("settings.maintenance.tasks.closeAccounts");
    },
    run: async (db) => {
      const asOf = today();
      for (const a of await repo.listAccounts(db)) {
        const state = closeState(a.status, a.closedAt, asOf);
        if (state.k !== "closed" || state.on > asOf) continue;
        if (a.status !== "closed") {
          await repo.updateAccount(db, a.id, { status: "closed" });
          await dropMirrorsAfterClosing(db, a.id);
        }
        await writeOffOnClose(db, a.id, state.on);
      }
    },
  },
  {
    key: "retype-tax-payments",
    // a GST or income-tax challan paid from a bank account and imported as a fee (the fee rule's GST) becomes a withdrawal: money leaving, not a charge of the account
    get what() {
      return t("settings.maintenance.tasks.taxPayments");
    },
    run: retypeTaxPayments,
  },
  {
    key: "retype-tax-payments-cin",
    // the same, for a GST challan paid by net banking: its line has "GST/" and the challan's identification number, which the rule did not read before
    get what() {
      return t("settings.maintenance.tasks.taxPayments");
    },
    run: retypeTaxPayments,
  },
  {
    key: "retype-payments-typed-as-fees",
    // a bank row imported as a fee because of a word in it ("charge", "fees"), whose line is a transfer that names the other side (UPI, IMPS, NEFT to somebody), becomes what an import makes it now: a payment to them. Rows the app typed for a reason of its own (a remittance's charge), rows entered by hand and the bank's own charge lines stay
    get what() {
      return t("settings.maintenance.tasks.paymentsTypedAsFees");
    },
    run: async (db) => {
      const banks = new Set((await repo.listAccounts(db)).filter((a) => a.type === "bank").map((a) => a.id));
      const debit = BANK_TYPE_RULES.filter((r) => r.direction !== "credit").map((r) => ({ type: r.type, re: new RegExp(r.pattern, r.flags ?? "i") }));
      for (const t of await repo.allTransactions(db)) {
        if (!banks.has(t.accountId) || t.type !== "FEE" || t.instrumentId !== null || t.importBatchId === null) continue;
        if (((t.raw as Record<string, unknown> | null) ?? {}).remittanceCharge !== undefined) continue;
        const n = t.narration ?? "";
        // only what the fee rules themselves typed, and only where the line names somebody
        if (debit.find((r) => r.re.test(n))?.type !== "FEE" || !paidToSomebody(n)) continue;
        await repo.updateTransaction(db, t.id, { type: debit.find((r) => r.type !== "FEE" && r.re.test(n))?.type ?? "WITHDRAWAL" });
      }
    },
  },
  {
    key: "match-income",
    every: true,
    // match reported dividends and interest to bank credits under the current rules (several lines in one credit, rupee rounding, relative TDS tolerance), so data imported before a rule improved gets it too; then the coupons no report lists that repeat a known one, which is also what brings a database made before that rule up to it
    get what() {
      return t("settings.maintenance.tasks.reportedIncome");
    },
    run: async (db) => {
      await attributeReportedIncome(db);
    },
  },
  {
    key: "saved-terms-confirmed",
    // take the (assumed) marks off the terms of each deposit or bond the user has saved through the form: what was saved is confirmed, changed or not
    get what() {
      return t("settings.maintenance.tasks.savedTerms");
    },
    run: async (db) => {
      for (const d of await repo.listDecisions(db)) {
        if (d.kind !== "fixedIncome.update" || d.status !== "applied") continue;
        const found = await resolveInstrument(db, (d.payload as { instrument: InstrumentRef }).instrument);
        const instrument = "found" in found ? found.found : null;
        const terms = instrument ? termsOf(instrument) : null;
        if (!instrument || !terms?.assumed) continue;
        const { assumed: _marks, ...confirmed } = terms;
        await rebuildAccrualPrices(db, await repo.updateInstrument(db, instrument.id, { identifiers: withTerms(instrument.identifiers, confirmed) }));
      }
    },
  },
  {
    key: "accrual-before-term",
    // value each deposit known only by its current term on the path from what was paid in to the term's principal for the days before the term, where it stood at its old cost
    get what() {
      return t("settings.maintenance.tasks.depositsBeforeTerm");
    },
    run: async (db) => {
      for (const i of await repo.listInstruments(db)) if (isFixedIncomeKind(i.kind)) await rebuildAccrualPrices(db, i);
    },
  },
  {
    key: "accrual-purchase-yield-and-printed-path",
    // value each bond bought above or below face at the yield it was bought at, and each renewed deposit's days before its term through every value the bank printed
    get what() {
      return t("settings.maintenance.tasks.bondsAtPurchaseYield");
    },
    run: async (db) => {
      for (const i of await repo.listInstruments(db)) if (isFixedIncomeKind(i.kind)) await rebuildAccrualPrices(db, i);
    },
  },
  {
    key: "deposit-payouts",
    every: true,
    // type the bank credits that are a payout deposit's interest, and undo those that no longer follow from the deposits and their terms
    get what() {
      return t("settings.maintenance.tasks.depositPayouts");
    },
    run: async (db) => {
      await attributeInterestPaidToBank(db);
    },
  },
  {
    key: "printed-cash-resize",
    // size each bank account's statement-gap adjustments again from its first credit typed as a deposit's interest: an earlier version gave such a row its printed cash back without sizing them again
    get what() {
      return t("settings.maintenance.tasks.balanceAdjustments");
    },
    run: async (db) => {
      const first = new Map<string, string>();
      for (const t of await repo.allTransactions(db)) {
        const raw = (t.raw as Record<string, unknown> | null) ?? {};
        if (!carriesPayoutMark(t) && raw[PAYOUT_PRINTED] === undefined) continue;
        const was = first.get(t.accountId);
        if (!was || t.tradeDate < was) first.set(t.accountId, t.tradeDate);
      }
      for (const [accountId, from] of first) await resizeAdjustments(db, accountId, from);
    },
  },
  {
    key: "deposit-exactness",
    // bring every deposit up to its bank's convention and figures: link late bookings, split renewals, settle closed rates, derive bond terms, rebuild the series
    get what() {
      return t("settings.maintenance.tasks.depositConventions");
    },
    run: async (db) => {
      await healDeposits(db);
    },
  },
  {
    key: "rekind-isin",
    // re-read the kind of instruments created from an ISIN by an earlier version: a government security whose symbol or name does not say SGB, or a debenture ISIN (type code 07/08), becomes a bond
    get what() {
      return t("settings.maintenance.tasks.kindFromIsin");
    },
    run: async (db) => {
      for (const i of await repo.listInstruments(db)) {
        if (!i.isin || (i.kind !== "sgb" && i.kind !== "equity")) continue;
        const kind = kindFromIsin(i.isin, { traded: true, ...(i.symbol ? { symbol: i.symbol } : {}), name: i.name });
        if (kind === "bond") await repo.updateInstrument(db, i.id, { kind: "bond", assetClass: "debt", subClass: "Bonds" });
      }
    },
  },
  {
    key: "rekind-demat-funds",
    // a fund held in demat that the app took for an exchange-traded fund from its ISIN becomes a fund where the ledger says it is one (a row of the broker's MF segment or of a fund statement, or a scheme name with a plan or an option), unless the user set its kind; its exchange prices go so its NAV is fetched
    get what() {
      return t("settings.maintenance.tasks.fundsInDemat");
    },
    run: async (db) => {
      await rekindFundsFromEvidence(db);
    },
  },
  {
    key: "trade-times",
    // give tradebook fills imported by an earlier version the execution time their row carries, so a day's fills are matched to lots in the order they happened, as a fresh import does
    get what() {
      return t("settings.maintenance.tasks.tradeTimes");
    },
    run: async (db) => {
      const batches = new Set((await repo.listImportBatches(db)).filter((b) => b.source === zerodhaTradebook.id).map((b) => b.id));
      for (const t of await repo.allTransactions(db)) {
        if (t.tradeAt !== null || t.importBatchId === null || !batches.has(t.importBatchId)) continue;
        const tradeAt = tradebookTradeAtFromRaw(t.raw, t.tradeDate);
        if (tradeAt) await repo.updateTransaction(db, t.id, { tradeAt });
      }
    },
  },
  {
    key: "rehash-direction-identity",
    // rewrite each imported row's dedupe hash under the current identity (the row's direction for its type, one key for the sources that read the same cash statement), so files already imported keep deduping after a type rule changes or through the other importer
    get what() {
      return t("settings.maintenance.tasks.recogniseByDirection");
    },
    run: async (db) => {
      await rehashStoredRows(db);
    },
  },
  {
    key: "rehash-zerodha-account-lines",
    // rewrite the hash of Zerodha's account lines (the Tax P&L's "Other Debits and Credits", the funds statement's charges) under the key they now share, and funds-statement rows without their running balance, so a funds statement imported after the Tax P&L adds each charge once
    get what() {
      return t("settings.maintenance.tasks.recogniseZerodhaCharges");
    },
    run: async (db) => {
      await rehashStoredRows(db);
    },
  },
  {
    key: "rehash-balance-identity",
    // rewrite the hash of each imported row that prints a running balance without its narration (same day, direction, amount and balance = same row), so a second download of a statement worded differently adds nothing twice; a row an earlier version booked twice stays until the data is rebuilt (Start over)
    get what() {
      return t("settings.maintenance.tasks.recogniseByBalance");
    },
    run: async (db) => {
      await rehashStoredRows(db);
    },
  },
  {
    key: "pension-statement-covers",
    // a pension statement imported before it said what it covers gets its year: from the 1 April on or before its first line to its closing balances, so the months between contributions are not shown as gaps
    get what() {
      return t("settings.maintenance.tasks.pensionStatementYear");
    },
    run: async (db) => {
      const cps = await db.select({ batch: checkpoints.importBatchId, date: checkpoints.date }).from(checkpoints);
      for (const b of await repo.listImportBatches(db)) {
        const span = b.params.span as { from?: string; to?: string } | undefined;
        if (b.source !== "nps_cra_statement" || b.params.covers !== undefined || !span?.from || !span.to) continue;
        const year = Number(span.from.slice(0, 4)) - (span.from.slice(5) < "04-01" ? 1 : 0);
        const closes = cps.filter((c) => c.batch === b.id).map((c) => c.date).sort().at(-1);
        const to = closes && closes > span.to ? closes : span.to;
        await db.update(importBatches).set({ params: { ...b.params, covers: { from: `${year}-04-01`, to } } }).where(eq(importBatches.id, b.id));
      }
    },
  },
  {
    key: "platform-purchases",
    // link bank payments to the platform purchases they paid for, by the rule imports follow now (the platform's name printed as two words, or an exact amount through a payment gateway), unless linking after an import is turned off
    get what() {
      return t("settings.maintenance.tasks.platformPurchases");
    },
    run: async (db) => {
      if ((await repo.getAppSettings(db)).autoAfterImport) await linkInKindPurchases(db);
    },
  },
  {
    key: "holding-classes",
    // give gold, silver, liquid and debt funds, and each pension scheme, the class their names say, where the app had taken them for shares; a class set by hand stays
    get what() {
      return t("settings.maintenance.tasks.assetClassFromName");
    },
    run: reclassAll,
  },
  {
    key: "recorded-coverage-from-stored-copies",
    every: true,
    // read each import's kept copy of its file once (again whenever a reader learns to record more) and record what its reader records today of the days the file covers (its printed period, the period above its rows, its first and last days), its rows untouched, so a file imported before its reader read its period is not shown as a gap
    get what() {
      return t("settings.maintenance.tasks.statementCoverage");
    },
    run: async (db) => {
      await refreshFromStoredCopies(db);
    },
  },
  {
    key: "bond-face-value-prints",
    // value each bond again without taking a depository's face-value line (face × units, what it prints for a debenture with no market price) for a market value: the series bought at its yield carries on through that day
    get what() {
      return t("settings.maintenance.tasks.bondFaceValuePrints");
    },
    run: async (db) => {
      for (const i of await repo.listInstruments(db)) if ((i.kind === "bond" || i.kind === "sdi") && termsOf(i)) await rebuildAccrualPrices(db, i);
    },
  },
];

/** The tasks that failed on the last open, with why: shown on Settings; a one-off that failed runs again on the next open. */
export const MAINTENANCE_FAILED_KEY = "maintenance.failed";

/** A task's name: earlier versions wrote a number after it ("trade-times-12"), and one done then is done. */
const nameOf = (key: string): string => key.replace(/-d\d+$/, "");

/**
 * Run the tasks not yet recorded as done; returns the keys that ran. Each task stands alone: one that throws on data it
 * cannot handle is recorded with its reason and the open goes on, with the tasks after it; a one-off that failed is not marked
 * done, so the next open tries it again.
 */
export async function runMaintenance(db: Db, tasks: readonly MaintenanceTask[] = MAINTENANCE_TASKS): Promise<string[]> {
  const recorded = (await repo.getSetting<string[]>(db, MAINTENANCE_DONE_KEY)) ?? [];
  const done = new Set(recorded.map(nameOf));
  const ran: string[] = [];
  const failed: Record<string, string> = {};
  for (const task of tasks) {
    if (!task.every && done.has(task.key)) continue;
    try {
      await task.run(db);
    } catch (e) {
      failed[task.key] = t("settings.maintenance.failed", { what: task.what, why: e instanceof Error ? e.message : String(e) });
      continue;
    }
    if (task.every) continue; // housekeeping every open; not a one-off worth logging
    ran.push(task.key);
    await repo.setSetting(db, MAINTENANCE_DONE_KEY, [...recorded, ...ran]);
  }
  await repo.setSetting(db, MAINTENANCE_FAILED_KEY, failed);
  return ran;
}
