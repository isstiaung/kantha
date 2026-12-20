// What a return / flow calculation is *about*. A scope is a boundary drawn around a set of positions;
// everything that crosses it is an external flow, everything inside it is return.
// Pure TS: no DB, no Tauri, no DOM.

import type { ValuedPosition } from "@/core/engine/valuation";
import type { AssetClass, Geography } from "@/core/model/enums";

export type Scope =
  /** Every position in PORTFOLIO_ACCOUNT_TYPES accounts (banks and cards excluded), minus `projected`. */
  | { kind: "portfolio" }
  /**
   * One account, cash and holdings together. `holdingsOnly`: its holdings alone, for an account outside the portfolio that
   * holds an investment (a bank with a deposit): its savings balance is no part of the portfolio, so no part of its row.
   */
  | { kind: "account"; accountId: string; holdingsOnly?: true }
  /** One instrument, across accounts or inside one account. */
  | { kind: "instrument"; instrumentId: string; accountId?: string }
  /** Portfolio positions of one asset class (cash positions count as `cash`). */
  | { kind: "assetClass"; assetClass: AssetClass }
  /** Portfolio positions of one geography. */
  | { kind: "geography"; geography: Geography };

/** Stable string identity for memo maps and React keys. */
export function scopeKey(s: Scope): string {
  switch (s.kind) {
    case "portfolio":
      return "portfolio";
    case "account":
      return `account:${s.accountId}`;
    case "instrument":
      return s.accountId ? `instrument:${s.instrumentId}@${s.accountId}` : `instrument:${s.instrumentId}`;
    case "assetClass":
      return `assetClass:${s.assetClass}`;
    case "geography":
      return `geography:${s.geography}`;
  }
}

/**
 * Membership test for a valued position. Must agree with `legInScope` in flows.ts: the value we start
 * and end with has to be the same set of things the flows cross into and out of.
 */
export function valuedInScope(v: ValuedPosition, scope: Scope): boolean {
  switch (scope.kind) {
    case "portfolio":
      return v.isPortfolio && v.assetClass !== "projected";
    case "account":
      return v.position.accountId === scope.accountId && (!scope.holdingsOnly || v.position.instrumentId !== null);
    case "instrument":
      return (
        v.position.instrumentId === scope.instrumentId &&
        (scope.accountId === undefined || v.position.accountId === scope.accountId)
      );
    case "assetClass":
      return v.isPortfolio && v.assetClass === scope.assetClass;
    case "geography":
      return v.isPortfolio && v.geography === scope.geography;
  }
}
