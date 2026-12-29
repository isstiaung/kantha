// The gate in front of the app. It asks the Rust side whether a password is set and whether the data is open.
// Locked, it shows the lock screen and nothing else: the data provider is not mounted, so nothing is opened and no query runs.
// With no password, or once unlocked, it shows the app.
//
// While the app is open behind a password the gate is also what locks it again: the side bar's Lock, Cmd+Shift+L, and the time
// with nobody at it. Locking closes the data on the Rust side, which forgets the key, and loads the window again, so nothing
// read from the data stays in memory.
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { DEFAULT_SETTINGS } from "@/core/repo/settings";
import { whenQuiet } from "@/core/quiet";
import { lockHeld } from "@/platform/lockHold";
import { lockView, vaultCloseSecondCopy, vaultLock, vaultStatus, type VaultStatus } from "@/platform/vault";
import { vaultProblemText } from "@/platform/vaultText";
import { t } from "@/strings";
import { Button, Dialog } from "@/ui/primitives";
import { isLockShortcut, startIdleLock } from "./idleLock";
import { AlreadyOpen, DamagedLock, LockScreen } from "./LockScreen";

export interface VaultContextValue {
  status: VaultStatus;
  /** Asks the lock's state again: after a password was set or removed, Touch ID changed, or a restore brought another lock. */
  refresh: () => Promise<void>;
  /** Locks the app now. While an import, a backup or a restore runs it says to wait instead. */
  lock: () => void;
  /** The minutes with nobody at the app before it locks itself (0: never), once the settings are read. */
  setLockAfter: (minutes: number) => void;
}

const NO_LOCK: VaultContextValue = {
  status: { state: "none", touchId: { available: false, enabled: false } },
  refresh: async () => undefined,
  lock: () => undefined,
  setLockAfter: () => undefined,
};

const VaultContext = createContext<VaultContextValue>(NO_LOCK);

/** The app's lock, from any page. Outside the gate (a test drawing one page): no password set. */
export const useVault = (): VaultContextValue => useContext(VaultContext);

/** Gives a page a lock of the test's own making. The app itself is given its lock by `VaultGate` alone. */
export const VaultProvider = VaultContext.Provider;

export type GateState = { phase: "checking" } | { phase: "failed"; why: string } | { phase: "ready"; status: VaultStatus };

/** Whether the app itself is shown: only once the lock's state is known and the data is open. */
export const gateShowsApp = (state: GateState): boolean => {
  if (state.phase !== "ready") return false;
  const view = lockView(state.status);
  return view === "none" || view === "unlocked";
};

let locking = false;

/** How long locking waits for a write under way (a decision being applied): they take well under this. */
const WAIT_FOR_WRITE_MS = 10_000;

/**
 * Locks: the Rust side closes the data and forgets the key, then the window loads again and comes up at the lock screen with
 * nothing of the data left in memory. A write under way is let finish first. Should closing fail, the window still loads
 * again and shows the state it is really in.
 */
export async function lockAndReload(lock: () => Promise<void> = vaultLock, reload: () => void = () => window.location.reload()): Promise<void> {
  if (locking) return;
  locking = true;
  try {
    // half of a change (its rows, and not yet its line in the journal) would be lost with the data closed under it
    await whenQuiet(WAIT_FOR_WRITE_MS);
    await lock();
  } catch {
    // the window loads again either way
  } finally {
    locking = false;
  }
  reload();
}

export function VaultGate({ children }: { children: ReactNode }) {
  const [state, setState] = useState<GateState>({ phase: "checking" });
  const [lockAfter, setLockAfter] = useState<number>(DEFAULT_SETTINGS.lockAfterMinutes);
  const [heldNotice, setHeldNotice] = useState(false);

  const refresh = useCallback(async () => {
    try {
      setState({ phase: "ready", status: await vaultStatus() });
    } catch (e) {
      setState({ phase: "failed", why: vaultProblemText(e) });
    }
  }, []);
  useEffect(() => {
    void refresh();
  }, [refresh]);

  const lock = useCallback(() => {
    if (lockHeld()) setHeldNotice(true);
    else void lockAndReload();
  }, []);

  const unlocked = state.phase === "ready" && state.status.state === "unlocked";

  useEffect(() => {
    if (!unlocked) return;
    const onKey = (e: KeyboardEvent): void => {
      if (!isLockShortcut(e)) return;
      e.preventDefault();
      lock();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [unlocked, lock]);

  useEffect(() => {
    if (!unlocked) return;
    return startIdleLock({ minutes: lockAfter, onIdle: () => void lockAndReload(), held: lockHeld });
  }, [unlocked, lockAfter]);

  const value = useMemo<VaultContextValue>(
    () => ({ status: state.phase === "ready" ? state.status : NO_LOCK.status, refresh, lock, setLockAfter }),
    [state, refresh, lock],
  );

  return (
    <VaultContext.Provider value={value}>
      <VaultGateView state={state} onRetry={() => void refresh()} onUnlocked={refresh}>
        {children}
      </VaultGateView>
      <Dialog open={heldNotice} onClose={() => setHeldNotice(false)} title={t("app.lock.held.title")} width="max-w-md">
        <div className="space-y-4 text-sm">
          <p>{t("app.lock.held.message")}</p>
          <div className="flex justify-end">
            <Button variant="primary" onClick={() => setHeldNotice(false)}>
              {t("app.dialog.close")}
            </Button>
          </div>
        </div>
      </Dialog>
    </VaultContext.Provider>
  );
}

/** What the gate shows for a state: the app only when `gateShowsApp`; locked, the lock screen alone; damaged, what was found and the
 * way on, and no password field, for none can open it; open in another copy of the app, that and the way to close this one. */
export function VaultGateView({ state, children, onRetry, onUnlocked }: { state: GateState; children: ReactNode; onRetry?: () => void; onUnlocked?: () => Promise<void> | void }) {
  if (gateShowsApp(state)) return <>{children}</>;
  if (state.phase === "checking") return <div className="h-full" aria-busy="true" />;
  if (state.phase === "failed") {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 p-8 text-center">
        <div className="text-lg font-semibold">{t("app.lock.checkFailed")}</div>
        <pre className="max-w-xl whitespace-pre-wrap text-left text-xs text-red-600">{state.why}</pre>
        <p className="text-xs text-neutral-500">{t("app.lock.checkHint")}</p>
        <Button onClick={onRetry}>{t("app.lock.checkAgain")}</Button>
      </div>
    );
  }
  if (lockView(state.status) === "elsewhere") return <AlreadyOpen onClose={() => void vaultCloseSecondCopy()} />;
  const { touchId, problem } = state.status;
  const passwordsFile = state.status.passwordsFile === true;
  if (lockView(state.status) === "damaged") return <DamagedLock found={problem ?? ""} passwordsFile={passwordsFile} onChanged={() => onUnlocked?.()} />;
  return <LockScreen touchId={touchId.available && touchId.enabled} passwordsFile={passwordsFile} onChanged={() => onUnlocked?.()} />;
}

/** "Lock" at the foot of the side bar: there only while a password is set (and so the app is open behind it). */
export function LockControl() {
  const vault = useVault();
  if (vault.status.state !== "unlocked") return null;
  return (
    <div className="border-t border-neutral-200 p-2 dark:border-neutral-800">
      <button
        type="button"
        onClick={vault.lock}
        title={t("app.lock.menuHint")}
        className="w-full rounded-md px-2 py-1.5 text-left text-sm text-neutral-700 hover:bg-neutral-100 dark:text-neutral-300 dark:hover:bg-neutral-800"
      >
        {t("app.lock.menu")}
      </button>
    </div>
  );
}
