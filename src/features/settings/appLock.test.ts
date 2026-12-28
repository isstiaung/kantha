// Settings → App lock: what the card checks before it asks the Rust side for anything, where it says what went
// wrong, the choices of "Lock after" and that the choice is a setting kept and journalled like the others, and the card itself
// drawn to static markup with no password set and with one.
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/app/DbProvider", () => ({ useDb: () => ({ db: {} }) }));
vi.mock("@/platform/env", () => ({ isTauri: () => true }));

import { VaultProvider, type VaultContextValue } from "@/app/VaultGate";
import { keys } from "@/app/queries";
import { testDb } from "@/core/db/testing";
import { describeDecision, perform } from "@/core/decisions";
import * as repo from "@/core/repo";
import { DEFAULT_SETTINGS } from "@/core/repo/settings";
import type { VaultStatus } from "@/platform/vault";
import { AppLockCard } from "./AppLockCard";
import { checkNewPassword, commandProblem, lockAfterLabel, lockAfterOptions } from "./appLock";

const words = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/\s+/g, " ").trim();
const buttons = (html: string) => [...html.matchAll(/<button[^>]*>([^<]*)<\/button>/g)].map((m) => m[1]);
const leaks = (html: string) => words(html).match(/\b(?:app|settings|terms)\.[a-z]\w*(?:\.\w+)+|vault:|\b[a-z]+(?:_[a-z0-9]+)+\b/g) ?? [];

function card(status: VaultStatus, lockAfterMinutes = DEFAULT_SETTINGS.lockAfterMinutes): string {
  const client = new QueryClient();
  client.setQueryData(keys.settings, { ...DEFAULT_SETTINGS, lockAfterMinutes });
  const vault: VaultContextValue = { status, refresh: async () => undefined, lock: () => undefined, setLockAfter: () => undefined };
  const el: ReactElement = createElement(QueryClientProvider, { client }, createElement(VaultProvider, { value: vault }, createElement(AppLockCard)));
  return renderToStaticMarkup(el);
}

describe("a new password", () => {
  it("must be 8 characters or more, said under the password", () => {
    expect(checkNewPassword("", "")).toEqual({ at: "password", text: "Password must be 8 characters or more." });
    expect(checkNewPassword("seven77", "seven77")).toEqual({ at: "password", text: "Password must be 8 characters or more." });
    expect(checkNewPassword("eight888", "eight888")).toBeNull();
  });

  it("must be typed the same twice, said under the second", () => {
    expect(checkNewPassword("synthetic-pass-1", "synthetic-pass-2")).toEqual({ at: "again", text: "The two passwords must be the same." });
    expect(checkNewPassword("synthetic-pass-1", "synthetic-pass-1")).toBeNull();
  });
});

describe("what a lock command's failure is said as", () => {
  const where = { wrongAt: "current" as const, wrongText: "settings.appLock.errors.wrongCurrent" as const, weakAt: "password" as const, failed: (why: string) => `Could not change the password. ${why}` };
  it("a wrong password under the field it was typed in, a short one under the new one, anything else under the form", () => {
    expect(commandProblem("vault:wrong_password", where)).toEqual({ at: "current", text: "That is not the current password. Nothing was changed." });
    expect(commandProblem("vault:weak_password", where)).toEqual({ at: "password", text: "Password must be 8 characters or more." });
    expect(commandProblem("vault:io: disk full", where)).toEqual({ at: "form", text: "Could not change the password. The app could not read or write its data on this computer: disk full" });
    expect(commandProblem("vault:locked", where)).toEqual({ at: "form", text: "Could not change the password. The app is locked. Unlock it and try again." });
  });
});

describe("lock after", () => {
  it("offers 5 minutes, 15 minutes, 1 hour and never, in that order", () => {
    expect(lockAfterOptions(15)).toEqual([
      { minutes: 5, label: "5 minutes" },
      { minutes: 15, label: "15 minutes" },
      { minutes: 60, label: "1 hour" },
      { minutes: 0, label: "Never" },
    ]);
  });

  it("adds a time in force that is none of them, in its place", () => {
    expect(lockAfterOptions(30).map((o) => o.label)).toEqual(["5 minutes", "15 minutes", "30 minutes", "1 hour", "Never"]);
    expect(lockAfterOptions(1).map((o) => o.label)).toEqual(["1 minute", "5 minutes", "15 minutes", "1 hour", "Never"]);
    expect(lockAfterOptions(-3).map((o) => o.minutes)).toEqual([5, 15, 60, 0]);
    expect(lockAfterLabel(0)).toBe("Never");
  });

  it("is 15 minutes until changed, and changing it is a decision kept with the settings", async () => {
    const { db } = await testDb();
    expect((await repo.getAppSettings(db)).lockAfterMinutes).toBe(15);
    const outcome = await perform(db, "settings.save", { lockAfterMinutes: 60 });
    expect(outcome.lockAfterMinutes).toBe(60);
    expect((await repo.getAppSettings(db)).lockAfterMinutes).toBe(60);
    // never: kept as 0
    await perform(db, "settings.save", { lockAfterMinutes: 0 });
    expect((await repo.getAppSettings(db)).lockAfterMinutes).toBe(0);
    expect(describeDecision("settings.save", { patch: { lockAfterMinutes: 0 } })).toBe("Settings: how long the app waits before it locks itself");
  });
});

describe("the card", () => {
  it("with no password set says what a password does and offers to set one", () => {
    const html = card({ state: "none", touchId: { available: true, enabled: false } });
    expect(leaks(html)).toEqual([]);
    expect(words(html)).toContain("App lock");
    expect(words(html)).toContain("The app's data file and the copy it keeps of every statement you imported are then encrypted on this computer");
    expect(buttons(html).filter((b) => b !== "✕")).toEqual(["Set a password…"]);
    expect(html).not.toMatch(/<select/);
  });

  it("with a password set offers lock now, change, export an unlocked copy, turn off, Touch ID and the time", () => {
    const html = card({ state: "unlocked", touchId: { available: true, enabled: true } }, 60);
    expect(leaks(html)).toEqual([]);
    expect(buttons(html).filter((b) => b !== "✕")).toEqual(["Lock now", "Change password…", "Export an unlocked copy…", "Turn off App lock…"]);
    expect(html).toMatch(/<input type="checkbox"[^>]*checked=""/);
    expect(words(html)).toContain("Unlock with Touch ID");
    expect([...html.matchAll(/<option value="(\d+)"( selected="")?>([^<]*)<\/option>/g)].map((m) => [m[1], m[2] !== undefined, m[3]])).toEqual([
      ["5", false, "5 minutes"],
      ["15", false, "15 minutes"],
      ["60", true, "1 hour"],
      ["0", false, "Never"],
    ]);
  });

  it("says so when Touch ID is not available, and the switch cannot be used", () => {
    const html = card({ state: "unlocked", touchId: { available: false, enabled: false } });
    expect(words(html)).toContain("Touch ID is not available on this computer.");
    expect(html).toMatch(/<input type="checkbox"[^>]*disabled=""/);
  });

  it("never holds a password field outside a dialog that is open", () => {
    for (const state of ["none", "unlocked"] as const) expect(card({ state, touchId: { available: false, enabled: false } })).not.toMatch(/type="password"/);
  });
});
