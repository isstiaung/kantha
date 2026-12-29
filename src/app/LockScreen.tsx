// The lock screen: all there is of the app while it is locked. The password opens it; Touch ID does when it was
// turned on, and is offered once by itself as the window loads. A forgotten password cannot be recovered: the one way on is to
// delete everything and import the statements again, behind a typed word.
//
// What is typed stays in the field (never in React state), goes to the one call that checks it, and is wiped from the field
// as that call starts.
import { useEffect, useRef, useState, type RefObject } from "react";
import { vaultReset, vaultUnlock, vaultUnlockTouchId, toVaultError } from "@/platform/vault";
import { vaultProblemText } from "@/platform/vaultText";
import { Logo } from "@/ui/Logo";
import { t } from "@/strings";
import { PasswordField, type PasswordHandle } from "@/ui/password";
import { Button, Card, Dialog, Field, Input } from "@/ui/primitives";

/** How a try at unlocking ended: open, or still locked with what to say (nothing, when the user only cancelled Touch ID). */
export type UnlockResult = { ok: true } | { ok: false; message: string | null; touchIdGone?: boolean };

/** Tries the password. A wrong one, or anything else going wrong, leaves the app locked and says why. */
export async function attemptUnlock(password: string, unlock: (password: string) => Promise<void> = vaultUnlock): Promise<UnlockResult> {
  try {
    await unlock(password);
    return { ok: true };
  } catch (e) {
    const problem = toVaultError(e, [password]);
    if (problem.code === "wrong_password") return { ok: false, message: t("app.lock.wrong") };
    return { ok: false, message: t("app.lock.couldNotUnlock", { why: vaultProblemText(problem) }) };
  }
}

/** Tries Touch ID. Cancelling it says nothing; Touch ID that can no longer open the app is not offered again. */
export async function attemptTouchId(unlock: () => Promise<void> = () => vaultUnlockTouchId(t("app.lock.touchIdReason"))): Promise<UnlockResult> {
  try {
    await unlock();
    return { ok: true };
  } catch (e) {
    const problem = toVaultError(e);
    if (problem.code === "touch_id_cancelled") return { ok: false, message: null };
    if (problem.code === "touch_id_stale" || problem.code === "touch_id_unavailable") return { ok: false, message: vaultProblemText(problem), touchIdGone: true };
    return { ok: false, message: t("app.lock.couldNotUnlock", { why: vaultProblemText(problem) }) };
  }
}

/** Touch ID is offered by itself once a window, not once a render (React mounts twice in development). */
let touchIdOffered = false;

/** `onChanged`: the lock may be in another state now (opened, or a delete that stopped half-way), and is to be asked again. */
export function LockScreen({ touchId, passwordsFile = false, onChanged }: { touchId: boolean; passwordsFile?: boolean; onChanged: () => Promise<void> | void }) {
  const field = useRef<PasswordHandle>(null);
  const [filled, setFilled] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [withTouchId, setWithTouchId] = useState(touchId);
  const [resetOpen, setResetOpen] = useState(false);
  const running = useRef(false);

  async function go(attempt: () => Promise<UnlockResult>) {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setProblem(null);
    const result = await attempt();
    running.current = false;
    if (result.ok) {
      // the gate asks the state again and shows the app; should it still be locked, this screen is usable again
      await onChanged();
      setBusy(false);
      return;
    }
    setBusy(false);
    setProblem(result.message);
    if (result.touchIdGone) setWithTouchId(false);
    field.current?.focus();
  }

  function submit() {
    const typed = field.current?.value() ?? "";
    if (typed === "" || running.current) return;
    // out of the field before the check starts; whatever its answer, it is not on screen again
    field.current?.clear();
    void go(() => attemptUnlock(typed));
  }

  useEffect(() => {
    if (!touchId || touchIdOffered) return;
    touchIdOffered = true;
    void go(() => attemptTouchId());
    // once, as the window loads: nothing here is to run again when the screen draws again
  }, []);

  return (
    <>
      <LockScreenView
        fieldRef={field}
        filled={filled}
        onFilled={setFilled}
        busy={busy}
        problem={problem}
        touchId={withTouchId}
        onSubmit={submit}
        onTouchId={() => void go(() => attemptTouchId())}
        onForgot={() => setResetOpen(true)}
      />
      <ResetDialog open={resetOpen} onClose={() => setResetOpen(false)} what={t("app.lock.reset.what")} passwordsFile={passwordsFile} onFailed={onChanged} />
    </>
  );
}

/** The app's name and one line under it, at the top of everything shown before the app is open. */
function LockHeader({ line }: { line: string }) {
  return (
    <div className="flex items-center gap-4">
      <Logo size={64} />
      <div>
        <h1 className="text-xl font-semibold tracking-tight">{t("app.name")}</h1>
        <p className="mt-0.5 text-sm text-neutral-500">{line}</p>
      </div>
    </div>
  );
}

/** Another copy of the app has the data open: this one has opened nothing, and closing it is all there is to do. */
export function AlreadyOpen({ onClose }: { onClose: () => void }) {
  return (
    <div className="relative flex h-full items-center justify-center overflow-auto p-6">
      <main className="w-full max-w-sm">
        <LockHeader line={t("app.lock.alreadyOpen.intro")} />
        <Card className="mt-4 flex flex-col items-start gap-3 p-4 text-sm">
          <p>{t("app.lock.alreadyOpen.what")}</p>
          <Button variant="primary" onClick={onClose}>
            {t("app.lock.alreadyOpen.close")}
          </Button>
        </Card>
      </main>
    </div>
  );
}

/** The lock's files are not as the app left them: no password opens this, so none is asked for. What was found is said, and the one
 * way on that the app has is offered. */
export function DamagedLock({ found, passwordsFile = false, onChanged }: { found: string; passwordsFile?: boolean; onChanged: () => Promise<void> | void }) {
  const [resetOpen, setResetOpen] = useState(false);
  return (
    <div className="relative flex h-full items-center justify-center overflow-auto p-6">
      <main className="w-full max-w-sm">
        <LockHeader line={t("app.lock.damaged.intro")} />
        <Card className="mt-4 flex flex-col gap-3 p-4 text-sm">
          <p>{t("app.lock.damaged.what")}</p>
          {found !== "" && <pre className="whitespace-pre-wrap text-xs text-red-700 dark:text-red-300">{found}</pre>}
          <p>{t("app.lock.damaged.next")}</p>
        </Card>
        <button type="button" onClick={() => setResetOpen(true)} className="mt-4 text-xs text-neutral-500 underline underline-offset-2 hover:text-red-700 dark:hover:text-red-400">
          {t("app.lock.damaged.action")}
        </button>
      </main>
      <ResetDialog open={resetOpen} onClose={() => setResetOpen(false)} what={t("app.lock.damaged.resetWhat")} passwordsFile={passwordsFile} onFailed={onChanged} />
    </div>
  );
}

/** What the lock screen shows, from what it is given. */
export function LockScreenView({
  fieldRef,
  filled,
  onFilled,
  busy,
  problem,
  touchId,
  onSubmit,
  onTouchId,
  onForgot,
}: {
  fieldRef?: RefObject<PasswordHandle | null>;
  filled: boolean;
  onFilled?: (filled: boolean) => void;
  busy: boolean;
  /** Why the last try did not open the app. */
  problem: string | null;
  /** Whether "Unlock with Touch ID" is offered. */
  touchId: boolean;
  onSubmit?: () => void;
  onTouchId?: () => void;
  onForgot?: () => void;
}) {
  return (
    <div className="relative flex h-full items-center justify-center overflow-auto p-6">
      <main className="w-full max-w-sm">
        <LockHeader line={t("app.lock.intro")} />
        <Card className="mt-4 p-4">
          <form
            className="flex flex-col gap-3"
            onSubmit={(e) => {
              e.preventDefault();
              onSubmit?.();
            }}
          >
            <PasswordField ref={fieldRef} label={t("app.lock.password")} error={problem} onFilled={onFilled} autoFocus />
            <div className="flex flex-wrap items-center gap-2">
              <Button type="submit" variant="primary" disabled={busy || !filled}>
                {busy ? t("app.lock.unlocking") : t("app.lock.unlock")}
              </Button>
              {touchId && (
                <Button disabled={busy} onClick={onTouchId}>
                  {t("app.lock.touchId")}
                </Button>
              )}
            </div>
          </form>
        </Card>
        <p className="mt-4 text-xs text-neutral-500">{t("app.lock.forgotten")}</p>
        <button type="button" onClick={onForgot} disabled={busy} className="mt-1 text-xs text-neutral-500 underline underline-offset-2 hover:text-red-700 disabled:opacity-50 dark:hover:text-red-400">
          {t("app.lock.forgottenAction")}
        </button>
      </main>
    </div>
  );
}

/** Whether what was typed is the word that confirms deleting everything. */
export const isResetConfirmed = (typed: string): boolean => typed.trim() === t("settings.deleteAll.confirmWord");

/** The way on from a forgotten password, or a lock that is damaged: everything is deleted, after the word is typed. The window then loads again, empty. */
export function ResetDialog({ open, onClose, what, passwordsFile, onFailed }: { open: boolean; onClose: () => void; what: string; /** Saved statement passwords are in a file under this lock, and go with it. */ passwordsFile: boolean; onFailed: () => Promise<void> | void }) {
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const word = t("settings.deleteAll.confirmWord");

  function close() {
    if (busy) return;
    setTyped("");
    setProblem(null);
    onClose();
  }
  async function reset() {
    if (!isResetConfirmed(typed) || busy) return;
    setBusy(true);
    setProblem(null);
    try {
      await vaultReset();
      // an empty app with no password: the window starts again from there
      window.location.reload();
    } catch (e) {
      setProblem(t("app.lock.reset.failed", { why: vaultProblemText(e) }));
      setBusy(false);
      // a delete that stopped half-way leaves the lock in another state than this screen was drawn for
      await onFailed();
    }
  }

  return (
    <Dialog open={open} onClose={close} title={t("app.lock.reset.title")} width="max-w-md" busy={busy}>
      {open && (
        <form
          className="flex flex-col gap-3 text-sm"
          onSubmit={(e) => {
            e.preventDefault();
            void reset();
          }}
        >
          <p>{what}</p>
          {passwordsFile && <p>{t("app.lock.reset.passwords")}</p>}
          <p>{t("app.lock.reset.kept")}</p>
          <p>{t("app.lock.reset.next")}</p>
          <Field label={t("app.lock.reset.typeToConfirm", { word })}>
            <Input value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" disabled={busy} />
          </Field>
          <div role="alert" className={problem ? "rounded-md bg-red-50 px-3 py-2 text-xs text-red-700 dark:bg-red-950 dark:text-red-300" : "sr-only"}>
            {problem ?? ""}
          </div>
          <div className="flex justify-end gap-2">
            <Button onClick={close} disabled={busy}>
              {t("terms.actions.cancel")}
            </Button>
            <Button type="submit" variant="danger" disabled={busy || !isResetConfirmed(typed)}>
              {busy ? t("app.lock.reset.deleting") : t("app.lock.reset.action")}
            </Button>
          </div>
        </form>
      )}
    </Dialog>
  );
}
