// Settings → App lock: setting the password that opens the app and encrypts what it keeps, changing it, turning it
// off, Touch ID, how long the app waits before it locks itself, "Lock now" and "Export an unlocked copy".
//
// A password typed here stays in its field (never in React state), is handed to the one call it is for, and the fields are
// wiped as that call starts, whichever way it ends. Nothing here logs one or puts one in a message.
import { useRef, useState, type ReactNode } from "react";
import { useDb } from "@/app/DbProvider";
import { runJob } from "@/app/jobs";
import { useJobs } from "@/app/runGuard";
import { useAppSettings, useDbMutation } from "@/app/queries";
import { useVault } from "@/app/VaultGate";
import { perform } from "@/core/decisions";
import type * as repo from "@/core/repo";
import { savedPasswords } from "@/features/import/savedPasswords";
import { replacingData } from "@/features/market/runner";
import { exportUnlockedCopy } from "@/platform/backup";
import { isTauri } from "@/platform/env";
import { MIN_PASSWORD_LENGTH, VaultError, vaultChangePassword, vaultRemovePassword, vaultSetPassword, vaultTouchIdSet } from "@/platform/vault";
import { vaultProblemText } from "@/platform/vaultText";
import { t } from "@/strings";
import { useConfirm } from "@/ui/confirm";
import { PasswordField, type PasswordHandle } from "@/ui/password";
import { Button, Card, Dialog, ErrorText, Field, Select } from "@/ui/primitives";
import { CANCELLED, useTask } from "@/ui/task";
import { TaskLine } from "@/ui/TaskLine";
import { checkNewPassword, commandProblem, lockAfterOptions, type FieldProblem } from "./appLock";

type Open = "set" | "change" | "turnOff" | null;

export function AppLockCard() {
  const vault = useVault();
  const [ask, confirmDialog] = useConfirm();
  const settings = useAppSettings();
  const save = useDbMutation((db, patch: Partial<repo.AppSettings>) => perform(db, "settings.save", patch));
  const [open, setOpen] = useState<Open>(null);
  const task = useTask();
  const busy = useJobs().size > 0 || task.busy;

  /** A dialog finished its work: it closes, the lock's state is asked again, and the card says what was done. */
  async function done(said: string) {
    setOpen(null);
    await task.run(async () => {
      // before the lock's state is asked: the page is drawn again with both
      await savedPasswords.appLockChanged();
      await vault.refresh();
      return said;
    });
  }

  /** What the lock's own problems are called is `vaultProblemText`'s to say. */
  const run = (fn: () => Promise<string | typeof CANCELLED>) =>
    task.run(async () => {
      try {
        return await fn();
      } catch (e) {
        throw e instanceof Error && !(e instanceof VaultError) ? e : new Error(vaultProblemText(e));
      }
    });

  function show(dialog: Open) {
    task.clear();
    setOpen(dialog);
  }

  const { state, touchId } = vault.status;
  const lockAfter = settings.data?.lockAfterMinutes;

  let body: ReactNode;
  if (!isTauri()) body = <p className="text-xs text-neutral-500">{t("settings.appLock.preview")}</p>;
  else if (state === "none") {
    body = (
      <>
        <p className="mb-3 text-xs text-neutral-500">{t("settings.appLock.off.intro")}</p>
        <Button
          variant="primary"
          disabled={busy}
          onClick={() => show("set")}
        >
          {t("settings.appLock.off.set")}
        </Button>
      </>
    );
  } else {
    body = (
      <>
        <p className="mb-3 text-xs text-neutral-500">{t("settings.appLock.on.intro")}</p>
        <div className="flex flex-wrap gap-2">
          <Button variant="primary" disabled={busy} onClick={vault.lock}>
            {t("settings.appLock.on.lockNow")}
          </Button>
          <Button disabled={busy} onClick={() => show("change")}>
            {t("settings.appLock.on.change")}
          </Button>
          <Button
            disabled={busy}
            onClick={async () => {
              if (!(await ask(t("settings.appLock.exportUnlocked.warning"), t("settings.appLock.exportUnlocked.action")))) return;
              await run(async () => {
                const path = await runJob(t("settings.jobs.unlockedCopy"), exportUnlockedCopy, t("settings.backup.progress.exporting"));
                return path === null ? CANCELLED : t("settings.appLock.exportUnlocked.done", { path });
              });
            }}
          >
            {t("settings.appLock.on.exportUnlocked")}
          </Button>
          {/* asked first: a statement password may have been saved since, and the dialog says what becomes of it */}
          <Button variant="danger" disabled={busy} onClick={() => void vault.refresh().then(() => show("turnOff"))}>
            {t("settings.appLock.on.turnOff")}
          </Button>
        </div>
        <div className="mt-4 grid grid-cols-2 gap-4">
          <div className="flex flex-col gap-1">
            <label className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={touchId.enabled}
                disabled={busy || !touchId.available}
                onChange={(e) => {
                  const on = e.target.checked;
                  void run(async () => {
                    try {
                      await vaultTouchIdSet(on, t("settings.appLock.on.touchIdReason"));
                    } catch (problem) {
                      throw new Error(t("settings.appLock.errors.touchIdFailed", { why: vaultProblemText(problem) }));
                    } finally {
                      await vault.refresh();
                    }
                    return t(on ? "settings.appLock.on.touchIdOn" : "settings.appLock.on.touchIdOff");
                  });
                }}
              />
              {t("settings.appLock.on.touchId")}
            </label>
            <span className="text-[11px] text-neutral-500">{touchId.available ? t("settings.appLock.on.touchIdHint") : t("settings.appLock.on.touchIdUnavailable")}</span>
          </div>
          {lockAfter !== undefined && (
            <Field label={t("settings.appLock.on.lockAfter")} hint={t("settings.appLock.on.lockAfterHint")}>
              <Select value={String(lockAfter > 0 ? lockAfter : 0)} disabled={save.isPending} onChange={(e) => save.mutate({ lockAfterMinutes: Number(e.target.value) })}>
                {lockAfterOptions(lockAfter).map((o) => (
                  <option key={o.minutes} value={String(o.minutes)}>
                    {o.label}
                  </option>
                ))}
              </Select>
            </Field>
          )}
        </div>
        {save.error ? <ErrorText error={save.error} /> : null}
      </>
    );
  }

  return (
    <Card className="mt-4 p-4">
      {confirmDialog}
      <h2 className="mb-1 text-sm font-semibold">{t("settings.appLock.title")}</h2>
      {body}
      <TaskLine state={task.state} className="mt-3" />
      <SetPasswordDialog open={open === "set"} onClose={() => setOpen(null)} onDone={({ files, notYet }) => done([t("settings.appLock.set.done", { count: files }), ...(notYet > 0 ? [t("settings.appLock.set.notYet", { count: notYet })] : [])].join(" "))} />
      <ChangePasswordDialog open={open === "change"} onClose={() => setOpen(null)} onDone={() => done(t("settings.appLock.change.done"))} />
      <TurnOffDialog open={open === "turnOff"} onClose={() => setOpen(null)} onDone={() => done(t("settings.appLock.turnOff.done"))} />
    </Card>
  );
}

/** What the three dialogs share: their fields' problems, and a call in progress that the dialog cannot be closed under. */
function useDialogWork<F extends string>() {
  const [working, setWorking] = useState(false);
  const [problem, setProblem] = useState<FieldProblem<F> | null>(null);
  const vault = useVault();
  /** The call failed: said in the dialog, and the lock's state is asked again, for a change that stopped half-way may have locked
   * the app, and the window must not go on showing it as open. */
  const failed = (p: FieldProblem<F>) => {
    setWorking(false);
    setProblem(p);
    void vault.refresh();
  };
  const at = (field: F | "form"): string | null => (problem?.at === field ? problem.text : null);
  /** Closing the dialog by Cancel, Esc or ✕: what was said about the last try goes with it. */
  const closing = (onClose: () => void) => () => {
    setProblem(null);
    onClose();
  };
  return { working, setWorking, problem, setProblem, failed, at, closing };
}

function FormProblem({ text }: { text: string | null }) {
  return (
    <div role="alert" className={text ? "rounded-md bg-red-50 px-3 py-2 text-xs text-red-700 dark:bg-red-950 dark:text-red-300" : "sr-only"}>
      {text ?? ""}
    </div>
  );
}

function Working({ text }: { text: string }) {
  return (
    <div role="status" className="text-xs text-neutral-500">
      {text}
    </div>
  );
}

/** How many files setting a password encrypted, and how many it could not yet. */
type Encrypted = { files: number; notYet: number };

interface DialogProps<R> {
  open: boolean;
  onClose: () => void;
  onDone: (result: R) => Promise<void> | void;
}

/** Set a password: typed twice, what it encrypts, and the warning that must be ticked before the button works. */
function SetPasswordDialog({ open, onClose, onDone }: DialogProps<Encrypted>) {
  const work = useDialogWork<"password" | "again">();
  return (
    <Dialog open={open} onClose={work.closing(onClose)} title={t("settings.appLock.set.title")} width="max-w-md" busy={work.working}>
      {open && <SetPasswordForm work={work} onClose={work.closing(onClose)} onDone={onDone} />}
    </Dialog>
  );
}

function SetPasswordForm({ work, onClose, onDone }: { work: ReturnType<typeof useDialogWork<"password" | "again">>; onClose: () => void; onDone: (done: Encrypted) => Promise<void> | void }) {
  const { db } = useDb();
  const password = useRef<PasswordHandle>(null);
  const again = useRef<PasswordHandle>(null);
  const [typed, setTyped] = useState(false);
  const [typedAgain, setTypedAgain] = useState(false);
  const [understood, setUnderstood] = useState(false);

  async function submit() {
    if (work.working || !understood) return;
    const a = password.current?.value() ?? "";
    const invalid = checkNewPassword(a, again.current?.value() ?? "");
    if (invalid) {
      work.setProblem(invalid);
      (invalid.at === "again" ? again : password).current?.focus();
      return;
    }
    password.current?.clear();
    again.current?.clear();
    work.setProblem(null);
    work.setWorking(true);
    try {
      // alone: no refresh, rebuild or decision writes while the data file is replaced by its encrypted copy
      const { files, notYet } = await runJob(t("settings.jobs.password"), () => replacingData(db, () => vaultSetPassword(a)));
      work.setWorking(false);
      await onDone({ files, notYet });
    } catch (e) {
      const problem = commandProblem<"password" | "again">(e, { wrongAt: "password", wrongText: "settings.appLock.errors.wrong", weakAt: "password", failed: (why) => t("settings.appLock.errors.setFailed", { why }) });
      work.failed(problem);
      password.current?.focus();
    }
  }

  return (
    <form
      className="flex flex-col gap-3 text-sm"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <p>{t("settings.appLock.set.what")}</p>
      <PasswordField ref={password} label={t("settings.appLock.set.password")} hint={t("settings.appLock.set.passwordHint", { count: MIN_PASSWORD_LENGTH })} error={work.at("password")} onFilled={setTyped} autoComplete="new-password" autoFocus />
      <PasswordField ref={again} label={t("settings.appLock.set.again")} error={work.at("again")} onFilled={setTypedAgain} autoComplete="new-password" />
      <div className="rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-200">
        <p className="font-medium">{t("settings.appLock.set.warning")}</p>
        <p className="mt-1">{t("settings.appLock.set.noOtherWay")}</p>
        <label className="mt-2 flex items-start gap-2">
          <input type="checkbox" className="mt-0.5" checked={understood} disabled={work.working} onChange={(e) => setUnderstood(e.target.checked)} />
          <span>{t("settings.appLock.set.understand")}</span>
        </label>
      </div>
      <FormProblem text={work.at("form")} />
      {work.working && <Working text={t("settings.appLock.set.working")} />}
      <div className="flex justify-end gap-2">
        <Button onClick={onClose} disabled={work.working}>
          {t("terms.actions.cancel")}
        </Button>
        <Button type="submit" variant="primary" disabled={work.working || !typed || !typedAgain || !understood}>
          {t("settings.appLock.set.action")}
        </Button>
      </div>
    </form>
  );
}

/** Change the password: the current one is checked by the Rust side even though the app is open. */
function ChangePasswordDialog({ open, onClose, onDone }: DialogProps<void>) {
  const work = useDialogWork<"current" | "password" | "again">();
  return (
    <Dialog open={open} onClose={work.closing(onClose)} title={t("settings.appLock.change.title")} width="max-w-md" busy={work.working}>
      {open && <ChangePasswordForm work={work} onClose={work.closing(onClose)} onDone={onDone} />}
    </Dialog>
  );
}

function ChangePasswordForm({ work, onClose, onDone }: { work: ReturnType<typeof useDialogWork<"current" | "password" | "again">>; onClose: () => void; onDone: () => Promise<void> | void }) {
  const current = useRef<PasswordHandle>(null);
  const password = useRef<PasswordHandle>(null);
  const again = useRef<PasswordHandle>(null);
  const [typedCurrent, setTypedCurrent] = useState(false);
  const [typed, setTyped] = useState(false);
  const [typedAgain, setTypedAgain] = useState(false);

  async function submit() {
    if (work.working) return;
    const was = current.current?.value() ?? "";
    const next = password.current?.value() ?? "";
    if (was === "") return;
    const invalid = checkNewPassword(next, again.current?.value() ?? "");
    if (invalid) {
      work.setProblem(invalid);
      (invalid.at === "again" ? again : password).current?.focus();
      return;
    }
    current.current?.clear();
    password.current?.clear();
    again.current?.clear();
    work.setProblem(null);
    work.setWorking(true);
    try {
      await runJob(t("settings.jobs.password"), () => vaultChangePassword(was, next));
      work.setWorking(false);
      await onDone();
    } catch (e) {
      const problem = commandProblem<"current" | "password" | "again">(e, { wrongAt: "current", wrongText: "settings.appLock.errors.wrongCurrent", weakAt: "password", failed: (why) => t("settings.appLock.errors.changeFailed", { why }) });
      work.failed(problem);
      (problem.at === "password" ? password : current).current?.focus();
    }
  }

  return (
    <form
      className="flex flex-col gap-3 text-sm"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <PasswordField ref={current} label={t("settings.appLock.change.current")} error={work.at("current")} onFilled={setTypedCurrent} autoFocus />
      <PasswordField ref={password} label={t("settings.appLock.change.next")} hint={t("settings.appLock.set.passwordHint", { count: MIN_PASSWORD_LENGTH })} error={work.at("password")} onFilled={setTyped} autoComplete="new-password" />
      <PasswordField ref={again} label={t("settings.appLock.change.again")} error={work.at("again")} onFilled={setTypedAgain} autoComplete="new-password" />
      <p className="text-xs text-neutral-500">{t("settings.appLock.change.note")}</p>
      <FormProblem text={work.at("form")} />
      {work.working && <Working text={t("settings.appLock.change.working")} />}
      <div className="flex justify-end gap-2">
        <Button onClick={onClose} disabled={work.working}>
          {t("terms.actions.cancel")}
        </Button>
        <Button type="submit" variant="primary" disabled={work.working || !typedCurrent || !typed || !typedAgain}>
          {t("settings.appLock.change.action")}
        </Button>
      </div>
    </form>
  );
}

/** Turn the lock off: asks the password, then everything is stored without one again. */
export function TurnOffDialog({ open, onClose, onDone }: DialogProps<void>) {
  const work = useDialogWork<"password">();
  return (
    <Dialog open={open} onClose={work.closing(onClose)} title={t("settings.appLock.turnOff.title")} width="max-w-md" busy={work.working}>
      {open && <TurnOffForm work={work} onClose={work.closing(onClose)} onDone={onDone} />}
    </Dialog>
  );
}

function TurnOffForm({ work, onClose, onDone }: { work: ReturnType<typeof useDialogWork<"password">>; onClose: () => void; onDone: () => Promise<void> | void }) {
  const { db } = useDb();
  const { status } = useVault();
  const password = useRef<PasswordHandle>(null);
  const [typed, setTyped] = useState(false);

  async function submit() {
    if (work.working) return;
    const given = password.current?.value() ?? "";
    if (given === "") return;
    password.current?.clear();
    work.setProblem(null);
    work.setWorking(true);
    try {
      // alone, as setting it is: the data file is replaced by its copy with no password
      await runJob(t("settings.jobs.password"), () => replacingData(db, () => vaultRemovePassword(given)));
      work.setWorking(false);
      await onDone();
    } catch (e) {
      work.failed(commandProblem<"password">(e, { wrongAt: "password", wrongText: "settings.appLock.errors.wrong", weakAt: "password", failed: (why) => t("settings.appLock.errors.turnOffFailed", { why }) }));
      password.current?.focus();
    }
  }

  return (
    <form
      className="flex flex-col gap-3 text-sm"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <p>{t("settings.appLock.turnOff.what")}</p>
      {status.passwordsFile && <p>{t("settings.appLock.turnOff.passwords")}</p>}
      <p className="text-xs text-neutral-500">{t("settings.appLock.turnOff.backups")}</p>
      <PasswordField ref={password} label={t("settings.appLock.turnOff.password")} error={work.at("password")} onFilled={setTyped} autoFocus />
      <FormProblem text={work.at("form")} />
      {work.working && <Working text={t("settings.appLock.turnOff.working")} />}
      <div className="flex justify-end gap-2">
        <Button onClick={onClose} disabled={work.working}>
          {t("terms.actions.cancel")}
        </Button>
        <Button type="submit" variant="danger" disabled={work.working || !typed}>
          {t("settings.appLock.turnOff.action")}
        </Button>
      </div>
    </form>
  );
}
