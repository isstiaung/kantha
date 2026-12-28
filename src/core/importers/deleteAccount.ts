// Deleting an account by hand (`account.delete`): its imports and rows go, then what stood on them. Marked from before its
// first row goes until the last of this is done, as an import deleted by hand is (deleteByHand.ts), so that a delete cut off by
// the app closing ends on the next open as the uncut delete would. The caller holds the ledger lock.

import type { Db } from "@/core/db/drizzle";
import { attributeInterestPaidToBank, holdingsOfRows, revalueAfterDeletion } from "@/core/fixedincome/payouts";
import { settlePaidOut } from "@/core/fixedincome/paidOut";
import { reconstructAfterLedgerChange } from "@/core/holdings/reconstruct";
import { linkOvernightFoliosWithBroker, linkPensionContributionsWithBank } from "@/core/holdings/settlement";
import type { IsoTimestamp } from "@/core/model/dates";
import * as repo from "@/core/repo";
import { deleteAccountWithData, rowsStandingOn, type DeleteAccountResult } from "./commit";
import { forgetAccount } from "./unfinished";
import { workedOutFromTheStart } from "./opening";

export const DELETING_ACCOUNT_KEY = "accounts.deleting";

interface DeletingAccount {
  /** The decision it is, by when it was made: another account that goes by the same name is never taken for this one. */
  recordedAt: IsoTimestamp;
  accountId: string;
  /** A decision from before rows elsewhere went with the account: they stay. */
  keepStanding: boolean;
  /** Deposits and bonds whose rows go with it: valued again afterwards. */
  holdings: string[];
  /** Other accounts whose rows stand on its rows: their adjustments, write-offs and holdings are worked out without them. */
  others: string[];
  out: boolean;
}

export async function deleteAccountByHand(db: Db, accountId: string, opts: { keepStanding: boolean; recordedAt: IsoTimestamp }): Promise<DeleteAccountResult> {
  const all = await repo.allTransactions(db);
  const own = all.filter((t) => t.accountId === accountId);
  const standing = opts.keepStanding ? [] : rowsStandingOn(all, new Set(own.map((t) => t.id))).filter((t) => t.accountId !== accountId);
  const going: DeletingAccount = {
    recordedAt: opts.recordedAt,
    accountId,
    keepStanding: opts.keepStanding,
    // their bank credits included
    holdings: await holdingsOfRows(db, [...own, ...standing]),
    others: [...new Set(standing.map((t) => t.accountId))],
    out: false,
  };
  await repo.setSetting(db, DELETING_ACCOUNT_KEY, going);
  const result = await deleteAccountWithData(db, accountId, { keepStanding: opts.keepStanding });
  await afterAccountDeleted(db, going);
  return result;
}

/** What follows from an account's going, in this order; safe to run again. */
async function afterAccountDeleted(db: Db, gone: DeletingAccount): Promise<void> {
  // a broker's holdings stand on its cash
  for (const id of gone.others) if ((await repo.getAccount(db, id))?.type === "broker") await reconstructAfterLedgerChange(db, id);
  // a pairing one side of which went with the account is undone now, not on the next open
  for (const brokerId of (await linkOvernightFoliosWithBroker(db)).accounts) await reconstructAfterLedgerChange(db, brokerId);
  await linkPensionContributionsWithBank(db);
  // a deposit or bond held there is gone with its rows: the bank credits typed as its interest are what the bank printed again
  await attributeInterestPaidToBank(db);
  await revalueAfterDeletion(db, gone.holdings);
  // no import of it is waited for any more
  await forgetAccount(db, gone.accountId);
  await repo.setSetting(db, DELETING_ACCOUNT_KEY, { ...gone, out: true } satisfies DeletingAccount);
}

/** The delete the app was closed in the middle of, taken to its end. Gives when the decision it belongs to was made, or null when none was begun. */
export async function finishAccountDelete(db: Db): Promise<IsoTimestamp | null> {
  const going = await repo.getSetting<DeletingAccount>(db, DELETING_ACCOUNT_KEY);
  if (!going) return null;
  if (!going.out) {
    if (await repo.getAccount(db, going.accountId)) await deleteAccountWithData(db, going.accountId, { keepStanding: going.keepStanding });
    // rows that stood on it may have gone before the app closed, with what follows from that still to do
    for (const id of going.others) if (await repo.getAccount(db, id)) await workedOutFromTheStart(db, id);
    await settlePaidOut(db);
    await afterAccountDeleted(db, going);
  }
  return going.recordedAt;
}
