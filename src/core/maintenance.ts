// One-off data maintenance, run after migrations on every open. Each task is keyed by the
// rule that made it necessary and runs once per database; a fresh or reset database records them
// as done the first time through. Tasks must be idempotent and must not need the user.

import { attributeInterestPaidToBank } from "@/core/fixedincome/payouts";
import { eq } from "drizzle-orm";
import type { Db } from "@/core/db/drizzle";
import { checkpoints, importBatches } from "@/core/db/schema";
import { healDeposits, isFixedIncomeKind, priceBondsFromEvidence, rebuildAccrualPrices, termsOf } from "@/core/fixedincome";
import { today } from "@/core/model/dates";
import { kindFromIsin, rekindFundsFromEvidence } from "@/core/importers/resolve";
import { BANK_TYPE_RULES } from "@/core/importers/presets/builtin";
import { attributeReportedIncome } from "@/core/income";
import { writeOffOnClose } from "@/core/importers/opening";
import { dropMirrorsDisprovedByStatements, linkInKindPurchases } from "@/core/transfers";
import { linkFolioMoneyWithBank, linkMaturitiesPaidToBank, linkOvernightFoliosWithBroker, linkPensionContributionsWithBank, matureTreasuryBills, settleOvernight, settleRedemptionsPaidToBank } from "@/core/holdings/settlement";
import { balanceCashlessAccounts } from "@/core/holdings/cashless";
import { settleRemittances } from "@/core/transfers/remittances";
import { applyFundEvents } from "@/core/fundevents";
import { bookBondRedemptions } from "@/core/holdings/redemptions";
import { reconstructAfterLedgerChange } from "@/core/holdings/reconstruct";
import { zerodhaTradebook, tradebookTradeAtFromRaw } from "@/core/importers/zerodha/tradebook";
import { rehashStoredRows } from "@/core/importers/rehash";
import { refreshFromStoredCopies } from "@/core/importers/recorded";
import { rebuildAllStatementPrices } from "@/core/market/statementPrices";
import * as repo from "@/core/repo";
import { carriesPayoutMark, PAYOUT_PRINTED } from "@/core/fixedincome/paidToBank";
import { resizeAdjustments } from "@/core/importers/opening";
import { reclassAll } from "@/core/importers/reclass";
import { resolveInstrument, type InstrumentRef } from "@/core/decisions/refs";
import { withTerms } from "@/core/fixedincome/terms";

export const MAINTENANCE_DONE_KEY = "maintenance.done";

export interface MaintenanceTask {
  key: string;
  /** What it does, for the log line. */
  what: string;
  /** Runs on every open, not once (a deposit's rolling maturity). */
  every?: boolean;
  run: (db: Db) => Promise<void>;
}

export const MAINTENANCE_TASKS: readonly MaintenanceTask[] = [
  {
    key: "accrual-anchors",
    what: "rebuild every deposit's accrual series so it passes through the bank's printed month-end values and keeps full precision for rupee units",
    run: async (db) => {
      for (const i of await repo.listInstruments(db)) if (isFixedIncomeKind(i.kind)) await rebuildAccrualPrices(db, i);
    },
  },
  {
    key: "roll-auto-renew",
    every: true,
    what: "move each auto-renewing deposit whose term has run out into its next term and extend its accrual series",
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
    what: "price each instrument no source covers (an NPS scheme) from the NAVs and values its own statements print; an import deleted since takes its prices with it",
    run: async (db) => {
      await rebuildAllStatementPrices(db);
    },
  },
  {
    key: "drop-disproved-mirrors",
    every: true,
    what: "remove created transfer counterparts that a statement of that account covers and does not show (a mirror created after the statement that disproves it)",
    run: async (db) => {
      await dropMirrorsDisprovedByStatements(db);
    },
  },
  {
    key: "settle-redemptions",
    every: true,
    what: "pair each fund redemption with the bare bank credit that paid it, retire bonds whose principal reached the bank, and rebuild the broker's reconstruction when its cash changed",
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
    what: "write each fund event's ledger rows (payouts, side pockets, mergers), rewrite those whose event or ledger changed, and remove the rows of events that are gone",
    run: async (db) => {
      await applyFundEvents(db);
    },
  },
  {
    key: "cashless-accounts",
    every: true,
    what: "an account that holds things, not money (gold in a locker), keeps no cash: each purchase gets the money arriving from outside, each sale the proceeds leaving",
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
    what: "a bank's outward remittance's charge is a fee; a deposit an earlier version made from a remittance unasked becomes the owner's chosen other side if they linked it, else goes (declined where they rejected it)",
    run: async (db) => {
      await settleRemittances(db);
    },
  },
  {
    key: "close-dated-accounts",
    every: true,
    what: "an account with a closing date that has passed is closed: its status follows and the balance still on its ledger is written off the next day",
    run: async (db) => {
      const asOf = today();
      for (const a of await repo.listAccounts(db)) {
        if (!a.closedAt || a.closedAt > asOf) continue;
        if (a.status !== "closed") await repo.updateAccount(db, a.id, { status: "closed" });
        await writeOffOnClose(db, a.id, a.closedAt);
      }
    },
  },
  {
    key: "retype-tax-payments",
    what: "a GST or income-tax challan paid from a bank account and imported as a fee (the fee rule's GST) becomes a withdrawal: money leaving, not a charge of the account",
    run: async (db) => {
      const banks = new Set((await repo.listAccounts(db)).filter((a) => a.type === "bank").map((a) => a.id));
      const rule = BANK_TYPE_RULES.find((r) => r.type === "WITHDRAWAL" && r.direction === "debit");
      if (!rule) return;
      const re = new RegExp(rule.pattern, "i");
      for (const t of await repo.allTransactions(db)) if (banks.has(t.accountId) && t.type === "FEE" && t.instrumentId === null && re.test(t.narration ?? "")) await repo.updateTransaction(db, t.id, { type: "WITHDRAWAL" });
    },
  },
  {
    key: "match-income",
    every: true,
    what: "match reported dividends and interest to bank credits under the current rules (several lines in one credit, rupee rounding, relative TDS tolerance), so data imported before a rule improved gets it too",
    run: async (db) => {
      await attributeReportedIncome(db);
    },
  },
  {
    key: "saved-terms-confirmed",
    what: "take the (assumed) marks off the terms of each deposit or bond the user has saved through the form: what was saved is confirmed, changed or not",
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
    what: "value each deposit known only by its current term on the path from what was paid in to the term's principal for the days before the term, where it stood at its old cost",
    run: async (db) => {
      for (const i of await repo.listInstruments(db)) if (isFixedIncomeKind(i.kind)) await rebuildAccrualPrices(db, i);
    },
  },
  {
    key: "accrual-purchase-yield-and-printed-path",
    what: "value each bond bought above or below face at the yield it was bought at, and each renewed deposit's days before its term through every value the bank printed (38a)",
    run: async (db) => {
      for (const i of await repo.listInstruments(db)) if (isFixedIncomeKind(i.kind)) await rebuildAccrualPrices(db, i);
    },
  },
  {
    key: "deposit-payouts",
    every: true,
    what: "type the bank credits that are a payout deposit's interest, and undo those that no longer follow from the deposits and their terms",
    run: async (db) => {
      await attributeInterestPaidToBank(db);
    },
  },
  {
    key: "printed-cash-resize",
    what: "size each bank account's statement-gap adjustments again from its first credit typed as a deposit's interest: an earlier version gave such a row its printed cash back without sizing them again",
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
    what: "bring every deposit up to its bank's convention and figures: link late bookings, split renewals, settle closed rates, derive bond terms, rebuild the series",
    run: async (db) => {
      await healDeposits(db);
    },
  },
  {
    key: "rekind-isin",
    what: "re-read the kind of instruments created from an ISIN by an earlier version: a government security whose symbol or name does not say SGB, or a debenture ISIN (type code 07/08), becomes a bond",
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
    what: "a fund held in demat that the app took for an exchange-traded fund from its ISIN becomes a fund where the ledger says it is one (a row of the broker's MF segment or of a fund statement, or a scheme name with a plan or an option), unless the user set its kind; its exchange prices go so its NAV is fetched",
    run: async (db) => {
      await rekindFundsFromEvidence(db);
    },
  },
  {
    key: "trade-times",
    what: "give tradebook fills imported by an earlier version the execution time their row carries, so a day's fills are matched to lots in the order they happened, as a fresh import does",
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
    what: "rewrite each imported row's dedupe hash under the current identity (the row's direction for its type, one key for the sources that read the same cash statement), so files already imported keep deduping after a type rule changes or through the other importer",
    run: async (db) => {
      await rehashStoredRows(db);
    },
  },
  {
    key: "rehash-zerodha-account-lines",
    what: "rewrite the hash of Zerodha's account lines (the Tax P&L's \"Other Debits and Credits\", the funds statement's charges) under the key they now share, and funds-statement rows without their running balance, so a funds statement imported after the Tax P&L adds each charge once",
    run: async (db) => {
      await rehashStoredRows(db);
    },
  },
  {
    key: "rehash-balance-identity",
    what: "rewrite the hash of each imported row that prints a running balance without its narration (same day, direction, amount and balance = same row), so a second download of a statement worded differently adds nothing twice; a row an earlier version booked twice stays until the data is rebuilt (Start over)",
    run: async (db) => {
      await rehashStoredRows(db);
    },
  },
  {
    key: "pension-statement-covers",
    what: "a pension statement imported before it said what it covers gets its year: from the 1 April on or before its first line to its closing balances, so the months between contributions are not shown as gaps",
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
    what: "link bank payments to the platform purchases they paid for, by the rule imports follow now (the platform's name printed as two words, or an exact amount through a payment gateway), unless linking after an import is turned off",
    run: async (db) => {
      if ((await repo.getAppSettings(db)).autoAfterImport) await linkInKindPurchases(db);
    },
  },
  {
    key: "holding-classes",
    what: "give gold, silver, liquid and debt funds, and each pension scheme, the class their names say, where the app had taken them for shares; a class set by hand stays",
    run: reclassAll,
  },
  {
    key: "recorded-coverage-from-stored-copies",
    every: true,
    what: "read each import's kept copy of its file once (again whenever a reader learns to record more) and record what its reader records today of the days the file covers (its printed period, the period above its rows, its first and last days), its rows untouched, so a file imported before its reader read its period is not shown as a gap",
    run: async (db) => {
      await refreshFromStoredCopies(db);
    },
  },
];

/** The tasks that failed on the last open, with why: shown on Settings; a one-off that failed runs again on the next open. */
export const MAINTENANCE_FAILED_KEY = "maintenance.failed";

/**
 * Run the tasks not yet recorded as done; returns the keys that ran. Each task stands alone: one that throws on data it
 * cannot handle is recorded with its reason and the open goes on, with the tasks after it; a one-off that failed is not marked
 * done, so the next open tries it again.
 */
export async function runMaintenance(db: Db, tasks: readonly MaintenanceTask[] = MAINTENANCE_TASKS): Promise<string[]> {
  const done = new Set((await repo.getSetting<string[]>(db, MAINTENANCE_DONE_KEY)) ?? []);
  const ran: string[] = [];
  const failed: Record<string, string> = {};
  for (const t of tasks) {
    if (!t.every && done.has(t.key)) continue;
    try {
      await t.run(db);
    } catch (e) {
      failed[t.key] = `${t.what}: ${e instanceof Error ? e.message : String(e)}`;
      continue;
    }
    if (t.every) continue; // housekeeping every open; not a one-off worth logging
    done.add(t.key);
    await repo.setSetting(db, MAINTENANCE_DONE_KEY, [...done]);
    ran.push(t.key);
  }
  await repo.setSetting(db, MAINTENANCE_FAILED_KEY, failed);
  return ran;
}
