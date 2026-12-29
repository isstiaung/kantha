// An account made together with the one holding it is for, by one form: an asset the person values by hand. Its units are the
// person's share of it; with it come the row that brings the share in, and what the whole of it was worth on the days given. One
// decision, written in one step: a save that fails leaves no part of it. Each kind of asset has a decision of its own, made here
// and put into ACTIONS and ACCOUNT_WITH_HOLDING_KINDS by the add-on that has the kind (src/addons/property).

import type { ManualPriceInput } from "@/core/market/manual";
import { readManualPrice } from "@/core/market/manual";
import { D } from "@/core/model/decimal";
import type { IsoDate } from "@/core/model/dates";
import * as repo from "@/core/repo";
import { dec } from "@/core/snapshot/build";
import { t, type StringKey } from "@/strings";
import { accountsInCreationOrder } from "../refs";
import { defineAction, noAccounts, type ActionDef, type Json } from "../registry";
import { accountsMade, sameAccount } from "./accounts";

/** What the whole of it was worth on a day, as entered. */
type Estimate = { date: IsoDate; price: string; currency: string };
type Share = { tradeDate: IsoDate; quantity: string; amount: string; narration: string; raw: { [k: string]: Json } };
type AccountWithHolding = { account: repo.AccountInput; instrument: repo.InstrumentInput; share: Share; estimates: Estimate[] };

export interface AccountWithHoldingInput {
  account: repo.AccountInput;
  instrument: repo.InstrumentInput;
  /** The share as units of the holding, the day it came and what it cost. */
  share: { tradeDate: IsoDate; quantity: repo.TransactionInput["amount"]; amount: repo.TransactionInput["amount"]; narration: string; raw: { [k: string]: Json } };
  estimates: Omit<ManualPriceInput, "instrumentId">[];
}

/** The decision of one kind of asset. `added`: its line in Settings → Setup, given the account's {name}. */
export const accountWithHolding = <K extends string>(kind: K, added: StringKey): ActionDef<K, AccountWithHoldingInput, AccountWithHolding, void> =>
  defineAction({
    kind,
    // written in one step, and a replay takes the one that is there
    retry: true,
    accounts: noAccounts,
    ledger: true,
    prepare: async (_db, p: AccountWithHoldingInput): Promise<AccountWithHolding> => ({
      account: p.account,
      instrument: p.instrument,
      share: { ...p.share, quantity: dec(p.share.quantity), amount: dec(p.share.amount) },
      estimates: p.estimates.map((e) => {
        const { date, price, currency } = readManualPrice(e);
        return { date, price: dec(price), currency };
      }),
    }),
    async apply(db, p: AccountWithHolding, ctx): Promise<void> {
      if (ctx.replay) {
        // the nth replayed creation of an account takes the nth alike, as when it is made on its own
        const key = sameAccount(p.account);
        const alike = (await accountsInCreationOrder(db)).filter((a) => sameAccount(a) === key);
        const existing = alike[accountsMade(await repo.listDecisions(db), key)];
        if (existing && (await repo.listTransactions(db, { accountId: existing.id }, { limit: 1, offset: 0 })).total > 0) return;
      }
      const { quantity, amount, ...share } = p.share;
      await repo.createAccountWithHolding(db, {
        account: p.account,
        instrument: p.instrument,
        row: { ...share, type: "DEPOSIT", quantity: D(quantity), price: null, amount: D(amount), fees: D(0), taxes: D(0), currency: p.account.currency, notes: null },
        prices: p.estimates.map(readManualPrice),
      });
    },
    describe: (p) => t(added, { name: p.account.name }),
  });
