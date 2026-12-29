// Settings → App lock: what the card works out apart from the screen.
import { LOCK_AFTER_CHOICES } from "@/app/idleLock";
import type { SavedPasswords } from "@/core/importers/savedPasswords";
import { MIN_PASSWORD_LENGTH, toVaultError } from "@/platform/vault";
import { vaultProblemText } from "@/platform/vaultText";
import { t, type StringKey } from "@/strings";

/** Something wrong with what was typed, and the field it is said under (`form`: under all of them). */
export interface FieldProblem<F extends string> {
  at: F | "form";
  text: string;
}

/** A new password typed twice: long enough, and the same both times. Null when it can go ahead. */
export function checkNewPassword(password: string, again: string): FieldProblem<"password" | "again"> | null {
  // counted as the Rust side counts: characters, not the two halves some are stored as
  if ([...password].length < MIN_PASSWORD_LENGTH) return { at: "password", text: t("app.lock.problems.weakPassword", { count: MIN_PASSWORD_LENGTH }) };
  if (password !== again) return { at: "again", text: t("settings.appLock.errors.mismatch") };
  return null;
}

/**
 * What a lock command's failure is said as, and where: a wrong password under the field it was typed in (`wrongAt`), a
 * password the Rust side found too short under the new one (`weakAt`), anything else under the form after `failed`.
 */
export function commandProblem<F extends string>(e: unknown, where: { wrongAt: F; wrongText: StringKey; weakAt: F; failed: (why: string) => string }): FieldProblem<F> {
  const problem = toVaultError(e);
  if (problem.code === "wrong_password") return { at: where.wrongAt, text: t(where.wrongText) };
  if (problem.code === "weak_password") return { at: where.weakAt, text: vaultProblemText(problem) };
  return { at: "form", text: where.failed(vaultProblemText(problem)) };
}

/**
 * After a restore, which may have brought another lock: the saved statement passwords are read again where the lock has to do with
 * them. Resolves to whether they are in a file (`passwordsFile`) that the lock in force now cannot open.
 */
export async function passwordsAfterRestore(passwordsFile: boolean, saved: Pick<SavedPasswords, "appLockChanged" | "reload" | "unopened">): Promise<boolean> {
  if (!passwordsFile) {
    await saved.appLockChanged();
    return false;
  }
  await saved.reload();
  return saved.unopened;
}

/** The words for a time the app waits before it locks itself. */
export function lockAfterLabel(minutes: number): string {
  if (minutes <= 0) return t("settings.appLock.on.never");
  if (minutes === 60) return t("settings.appLock.on.hour");
  return t("settings.appLock.on.minutes", { count: minutes });
}

/** The choices of "Lock after", with the one in force added when it is none of them (a setup file can bring any). */
export function lockAfterOptions(current: number): { minutes: number; label: string }[] {
  const now = Number.isFinite(current) && current > 0 ? current : 0;
  const all: number[] = [...LOCK_AFTER_CHOICES];
  if (!all.includes(now)) all.push(now);
  // shortest first, never last
  all.sort((a, b) => (a === 0 ? 1 : b === 0 ? -1 : a - b));
  return all.map((minutes) => ({ minutes, label: lockAfterLabel(minutes) }));
}
