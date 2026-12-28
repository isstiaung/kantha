import { describe, expect, it } from "vitest";
import { buildAnalytics } from "@/core/analytics/context";
import { buy, mkAccount, mkInstrument, sell } from "@/core/engine/testutil";
import { D, ZERO } from "@/core/model/decimal";
import { capitalGains, fmv2018ToFetch, fmv2018Wanted, schedule112A, type Fmv2018Fetched, type Fmv2018Loaded, type Fmv2018Value, type Fmv2018Wanted } from "@/core/tax";
import { crossCheckText, fetchErrorText, fetchedText, fmvRows, scheduleYears } from "./schedule";

const broker = mkAccount({ id: "broker", type: "broker" });
const OLD = mkInstrument({ id: "OLD", kind: "equity", exchange: "NSE", isin: "INE000A01011", name: "Old Sample Limited" });
const NEW = mkInstrument({ id: "NEW", kind: "equity", exchange: "NSE", isin: "INE000B01019", name: "New Sample Limited" });

/** A share held since 2016 and sold long-term in FY 2024-25; another bought and sold short-term in FY 2025-26. */
const analytics = buildAnalytics({
  transactions: [buy("broker", "OLD", "2016-06-01", 10, 100), sell("broker", "OLD", "2024-10-01", 4, 500), buy("broker", "NEW", "2025-05-01", 5, 100), sell("broker", "NEW", "2025-08-01", 5, 120)],
  instruments: [OLD, NEW],
  accounts: [broker],
  prices: [],
  fxRates: [],
  valuations: [],
});

const wantedRow = (over: Partial<Fmv2018Wanted>): Fmv2018Wanted => ({ key: "K", instrumentId: "I", isin: "INE000A01011", listed: true, sold: { plain: 1, restructured: 0 }, held: { plain: 0, restructured: 0 }, ownerOnly: false, ...over });
const fetched = (over: Partial<Fmv2018Fetched> = {}): Fmv2018Fetched => ({ perUnit: D(250), basis: "exchange_high", day: "2018-01-31", bse: D(250), nse: null, sure: true, reason: null, ...over });
const fromFetch = (f: Fmv2018Fetched): Fmv2018Value => ({ perUnit: f.perUnit, from: "fetched", fetched: f, sure: f.sure, reason: f.reason });
const loaded = (over: Partial<Fmv2018Loaded> = {}): Pick<Fmv2018Loaded, "sources" | "owner" | "notFound"> => ({ sources: {}, owner: {}, notFound: {}, ...over });
const name = (id: string) => `Name of ${id}`;

describe("which years have a schedule", () => {
  it("lists only the years with a long-term sale under section 112A, newest first", () => {
    const report = capitalGains(analytics);
    expect(report.years.map((y) => y.fy)).toEqual([2024, 2025]);
    expect(scheduleYears(report)).toEqual([2024]);
    expect(scheduleYears({ years: [] })).toEqual([]);
  });
});

describe("31 Jan 2018 values, one row an instrument", () => {
  it("finds what the ledger wants, with no value before a fetch and the fetched one after", () => {
    const bare = capitalGains(analytics);
    const wanted = fmv2018Wanted(analytics, bare);
    const before = fmvRows(wanted, loaded(), (id) => analytics.ctx.instruments.get(id)?.name ?? id);
    expect(before.map((r) => [r.name, r.sold, r.held, r.value, r.from, r.missing, r.canFetch])).toEqual([["Old Sample Limited", 1, 1, null, null, null, true]]);
    const got = fetched();
    const after = fmvRows(wanted, loaded({ sources: { INE000A01011: fromFetch(got) } }), name);
    expect(after.map((r) => [r.value?.toFixed(), r.from, r.unsure, r.canFetch])).toEqual([["250", "fetched", null, false]]);
  });

  it("uses the owner's own value over a fetched one, and keeps the fetched one to show beside it", () => {
    const got = fetched();
    const [row] = fmvRows([wantedRow({})], loaded({ owner: { K: "300" }, sources: { K: { perUnit: D(300), from: "owner", fetched: got, sure: true, reason: null } } }), name);
    expect([row!.value?.toFixed(), row!.from, row!.fetched?.perUnit.toFixed(), row!.missing]).toEqual(["300", "owner", "250", null]);
  });

  it("says why there is no value: only the owner can give it, no ISIN, looked for and not found, or not asked yet", () => {
    const rows = fmvRows(
      [wantedRow({ key: "A", ownerOnly: true, sold: { plain: 0, restructured: 2 } }), wantedRow({ key: "B", isin: null }), wantedRow({ key: "C" }), wantedRow({ key: "D" })],
      // a value fetched before the units were seen to come out of another holding does not apply to them
      loaded({ notFound: { C: "not_in_exchange_files" }, sources: { A: fromFetch(fetched()) } }),
      (id) => id,
    );
    expect(Object.fromEntries(rows.map((r) => [r.key, [r.missing, r.canFetch, r.value]]))).toEqual({
      A: ["owner_only", false, null],
      B: ["no_isin", false, null],
      C: ["not_in_exchange_files", true, null],
      D: [null, true, null],
    });
    // what the row says can be fetched is what the module would ask the files for when asked again
    expect(rows.filter((r) => r.canFetch).map((r) => r.key).sort()).toEqual(["C", "D"]);
    expect(fmv2018ToFetch([wantedRow({ key: "C" }), wantedRow({ key: "D" })], loaded({ notFound: { C: "not_in_exchange_files" } }), true).map((w) => w.key)).toEqual(["C", "D"]);
  });

  it("marks a fetched value that is not sure, and lots a fetched value does not cover", () => {
    const differ = fetched({ bse: D(250), nse: D(240), sure: false, reason: "exchanges_differ" });
    const [row] = fmvRows([wantedRow({ sold: { plain: 1, restructured: 1 } })], loaded({ sources: { K: fromFetch(differ) } }), name);
    expect([row!.unsure, row!.someNeedOwner, row!.sold]).toEqual(["exchanges_differ", true, 2]);
    // once the owner gives a value it covers every lot
    const [own] = fmvRows([wantedRow({ sold: { plain: 1, restructured: 1 } })], loaded({ owner: { K: "10" } }), name);
    expect(own!.someNeedOwner).toBe(false);
  });

  it("puts the instruments without a value first, then by name", () => {
    const rows = fmvRows([wantedRow({ key: "A", instrumentId: "Zed" }), wantedRow({ key: "B", instrumentId: "Mid" }), wantedRow({ key: "C", instrumentId: "Abe" })], loaded({ owner: { C: "5" } }), (id) => id);
    expect(rows.map((r) => r.name)).toEqual(["Mid", "Zed", "Abe"]);
  });
});

describe("the tab's sentences", () => {
  it("says where a fetched value came from", () => {
    expect(fetchedText(fetched({ basis: "nav", bse: null }))).toBe("AMFI's NAV of 31 Jan 2018");
    expect(fetchedText(fetched())).toBe("The highest price on BSE on 31 Jan 2018");
    expect(fetchedText(fetched({ bse: null, nse: D(240), day: "2018-01-30" }))).toBe("The highest price on NSE on 30 Jan 2018");
    expect(fetchedText(fetched({ nse: D("240.5") }))).toBe("The higher of the two exchanges' highest prices on 31 Jan 2018: BSE ₹250, NSE ₹240.50");
  });

  it("says which file could not be read, and how", () => {
    expect(fetchErrorText({ source: "nse", day: "2018-01-31", code: "http", status: 403, said: null })).toBe("NSE answered with an error (403) when asked for its file of 31 Jan 2018.");
    expect(fetchErrorText({ source: "amfi", day: "2018-01-31", code: "layout", status: 200, said: null })).toBe("The file of 31 Jan 2018 from AMFI does not have the columns the app reads.");
    for (const code of ["network", "http", "no_bytes", "not_a_zip", "layout"] as const) expect(fetchErrorText({ source: "bse", day: "2018-01-30", code, status: null, said: null })).toContain("BSE");
  });

  it("says whether the schedule matches the year's figure", () => {
    const report = capitalGains(analytics, { fmv2018: { INE000A01011: "250" } });
    const schedule = schedule112A(report.years[0]!, analytics.ctx.instruments);
    expect(schedule.complete).toBe(true);
    expect(crossCheckText(schedule.crossCheck)).toBe("Cross-check: the schedule's balance, ₹1,000, matches the long-term gain under this section that By year shows, ₹1,000, but for the schedule's rounding to whole rupees.");
    // without the value the lot is left out of the schedule, and the check says so
    const incomplete = schedule112A(capitalGains(analytics).years[0]!, analytics.ctx.instruments);
    expect(incomplete.complete).toBe(false);
    expect(crossCheckText(incomplete.crossCheck)).toContain("the gain on the lots left out, ₹1,600,");
    expect(crossCheckText({ schedule: D(100), foundation: D(500), leftOut: ZERO, difference: D(-400), tolerance: D(3), ok: false })).toContain("differs by ₹400 from");
  });
});
