import { useEffect, useState, useSyncExternalStore } from "react";
import { hasAddOns } from "@/addons/install";
import { releasePage } from "@/core/updates/latest";
import { asWritten, t } from "@/strings";
import { checksOn, hideNewVersion, startDailyCheck, subscribeNewVersion, versionToTell } from "./newVersion";

/** Opens the page of a version in the browser; should that fail, it says the address instead. A copy with an add-on is updated by building it again. */
export function SeeWhatsNew({ version }: { version: string }) {
  const [failed, setFailed] = useState(false);
  const page = releasePage(version);
  async function open() {
    setFailed(false);
    try {
      const { openUrl } = await import("@tauri-apps/plugin-opener");
      await openUrl(page);
    } catch {
      setFailed(true);
    }
  }
  return (
    <>
      <button type="button" className="underline" onClick={() => void open()}>
        {t("app.newVersion.see")}
      </button>
      {failed && (
        <span role="alert" className="ml-2 break-all">
          {t("app.newVersion.openFailed", { address: asWritten(page) })}
        </span>
      )}
      {hasAddOns() && <span className="ml-2">{t("app.newVersion.ownBuild")}</span>}
    </>
  );
}

/** On every page: a newer version is there, until the person hides it. Drawn only once the data is open, so the daily check starts from here. */
export function NewVersionNotice() {
  const on = useSyncExternalStore(subscribeNewVersion, checksOn, checksOn);
  const version = useSyncExternalStore(subscribeNewVersion, versionToTell, versionToTell);
  useEffect(() => (on ? startDailyCheck() : undefined), [on]);
  if (version === null) return null;
  return (
    <div
      role="status"
      className="border-b border-neutral-200 bg-neutral-100 px-6 py-1.5 text-xs text-neutral-700 dark:border-neutral-800 dark:bg-neutral-900 dark:text-neutral-300"
    >
      {t("app.newVersion.available", { version })} <SeeWhatsNew key={version} version={version} />{" "}
      <button type="button" className="ml-2 underline" onClick={hideNewVersion}>
        {t("app.newVersion.hide")}
      </button>
    </div>
  );
}
