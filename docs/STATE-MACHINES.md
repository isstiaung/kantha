# State machines

A discovery pass over the app's explicit and implicit state machines: states, invariants, the
transitions the code makes, and the invalid states it can reach. Findings are ranked at the end; each CONFIRMED one was
reproduced by a test under `src/**/*.statemachine.test.ts`. Code refs are `file:line` as of this pass.

## 1. Decisions journal

One row per decision (`decisions` table). `src/core/decisions/journal.ts`.

**States** (per decision): `applying` · `applied` · `waiting` · `failed`. `applying` is written before the change and seen only when the app
closed in between, or a step failed and could not be taken back. What it had written is noted in `decision_undo` (`src/core/db/whole.ts`): it is
taken back when the app opens, and before anything else writes the ledger, and the decision is applied. One an earlier build left has no
notes: a `retry` action is applied again, any other asks the user (`settleCutShort`), and what came after it waits for the answer.

**Invariants**
- `seq` strictly increases; a click appends at the next seq inside the insert (`repo/decisions.ts:21`).
- A click is journalled as `applying`, applied, then marked `applied`; an action that throws leaves no row, and nothing of what it wrote.
- The last write of a decision, its mark and the end of its notes are one transaction, and so is taking it back.
- Goals, targets and tax settings do not wait behind a decision that waits for a statement, only behind an earlier one about the
  same thing (`ABOUT`, `NAMES_NOTHING` in `journal.ts`).
- `requires` is the set of statement files imported when the decision was made, narrowed to the accounts it names
  (`registry.ts accounts`, `journal.ts requiredNow`); computed before `apply`.
- Replay applies waiting decisions in seq order and stops at the first whose files are not back (`journal.ts:120`).
- A setup loads only into a journal with no rows (`journal.ts:184`).
- One journal operation at a time per db (`exclusive`, `journal.ts:20`); lock order is ledger → journal everywhere
  (`perform` with `ledger: true`, `withDecisionsHeld`, `afterPricesFetched`; replay callers hold the ledger lock).

| From | Event | Guard | To | Ref |
|---|---|---|---|---|
| — | click (`perform`) | prepare + apply succeed | `applied` | journal.ts:54 |
| — | Load setup | journal empty | `waiting` (all rows) | journal.ts:184 |
| `waiting` | replay (import commit, prices fetched, Load setup, Stop waiting) | every `requires` sha present (imported, covering batch, returned, or waived) and no earlier decision blocked | `applied` | journal.ts:120, statements.ts:90 |
| `waiting` | replay | same, but `apply` throws | `failed` | journal.ts:150 |
| `waiting` | replay | a required file missing | `waiting` (and every later one) | journal.ts:132 |
| `failed` | — | — | `failed` (terminal; no retry, no revert) | journal.ts:122 |
| `applied` | — | — | `applied` (terminal; Start over wipes the table) | repo resetAllData |

"Present" is sticky in two ways worth knowing: `decisions.returned` (a file seen again with nothing to commit) is never
cleared, and `decision.skipFile` waives a file for ever (`statements.ts:84`, `journal.ts waivedFiles`).

## 2. Import batches

`import_batches` + rows, checkpoints, reported income, lots. `src/core/importers/commit.ts`, `statementImport.ts`.

**States** (per file × account): `absent` · `committed` · `superseded` (deleted by a covering report) · `deleted` (import.delete).
Derived batches (`holdings_reconstruction`) hang off an account and are rebuilt, never imported.

**Invariants**
- At most one batch per (sha256, source, account) unless the re-import carries more features (`commit.ts:307`).
- Links reference rows (FK); rows reference their batch; a statement adjustment on a superseded batch is detached, not deleted (`commit.ts:342`).
- Reconstruction batches of an account are deleted whenever one of its statement batches is (`commit.ts:230`).
- A commit is not atomic across the IPC bridge; failure compensates by deleting what the batch wrote and restoring the
  account's plugs and identifiers (`commit.ts:186`).

| From | Event | Guard | To | Ref |
|---|---|---|---|---|
| `absent` | commit | no duplicate / containing / partial conflict; something new | `committed` | commit.ts:63, statementImport.ts commitStatement |
| `absent` | commit | duplicate sha, no new feature | `absent` ("already imported") | commit.ts:313 |
| `absent` | commit | a larger report covers the period | `absent`, file noted as returned | statementImport.ts periodConflict |
| `committed` (inner period) | commit of a covering report | same source + account | `superseded` | commit.ts:342 |
| `committed` | import.delete / account.delete | — | `deleted`; plugs re-derived, standsOn rows removed | commit.ts:230 |
| `committed` | commit fails part-way | — | `absent` (compensated, replaced or dropped mirrors and their links put back, F7) | commit.ts:186 |

## 3. Folder run

`src/core/importers/folder.ts`. Plan line: `new` · `imported` · `overlap` · `nothing_new` · `unreadable` · `no_account` ·
`skipped`; run state per line: `running` → `done` · `skipped` · `failed`.

**Invariants**
- Only `new` lines run; the plan is computed once, against the database at plan time (`folder.ts:421`, `:548`).
- The ledger lock is held per line, released before `afterLine` (prices) (`folder.ts:559`).
- An account created for a line that then fails is deleted if it has no rows and no batch (`folder.ts:560`, `:596`).

| From | Event | Guard | To | Ref |
|---|---|---|---|---|
| `new` | run | commit writes a batch | `done` | folder.ts:585 |
| `new` | run | commit skips (duplicate / covered / nothing new at run time) | `skipped` | folder.ts:593 |
| `new` | run | read, account, commit or a follow-up throws | `failed`; account rolled back only if empty | folder.ts:596 |

A line that fails after its commit (in `afterStatements`) is reported `failed` ("Imported, but the steps after it failed"),
and its account's follow-ups run again in the end-of-run block, before Confirm all and the replay (F8).

### Importing, as it is now

**Folder screen** (`features/import/folderScreen.ts`)
- reading → planned, or unread if the folder cannot be read
- planned or ran → planned (replanning) → planned, on a choice about a file
- planned or ran → running → ran, or planned with the error
- A choice whose new plan failed: Import waits until that file is planned with the choice, or the folder is read again.
- A new reading may start from any state except replanning and running. Events carry their reading's number; late ones are dropped.

**An import** (setting `imports.unfinished`, `core/importers/unfinished.ts`)
- none → writing: before the batch row, with the account's identifiers, plugs, created other sides and links as found
- writing → due: rows and plugs in, in one write with the account its follow-ups are due for
- writing → none: the commit failed and was compensated, or it was a holdings reconstruction
- removing: an import being deleted by hand, or an earlier one being replaced, from before its first row goes until its last step
- rebuilding: holdings being worked out again, with the user's edits to those rows, until they are in
- an account being deleted has its own mark (`accounts.deleting`, `core/importers/deleteAccount.ts`): begun → forgotten with its last step
- due → none: after `afterStatements` on the Import page, or after the folder run's closing steps; an account whose steps failed stays due

**On open** (`finishImports`, the first maintenance task): what a decision cut short had written is taken back; writing is undone, removing is finished, due gets its follow-ups. Each part
clears its own mark, so another quit resumes there. The ledger lock keeps it to one import being written at a time.

## 4. Locks: ledger, journal, market runner

- Ledger lock (`src/core/ledgerLock.ts`): FIFO, not re-entrant. Who takes it finds nothing half made (`takeBackCutShort`). Holders: import commit (page), folder run (per line),
  `perform` of a `ledger: true` action, replay callers, price follow-ups (`holdings/afterRefresh.ts:18,37`),
  `afterPricesFetched`, `withDecisionsHeld` (Start over, Restore, Rebuild step 3).
- Journal queue (`journal.ts:20`): every `perform`, replay, Load setup, `withDecisionsHeld`.
- RefreshRunner (`core/market/autofetch.ts:71`): `idle` · `running` · `queued`; `runAlone` bumps a generation so queued
  refreshes are dropped (`RefreshDropped`) and `fetchMissing` batches coalesce.

**Invariants**: ledger before journal, always; `runAlone` (replacingData) drains the runner, then takes ledger, then journal.
Verified by reading every lock site: no path takes journal then ledger; no `perform` runs inside an `apply` or inside a held
ledger lock except non-ledger actions (`preset.save` in ImportPage.commit, `import.assign`, `decision.skipFile`), which take
the journal queue only. No deadlock found.

What the locks do not cover: a folder run spans many lock holds, and reads (React Query) never wait (F1, F4).

## 5. Transfer links

`src/core/transfers/index.ts`. A pair of rows: `unrelated` · `suggested` (computed) · `rejected` (`transfers.rejected`) ·
`linked` (`transfer_links`, confidence manual/high/…) · `kept` (`transfers.kept`) · `declined` (`transfers.declined`, new).
A created counterpart ("mirror", `raw.mirrorOf`) is a row the app wrote with its link.

**Invariants**
- A row is in at most one link (`confirmTransfer:445`, `mirrorTransfer:392`).
- Linked rows have `flowClass = internal`; unlinking or deleting a link resets it (`unlinkTransfer:609`, `repo deleteTransferLinksForTransactions`).
- A mirror row exists only with its link (intended; not enforced, F3).
- Rejected/kept/declined are keyed by row ids (F2).

| From | Event | Guard | To | Ref |
|---|---|---|---|---|
| `suggested` | Confirm / Confirm all (≥ 0.9) / afterImport | legs free | `linked` (manual / high) | transfers.ts, afterImport.ts |
| `suggested` | Reject | — | `rejected` | index.ts:64 |
| `linked` (high) | Keep | legs still face each other | `kept` | index.ts:494 |
| `linked` | Unlink | — | `unrelated` (+ `declined` when the app made it, new) | index.ts:609 |
| `unrelated` leg | Create other side / Create all | narration names one account, not covered, no counterpart | mirror row + `linked` | index.ts:392 |
| mirror | that account's statement arrives | same money within the window | real row takes the link, mirror deleted | index.ts:353 |
| mirror | statement covers the date and shows nothing | — | mirror + link deleted | index.ts:323 |

**Now** every link carries who made it (`madeBy`: app or you). A mirror's row edited → the mirror follows, keeping the user's
own type and rate; deleted → the mirror and link go. Money changed on either leg of a kept link → judged again.

## 6. Deposits found

`src/core/fixedincome/scan.ts`. Candidate (from bank rows): `offered` · `ignored` (`setDepositIgnored:1392`) · `adopted`
(rows carry an instrument; `adopted:424`) · then `open` / `closed` (closure rows) / `renewed` (`renewals`, `renewedInto`);
an open deposit with `autoRenew` rolls each open (`maintenance.ts roll-auto-renew-d97`). `appAdded` (new) marks the ones the
app's Add all made.

**Invariants**: `adoptDeposit` refuses an adopted candidate (`scan.ts:791`); holding rows ride on the booking's batch
(`scan.ts:914`), so deleting the statement deletes them; ignored is by reference (stable across re-imports).

| From | Event | Guard | To | Ref |
|---|---|---|---|---|
| `offered` | Add / Add all / afterImport | fields valid; not adopted | `adopted` | adoptForm.ts, scan.ts:790 |
| `offered` | Ignore | — | `ignored` | deposits.ts depositIgnore |
| `adopted` | deposit.add replays (older journal) | — | throws → decision `failed` | scan.ts:791 (review finding, afterImport.review.test.ts) |
| `adopted` open | open, maturity passed | autoRenew | `renewed` next term | maintenance.ts:44 |

## 7. To-settle items

`src/core/settle/state.ts`. Item (computed each read): `open` · `accepted` (`settle.accepted`) · `reopened` (moved since
accepted, or the user reopened) · `settled` (registry `settledAt`) · `forgotten` (60 days).

| From | Event | Guard | To | Ref |
|---|---|---|---|---|
| `open` | Accept with reason | — | `accepted` | state.ts:48 |
| `accepted` | item's basis / amount moves | > ₹1 or basis differs | shown `open` (acceptance kept) | state.ts:72 |
| `accepted` | Reopen | — | `open` | state.ts:60 |
| any | a **read** of today's list does not produce it | — | `settled`; acceptance deleted | state.ts:105, settle/index.ts:58 |
| `settled` | produced again | within SETTLED_SHOWN_DAYS | `accepted` again (acceptance kept) | state.ts:115 |
| `settled` | stays settled | SETTLED_SHOWN_DAYS pass | forgotten (acceptance dropped) | state.ts:115 |

### A source, and an item's standing

`src/core/settle/stage.ts`. Both are worked out on every read; only acceptances and the registry are stored.

**Source:** `unused` · `hinted` (no account, payments out) · `account_only` · `cash_only` · `in` (with its due).

| From | Event | To |
|---|---|---|
| `unused` | a payment names it | `hinted` |
| `unused`, `hinted` | an account is added | `account_only` |
| `account_only` | only cash is entered in an account that holds investments | `cash_only` |
| any | its statement, holding or own row comes in | `in` |
| `in` | its imports and rows are deleted | whichever the data now says |

**Item:** `open` · `accepted` · `reopened` (accepted before, what it rests on has moved) · `settled` (gone, listed for 30 days) ·
withdrawn (a plan item gone while its source is not `in`: registry entry deleted, acceptance kept).

- Pending is `hinted`, `account_only` or `cash_only`, never `unused`.
- A plan item with `askedBy` is not shown by itself unless it was accepted by itself.
- Plan ids and basis words (`done`, `cash_only`, `account_only`, `none`) never change, so saved acceptances hold.
- `recordSeen` reads acceptances again just before it writes them.
- `settle.reopen` of something not accepted ends as `NoLongerNeeded`.

## 8. Account status

`active` · `dormant` · `closed`. Closing with a date writes the balance off the next day (`actions/accounts.ts accountUpdate`,
`maintenance.ts close-dated-accounts-d104`, every open). The form offers every status and a clearable date
(`features/accounts/AccountForm.tsx:71,94`); there is no transition that undoes a write-off (F5).

**Now** `closeState(status, closedAt, today)` (`core/model/closeState.ts`) is the only reading: open · dormant · closing (a
date ahead) · closed (on a day) · closed_undated. The form cannot save closed_undated; one from before is a data health issue.
Picking Active or Dormant clears the date; a date that has come makes it Closed.
Money dated up to the closing day is still placed there; the write-off is worked out last.

### Deposit life

`holdingLife(terms, rows, asOf)` (`core/fixedincome/life.ts`), derived from the terms and the rows, never stored:
- upcoming → running (start date) → matured_unpaid (maturity date, still held) → closed (nothing held)
- running → part_repaid, when some of it was paid back or sold; a renewal's new terms bring matured_unpaid back to running
- matured_unpaid → closed: a MATURITY row from a statement, or "It was paid out" with the bank credit chosen
- closed → matured_unpaid: that bank credit is deleted, and the rows booked from it go with it

### Valued by

`valuedBy` (`core/engine/valuation.ts`): price · valuation · accrual · cost · none, with a date and `stale`. Read, never worked out
again, by data health, To settle, Market data, harvest, what-if and the holdings export.

## 9. Start over, Restore, Rebuild from statements

Start over: `replacingData(resetAllData)` (`SettingsPage.tsx:91`): runner drained → ledger → journal → table-by-table
deletes in one transaction (`db.batch`, `repo resetAllData`, F11), `maintenance.done` kept. Restore: same wrapper around a file copy.
Rebuild (`RebuildFromStatements.tsx`): `snapshot → setup → startOver → load → import → prices → compare`, each step
`pending → running → done | failed`; a failed step stops the run and says the data is as that step left it.

**Invariants**: steps 3 and 4 hold the locks; steps 5–7 do not as a whole (per line / per refresh). Nothing marks "a run is
in progress" across pages (F1).

### Jobs, rebuilds and restores, as they are now

**One job at a time** (`src/app/jobs.ts`): `idle` → `running{label}` → `idle`. `runJob` refuses while the map is not empty and registers
before its work starts. `useGuardWhileRunning` (the import page) registers in the same map. Everything that asks "is something
running" reads it: the layout's block on leaving a page, the hold on the app lock, the buttons in Settings.

**A rebuild** (`rebuild.unfinished`, `core/rebuild/unfinished.ts`)

| Stage in the note | Written | Carrying on does |
|---|---|---|
| none | before the wipe, and once the comparison is done | nothing to carry on |
| `load` | in the same batch as the wipe | puts the saved decisions in, ahead of any made since, then all below |
| `import` | in the same batch as the saved decisions | imports what is not in yet, then all below |
| `prices` | after the import step | refreshes prices, compares |
| `compare` | after the prices | compares with the results saved at the start |

- The data is never gone with no note: both are one batch. Deleting all data, or restoring a backup, takes the note away.
- While there is a note no new rebuild starts. Kept copies stay until the note goes.

**A restore** (`platform/backup.ts`): `picked` → `password asked` (no lock held; a wrong one asks again, a cancel changes nothing) →
`replacing` (ledger, journal and market held) → `replaced` or `replaced{unfinished}`. An error is thrown only before `replaced`.

**Locking** waits for `whenQuiet` (`core/quiet.ts`): the ledger lock and the journal's queue mark a write under way.

### Screens

**Dialog that saves** (`src/ui/savingDialog.ts`). `closed → open{target} → saving → closed`, or `saving → failed{error} → saving | closed`.
Close and open are ignored while saving. Each opening has a number, and a save that ends counts only for its own opening. Opening or
trying again drops the old error.

**What a page can show** (`src/ui/loadState.ts`). `loading | failed{error} | ready` over all of a page's queries. Failed comes first,
even when an earlier answer is at hand.

**Price refresh** (`RefreshRunner.status`, `src/core/market/autofetch.ts`). `idle → queued | running{progress, at{done, total}} → settled{report | error}`.
When one ends with another waiting, the state goes to `queued`. Start over and Restore drop queued refreshes and clear what was
settled. Background fetches are not shown here.

**App lock as the window sees it** (`lockView`, `src/platform/vault.ts`). `none | locked | unlocked | damaged`. The app is mounted only
in `none` and `unlocked`. `damaged` is the Rust side's `locked` with a `problem`; the ways on are to restart the app or delete all data.
The state is asked again after unlocking, after any password or Touch ID change, whether it worked or not, and after a delete that failed.

**Where statement passwords are kept** (`PasswordPlace.kind`, `src/core/importers/savedPasswords.ts`). `system | app | nowhere`, as the Rust
side answers with every read and write; on Linux `unasked` until the first. `app` and `nowhere` are read again when App lock is set or
removed and after a restore. `app` with `unmoved` set: there is a keyring now and the file could not be moved to it yet; the list is read-only
until a read moves it. A list saved to another place than it was read from is read again before it is changed.

**Screen shield** (`src/app/screenShield.ts`). `{on, refused}`. `on` changes only once the system accepts.

**Work a button starts** (`src/ui/task.ts`). `idle → working{of, label} → done{text} | cancelled | failed{error}`. One at a time;
anything that arrives after the end is ignored.

## 10. Maintenance on open

`src/core/maintenance.ts`. Per task: `pending` → `done` (once-tasks, recorded in `maintenance.done`) or run every open.
Tasks run in list order, each in its own try. A throw is recorded in `maintenance.failed` and shown on Settings, and the open goes on. A failed one-off stays pending and runs again on the next open.

## 11. Market history

`market.incompleteHistory[instrumentId] = from` in settings: `complete` (absent) → `incomplete{from}` on a short fetch →
`complete` on a full one; every refresh retries from `from`; entries for instruments without a feed are dropped
(`core/market/refresh.ts:197–240`). No invalid state found.

## Reachable invalid states (ranked by impact)

Status: F1 to F11 are fixed, F1 to F6 each with its `*.statemachine.test.ts` now passing. Still open: R3 (narrowed) and R4, neither decidable from the code; see their entries.

- **F1:** `dataGeneration` (`ledgerLock.ts`). It is bumped by `withDecisionsHeld`, which every replacement goes through. `runFolderPlan` checks it per line and before its closing steps, and stops with `stopped`.
- **F2:** the memories are keyed by `rowIdentity` (`h:<account>:<sourceRowHash>`, else the id). Old id entries are read as their row's identity while the row exists.
- **F3:** `transfer.unlink` on a created other side deletes it and records the declined leg.
- **F4:** an acceptance is dropped only after its item has stayed settled for `SETTLED_SHOWN_DAYS`.
- **F5:** `account.update` touching the status or closing date removes the old write-off (`removeCloseWriteOff`), then writes it again if still closed.
- **F6:** each maintenance task runs in its own try. A failure goes to `maintenance.failed` and is shown on Settings; a failed one-off runs again on the next open.

Also found and fixed in the same change, by a dry run of Rebuild from statements (folder run machine, §3):

- The app's own steps ran per file and per pick. Deposits were added before the statements that carry their maturities, and one account's steps added another account's deposits early. They now run once, after every file.
- A saved To settle decision whose item is no longer raised ends as applied, with the note "Not needed any more" (`NoLongerNeeded`), not as failed.

**F1 · HIGH · FIXED** — Start over (or Restore, or Rebuild step 3) during a folder import wipes the database and the run
goes on writing into it. `withDecisionsHeld` waits for the ledger lock, which the run releases between lines
(`folder.ts:559`), so the wipe lands mid-run; the next line finds its "new" target gone, creates the account again and
imports (`folder.ts:519`). Navigating away from the Import page does not stop the run. Path and test:
`src/core/importers/folder.statemachine.test.ts`. Fix: a per-db "import in progress" generation that Start over checks (refuse
or wait for the run), and a generation check per line in `runFolderPlan` (stop with "the data was replaced"), as
`RefreshRunner.runAlone` does for refreshes.

**F2 · HIGH · FIXED** — `transfers.rejected`, `.kept` and `.declined` are keyed by row ids; deleting an import and
importing the same file again gives the rows new ids, so a rejected pair is suggested again and the next import's Confirm all
links it (`index.ts:64`, `:160`, `afterImport.ts`). `src/core/transfers/links.statemachine.test.ts` (first test). The same
loss hits kept links and the new declined memory. Fix: key these memories by `sourceRowHash` (stable across re-imports), or
by ledger-row refs as the journal does, and migrate the existing keys once.

**F3 · MEDIUM · FIXED** — Unlinking a created counterpart's link (Transfers → Unlink, offered on every link,
`TransfersPage.tsx:314`) leaves the mirror row without a link: money in the other account that is the other side of
nothing. It is never suggested again and `suggestMirrors` treats it as the counterpart, so no new one is made
(`index.ts:609`, `:226`). `links.statemachine.test.ts` (second test). Fix: `unlinkTransfer` deletes a mirror leg with the link
(as `clearAppLinks` in `actions/transfers.ts` does) and records the declined leg.

**F4 · MEDIUM · FIXED** — An accepted To-settle item loses its acceptance on the first read that does not produce it:
`recordSeen` runs on today's read path, outside the ledger lock, and deletes acceptances of items not in that read
(`state.ts:105`, `settle/index.ts:58`). A dashboard refetch during an import (rows in, checkpoints not yet; a superseded
batch deleted before its replacement is committed) or a deleted-then-re-imported statement both do it; the item comes back
open with the reason gone. `src/core/settle/state.statemachine.test.ts`. Fix: settle (and drop acceptances) only after
`SETTLED_SHOWN_DAYS`, or only from a write path (after a commit), never from a read; keep the acceptance until then.

**F5 · MEDIUM · FIXED** — Reopening a closed account (status back to active, date cleared) keeps the closing write-off
row, so the open account reads as empty from the day after its old closing date (`actions/accounts.ts accountUpdate` only
writes off; nothing reverses). `src/core/decisions/accounts.statemachine.test.ts`. Fix: on `closedAt` cleared or status
leaving `closed`, delete the account's `adjustment: "closed"` plug and re-derive its opening plugs.

**F6 · MEDIUM · FIXED** — One maintenance task throwing fails the whole open, every open, and the once-tasks after it
never run or get recorded (`maintenance.ts:160`, `DbProvider.tsx:31`). Every-open tasks run real reconciliation code over
the user's data (`settleRedemptionsPaidToBank`, `applyFundEvents`, `bookBondRedemptions`): a data case one of them cannot
handle locks the user out until the database is edited outside the app. `src/core/maintenance.statemachine.test.ts`. Fix:
run each task in its own try, record the failure for Settings, continue with the rest.

**F7 · LOW · FIXED** — `commitImport`'s compensation does not restore the mirrors `replaceMirrorsWithRows` deleted
(`commit.ts:170`, `:186`): a throw in `dropMirrorsDisprovedByRows` afterwards leaves the other account without its
counterpart and the batch gone. Needs a repo failure between the two calls. Fixed: `commitImport` snapshots the account's
mirrors and their links first and its catch puts back those it deleted (`restoreMirrors`). `src/core/importers/commit.statemachine.test.ts`.

**F8 · LOW · FIXED** — A folder line that fails after its commit (in `afterStatements`) is `failed` to the run but
`imported` to the next plan; its follow-ups (reconstruction, auto steps, replay) never run for that file until something else
touches the account (`folder.ts:588`, `:596`). Fix: on a post-commit failure, record the batch as "follow-ups pending" and
run them on the next open or plan. Fixed: `runFolderPlan` reports the line and runs `afterStatements` again for that
account (with its pick) in the end-of-run block. `src/core/importers/folderFollowUps.statemachine.test.ts`.

**F9 · LOW · FIXED.** A failed decision is tried again whenever the replay passes it, in its place. Test: `src/core/decisions/retryFailed.test.ts`. The old finding: — A `failed` decision is terminal and does not block later ones (`journal.ts:122`, `:150`), so the
journal's "original order" invariant is only kept while every decision applies; there is no retry and no "revert the ones
after it". With the app's own steps now running before the replay (afterImport), transient failures are more likely
(see `afterImport.review.test.ts`).

**F10 · LOW · FIXED** — `decisions.returned` is never cleared: a file once seen with nothing to commit counts as back
for ever, even after the import that held its rows is deleted (`statements.ts:84`, `:90`). A waiting decision can then apply
against a ledger without the file's rows. Fixed: a returned file is stored with the batches holding its rows and closing
balance (or the covering report); it counts as back only while all of them exist. `src/core/decisions/statements.statemachine.test.ts`.

**F11 · LOW · FIXED** — `resetAllData` deletes table by table outside a transaction; an IPC failure mid-way leaves a
half-wiped database (decisions and links gone, rows kept). The backup taken first covers it, but the app opens on the
half-wiped data and runs maintenance over it. Fixed: `createDb` passes drizzle a batch callback on `Executor.batch` (one
rusqlite transaction); `resetAllData` is one `db.batch`. `src/core/repo/maintenance.test.ts` (third test).


## Review of the fixes to F1 to F6

**R1 · HIGH · FIXED.** A folder run replayed saved decisions after each file, before its end-of-run Confirm all, Create all and Add all. A decision about an app-made link or created other side (unlink, keep, delete) therefore failed, and the pair was linked again. Now:
- `afterStatements` with `auto: false` does not replay;
- `runFolderPlan` holds replays back for its duration (`deferReplays`, which also covers price fetches between files);
- it replays once, after its steps.

Test: `src/core/importers/folderOrder.review.test.ts`.

**R2 · MEDIUM · FIXED.** An acceptance replayed before its item was ever read was dropped on the next read. `recordSeen` now registers it as settled that day, so it gets the full `SETTLED_SHOWN_DAYS`. "Not needed any more" outcomes are listed on Settings → Setup (`SetupStatus.notNeeded`).

**R3 · LOW · NARROWED, not closed.** A symbol or name match now moves the ISIN only within the same kind of security (`INE`, `INF`, `IN0`…). The realistic case is still open: a re-used NSE symbol between two `INE` equities was already merged by the symbol match, and the later company's ISIN still wins (C7). Test: `resolve.test.ts`, "the latest-ISIN rule's edges". The old finding: Two securities sharing a symbol were already merged by the symbol match. The latest-ISIN rule now also moves the merged instrument to the later ISIN.

**R4 · LOW · open, not safely decidable from the code.** Fund ISINs of different schemes share their first nine characters (`INF000A01011` and `INF000A01029`, say), so the share-split rule cannot be extended to `INF`. An ETF that changed AMC changes its prefix too. A folder run fixes it in practice: the tradebooks come before the CAS, and the latest tradebook moves the instrument to the new ISIN first. The old finding: This predates those fixes. A CAS holding of a re-ISINed ETF or fund, printed with only its ISIN and a different name, can still create a second instrument.

**R5 · LOW · FIXED.** On the same day the greater ISIN wins, so the order the files come in no longer matters. Test: as for R3. The old finding: Two files with the same last date and different ISINs: the first one imported wins. Folder runs agree, because the plan order is fixed.


## Also closed with F7 to F11 (found in the dry run and the follow-up)

- **Create all and platform payouts.** A deposit or bond platform's payout into the bank is never mirrored as a withdrawal from the platform. A deposit's monthly interest stays income. Test: `src/core/transfers/mirror.review.test.ts`, last block.
- **Assumed bond maturity.** It is anchored on the day most coupons were paid (`scheduleAnchor`). Test: `bondEvidence.test.ts`.


## Review of the fixes to F7 to F11

- **C1 · MEDIUM · FIXED.** A failed decision whose files are gone was retried and blocked the journal. Now a failed decision is retried only when its files are present; otherwise it is skipped and stays failed, and never blocks. Test: `src/core/decisions/retryBlocks.review.test.ts`.
- **C2 · MEDIUM · FIXED.** Retrying is opt-in per action (`retry: true` in `registry.ts`), only on actions safe to apply twice: `account.create`, `account.update`, `transfers.mirrorAll`, `transfers.autoConfirm`, `transfer.mirror`, `transfer.reject`, `deposits.addAll`, `deposit.add`, `settle.apply`, `settle.accept`. Row-writing actions such as `txn.create` are never retried. Test: `retryFailed.test.ts`.
- **C3 · LOW · FIXED by C2.** Only the few idempotent kinds are retried.
- **C4 · LOW · FIXED.** A line whose follow-ups failed counts as done. It is a failure only if the end-of-run re-run fails too, so a rebuild goes on. Test: `folderFollowUps.statemachine.test.ts`.
- **C5 · LOW · FIXED.** The replay deferral is released inside the final block, under the ledger lock, after `afterImport`, and on every exit path. The second half of C5 did not apply: the final block runs whenever the run was not stopped.
- **C6 · LOW · FIXED.** A credit from a deposit or bond platform equal to a payment to it within 30 days is a refund and is mirrored as before. Other payouts are not. Test: `mirror.review.test.ts`.
- **C7 · LOW · documented.** See R3, now marked narrowed.
- **C8 · LOW · FIXED.** The anchor is the last coupon paid on the modal day, with a month's last day counting for a later day. Test: `bondEvidence.test.ts`.
