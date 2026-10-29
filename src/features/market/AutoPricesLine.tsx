import type { AutoPricesStatus } from "./hooks";

/** One line on how a background price fetch went: small, and never in the way of what the page just did. */
export function AutoPricesLine({ status, className = "" }: { status: AutoPricesStatus | null; className?: string }) {
  if (!status) return null;
  const again = "Refresh all on the Market data page tries again.";
  if (status.state === "fetching") {
    return (
      <div className={`${className} text-xs text-neutral-600 dark:text-neutral-400`}>
        Fetching prices for {status.label}…{status.waiting ? " It starts when the refresh in progress is done." : ""}
      </div>
    );
  }
  if (status.state === "failed") return <div className={`${className} text-xs text-amber-700 dark:text-amber-400`}>Could not fetch prices: {status.message}. {again}</div>;
  if (status.failed.length === 0 && status.incomplete.length === 0) return <div className={`${className} text-xs text-emerald-700 dark:text-emerald-400`}>Prices fetched.</div>;
  return (
    <div className={`${className} space-y-0.5 text-xs text-amber-700 dark:text-amber-400`}>
      {status.failed.length > 0 && <div>Prices could not be fetched for {status.failed.join("; ")}.</div>}
      {status.incomplete.length > 0 && <div>Only the latest price came through for {status.incomplete.join("; ")}, so earlier dates are valued at cost.</div>}
      <div>{again}</div>
    </div>
  );
}
