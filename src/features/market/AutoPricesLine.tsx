import type { AutoPricesStatus } from "./hooks";
import { t } from "@/strings";

/** One line on how a background price fetch went: small, and never in the way of what the page just did. */
export function AutoPricesLine({ status, className = "" }: { status: AutoPricesStatus | null; className?: string }) {
  if (!status) return null;
  if (status.state === "fetching") {
    return (
      <div className={`${className} text-xs text-neutral-600 dark:text-neutral-400`}>
        {status.waiting ? t("market.auto.refreshingWaiting", { what: status.label }) : t("market.auto.refreshing", { what: status.label })}
      </div>
    );
  }
  if (status.state === "failed") return <div className={`${className} text-xs text-amber-700 dark:text-amber-400`}>{t("market.auto.failed", { reason: status.message })}</div>;
  if (status.failed.length === 0 && status.incomplete.length === 0) return <div className={`${className} text-xs text-emerald-700 dark:text-emerald-400`}>{t("market.auto.done")}</div>;
  return (
    <div className={`${className} space-y-0.5 text-xs text-amber-700 dark:text-amber-400`}>
      {status.failed.length > 0 && <div>{t("market.auto.failedFor", { list: status.failed.join("; ") })}</div>}
      {status.incomplete.length > 0 && <div>{t("market.auto.incompleteFor", { list: status.incomplete.join("; ") })}</div>}
      <div>{t("market.auto.tryAgain")}</div>
    </div>
  );
}
