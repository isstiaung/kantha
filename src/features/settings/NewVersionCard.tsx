import { useState, useSyncExternalStore } from "react";
import { APP_VERSION, checkNow, checksOn, newerVersion, setChecksOn, subscribeNewVersion, type CheckOutcome } from "@/app/newVersion";
import { SeeWhatsNew } from "@/app/NewVersionNotice";
import { isTauri } from "@/platform/env";
import { t } from "@/strings";
import { Button, Card, ErrorText } from "@/ui/primitives";

/** Settings → New versions: the version in use, the switch for the daily check, and Check now. */
export function NewVersionCard() {
  const on = useSyncExternalStore(subscribeNewVersion, checksOn, checksOn);
  const known = useSyncExternalStore(subscribeNewVersion, newerVersion, newerVersion);
  const [checking, setChecking] = useState(false);
  const [outcome, setOutcome] = useState<CheckOutcome | null>(null);
  const newer = outcome?.kind === "newer" ? outcome.version : known;

  async function check() {
    setOutcome(null);
    setChecking(true);
    setOutcome(await checkNow());
    setChecking(false);
  }

  return (
    <Card className="mt-4 p-4">
      <h2 className="mb-1 text-sm font-semibold">{t("settings.newVersion.title")}</h2>
      {!isTauri() ? (
        <p className="text-xs text-neutral-500">{t("settings.newVersion.preview")}</p>
      ) : (
        <>
          <p className="mb-3 text-xs text-neutral-500">
            {t("settings.newVersion.inUse", { version: APP_VERSION })} {t("settings.newVersion.asks")}
          </p>
          <div className="flex flex-wrap items-center gap-4">
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" checked={on} onChange={(e) => setChecksOn(e.target.checked)} />
              {t("settings.newVersion.tell")}
            </label>
            <Button disabled={checking} onClick={() => void check()}>
              {checking ? t("settings.newVersion.checking") : t("settings.newVersion.check")}
            </Button>
          </div>
          <div role="status" className="text-xs text-neutral-600 dark:text-neutral-400">
            {newer !== null ? (
              <p className="mt-3">
                {t("app.newVersion.available", { version: newer })} <SeeWhatsNew key={newer} version={newer} />
              </p>
            ) : (
              outcome?.kind === "none" && <p className="mt-3">{t("settings.newVersion.none")}</p>
            )}
          </div>
          <div role="alert">
            {outcome?.kind === "failed" && (
              <div className="mt-3">
                <ErrorText error={outcome.why === "answer" ? t("settings.newVersion.failedAnswer") : t("settings.newVersion.failedConnection")} />
              </div>
            )}
          </div>
        </>
      )}
    </Card>
  );
}
