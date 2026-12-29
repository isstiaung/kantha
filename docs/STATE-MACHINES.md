# States

What can be in progress in the app, which states a thing can be in, and how it recovers when it is interrupted. States that are worked out on
every read are marked *derived*; the others are stored. The tests of these rules are named `*.statemachine.test.ts`, or sit beside the file named.

## Saving a decision

`src/core/decisions/journal.ts`, one row per decision: `applying` · `applied` · `waiting` · `failed`.

- A click is written as `applying`, applied, then marked `applied`. If a step fails, nothing of it stays, the row included.
- Each row a decision writes is noted first, in the same transaction, in `decision_undo` (`src/core/db/whole.ts`). If the app closes part-way, the next
  open takes back what was written and applies the decision. If taking back fails, the decision stays `applying`, the app says so, and nothing else
  may write to the ledger until it is put right.
- A setup file loads into an empty journal, as `waiting`. A waiting decision is applied once the statement files it rests on are imported, in the
  order the decisions were made. One that waits holds back the later ones, except goals, targets and tax settings, which wait only behind an
  earlier one about the same thing.
- A decision that fails is reported and does not hold back the rest. Only kinds that are safe to apply twice are tried again by themselves.

## Importing

**One file into one account** (`src/core/importers/commit.ts`): not there · committed · superseded, by a report that covers its period · deleted.
The same file is never booked twice. Holdings worked out from a tradebook hang off their account, and are worked out again when its statements change.

**An import under way** (`src/core/importers/unfinished.ts`, a note in the database):

| Note | From | Until |
|---|---|---|
| writing | before the first row | the rows are in, or the import is undone |
| due | the rows are in | the follow-ups of its accounts are done |
| removing | before the first row of a deleted or replaced import goes | its last step |
| rebuilding | holdings are being worked out again | they are in |

When the app opens, `finishImports` undoes what was being written, finishes what was being removed, and runs the follow-ups that are due. Each part
clears its own note, so closing the app again resumes there. An account being deleted has a mark of its own and is finished in the same way.

**A folder** (`src/core/importers/folder.ts`): each file is new · imported · overlapping · nothing new · unreadable · without an account · skipped. Only
new ones run: running → done · skipped · failed. Steps that need every file, such as matching transfers and adding deposits, run once at the end,
and so do the waiting decisions. If the data is replaced meanwhile, the run stops.

**The folder screen** (`src/features/import/folderScreen.ts`): reading → planned → running → ran. A choice about a file plans again. Each reading has a
number, and answers to an earlier one are dropped.

## Who may write

- **Ledger lock** (`src/core/ledgerLock.ts`): first come, first served, and not re-entrant. Whoever takes it finds nothing half made.
- **Journal queue** (`journal.ts`): one decision at a time.
- **Price refresh** (`src/core/market/autofetch.ts`): idle → queued or running → settled, with a report or an error. Replacing the data drops queued ones.
- **Jobs** (`src/app/jobs.ts`): one long job at a time. While one runs, leaving its page and locking the app wait.

The order is always price refresh, ledger, journal.

## Transfers

`src/core/transfers/index.ts`. A pair of rows: suggested (*derived*) · rejected · linked · kept · declined. A row is in one link at most.

- Rejected, kept and declined pairs are remembered by what the rows are, not by their ids, so importing the same file again keeps the answer.
- An other side the app created lives and dies with its link. It follows its row when that is edited, gives way to the real row when the other
  account's statement comes in, and goes when that statement covers the day and does not show it.
- When the money on either side of a link changes, the pair is judged again.

## Deposits and holdings

**A deposit found in bank rows** (`src/core/fixedincome/scan.ts`): offered · ignored · added.

**A deposit's life** (*derived*, `src/core/fixedincome/life.ts`): upcoming → running → matured and unpaid → closed. A part repaid shows as such.
Renewal brings it back to running. If the bank credit that closed it is deleted, it is matured and unpaid again.

**What a holding is valued by** (*derived*, `valuedBy` in `src/core/engine/valuation.ts`): price · valuation · accrual · cost · none, with a date and
whether it is old. Every page reads this one answer.

**An account** (*derived* from its status and closing date, `src/core/model/closeState.ts`): open · dormant · closing on a day ahead · closed on a day ·
closed with no day known. Opening it again takes back what closing wrote off.

## To settle

`src/core/settle/state.ts`. An item: open · accepted · reopened, when what the acceptance rested on has moved · settled, and listed for 30 days.

- An acceptance is dropped only after its item has stayed settled for those 30 days, so a page read during an import cannot lose it.

**A source** (*derived*, `src/core/settle/stage.ts`): unused · hinted at by a payment · account only · cash only · in.

## Start over, restore, rebuild

**Start over** deletes everything in one transaction. **Restoring** asks for the backup's password first, when it has one, and holds nothing while it waits;
from there it either replaces the data or changes nothing.

**A rebuild** (`src/core/rebuild/unfinished.ts`) keeps a note of the stage to go on from:

| Note | Going on does |
|---|---|
| load | puts the saved decisions in, then all below |
| import | imports what is not in yet, then all below |
| prices | refreshes prices, then compares |
| compare | compares with the results saved at the start |

The first note is written in the same transaction as the deletion, so the data is never gone without one. While there is a note, no new rebuild starts.

## When the app opens

`src/core/maintenance.ts` runs its tasks in order. Some run once, and are recorded when done; the others run each time. One that fails is shown in
Settings and does not stop the rest, and a one-off is tried again at the next open.

## The window

- **App lock** (`src/platform/vault.ts`): none · locked · unlocked · damaged. The pages exist only in none and unlocked.
- **Second copy** (`src-tauri/src/vault.rs`): one copy of the app at a time may open a data folder. Another opens nothing and says so.
- **Statement passwords** (`src/core/importers/savedPasswords.ts`): kept by the system · in the app's own encrypted file · nowhere.
- **A page** (`src/ui/loadState.ts`): loading · failed · ready, over all it reads. Failed comes first.
- **A dialog that saves** (`src/ui/savingDialog.ts`): closed · open · saving · failed. It cannot be closed or opened while saving.
- **Work a button starts** (`src/ui/task.ts`): idle · working · done · cancelled · failed. What arrives after the end is dropped.
