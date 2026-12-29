// User-entered prices. They overwrite whatever a feed stored for that day, and refreshes skip
// manual dates, so a manual price always wins.

import { and, eq } from "drizzle-orm";
import type { Db } from "@/core/db/drizzle";
import { prices, type Price } from "@/core/db/schema";
import { D, type Decimal } from "@/core/model/decimal";
import { isIsoDate, today, type IsoDate } from "@/core/model/dates";
import * as repo from "@/core/repo";
import { MANUAL_SOURCE } from "./types";
import { t } from "@/strings";

export interface ManualPriceInput {
  instrumentId: string;
  date: IsoDate;
  price: Decimal.Value;
  currency: string;
}

/** A price typed by hand, checked and as it is stored: refused here, nothing has been written yet. */
export function readManualPrice(input: Omit<ManualPriceInput, "instrumentId">): Omit<Price, "instrumentId"> {
  if (!isIsoDate(input.date)) throw new Error(t("market.error.date", { date: input.date }));
  if (input.date > today()) throw new Error(t("market.error.dateInFuture", { date: input.date }));
  const currency = input.currency.trim().toUpperCase();
  if (!/^[A-Z0-9]{3,6}$/.test(currency)) throw new Error(t("market.error.currency", { currency: input.currency }));
  let price;
  try {
    price = D(input.price);
  } catch {
    throw new Error(t("market.error.price", { price: String(input.price) }));
  }
  if (!price.isFinite() || price.lte(0)) throw new Error(t("market.error.priceNotPositive"));
  return { date: input.date, price, currency, source: MANUAL_SOURCE };
}

export async function addManualPrice(db: Db, input: ManualPriceInput): Promise<Price> {
  const read = readManualPrice(input);
  const instrument = await repo.getInstrument(db, input.instrumentId);
  if (!instrument) throw new Error(t("market.error.instrumentGone"));
  const row: Price = { ...read, instrumentId: input.instrumentId };
  await repo.upsertPrices(db, [row]);
  return row;
}

/** Remove a manual row so the next refresh can fill the day from a feed again. Only manual rows are deletable this way. */
export async function removeManualPrice(db: Db, instrumentId: string, date: IsoDate): Promise<boolean> {
  const existing = await db.query.prices.findFirst({ where: and(eq(prices.instrumentId, instrumentId), eq(prices.date, date)) });
  if (!existing || existing.source !== MANUAL_SOURCE) return false;
  await repo.deletePrice(db, instrumentId, date);
  return true;
}
