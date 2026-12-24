// Words for the closed vocabularies wherever src/core names one in a text it gives a page: never the stored code. The
// pages have their own labels (src/ui/labels.ts); src/core cannot import those.

import { t, type StringKey } from "@/strings";
import { list, quantity } from "@/strings/format";
import type { Dec } from "./decimal";
import type { FundEventKind, TransactionType } from "./enums";

const TYPE_KEY: Record<TransactionType, StringKey> = {
  BUY: "core.types.buy",
  SELL: "core.types.sell",
  DIVIDEND: "core.types.dividend",
  INTEREST: "core.types.interest",
  COUPON: "core.types.coupon",
  REWARD: "core.types.reward",
  DEPOSIT: "core.types.deposit",
  WITHDRAWAL: "core.types.withdrawal",
  FEE: "core.types.fee",
  TAX: "core.types.tax",
  SPLIT: "core.types.split",
  BONUS: "core.types.bonus",
  CORP_ACTION: "core.types.corpAction",
  CARD_SPEND: "core.types.cardSpend",
  CARD_PAYMENT: "core.types.cardPayment",
  MATURITY: "core.types.maturity",
  OPENING_BALANCE: "core.types.openingBalance",
  GRANT: "core.types.grant",
  VEST: "core.types.vest",
  EXERCISE: "core.types.exercise",
  EXPIRE: "core.types.expire",
};

/** A code nobody gave a label (kept by an older version, or read from a file): its words, never the code as stored. */
const plainWords = (code: string): string => code.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/_/g, " ").toLowerCase();

/** A ledger row's type in words ("Card payment"). */
export const transactionTypeLabel = (type: string): string =>
  Object.hasOwn(TYPE_KEY, type) ? t(TYPE_KEY[type as TransactionType]) : plainWords(type).replace(/^\w/, (c) => c.toUpperCase());

const FUND_EVENT_KEY: Record<FundEventKind, StringKey> = {
  payout_extinguish: "core.fundEvents.payoutExtinguish",
  payout_keep: "core.fundEvents.payoutKeep",
  side_pocket: "core.fundEvents.sidePocket",
  merger: "core.fundEvents.merger",
};

/** A fund event's kind as it reads inside a sentence ("side-pocket allotment"). */
export const fundEventWords = (kind: string): string => (Object.hasOwn(FUND_EVENT_KEY, kind) ? t(FUND_EVENT_KEY[kind as FundEventKind]) : plainWords(kind));

/** A number of units as a sentence writes it ("1 unit", "0.5 units", "1,00,000 units"): the number as the app writes a quantity, the word by how many. */
export const unitsText = (units: Dec): string => t("core.units", { count: quantity(units) });

export { exactPercent, price as priceText } from "@/strings/format";

/** The names of the fields in `keys`, as a list the language writes ("name, status and notes"); a field with no label keeps its words. */
export function fieldList(keys: readonly string[], labels: Readonly<Record<string, StringKey>>): string {
  return wordList(keys.map((k) => (Object.hasOwn(labels, k) ? t(labels[k]!) : plainWords(k))));
}

/** Several things named one after another, as the language writes a list. */
export const wordList = (items: readonly string[]): string => list(items);
