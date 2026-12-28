// After an import: what the user used to click on every import, run by the app (Transfers' Confirm all ≥ 0.9 and Create all,
// Fixed income's Add all with the app's values, but only for the deposits whose dialog would submit unedited). Everything
// doubtful stays for the user and is listed on To settle: pairs below the bar, links that may not be between the user's
// accounts, deposits the defaults cannot fill.
//
// Import-derived, not a decision: nothing is journalled, and a replay runs it again after each import. Each step does nothing
// when nothing is left to do, so a journal that still holds the explicit Confirm all / Create all / Add all replays them
// without double effects. The caller holds the ledger lock (the import page's commit): this takes none (src/core/ledgerLock.ts).

import type { Db } from "@/core/db/drizzle";
import { adoptAllWithDefaults } from "@/core/fixedincome/adoptForm";
import { settlePaidOut } from "@/core/fixedincome/paidOut";
import { reconstructAfterLedgerChange } from "@/core/holdings/reconstruct";
import { settleCloseWriteOff } from "@/core/importers/opening";
import type { IsoDate } from "@/core/model/dates";
import * as repo from "@/core/repo";
import { t } from "@/strings";
import { autoConfirm, classifyReversals, linkInKindPurchases, mirrorAll, suggestTransfers } from "@/core/transfers";
import { AUTO_CONFIRM_SCORE, DEFAULT_FX_TOLERANCE_PCT, DEFAULT_MAX_DAYS } from "@/core/transfers/match";

/** The Transfers page's options, at their defaults. */
const OPTIONS = { maxDays: DEFAULT_MAX_DAYS, fxTolerancePct: DEFAULT_FX_TOLERANCE_PCT };

export interface AfterImportResult {
  /** False when the setting is off: nothing was done. */
  ran: boolean;
  /** Pairs Confirm all linked. */
  linked: number;
  /** Other sides Create all wrote. */
  created: number;
  /** Deposits added with the app's values (a renewal into another number counts once). */
  deposits: number;
  /** Pairs still suggested (below the bar, or sharing a leg with a better one): for the user. */
  pairsLeft: number;
  /** Deposits whose dialog would not submit unedited, and why: for the user. */
  depositsLeft: { name: string; reason: string }[];
  /** For the import's done card. */
  lines: string[];
}


export interface AfterImportInput {
  /** The account imported into; the steps themselves run across every account, as the buttons do. */
  accountId: string;
  /**
   * The day the import runs. Not read for the deposits' defaults: those (renewing once the one-year default is a month
   * behind) are read as of the last day the imported files reach (`repo.importedDataDay`), so a rebuild on another day
   * adds the same deposits.
   */
  asOf?: IsoDate;
}

/**
 * Run Confirm all (≥ 0.9), Create all and Add all (only what submits unedited), in that order, as the buttons do. The deposits
 * the app adds are remembered as its own, so a decision of the user's about one wins over it on a replay (appAdded.ts).
 */
export async function afterImport(db: Db, input: AfterImportInput): Promise<AfterImportResult> {
  const off: AfterImportResult = { ran: false, linked: 0, created: 0, deposits: 0, pairsLeft: 0, depositsLeft: [], lines: [] };
  // the user's own word, not one of the app's steps: a deposit marked paid out takes the rows a statement shows for it
  await settlePaidOut(db);
  if (!(await repo.getAppSettings(db)).autoAfterImport) return off;
  if (!(await repo.getAccount(db, input.accountId))) return off;

  // a failed payment reversed into its account moved nothing: out of the way before anything pairs it
  await classifyReversals(db);
  const confirmed = await autoConfirm(db, { ...OPTIONS, minScore: AUTO_CONFIRM_SCORE });
  // a payment to a bond or deposit platform whose holding arrived for it is that holding's purchase, not spending: linked
  // before Create all, which would otherwise give it a cash other side on the platform
  const purchases = await linkInKindPurchases(db);
  const created = await mirrorAll(db, OPTIONS);
  // a broker's holdings are reconstructed against its cash: the other sides created change it
  if (created > 0) for (const a of await repo.listAccounts(db)) if (a.type === "broker") await reconstructAfterLedgerChange(db, a.id);
  const dataDay = await repo.importedDataDay(db);
  const added = dataDay ? await adoptAllWithDefaults(db, dataDay, { skipUnfit: true, appAdded: true }) : { deposits: 0, holdings: 0, skipped: [] };
  // a step above may have written to an account that has closed: what was left on it is worked out again
  for (const a of await repo.listAccounts(db)) await settleCloseWriteOff(db, a.id);
  const pairsLeft = (await suggestTransfers(db, OPTIONS)).length;
  const depositsLeft = added.skipped ?? [];

  const lines: string[] = [];
  const did: string[] = [];
  if (confirmed.linked.length > 0) did.push(t("imports.follow.transfersLinked", { count: confirmed.linked.length }));
  if (created > 0) did.push(t("imports.follow.otherSidesCreated", { count: created }));
  if (purchases > 0) did.push(t("imports.follow.purchasesLinked", { count: purchases }));
  if (added.deposits > 0) did.push(t("imports.follow.depositsAdded", { count: added.deposits }));
  // one line for what the steps did, each thing its own sentence
  if (did.length > 0) lines.push(did.join(" "));
  if (pairsLeft > 0) lines.push(t("imports.follow.transfersLeft", { count: pairsLeft }));
  for (const d of depositsLeft) lines.push(t("imports.follow.depositLeft", { name: d.name, reason: d.reason }));
  return { ran: true, linked: confirmed.linked.length, created, deposits: added.deposits, pairsLeft, depositsLeft, lines };
}
