// Market data: daily prices and FX from free sources, manual prices, and the refresh orchestrator.
// Pure TS (runs under Node in vitest); the platform supplies an HttpGet.

export type { HttpGet, HttpResponse, RetryOptions, Sleep } from "./http";
export { HttpError, getJson, getText, isNotFound, isRetryableStatus, realSleep, withRetry } from "./http";
export type { CorporateAction, DailyPoint, FetchResult, FxPoint, FxSource, PriceSource } from "./types";
export { MANUAL_SOURCE, priceSourceLabel } from "./types";
export { createDefaultSources, resolveSources, sourceIdsFor, type SourceDeps } from "./resolve";
export {
  refreshMarketData,
  getMarketSettings,
  refreshNeededForFinalPrices,
  needsEarlierHistory,
  wantedHistoryStart,
  fxPairsFor,
  MARKET_SETTINGS_KEY,
  DEFAULT_BACKFILL_START,
  BACKFILL_LEAD_DAYS,
  type RefreshOptions,
  type RefreshReport,
  type InstrumentRefreshResult,
  type FxRefreshResult,
  type MarketSettings,
  type IncompleteHistory,
  type SkipReason,
} from "./refresh";
export { addManualPrice, removeManualPrice, type ManualPriceInput } from "./manual";
export { dayClosedAt, lastCompleteDay, FEEDS_CLOSED_AFTER_UTC_MIDNIGHT_MS } from "./closes";
export { createRefreshRunner, instrumentsNeedingPrices, instrumentsToCheckAfterImport, pricedByFeed, refetchAfterEdit, RefreshDropped, RefreshRunner, refreshUnderWay, type PricesNeeded, type RefreshStatus } from "./autofetch";
export { latestPrices, latestFxRates, latestPriceDate, latestFxDate, manualPriceDates, earliestTransactionDate, currenciesInUse, fxRatesBetween } from "./store";
export { yahooSource, yahooSearchUrl, yahooSymbolForIsin, yahooSymbolFor, yahooChartUrl, parseYahooChart, fetchYahooDaily, YAHOO_SOURCE_ID } from "./sources/yahoo";
export { mfapiSource, mfapiUrl, mfapiLatestUrl, parseMfapi, MFAPI_SOURCE_ID } from "./sources/mfapi";
export { createAmfiSource, amfiHistoryUrl, parseAmfiNavHistory, AMFI_SOURCE_ID, AMFI_MAX_RANGE_DAYS } from "./sources/amfi";
export { parseNavAll, resolveAmfiCodes, fundsWithoutCode, AMFI_NAVALL_URL, type AmfiScheme, type AmfiCodeResolution } from "./sources/amfiCodes";
export { feedKey, heldNow, quietNoFeed } from "./noFeed";
export { frankfurterSource, frankfurterUrl, parseFrankfurter, FRANKFURTER_CURRENCIES, FRANKFURTER_SOURCE_ID, FRANKFURTER_MAX_RANGE_DAYS } from "./sources/frankfurter";
export { createGoldSource, derivedGoldInrPerGram, goldPurityFor, GOLD_PURITY, GOLD_SOURCE_ID, GCF_SYMBOL, TROY_OUNCE_GRAMS, type GoldSourceDeps } from "./sources/gold";
