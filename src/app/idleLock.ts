// The app locks itself after a chosen time with nobody at it, and on Cmd+Shift+L. "Nobody at it" is no pointer,
// key or wheel in the window. The time is counted on the clock, not by a countdown, so a Mac that slept past it locks as it
// wakes. Nothing here knows React or Tauri: what locking does is given.

/** The choices offered under Settings, in minutes; 0 is never. The app's own default is in DEFAULT_SETTINGS. */
export const LOCK_AFTER_CHOICES = [5, 15, 60, 0] as const;

/** What counts as someone using the app. */
export const ACTIVITY_EVENTS = ["pointerdown", "pointermove", "keydown", "wheel"] as const;

/** While something that must not be cut short is running, how often the timer looks whether it has ended. */
export const HELD_RECHECK_MS = 5_000;

type Listens = { addEventListener(type: string, listener: () => void, options?: AddEventListenerOptions): void; removeEventListener(type: string, listener: () => void, options?: EventListenerOptions): void };

export interface IdleLockOptions {
  /** Minutes with no activity before `onIdle`; 0, less, or not a number never locks. */
  minutes: number;
  /** Called once, when the time has passed with no activity and nothing holds the lock off. */
  onIdle: () => void;
  /** True while something that must not be cut short is running: the lock waits for it, then goes ahead if still idle. */
  held?: () => boolean;
  /** Where activity is heard; the window. */
  target?: Listens;
}

/** Starts watching. Returns the stop. */
export function startIdleLock({ minutes, onIdle, held = () => false, target = globalThis.window }: IdleLockOptions): () => void {
  if (!Number.isFinite(minutes) || minutes <= 0 || !target) return () => undefined;
  const limit = minutes * 60_000;
  let last = Date.now();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let done = false;

  const check = (): void => {
    timer = null;
    if (done) return;
    const left = limit - (Date.now() - last);
    if (left > 0) timer = setTimeout(check, left);
    else if (held()) timer = setTimeout(check, HELD_RECHECK_MS);
    else {
      stop();
      onIdle();
    }
  };
  const active = (): void => {
    last = Date.now();
  };
  const stop = (): void => {
    done = true;
    if (timer !== null) clearTimeout(timer);
    timer = null;
    for (const type of ACTIVITY_EVENTS) target.removeEventListener(type, active, { capture: true });
  };

  for (const type of ACTIVITY_EVENTS) target.addEventListener(type, active, { capture: true, passive: true });
  timer = setTimeout(check, limit);
  return stop;
}

/** The lock shortcut's own test, apart from the DOM: Cmd (Ctrl elsewhere) with Shift, and L. */
export function isLockShortcut(e: { key: string; metaKey: boolean; ctrlKey: boolean; shiftKey: boolean; altKey: boolean }): boolean {
  return (e.metaKey || e.ctrlKey) && e.shiftKey && !e.altKey && e.key.toLowerCase() === "l";
}
