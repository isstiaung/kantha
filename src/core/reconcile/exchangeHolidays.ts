// Indian stock exchange (NSE / BSE equity segment) trading holidays that fall on a weekday, by year, each year with the
// exchange document it was taken from, and the days NSE Clearing does not settle though the exchanges trade. A
// depository statement "as on" a day has not seen the trades that settle after it: settlement days skip weekends and both
// lists. Pure data: no DB, no DOM.
//
// Every year 2015-2026 was read from NSE's own trading-holiday circular for the capital-market segment (the PDF on
// nsearchives.nseindia.com), with the circulars that added or moved a day later in the year; every date agrees with the
// open-source exchange_calendars XBOM (BSE) list. Diwali Laxmi Pujan is listed as the exchange lists it, a holiday, though an
// evening Muhurat session trades. Settlement-only holidays (a day the exchange trades but NSE Clearing does not settle, such
// as 1 April, annual bank closing) are not here. A year that is not here (2027 is not yet published) has weekends alone as
// non-trading days, as before: nothing is filled in from memory.

import { addDays, type IsoDate } from "@/core/model/dates";

export interface HolidayYear {
  /** Weekday trading holidays, YYYY-MM-DD. */
  days: readonly IsoDate[];
  /** Where the list was read: the exchange's circular or holiday page. */
  source: string;
}

export const EXCHANGE_HOLIDAYS: Readonly<Record<number, HolidayYear>> = {
  2015: {
    source: "NSE circular CMTR28337 (12 Dec 2014), nsearchives.nseindia.com/content/circulars/CMTR28337",
    days: [
      "2015-01-26", "2015-02-17", "2015-03-06", "2015-04-02", "2015-04-03", "2015-04-14",
      "2015-05-01", "2015-09-17", "2015-09-25", "2015-10-02", "2015-10-22", "2015-11-11",
      "2015-11-12", "2015-11-25", "2015-12-25",
    ],
  },
  2016: {
    source: "NSE circular CMTR31297 (7 Dec 2015), nsearchives.nseindia.com/content/circulars/CMTR31297",
    days: [
      "2016-01-26", "2016-03-07", "2016-03-24", "2016-03-25", "2016-04-14", "2016-04-15",
      "2016-04-19", "2016-07-06", "2016-08-15", "2016-09-05", "2016-09-13", "2016-10-11",
      "2016-10-12", "2016-10-31", "2016-11-14",
    ],
  },
  2017: {
    source: "NSE circular CMTR33746 (5 Dec 2016), nsearchives.nseindia.com/content/circulars/CMTR33746; 21 Feb 2017 (Mumbai municipal elections) was a holiday for the debt segment only (DS34181): equities traded",
    days: [
      "2017-01-26", "2017-02-24", "2017-03-13", "2017-04-04", "2017-04-14", "2017-05-01",
      "2017-06-26", "2017-08-15", "2017-08-25", "2017-10-02", "2017-10-19", "2017-10-20",
      "2017-12-25",
    ],
  },
  2018: {
    source: "NSE circular CMTR36475 (12 Dec 2017), nsearchives.nseindia.com/content/circulars/CMTR36475",
    days: [
      "2018-01-26", "2018-02-13", "2018-03-02", "2018-03-29", "2018-03-30", "2018-05-01",
      "2018-08-15", "2018-08-22", "2018-09-13", "2018-09-20", "2018-10-02", "2018-10-18",
      "2018-11-07", "2018-11-08", "2018-11-23", "2018-12-25",
    ],
  },
  2019: {
    source: "NSE circular CMTR39612 (7 Dec 2018), nsearchives.nseindia.com/content/circulars/CMTR39612; 29 Apr added by CMTR40536 (26 Mar 2019), 21 Oct by MSD42319 (7 Oct 2019)",
    days: [
      "2019-03-04", "2019-03-21", "2019-04-17", "2019-04-19", "2019-04-29", "2019-05-01",
      "2019-06-05", "2019-08-12", "2019-08-15", "2019-09-02", "2019-09-10", "2019-10-02",
      "2019-10-08", "2019-10-21", "2019-10-28", "2019-11-12", "2019-12-25",
    ],
  },
  2020: {
    source: "NSE circular CMTR42877 (11 Dec 2019), nsearchives.nseindia.com/content/circulars/CMTR42877",
    days: [
      "2020-02-21", "2020-03-10", "2020-04-02", "2020-04-06", "2020-04-10", "2020-04-14",
      "2020-05-01", "2020-05-25", "2020-10-02", "2020-11-16", "2020-11-30", "2020-12-25",
    ],
  },
  2021: {
    source: "NSE circular CMTR46623 (11 Dec 2020), nsearchives.nseindia.com/content/circulars/CMTR46623",
    days: [
      "2021-01-26", "2021-03-11", "2021-03-29", "2021-04-02", "2021-04-14", "2021-04-21",
      "2021-05-13", "2021-07-21", "2021-08-19", "2021-09-10", "2021-10-15", "2021-11-04",
      "2021-11-05", "2021-11-19",
    ],
  },
  2022: {
    source: "NSE circular CMTR50560 (10 Dec 2021), nsearchives.nseindia.com/content/circulars/CMTR50560",
    days: [
      "2022-01-26", "2022-03-01", "2022-03-18", "2022-04-14", "2022-04-15", "2022-05-03",
      "2022-08-09", "2022-08-15", "2022-08-31", "2022-10-05", "2022-10-24", "2022-10-26",
      "2022-11-08",
    ],
  },
  2023: {
    source: "NSE circular CMTR54757 (8 Dec 2022), nsearchives.nseindia.com/content/circulars/CMTR54757; Bakri Id moved from 28 to 29 Jun by CMTR57285 (27 Jun 2023)",
    days: [
      "2023-01-26", "2023-03-07", "2023-03-30", "2023-04-04", "2023-04-07", "2023-04-14",
      "2023-05-01", "2023-06-29", "2023-08-15", "2023-09-19", "2023-10-02", "2023-10-24",
      "2023-11-14", "2023-11-27", "2023-12-25",
    ],
  },
  2024: {
    source: "NSE circular CMTR59722 (12 Dec 2023), nsearchives.nseindia.com/content/circulars/CMTR59722; 22 Jan added by CMTR60338 (19 Jan 2024), 20 May by CMTR61518 (8 Apr 2024), 20 Nov by CMTR64960 (8 Nov 2024)",
    days: [
      "2024-01-22", "2024-01-26", "2024-03-08", "2024-03-25", "2024-03-29", "2024-04-11",
      "2024-04-17", "2024-05-01", "2024-05-20", "2024-06-17", "2024-07-17", "2024-08-15",
      "2024-10-02", "2024-11-01", "2024-11-15", "2024-11-20", "2024-12-25",
    ],
  },
  2025: {
    source: "NSE circular CMTR65587 (13 Dec 2024), nsearchives.nseindia.com/content/circulars/CMTR65587",
    days: [
      "2025-02-26", "2025-03-14", "2025-03-31", "2025-04-10", "2025-04-14", "2025-04-18",
      "2025-05-01", "2025-08-15", "2025-08-27", "2025-10-02", "2025-10-21", "2025-10-22",
      "2025-11-05", "2025-12-25",
    ],
  },
  2026: {
    source: "NSE circular CMTR71775 (12 Dec 2025), nsearchives.nseindia.com/content/circulars/CMTR71775; 15 Jan added by CMTR72260 (12 Jan 2026)",
    days: [
      "2026-01-15", "2026-01-26", "2026-03-03", "2026-03-26", "2026-03-31", "2026-04-03",
      "2026-04-14", "2026-05-01", "2026-05-28", "2026-06-26", "2026-09-14", "2026-10-02",
      "2026-10-20", "2026-11-10", "2026-11-24", "2026-12-25",
    ],
  },
};

/**
 * Weekdays the exchanges trade but NSE Clearing does not settle (a bank holiday in Mumbai: 1 April's annual closing, Gudhi
 * Padwa, Buddha Pournima), by year, each with NSE Clearing's capital-market circular "Settlement holidays for the calendar
 * year" and the circulars that changed it. Only the days not already trading holidays are listed. Read from the circular
 * PDFs on nsearchives.nseindia.com. 2015, 2016 and 2021: no year's list was found, so those years settle on every trading
 * day; 2017: only the one day a later circular names (the full list was not found).
 */
export const SETTLEMENT_ONLY_HOLIDAYS: Readonly<Record<number, HolidayYear>> = {
  2017: { source: "NSCCL circular CMPT34182 (15 Feb 2017), no settlement on 21 Feb 2017 (Mumbai municipal elections); the year's full list was not found", days: ["2017-02-21"] },
  2018: { source: "NSCCL circular CMPT36595, Settlement Holidays for the Calendar Year 2018", days: ["2018-02-19", "2018-04-30", "2018-08-17", "2018-11-09", "2018-11-21"] },
  2019: { source: "NSCCL circular CMPT39791, Settlement Holidays for the Calendar Year 2019", days: ["2019-02-19", "2019-04-01"] },
  2020: { source: "NSCCL circular CMPT42962, Settlement Holidays for the Calendar Year 2020", days: ["2020-02-19", "2020-03-25", "2020-04-01", "2020-05-07", "2020-10-30"] },
  2022: { source: "NSE Clearing circular CMPT50630, Settlement Holidays for the Calendar Year 2022", days: ["2022-04-01", "2022-05-16", "2022-08-16"] },
  2023: { source: "NSE Clearing circular CMPT54855, Settlement Holidays for the Calendar Year 2023; Bakri Id moved from 28 to 29 Jun by CMPT57292 (a trading holiday too)", days: ["2023-03-22", "2023-05-05", "2023-08-16", "2023-09-28"] },
  2024: { source: "NSE Clearing circular CMPT59922, Settlement Holidays for the Calendar Year 2024; 18 Sep added by CMPT63950 (14 Sep 2024), 16 Sep kept", days: ["2024-02-19", "2024-04-01", "2024-04-09", "2024-05-23", "2024-09-16", "2024-09-18"] },
  2025: { source: "NSE Clearing circular CMPT65916, Settlement Holidays for the Calendar Year 2025; 8 Sep added by CMPT70039 (4 Sep 2025), 5 Sep kept", days: ["2025-02-19", "2025-04-01", "2025-05-12", "2025-09-05", "2025-09-08"] },
  2026: { source: "NSE Clearing circular CMPT71904, Settlement Holidays for the Calendar Year 2026 (15 Jan, added by CMPT72224, is a trading holiday too)", days: ["2026-02-19", "2026-03-19", "2026-04-01", "2026-08-26"] },
};

const HOLIDAYS: ReadonlySet<IsoDate> = new Set(Object.values(EXCHANGE_HOLIDAYS).flatMap((y) => y.days));

/** Whether the exchanges trade on a day: a weekday that is not a listed holiday. */
export function isTradingDay(day: IsoDate): boolean {
  const dow = new Date(`${day}T00:00:00Z`).getUTCDay();
  return dow !== 0 && dow !== 6 && !HOLIDAYS.has(day);
}

/** The first trading day after `day`. */
export function nextTradingDay(day: IsoDate): IsoDate {
  let d = addDays(day, 1);
  while (!isTradingDay(d)) d = addDays(d, 1);
  return d;
}

const SETTLEMENT_ONLY: ReadonlySet<IsoDate> = new Set(Object.values(SETTLEMENT_ONLY_HOLIDAYS).flatMap((y) => y.days));

/** Whether NSE Clearing settles on a day: a trading day that is not a settlement-only holiday. */
export function isSettlementDay(day: IsoDate): boolean {
  return isTradingDay(day) && !SETTLEMENT_ONLY.has(day);
}

/** The first trade day settled one day after the trade (T+1); before it, two (T+2). India's move finished on 27 Jan 2023. */
export const T_PLUS_ONE_FROM: IsoDate = "2023-01-27";

/** The day a trade made on `tradeDate` settles: two settlement days later before 27 Jan 2023, one from then. */
export function settlementDay(tradeDate: IsoDate): IsoDate {
  let n = tradeDate < T_PLUS_ONE_FROM ? 2 : 1;
  let d = tradeDate;
  while (n > 0) {
    d = addDays(d, 1);
    if (isSettlementDay(d)) n--;
  }
  return d;
}
