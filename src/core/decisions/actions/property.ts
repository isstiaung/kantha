// A property added by its form: an account of its own, the holding whose units are the user's share of it, the row that brings
// the share in, and what the whole of it was worth on the days given. One decision, written in one step: a save that fails
// leaves no part of it. (A setup saved before this was one decision holds an account.create, an instrument.create, a txn.create
// and price.manual.add for each, and replays as it was made.)

import type { ManualPriceInput } from "@/core/market/manual";
import { readManualPrice } from "@/core/market/manual";
import { D } from "@/core/model/decimal";
import type { IsoDate } from "@/core/model/dates";
import * as repo from "@/core/repo";
import { dec } from "@/core/snapshot/build";
import { t } from "@/strings";
import { accountsInCreationOrder } from "../refs";
import { defineAction, noAccounts, type Json } from "../registry";
import { accountMadeBy, sameAccount } from "./accounts";

/** What the whole property was worth on a day, as entered. */
type Estimate = { date: IsoDate; price: string; currency: string };
type Share = { tradeDate: IsoDate; quantity: string; amount: string; narration: string; raw: { [k: string]: Json } };
type PropertyCreate = { account: repo.AccountInput; instrument: repo.InstrumentInput; share: Share; estimates: Estimate[] };

export interface PropertyInput {
  account: repo.AccountInput;
  instrument: repo.InstrumentInput;
  /** The share as units of the holding, the day it came and what it cost. */
  share: { tradeDate: IsoDate; quantity: repo.TransactionInput["amount"]; amount: repo.TransactionInput["amount"]; narration: string; raw: { [k: string]: Json } };
  estimates: Omit<ManualPriceInput, "instrumentId">[];
}

export const propertyCreate = defineAction({
  kind: "property.create",
  // written in one step, and a replay takes the one that is there
  retry: true,
  accounts: noAccounts,
  ledger: true,
  prepare: async (_db, p: PropertyInput): Promise<PropertyCreate> => ({
    account: p.account,
    instrument: p.instrument,
    share: { ...p.share, quantity: dec(p.share.quantity), amount: dec(p.share.amount) },
    estimates: p.estimates.map((e) => {
      const { date, price, currency } = readManualPrice(e);
      return { date, price: dec(price), currency };
    }),
  }),
  async apply(db, p: PropertyCreate, ctx): Promise<void> {
    if (ctx.replay) {
      // the nth replayed creation of a property takes the nth alike, as an account's does
      const key = sameAccount(p.account);
      const alike = (await accountsInCreationOrder(db)).filter((a) => sameAccount(a) === key);
      const before = (await repo.listDecisions(db)).filter((d) => d.status === "applied" && accountMadeBy(d, key)).length;
      const existing = alike[before];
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
  describe: (p) => t("core.decisions.propertyCreate", { name: p.account.name }),
});
