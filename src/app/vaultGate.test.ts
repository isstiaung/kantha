// The gate in front of the app, drawn to static markup and stepped through with a stand-in for the Rust side:
// locked shows the lock screen and nothing of the app; no password, or unlocked, shows the app; a wrong password says so and
// leaves it locked; locking closes the data and then loads the window again.
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: h.invoke }));
vi.mock("@/platform/env", () => ({ isTauri: () => true }));

import type { VaultStatus } from "@/platform/vault";
import { attemptTouchId, attemptUnlock, isResetConfirmed, LockScreenView } from "./LockScreen";
import { gateShowsApp, lockAndReload, LockControl, useVault, VaultGate, VaultGateView, VaultProvider, type GateState, type VaultContextValue } from "./VaultGate";

const status = (state: VaultStatus["state"], touchId = { available: false, enabled: false }): GateState => ({ phase: "ready", status: { state, touchId } });
const APP = "THE-APP-ITSELF";
const app = createElement("div", null, APP);
const render = (el: ReactElement) => renderToStaticMarkup(el);
const words = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/\s+/g, " ").trim();
const buttons = (html: string) => [...html.matchAll(/<button[^>]*>([^<]*)<\/button>/g)].map((m) => m[1]);
/** A catalog key or a code left in what is shown. */
const leaks = (html: string) => words(html).match(/\b(?:app|settings|terms)\.[a-z]\w*(?:\.\w+)+|vault:|\b[a-z]+(?:_[a-z0-9]+)+\b/g) ?? [];
const gate = (state: GateState) => render(createElement(VaultGateView, { state, children: app }));

beforeEach(() => {
  h.invoke.mockReset();
});

describe("the gate", () => {
  it("locked, shows the lock screen and nothing of the app", () => {
    const html = gate(status("locked"));
    expect(html).not.toContain(APP);
    expect(leaks(html)).toEqual([]);
    expect(words(html)).toContain("Kantha");
    expect(words(html)).toContain("The app is locked. Type your password to open it.");
    expect(html).toMatch(/<input[^>]*type="password"/);
    expect(html).toMatch(/<input[^>]*autofocus/i);
    expect(buttons(html)).toEqual(expect.arrayContaining(["Unlock", "Delete all data and import the statements again…"]));
    expect(buttons(html)).not.toContain("Unlock with Touch ID");
    expect(words(html)).toContain("A forgotten password cannot be recovered.");
    expect(gateShowsApp(status("locked"))).toBe(false);
  });

  it("damaged, says so and asks for no password: what was found, what to do, and the way on", () => {
    const damaged: GateState = { phase: "ready", status: { state: "locked", touchId: { available: true, enabled: true }, problem: "vault.json is missing and so is its copy" } };
    const html = gate(damaged);
    expect(gateShowsApp(damaged)).toBe(false);
    expect(html).not.toContain(APP);
    expect(html).not.toMatch(/<input/);
    expect(words(html)).toContain("The app cannot open its data.");
    expect(words(html)).toContain("vault.json is missing and so is its copy");
    expect(words(html)).not.toContain("Type your password");
    expect(buttons(html)).toEqual(expect.arrayContaining(["Delete all data and start again…"]));
    expect(buttons(html)).not.toContain("Unlock");
    expect(buttons(html)).not.toContain("Unlock with Touch ID");
  });

  it("open in another copy of the app, says so, opens nothing, and offers only to close this one", () => {
    const html = gate(status("elsewhere"));
    expect(gateShowsApp(status("elsewhere"))).toBe(false);
    expect(html).not.toContain(APP);
    expect(html).not.toMatch(/<input/);
    expect(leaks(html)).toEqual([]);
    expect(words(html)).toContain("Kantha is already open.");
    expect(words(html)).toContain("Nothing was opened or changed here.");
    expect(buttons(html)).toEqual(["Close this window"]);
  });

  it("with no password, or unlocked, shows the app and no lock screen", () => {
    for (const state of ["none", "unlocked"] as const) {
      const html = gate(status(state));
      expect(html).toBe(`<div>${APP}</div>`);
      expect(gateShowsApp(status(state))).toBe(true);
    }
  });

  it("shows nothing of the app before the state is known, or when it could not be asked", () => {
    expect(gate({ phase: "checking" })).not.toContain(APP);
    expect(gateShowsApp({ phase: "checking" })).toBe(false);
    const failed = gate({ phase: "failed", why: "no answer" });
    expect(failed).not.toContain(APP);
    expect(words(failed)).toContain("Could not check whether the app is locked");
    expect(words(failed)).toContain("no answer");
    expect(buttons(failed)).toEqual(["Try again"]);
    expect(gateShowsApp({ phase: "failed", why: "no answer" })).toBe(false);
  });

  it("as the window loads, before the Rust side has answered, mounts nothing under it", () => {
    let mounted = false;
    const Child = () => {
      mounted = true;
      return createElement("div", null, APP);
    };
    const html = render(createElement(VaultGate, { children: createElement(Child) }));
    expect(html).not.toContain(APP);
    expect(mounted).toBe(false);
    // and nothing was asked of the database
    expect(h.invoke.mock.calls.filter((c) => String(c[0]).startsWith("db_"))).toEqual([]);
  });

  it("offers Touch ID only when it is available and was turned on", () => {
    expect(buttons(gate(status("locked", { available: true, enabled: true })))).toContain("Unlock with Touch ID");
    expect(buttons(gate(status("locked", { available: true, enabled: false })))).not.toContain("Unlock with Touch ID");
    expect(buttons(gate(status("locked", { available: false, enabled: true })))).not.toContain("Unlock with Touch ID");
  });

  it("a page outside the gate sees no password set", () => {
    let seen: string | null = null;
    const Probe = () => {
      seen = useVault().status.state;
      return null;
    };
    render(createElement(Probe));
    expect(seen).toBe("none");
  });
});

describe("the side bar's Lock", () => {
  const bar = (state: VaultStatus["state"]) => {
    const vault: VaultContextValue = { status: { state, touchId: { available: false, enabled: false } }, refresh: async () => undefined, lock: () => undefined, setLockAfter: () => undefined };
    return render(createElement(VaultProvider, { value: vault }, createElement(LockControl)));
  };
  it("is there only while a password is set", () => {
    expect(bar("none")).toBe("");
    expect(buttons(bar("unlocked"))).toEqual(["Lock"]);
    expect(bar("unlocked")).toContain('title="Lock the app now (Cmd+Shift+L)"');
  });
});

describe("unlocking", () => {
  it("with the right password opens", async () => {
    h.invoke.mockResolvedValueOnce(null);
    expect(await attemptUnlock("synthetic-pass-1")).toEqual({ ok: true });
    expect(h.invoke.mock.calls).toEqual([["vault_unlock", { password: "synthetic-pass-1" }]]);
  });

  it("with a wrong password says so and stays locked", async () => {
    h.invoke.mockRejectedValueOnce("vault:wrong_password");
    const result = await attemptUnlock("synthetic-wrong-1");
    expect(result).toEqual({ ok: false, message: "That is not the password. Try again." });
    // the screen with that answer: still the lock screen, the message under the field and announced, the field empty
    const html = render(createElement(LockScreenView, { filled: false, busy: false, problem: result.ok ? null : result.message, touchId: false }));
    expect(html).toMatch(/<span[^>]*role="alert"[^>]*>That is not the password\. Try again\.<\/span>/);
    expect(html).toMatch(/<input[^>]*aria-invalid="true"/);
    expect(html).not.toContain("synthetic-wrong-1");
    expect(html).not.toMatch(/<input[^>]*value=/);
    expect(buttons(html)).toContain("Unlock");
    expect(leaks(html)).toEqual([]);
  });

  it("says what else went wrong in words, never with the password", async () => {
    h.invoke.mockRejectedValueOnce("vault:corrupt: vault.json does not read; given synthetic-pass-1");
    const result = await attemptUnlock("synthetic-pass-1");
    expect(result).toEqual({ ok: false, message: "Could not unlock the app. The file that keeps the app's lock is damaged or missing." });
  });

  it("shows it is working while the password is checked", () => {
    const html = render(createElement(LockScreenView, { filled: true, busy: true, problem: null, touchId: true }));
    expect(buttons(html)).toEqual(expect.arrayContaining(["Unlocking…", "Unlock with Touch ID"]));
    expect(html).toMatch(/<button[^>]*type="submit"[^>]*disabled=""[^>]*>Unlocking…/);
  });

  it("with Touch ID: opens, says nothing when cancelled, and is not offered again once it cannot open the app", async () => {
    h.invoke.mockResolvedValueOnce(null);
    expect(await attemptTouchId()).toEqual({ ok: true });
    expect(h.invoke.mock.calls).toEqual([["vault_unlock_touch_id", { reason: "open your data" }]]);
    h.invoke.mockRejectedValueOnce("vault:touch_id_cancelled");
    expect(await attemptTouchId()).toEqual({ ok: false, message: null });
    h.invoke.mockRejectedValueOnce("vault:touch_id_stale");
    expect(await attemptTouchId()).toEqual({ ok: false, touchIdGone: true, message: "Touch ID can no longer open the app. Unlock with your password, then turn Touch ID on again in Settings." });
    h.invoke.mockRejectedValueOnce("vault:touch_id_unavailable");
    expect(await attemptTouchId()).toMatchObject({ ok: false, touchIdGone: true });
  });
});

describe("a forgotten password", () => {
  it("deletes everything only after the word is typed", () => {
    expect([isResetConfirmed(""), isResetConfirmed("delete"), isResetConfirmed("DELETE all"), isResetConfirmed(" DELETE ")]).toEqual([false, false, false, true]);
  });
});

describe("locking", () => {
  it("closes the data on the Rust side, then loads the window again", async () => {
    const order: string[] = [];
    h.invoke.mockImplementation(async (command: string) => void order.push(command));
    await lockAndReload(undefined, () => order.push("reload"));
    expect(order).toEqual(["vault_lock", "reload"]);
  });

  it("loads the window again even when closing failed, so the screen shows the state it is really in", async () => {
    const reload = vi.fn();
    await lockAndReload(async () => {
      throw new Error("could not close");
    }, reload);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("is done once when asked twice at the same moment", async () => {
    const lock = vi.fn(async () => undefined);
    const reload = vi.fn();
    await Promise.all([lockAndReload(lock, reload), lockAndReload(lock, reload)]);
    expect([lock.mock.calls.length, reload.mock.calls.length]).toEqual([1, 1]);
  });
});
