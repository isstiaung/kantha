import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { nextTask, type TaskEvent, type TaskState } from "./task";
import { TaskLine } from "./TaskLine";

const after = (...events: TaskEvent[]): TaskState => events.reduce<TaskState>(nextTask, { step: "idle" });
const start = { type: "start", of: "csv" } as const;
const error = new Error("disk full");

describe("a piece of work", () => {
  it("starts, says what it is at, and ends one way", () => {
    expect(after(start)).toEqual({ step: "working", of: "csv", label: null });
    expect(after(start, { type: "say", label: "Writing" })).toEqual({ step: "working", of: "csv", label: "Writing" });
    expect(after(start, { type: "done", text: "Saved" })).toEqual({ step: "done", text: "Saved" });
    expect(after(start, { type: "cancel" })).toEqual({ step: "cancelled" });
    expect(after(start, { type: "fail", error })).toEqual({ step: "failed", error });
  });
  it("is not started twice, nor cleared while it runs", () => {
    const working = after(start);
    expect(nextTask(working, { type: "start", of: "pdf" })).toBe(working);
    expect(nextTask(working, { type: "clear" })).toBe(working);
  });
  it("a new start drops what the last one said", () => {
    expect(after(start, { type: "fail", error }, start)).toEqual({ step: "working", of: "csv", label: null });
    expect(after(start, { type: "done", text: "Saved" }, { type: "clear" })).toEqual({ step: "idle" });
  });
  it("hears nothing once it ended", () => {
    const done = after(start, { type: "done", text: "Saved" });
    for (const late of [{ type: "say", label: "x" }, { type: "fail", error }, { type: "cancel" }] as const) expect(nextTask(done, late)).toBe(done);
  });
});

describe("its line", () => {
  const html = (state: TaskState) => renderToStaticMarkup(createElement(TaskLine, { state }));
  it("is green only for something done", () => {
    expect(html({ step: "done", text: "Saved" })).toMatch(/emerald[^>]*>Saved</);
    const cancelled = html({ step: "cancelled" });
    expect(cancelled).toContain("Cancelled. Nothing was changed.");
    expect(cancelled).not.toContain("emerald");
    expect(html({ step: "working", of: null, label: "Writing" })).not.toContain("emerald");
  });
  it("says a failure as an alert, and nothing at all when idle", () => {
    expect(html({ step: "failed", error })).toMatch(/role="alert"[^>]*><div[^>]*>disk full</);
    expect(html({ step: "idle" }).replace(/<[^>]+>/g, "")).toBe("");
  });
});
