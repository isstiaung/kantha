// A name that leads to its transactions: an account's, a holding's, the two sides of a transfer. The name itself is the link, so
// a row of a table gains no column for it.
import type { ReactNode } from "react";
import { Link } from "react-router";
import { t } from "@/strings";
import type { TransactionsRowsState } from "@/features/transactions/TransactionsPage";

/** How a name that leads somewhere is told from one that does not: a quiet underline, full on hover. */
const LINKED = "underline decoration-neutral-300 underline-offset-2 hover:decoration-current dark:decoration-neutral-600";
/** A name a bank or a fund wrote, of any length: two lines at most (as `LongName`). */
const LONG = "line-clamp-2 min-w-32 max-w-64 whitespace-normal break-words";

/**
 * `name` as a link to the Transactions page on `rows`. `long` keeps a name of any length to two lines, as a table's name
 * column does; without it the link sits in a line of text. `children` is shown in place of the name (a short "Transactions").
 */
export function ToTransactions({ rows, name, long = false, className = "", children }: { rows: TransactionsRowsState; name: string; long?: boolean; className?: string; children?: ReactNode }) {
  return (
    <Link to="/transactions" state={rows} title={t("terms.actions.transactionsOf", { name })} className={`${LINKED} ${long ? LONG : ""} ${className}`}>
      {children ?? name}
    </Link>
  );
}
