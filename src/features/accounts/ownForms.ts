// Kinds of account with forms of their own on the Accounts page: one made for an asset is entered together with the asset, and
// its value is typed in now and then. None of the app's own; an add-on's (src/addons/property).

import type { ComponentType } from "react";
import type { Account, Transaction } from "@/core/db/schema";
import type { AccountType } from "@/core/model/enums";
import type { StringKey } from "@/strings";
import type { SavingWork } from "@/ui/savingDialog";

export interface OwnForms {
  /** Adds the account and what is in it: the button beside "+ Account", and the title of its dialog. */
  add: { button: StringKey; title: StringKey; Form: ComponentType<{ dialog: SavingWork }> };
  /** Where to add one, said on the form for any other account, which does not offer the kind. */
  hint: StringKey;
  /** Changes what is in it: the button on the account's row, shown when the account `has` something to change. */
  update: { button: StringKey; has: (account: Account, rows: readonly Transaction[]) => boolean; Form: ComponentType<{ account: Account; rows: readonly Transaction[]; dialog: SavingWork }> };
}

export const OWN_FORMS: ReadonlyMap<AccountType, OwnForms> = new Map();
