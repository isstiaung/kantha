import { describe, expect, it } from "vitest";
import type { FolderPlan, LineStatus, PlanLine } from "@/core/importers/folder";
import { canChoose, canRead, canRun, folderScreen, nothingRead, type FolderEvent, type FolderScreen } from "./folderScreen";

const line = (id: string, status: LineStatus = "new"): PlanLine => ({ id, status, detail: "", file: { path: `/${id}.csv` } }) as unknown as PlanLine;
const plan = (...lines: PlanLine[]): FolderPlan => ({ files: [], lines });
const after = (s: FolderScreen, ...events: FolderEvent[]) => events.reduce(folderScreen, s);
const planned = (...lines: PlanLine[]) => after(nothingRead(null), { type: "read", id: 1, source: ["/a"] }, { type: "planned", id: 1, plan: plan(...lines) });
const did = (id: string, state: "done" | "skipped" | "failed", reading = 1): FolderEvent => ({ type: "line", id: reading, line: id, progress: { state, text: state } });
const ran: FolderEvent = { type: "ran", id: 1, summary: "done", problems: [], imported: "imported just now", nothingNew: "nothing new" };

describe("the folder import's screen", () => {
  it("does not import while a line is being planned again, then imports the new plan", () => {
    const waiting = after(planned(line("x")), { type: "replan" });
    expect([canRun(waiting), canChoose(waiting), canRead(waiting)]).toEqual([false, false, false]);
    expect(folderScreen(waiting, { type: "run" })).toBe(waiting);
    const again = after(waiting, { type: "replanned", id: 1, plan: plan(line("y")), paths: new Set(["/x.csv"]) }, { type: "run" });
    expect(again.at === "running" && again.plan.lines.map((l) => l.id)).toEqual(["y"]);
  });

  it("a choice that could not be saved leaves the plan as it was, ready again", () => {
    const s = after(planned(line("x")), { type: "replan" }, { type: "choiceFailed", id: 1, error: "no" });
    expect([canRun(s), s.error]).toEqual([true, "no"]);
  });

  it("a choice that is saved but could not be planned waits: Import is ready only with a plan made after it", () => {
    const failed = after(planned(line("x"), line("y")), { type: "replan" }, { type: "replanFailed", id: 1, error: "no", paths: new Set(["/x.csv"]) });
    expect([canRun(failed), canChoose(failed), canRead(failed)]).toEqual([false, true, true]);
    expect(folderScreen(failed, { type: "run" })).toBe(failed);
    // another file's choice does not make up for it; its own does, or reading the folder again
    const other = after(failed, { type: "replan" }, { type: "replanned", id: 1, plan: plan(line("x"), line("y")), paths: new Set(["/y.csv"]) });
    expect(canRun(other)).toBe(false);
    expect(canRun(after(other, { type: "replan" }, { type: "choiceFailed", id: 1, error: "no" }))).toBe(false);
    expect(canRun(after(other, { type: "replan" }, { type: "replanned", id: 1, plan: plan(line("x")), paths: new Set(["/x.csv"]) }))).toBe(true);
    expect(canRun(after(failed, { type: "read", id: 2, source: null }, { type: "planned", id: 2, plan: plan(line("x")) }))).toBe(true);
  });

  it("keeps the plan that is running when files are dropped or a folder is chosen, and says so", () => {
    const running = after(planned(line("x")), { type: "run" });
    expect(folderScreen(running, { type: "read", id: 2, source: ["/b"] })).toBe(running);
    const told = folderScreen(running, { type: "refused" });
    expect(told).toEqual({ ...running, refused: true });
    expect(after(told, did("x", "done"), ran)).toMatchObject({ at: "ran", summary: "done", refused: true });
    const replanning = after(planned(line("x")), { type: "replan" }, { type: "refused" });
    expect(replanning).toMatchObject({ at: "planned", replanning: true, refused: true });
    expect(after(replanning, { type: "replanned", id: 1, plan: plan(line("x")), paths: new Set() }, { type: "run" })).toMatchObject({ refused: false });
    expect([canRead(running), canChoose(running), canRun(running)]).toEqual([false, false, false]);
  });

  it("leaves out what arrives from a reading that was replaced", () => {
    const s = after(nothingRead(null), { type: "read", id: 1, source: ["/a"] }, { type: "read", id: 2, source: ["/b"] });
    for (const late of [
      { type: "found", id: 1, root: "/a" },
      { type: "note", id: 1, text: "Reading a" },
      { type: "planned", id: 1, plan: plan(line("x")) },
      { type: "readFailed", id: 1, error: "no" },
    ] satisfies FolderEvent[]) expect(folderScreen(s, late)).toBe(s);
    expect(after(s, { type: "planned", id: 2, plan: plan(line("y")) })).toMatchObject({ at: "planned", source: ["/b"], progress: {} });
  });

  it("what a run did follows its lines, and goes when they are planned again or the folder is read again", () => {
    const done = after(planned(line("x"), line("y"), line("z"), line("old", "imported")), { type: "run" }, did("x", "done"), did("y", "skipped"), did("z", "failed"), ran);
    expect(done.at === "ran" && done.plan.lines.map((l) => l.status)).toEqual(["imported", "nothing_new", "new", "imported"]);
    expect(canRun(done)).toBe(true); // the one that failed
    const again = after(done, { type: "replan" }, { type: "replanned", id: 1, plan: plan(line("x"), line("y"), line("z")), paths: new Set(["/x.csv"]) });
    expect(again.at === "planned" && Object.keys(again.progress)).toEqual(["y", "z"]);
    const reread = after(done, { type: "read", id: 2, source: ["/a"] }, { type: "planned", id: 2, plan: plan(line("x")) });
    expect(reread.at === "planned" && reread.progress).toEqual({});
  });

  it("a second run does not take a line's earlier result for its own", () => {
    const first = after(planned(line("x"), line("z")), { type: "run" }, did("x", "done"), did("z", "failed"), ran);
    const second = after(first, { type: "run" }, did("z", "done"), ran);
    expect(second.at === "ran" && second.plan.lines.map((l) => [l.id, l.status])).toEqual([["x", "imported"], ["z", "imported"]]);
  });

  it("a run that stops with an error leaves the plan to be run again; nothing to import is not run", () => {
    const s = after(planned(line("x")), { type: "run" }, { type: "runFailed", id: 1, error: "no" });
    expect([s.at, s.error, canRun(s)]).toEqual(["planned", "no", true]);
    expect(canRun(planned(line("old", "imported")))).toBe(false);
  });
});
