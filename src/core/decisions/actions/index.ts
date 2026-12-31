// Every action, by kind. An add-on may bring its own (src/addons/property does).

import { accountCreate, accountDelete, accountStatementBalance, accountUpdate } from "./accounts";
import { depositAdd, depositClosure, depositIgnore, depositInstalments, depositsAddAll, depositUnignore, fixedIncomeCreate, fixedIncomePaidOut, fixedIncomeUpdate } from "./deposits";
import { fundEventRemove, fundEventSave, fundEventsSaveAll } from "./fundEvents";
import { spendingClaim, cashflowCredit, cashflowPayer, goalCreate, goalDelete, goalLinkAdd, goalLinkDelete, goalLinkUpdate, goalUpdate, presetSave, priceManualAdd, priceManualRemove, settingsSave, spendingMerchant, spendingOwn, targetsReplace } from "./goals";
import { importAgain, importAssign, importDelete } from "./imports";
import { importPick, importReader } from "./folderChoices";
import { instrumentCreate, instrumentDelete, instrumentUpdate } from "./instruments";
import { payoutAccept, payoutReject } from "./payouts";
import { decisionSkipFile } from "./setup";
import { reconcileAdjust, reconcileReconstruct, settleAccept, settleApply, settleReopen } from "./settle";
import { taxSetting } from "./tax";
import { taxFmv2018 } from "./taxFmv2018";
import { txnCreate, txnDelete, txnUpdate } from "./transactions";
import { transferConfirm, transferDecline, transferKeep, transferMirror, transferReject, transfersAutoConfirm, transfersMirrorAll, transferUnlink } from "./transfers";

/** The actions an add-on brings, declared by it as `{ kind: typeof theAction }`. */
export interface AddOnActions {}

const OWN_ACTIONS = {
  "account.create": accountCreate,
  "account.update": accountUpdate,
  "account.delete": accountDelete,
  "account.statementBalance": accountStatementBalance,
  "instrument.create": instrumentCreate,
  "instrument.update": instrumentUpdate,
  "instrument.delete": instrumentDelete,
  "txn.create": txnCreate,
  "txn.update": txnUpdate,
  "txn.delete": txnDelete,
  "import.delete": importDelete,
  "import.again": importAgain,
  "import.assign": importAssign,
  "import.reader": importReader,
  "import.pick": importPick,
  "transfers.mirrorAll": transfersMirrorAll,
  "transfers.autoConfirm": transfersAutoConfirm,
  "transfer.mirror": transferMirror,
  "transfer.decline": transferDecline,
  "transfer.confirm": transferConfirm,
  "transfer.keep": transferKeep,
  "transfer.reject": transferReject,
  "transfer.unlink": transferUnlink,
  "deposits.addAll": depositsAddAll,
  "deposit.add": depositAdd,
  "deposit.instalments": depositInstalments,
  "deposit.closure": depositClosure,
  "deposit.ignore": depositIgnore,
  "deposit.unignore": depositUnignore,
  "fixedIncome.create": fixedIncomeCreate,
  "fixedIncome.update": fixedIncomeUpdate,
  "fixedIncome.paidOut": fixedIncomePaidOut,
  "settle.apply": settleApply,
  "settle.accept": settleAccept,
  "settle.reopen": settleReopen,
  "payout.accept": payoutAccept,
  "payout.reject": payoutReject,
  "reconcile.adjustToStatement": reconcileAdjust,
  "reconcile.reconstruct": reconcileReconstruct,
  "fundEvent.save": fundEventSave,
  "fundEvents.saveAll": fundEventsSaveAll,
  "fundEvent.remove": fundEventRemove,
  "goal.create": goalCreate,
  "goal.update": goalUpdate,
  "goal.delete": goalDelete,
  "goalLink.add": goalLinkAdd,
  "goalLink.update": goalLinkUpdate,
  "goalLink.delete": goalLinkDelete,
  "targets.replace": targetsReplace,
  "price.manual.add": priceManualAdd,
  "price.manual.remove": priceManualRemove,
  "settings.save": settingsSave,
  "cashflow.payer": cashflowPayer,
  "cashflow.credit": cashflowCredit,
  "spending.merchant": spendingMerchant,
  "spending.own": spendingOwn,
  "spending.claim": spendingClaim,
  "tax.setting": taxSetting,
  "tax.fmv2018": taxFmv2018,
  "preset.save": presetSave,
  "decision.skipFile": decisionSkipFile,
} as const;

export type Actions = typeof OWN_ACTIONS & AddOnActions;
export const ACTIONS: Readonly<typeof OWN_ACTIONS & Partial<AddOnActions>> = { ...OWN_ACTIONS };
export type ActionKind = keyof Actions;

export const isActionKind = (k: string): k is ActionKind => Object.hasOwn(ACTIONS, k);

export type { RowFields, HandRowInput } from "./transactions";
export type { FundEventInput } from "./fundEvents";
