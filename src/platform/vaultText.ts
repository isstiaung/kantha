// The words for what went wrong with the app lock: the Rust side says which problem by a code, and a screen shows
// one of these, never the code. A password is in none of them.
import { t, type StringKey } from "@/strings";
import { MIN_PASSWORD_LENGTH, toVaultError, type VaultErrorCode } from "./vault";

const TEXT: Record<Exclude<VaultErrorCode, "weak_password" | "io" | "corrupt" | "unknown">, StringKey> = {
  locked: "app.lock.problems.locked",
  wrong_password: "app.lock.problems.wrongPassword",
  already_set: "app.lock.problems.alreadySet",
  not_set: "app.lock.problems.notSet",
  touch_id_unavailable: "app.lock.problems.touchIdUnavailable",
  touch_id_cancelled: "app.lock.problems.touchIdCancelled",
  touch_id_stale: "app.lock.problems.touchIdStale",
  already_open: "app.lock.problems.alreadyOpen",
};

/** What to show for a problem a lock command reported. Anything else thrown is shown as it says itself. */
export function vaultProblemText(e: unknown): string {
  const { code, detail } = toVaultError(e);
  switch (code) {
    case "weak_password":
      return t("app.lock.problems.weakPassword", { count: MIN_PASSWORD_LENGTH });
    case "io":
      return detail === "" ? t("app.lock.problems.io") : t("app.lock.problems.ioWhy", { why: detail });
    case "corrupt":
      return detail === "" ? t("app.lock.problems.corrupt") : t("app.lock.problems.corruptWhy", { why: detail });
    case "unknown":
      return detail === "" ? t("app.lock.problems.unknown") : detail;
    default:
      return t(TEXT[code]);
  }
}
