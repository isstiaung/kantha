// Where a "Needs attention" item and a To settle item lead: the page, and on it the row the item is about. A link that only
// opens the page leaves its reader to find the account, the holding or the transaction again. Pure: no DOM.
import type { HealthIssue } from "@/core/reconcile";
import type { OpenItem } from "@/core/settle";
import { focusOn, type FocusState } from "@/app/focusRow";
import type { TransactionsRowsState } from "@/features/transactions/TransactionsPage";
import { TRANSFER_SECTIONS } from "@/features/transfers/sections";

export type Landing =
  /** Another page, with what it is passed: the row to land on, or the transactions to show. */
  | { to: string; state?: FocusState | TransactionsRowsState }
  /** A row of the page the item is listed on (Reconcile's own table of accounts). */
  | { here: string };

/** The transactions an item is about, for the Transactions page: its rows by their ids, else its account, else its holding. */
function rowsOf(item: { title: string; transactionIds?: string[]; accountId?: string; instrumentId?: string }): TransactionsRowsState | undefined {
  if (item.transactionIds && item.transactionIds.length > 0) return { ids: item.transactionIds, title: item.title };
  if (item.accountId) return { accountId: item.accountId };
  if (item.instrumentId) return { instrumentId: item.instrumentId };
  return undefined;
}

const landed = (to: string, id: string | undefined): Landing => (id ? { to, state: focusOn(id) } : { to });

/** Where a "Needs attention" item leads. */
export function issueLanding(issue: HealthIssue): Landing {
  switch (issue.route) {
    case "/transactions": {
      const state = rowsOf(issue);
      return state ? { to: issue.route, state } : { to: issue.route };
    }
    case "/reconcile":
      return issue.accountId ? { here: issue.accountId } : { to: issue.route };
    case "/accounts":
      return landed(issue.route, issue.accountId);
    case "/transfers":
      return landed(issue.route, issue.transactionId ?? (issue.kind === "missing_counterparts" ? TRANSFER_SECTIONS.otherSides : issue.kind === "doubtful_transfers" ? TRANSFER_SECTIONS.doubtful : undefined));
    case "/market":
    case "/instruments":
    case "/fixed-income":
      return landed(issue.route, issue.instrumentId);
  }
}

/** Where a To settle item's button leads: Import with its account chosen, and any other page on the row it is about. */
export function itemLanding(item: OpenItem): { to: string; state?: FocusState } {
  // a route that says more of itself (a holding's Events list) is taken as it is
  if (item.routeSearch) return { to: item.route + item.routeSearch };
  switch (item.route) {
    case "/import":
      return { to: item.accountId ? `/import?account=${encodeURIComponent(item.accountId)}` : item.route };
    case "/accounts":
      return item.accountId ? { to: item.route, state: focusOn(item.accountId) } : { to: item.route };
    case "/market":
    case "/instruments":
    case "/fixed-income":
      return item.instrumentId ? { to: item.route, state: focusOn(item.instrumentId) } : { to: item.route };
    default:
      return { to: item.route };
  }
}
