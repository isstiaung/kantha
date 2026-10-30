// Accounts that share one demat account: a platform that buys bonds for you delivers them into your
// broker's demat, so the depository statement lists them under the broker. Each import writes the demat number its statement
// prints into `identifiers.demat` of the account it went into; accounts with the same number share the demat. The broker's
// reconstruction and its depository checks then count what the sharing accounts hold, so nothing is held twice and the import
// order does not matter.

import type { Account } from "@/core/db/schema";

/** The demat account number an account's statements printed, normalised (CDSL: 16 digits; NSDL: IN + 14), or null. */
export function dematOf(account: Pick<Account, "identifiers">): string | null {
  const d = (account.identifiers?.["demat"] ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  return d.length >= 12 ? d : null;
}

/** The other accounts that share this account's demat. */
export function sharingDemat(accounts: readonly Account[], account: Pick<Account, "id" | "identifiers">): Account[] {
  const d = dematOf(account);
  if (!d) return [];
  return accounts.filter((a) => a.id !== account.id && dematOf(a) === d);
}

/** The broker accounts whose depository holdings include what this account holds: rebuilt when its ledger changes. */
export function brokersSharingDemat(accounts: readonly Account[], account: Pick<Account, "id" | "identifiers">): Account[] {
  return sharingDemat(accounts, account).filter((a) => a.type === "broker");
}
