// When each recurring statement is next out. Pure cases against the catalogue's cadences, then through the Sources overview.
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import * as repo from "@/core/repo";
import { DOCUMENT_GUIDES, PLAN_SOURCES, guideById } from "./catalogue";
import { addMonths, nextPeriodEnd, sourceDue } from "./due";
import { dueNow, sourcesOverview, statementsDue } from "./sources";

const guides = (sourceId: string) => PLAN_SOURCES.find((s) => s.id === sourceId)!.guides.map(guideById);

describe("period ends", () => {
  it("months, quarters (the FY's) and financial years, strictly after the day", () => {
    expect(nextPeriodEnd({ every: "month", availableAfterDays: 0 }, "2026-09-30")).toBe("2026-10-31");
    expect(nextPeriodEnd({ every: "month", availableAfterDays: 0 }, "2026-09-20")).toBe("2026-09-30");
    expect(nextPeriodEnd({ every: "month", availableAfterDays: 0 }, "2026-12-31")).toBe("2027-01-31");
    expect(nextPeriodEnd({ every: "quarter", availableAfterDays: 0 }, "2026-06-30")).toBe("2026-09-30");
    expect(nextPeriodEnd({ every: "quarter", availableAfterDays: 0 }, "2026-11-02")).toBe("2026-12-31");
    expect(nextPeriodEnd({ every: "year", availableAfterDays: 0 }, "2026-03-31")).toBe("2027-03-31");
    expect(nextPeriodEnd({ every: "year", availableAfterDays: 0 }, "2025-12-01")).toBe("2026-03-31");
  });
  it("months added keep the day, clamped to the month's end", () => {
    expect(addMonths("2026-08-15", 1)).toBe("2026-09-15");
    expect(addMonths("2026-01-31", 1)).toBe("2026-02-28");
    expect(addMonths("2026-12-10", 1)).toBe("2027-01-10");
  });
});

describe("sourceDue", () => {
  it("monthly CAS: data to 20 Sep is due 15 Oct and overdue mid-Nov; a statement through 30 Sep is up to date until 15 Nov", () => {
    const g = guides("depository-cas");
    const partSep = { guides: g, lastCovered: "2026-09-20", closed: false };
    expect(sourceDue(partSep, "2026-10-14")).toMatchObject({ status: "up_to_date", nextDue: "2026-10-15" });
    expect(sourceDue(partSep, "2026-10-15")).toMatchObject({ status: "due", dueGuides: ["depository-cas"] });
    expect(sourceDue(partSep, "2026-11-14")!.status).toBe("due");
    expect(sourceDue(partSep, "2026-11-15")!.status).toBe("overdue");
    const fullSep = { guides: g, lastCovered: "2026-09-30", closed: false };
    expect(sourceDue(fullSep, "2026-10-20")).toMatchObject({ status: "up_to_date", nextDue: "2026-11-15", dueGuides: [] });
    expect(sourceDue(fullSep, "2026-12-16")!.status).toBe("overdue");
  });

  it("quarterly Tax P&L: Q1 in hand, Q2's out a few days after 30 Sep; the full FY's quarter after 31 Mar", () => {
    const taxpnl = [guideById("zerodha-taxpnl")];
    const q1 = sourceDue({ guides: taxpnl, lastCovered: "2026-06-30", closed: false }, "2026-08-01")!;
    expect(q1.guides).toEqual([{ guideId: "zerodha-taxpnl", periodEnd: "2026-09-30", nextDue: "2026-10-05" }]);
    expect(q1.status).toBe("up_to_date");
    expect(sourceDue({ guides: taxpnl, lastCovered: "2026-06-30", closed: false }, "2026-10-05")!.status).toBe("due");
    expect(sourceDue({ guides: taxpnl, lastCovered: "2026-03-31", closed: false }, "2026-07-05")).toMatchObject({ status: "due", nextDue: "2026-07-05" });
  });

  it("Zerodha: the soonest of its guides sets the date; the yearly funds statement is not due with the quarterly ones", () => {
    const d = sourceDue({ guides: guides("zerodha"), lastCovered: "2026-06-30", closed: false }, "2026-10-06")!;
    expect(d.nextDue).toBe("2026-10-05");
    expect(d.dueGuides).toContain("zerodha-taxpnl");
    expect(d.dueGuides).not.toContain("zerodha-funds-statement");
  });

  it("a card runs a month on from its last statement's own end, not the calendar", () => {
    const g = guides("hdfc-card");
    expect(sourceDue({ guides: g, lastCovered: "2026-08-15", closed: false }, "2026-09-10")).toMatchObject({ status: "up_to_date", nextDue: "2026-09-18" });
    expect(sourceDue({ guides: g, lastCovered: "2026-08-15", closed: false }, "2026-09-18")!.status).toBe("due");
    expect(sourceDue({ guides: g, lastCovered: "2026-08-15", closed: false }, "2026-10-19")!.status).toBe("overdue");
  });

  it("a closed account, and a source that never recurs, never come due", () => {
    expect(sourceDue({ guides: guides("hdfc-bank"), lastCovered: "2020-01-31", closed: true }, "2026-11-07")).toBeNull();
    expect(sourceDue({ guides: guides("physical-gold"), lastCovered: null, closed: false }, "2026-11-07")).toBeNull();
  });

  it("a never-imported source is not started, with nothing due", () => {
    expect(sourceDue({ guides: guides("nps"), lastCovered: null, closed: false }, "2026-11-07")).toEqual({ status: "not_started", lastCovered: null, nextDue: null, guides: [], dueGuides: [] });
  });

  it("the cadences asked for are set; a guide for the odd day has none", () => {
    const every = (id: string) => DOCUMENT_GUIDES.find((g) => g.id === id)!.cadence?.every;
    expect(["depository-cas", "cams-cas", "bank-statement-hdfc", "bank-statement-axis", "card-statement-sbi"].map(every)).toEqual(["month", "month", "month", "month", "month"]);
    expect(["zerodha-taxpnl", "nps-transactions", "stable-bonds-report", "wint-holdings"].map(every)).toEqual(["quarter", "quarter", "quarter", "quarter"]);
    expect(["ppf-statement", "zerodha-funds-statement", "indmoney-us-statement", "equitylist-grants"].map(every)).toEqual(["year", "year", "year", "year"]);
    expect(["axis-forex-statement"].map(every)).toEqual([undefined]);
  });
});

describe("through the Sources overview", () => {
  it("last covered from the files' periods; a closed account skipped; counted and listed as due", async () => {
    const { db, close } = await testDb();
    const axis = await repo.createAccount(db, { name: "Savings", institution: "Axis Bank", type: "bank", currency: "INR", country: "IN" });
    await repo.createImportBatch(db, { source: "generic_csv", accountId: axis.id, filename: "sep.csv", sha256: "sep", storedPath: null, rowCount: 0, params: { period: { from: "2026-09-01", to: "2026-09-30" } } });
    const canara = await repo.createAccount(db, { name: "Savings", institution: "Canara Bank", type: "bank", currency: "INR", country: "IN" });
    await repo.createImportBatch(db, { source: "generic_csv", accountId: canara.id, filename: "old.csv", sha256: "old", storedPath: null, rowCount: 0, params: { period: { from: "2020-01-01", to: "2020-01-31" } } });
    await repo.updateAccount(db, canara.id, { status: "closed" });

    const o = await sourcesOverview(db, "2026-11-07");
    const row = (id: string) => o.groups.flatMap((g) => g.sources).find((s) => s.id === id)!;
    expect(row("axis-bank").due).toMatchObject({ status: "due", lastCovered: "2026-09-30", nextDue: "2026-11-05", dueGuides: ["bank-statement-axis"] });
    expect(row("canara-bank").due).toBeNull();
    expect(row("nps").due!.status).toBe("not_started");
    expect(o.totals.due).toBe(1);
    expect(dueNow(o).map((s) => s.id)).toEqual(["axis-bank"]);
    expect((await statementsDue(db, "2026-11-07")).map((s) => s.id)).toEqual(["axis-bank"]);
    expect(await statementsDue(db, "2026-11-04")).toEqual([]);
    close();
  });
});
