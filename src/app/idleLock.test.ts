// The app locking itself: after the chosen time with no pointer, key or wheel; never while an import, a backup or
// a restore holds it off; counted on the clock, so a computer that slept past the time locks as it wakes.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { holdLock, lockHeld, withLockHeld } from "@/platform/lockHold";
import { ACTIVITY_EVENTS, HELD_RECHECK_MS, isLockShortcut, LOCK_AFTER_CHOICES, startIdleLock } from "./idleLock";

const MIN = 60_000;

/** A window that only hears: what listens to what, and a way to say something happened. */
function fakeWindow() {
  const listeners = new Map<string, Set<() => void>>();
  return {
    addEventListener: (type: string, f: () => void) => void (listeners.get(type) ?? listeners.set(type, new Set()).get(type)!).add(f),
    removeEventListener: (type: string, f: () => void) => void listeners.get(type)?.delete(f),
    fire: (type: string) => listeners.get(type)?.forEach((f) => f()),
    listening: () => [...listeners].filter(([, set]) => set.size > 0).map(([type]) => type).sort(),
  };
}

describe("the idle lock", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-28T10:00:00"));
  });
  afterEach(() => vi.useRealTimers());

  it("locks once the time has passed with nobody at the app, and only once", () => {
    const target = fakeWindow();
    const onIdle = vi.fn();
    startIdleLock({ minutes: 15, onIdle, target });
    vi.advanceTimersByTime(15 * MIN - 1);
    expect(onIdle).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(onIdle).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(60 * MIN);
    expect(onIdle).toHaveBeenCalledTimes(1);
    // it stopped listening when it locked
    expect(target.listening()).toEqual([]);
  });

  it("starts the time again at every pointer, key or wheel", () => {
    for (const type of ACTIVITY_EVENTS) {
      const target = fakeWindow();
      const onIdle = vi.fn();
      startIdleLock({ minutes: 5, onIdle, target });
      vi.advanceTimersByTime(4 * MIN);
      target.fire(type);
      vi.advanceTimersByTime(4 * MIN);
      expect(onIdle, type).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1 * MIN);
      expect(onIdle, type).toHaveBeenCalledTimes(1);
    }
    expect([...ACTIVITY_EVENTS].sort()).toEqual(["keydown", "pointerdown", "pointermove", "wheel"]);
  });

  it("never locks when the choice is never, and stops when told to", () => {
    const target = fakeWindow();
    const onIdle = vi.fn();
    for (const minutes of [0, -1, Number.NaN]) startIdleLock({ minutes, onIdle, target });
    expect(target.listening()).toEqual([]);
    const stop = startIdleLock({ minutes: 5, onIdle, target });
    expect(target.listening()).toEqual([...ACTIVITY_EVENTS].sort());
    vi.advanceTimersByTime(3 * MIN);
    stop();
    expect(target.listening()).toEqual([]);
    vi.advanceTimersByTime(24 * 60 * MIN);
    expect(onIdle).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("waits for what holds it off, then locks if still nobody is there", () => {
    const target = fakeWindow();
    const onIdle = vi.fn();
    const release = holdLock();
    startIdleLock({ minutes: 5, onIdle, held: lockHeld, target });
    vi.advanceTimersByTime(30 * MIN);
    expect(onIdle).not.toHaveBeenCalled();
    release();
    vi.advanceTimersByTime(HELD_RECHECK_MS);
    expect(onIdle).toHaveBeenCalledTimes(1);
  });

  it("does not lock after the wait when someone came back meanwhile", () => {
    const target = fakeWindow();
    const onIdle = vi.fn();
    const release = holdLock();
    startIdleLock({ minutes: 5, onIdle, held: lockHeld, target });
    vi.advanceTimersByTime(10 * MIN);
    target.fire("keydown");
    release();
    vi.advanceTimersByTime(5 * MIN - 1);
    expect(onIdle).not.toHaveBeenCalled();
    vi.advanceTimersByTime(HELD_RECHECK_MS);
    expect(onIdle).toHaveBeenCalledTimes(1);
  });

  it("goes by the clock: a computer that slept past the time locks as it wakes", () => {
    const target = fakeWindow();
    const onIdle = vi.fn();
    startIdleLock({ minutes: 15, onIdle, target });
    vi.advanceTimersByTime(14 * MIN);
    target.fire("pointermove");
    // asleep for two hours: the clock moves, no timer runs
    vi.setSystemTime(Date.now() + 120 * MIN);
    expect(onIdle).not.toHaveBeenCalled();
    // the timer that was due a minute after the last check fires on waking
    vi.advanceTimersByTime(1 * MIN);
    expect(onIdle).toHaveBeenCalledTimes(1);
  });

  it("offers 5 minutes, 15 minutes, an hour and never", () => {
    expect([...LOCK_AFTER_CHOICES]).toEqual([5, 15, 60, 0]);
  });
});

describe("what holds the lock off", () => {
  it("is counted: the lock is free only when every hold is released, each once", async () => {
    expect(lockHeld()).toBe(false);
    const a = holdLock();
    const b = holdLock();
    a();
    a();
    expect(lockHeld()).toBe(true);
    b();
    expect(lockHeld()).toBe(false);
    await expect(
      withLockHeld(async () => {
        expect(lockHeld()).toBe(true);
        throw new Error("failed part-way");
      }),
    ).rejects.toThrow("failed part-way");
    expect(lockHeld()).toBe(false);
  });
});

describe("the lock shortcut", () => {
  const key = (over: Partial<Parameters<typeof isLockShortcut>[0]>) => ({ key: "l", metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, ...over });
  it("is Cmd+Shift+L (Ctrl+Shift+L elsewhere) and nothing near it", () => {
    expect(isLockShortcut(key({ metaKey: true, shiftKey: true, key: "L" }))).toBe(true);
    expect(isLockShortcut(key({ ctrlKey: true, shiftKey: true }))).toBe(true);
    expect(isLockShortcut(key({ metaKey: true }))).toBe(false);
    expect(isLockShortcut(key({ shiftKey: true }))).toBe(false);
    expect(isLockShortcut(key({ metaKey: true, shiftKey: true, altKey: true }))).toBe(false);
    expect(isLockShortcut(key({ metaKey: true, shiftKey: true, key: "h" }))).toBe(false);
  });
});
