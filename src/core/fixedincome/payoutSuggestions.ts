// Credits the payout rule can only suggest (their sender names neither the issuer nor the platform), as To settle items: "these N
// credits look like the interest of <deposit>". The user confirms the sender (payout.accept) or rejects it (payout.reject);
// both are recorded decisions. Built from the data on every call; nothing here writes.

import type { Db } from "@/core/db/drizzle";
import { fmtDay, fmtMoney } from "@/core/settle/items";
import type { OpenItem } from "@/core/settle/types";
import type { IsoDate } from "@/core/model/dates";
import { ZERO } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { listPayoutSuggestions, senderParts } from "./payouts";
import { termsOf } from "./terms";
import { t } from "@/strings";

const PREFIX = "payout";

/** The holding and sender a suggestion item is about, or null for any other item. */
export function payoutSuggestionOf(item: Pick<OpenItem, "id">): { instrumentId: string; sender: string } | null {
  const [head, instrumentId, accountId, ...rest] = item.id.split(":");
  if (head !== PREFIX || !instrumentId || !accountId) return null;
  return { instrumentId, sender: `${accountId}|${rest.join(":")}` };
}

/**
 * The suggestions as To settle items. With `cut` (the list as it was on `asOf`), only credits dated by then count, and a
 * suggestion left with none is not raised.
 */
export async function payoutSuggestionItems(db: Db, asOf: IsoDate, cut = false): Promise<OpenItem[]> {
  const suggestions = await listPayoutSuggestions(db);
  if (suggestions.length === 0) return [];
  const [accounts, instruments] = await Promise.all([repo.listAccounts(db), repo.listInstruments(db)]);
  const account = new Map(accounts.map((a) => [a.id, a]));
  const instrument = new Map(instruments.map((i) => [i.id, i]));
  const out: OpenItem[] = [];
  for (const s of suggestions) {
    const credits = cut ? s.credits.filter((c) => c.tradeDate <= asOf) : s.credits;
    const inst = instrument.get(s.instrumentId);
    if (credits.length === 0 || !inst) continue;
    const total = credits.reduce((sum, c) => sum.plus(c.amount.minus(c.taxes)), ZERO);
    const a = account.get(s.accountId);
    const where = a ? `${a.institution} · ${a.name}` : t("fixedincome.after.aBankAccount");
    const terms = termsOf(inst);
    const payer = [terms?.issuer, terms?.platform].filter((n): n is string => !!n && n.trim() !== "");
    const bond = s.holding === "bond";
    const count = credits.length;
    const first = credits[0]!;
    const last = credits[credits.length - 1]!;
    out.push({
      id: `${PREFIX}:${s.instrumentId}:${s.accountId}:${senderParts(s.sender).words}`,
      kind: "doubt",
      title: bond ? t("fixedincome.suggestion.titleCoupons", { count, name: inst.name }) : t("fixedincome.suggestion.titleInterest", { count, name: inst.name }),
      // four sentences, each whole: what arrived, why it fits, why the app is not sure, what each answer does
      detail: [
        t("fixedincome.suggestion.credits", { count, account: where, from: fmtDay(first.tradeDate), to: fmtDay(last.tradeDate), total: fmtMoney(total, s.currency), narration: first.narration ?? "" }),
        bond ? t("fixedincome.suggestion.fitsCoupon") : t("fixedincome.suggestion.fitsPeriod"),
        payer.length === 0 ? t("fixedincome.suggestion.namesNobody") : payer.length === 1 ? t("fixedincome.suggestion.namesNotOne", { payer: payer[0]! }) : t("fixedincome.suggestion.namesNeither", { first: payer[0]!, second: payer[1]! }),
        bond ? t("fixedincome.suggestion.choiceCoupons") : t("fixedincome.suggestion.choiceInterest"),
      ].join(" "),
      atStake: null,
      settlers: [],
      accountId: s.accountId,
      instrumentId: s.instrumentId,
      route: "/fixed-income",
      basis: `${credits.length}|${total.toFixed(2)}`,
    });
  }
  return out;
}
