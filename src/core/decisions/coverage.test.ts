// Coverage: a feature that changes data does it through an action, so the journal sees every decision. This scans the UI
// (src/features, src/app, and the add-on that ships with the app) for direct calls to functions that change data and fails on any not listed below.

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import { ACTIONS } from "./actions";

const ROOT = process.cwd();
const SCANNED = ["src/features", "src/app", "src/addons/property"];

/** `repo.create*`, `repo.update*`, `repo.delete*`, `repo.save*`, `repo.set*`. */
const REPO_MUTATION = /\brepo\.((?:create|update|delete|save|set)\w*)/g;

/** The core functions behind docs/DESIGN.md's decisions that change data, by decision. */
const MUTATING_CORE = [
  // accounts; deleting an import
  "deleteAccountWithData", "writeOffOnClose", "deleteImport",
  // ledger rows by hand, and what follows them
  "releaseIncomeMatchesOf", "balanceCashlessAccounts",
  // Transfers: Create all, Confirm all at or above, confirm, keep, reject, link, unlink
  "mirrorAll", "autoConfirm", "confirmTransfer", "keepTransferLink", "forgetKeptLink", "rejectSuggestion", "unrejectSuggestion", "mirrorTransfer", "unlinkTransfer",
  // deposits found: add, ignore, close, Add all, late instalments; a holding's terms
  "adoptDeposit", "adoptAllWithDefaults", "adoptClosure", "adoptInstalments", "splitRenewedDeposit", "setDepositIgnored", "linkLateBookings", "linkLateBookingsDetailed",
  "createFixedIncomeHolding", "updateFixedIncomeHolding", "applyPrintedTerms",
  // To settle: apply a suggestion, accept, reopen
  "applySuggestion", "acceptItem", "reopenItem",
  // fund events
  "saveFundEvent", "saveFundEvents", "removeFundEvent", "createSidePocketInstrument",
  // reported income: release or match
  "attributeReportedIncome",
  // a reconstruction or a booking run from Reconcile
  "reconstructHoldings", "reconstructAfterLedgerChange", "adjustToStatementCheckpoints", "bookBondRedemptions", "settleRedemptionsPaidToBank",
  // manual prices and valuations
  "addManualPrice", "removeManualPrice", "addValuation",
  // Cash flow: what a payer counts as
  "setPayerMark",
  "setPaidOwn",
  // Spending: the category a party is filed under
  "setMerchantMark",
  // Spending: what is to be reimbursed
  "setClaimMark",
  // Tax: the owner's rates, how a fund is taxed, losses as filed, a 31 Jan 2018 value of the owner's own
  "applyTaxSetting", "setSlabRate", "setSurchargeRate", "setOneInstalment", "setFundTaxKind", "setOpeningLosses", "setOwnerFmv2018",
  // goals, goal links, allocation targets
  "addGoalLink", "replaceTargets", "upsertTarget",
  // tax documents: kept by the folder import (importers/folder.ts), gone with their import (`import.delete`); never written from a page
  "commitTaxDoc", "deleteTaxDocsOfBatch", "refreshTaxDoc",
  // fallthrough: the same names imported from a repo module directly
  "createGoal", "updateGoal", "deleteGoal", "updateGoalLink", "deleteGoalLink", "deleteTarget", "deleteValuation",
  "createAccount", "updateAccount", "deleteAccount", "createInstrument", "updateInstrument", "deleteInstrument", "createTransaction", "updateTransaction", "deleteTransaction",
  "saveAppSettings", "setSetting", "saveImportPreset", "deleteImportPreset",
];
const CORE_CALL = new RegExp(`(?<![\\w$.])(${MUTATING_CORE.join("|")})\\s*\\(`, "g");

/**
 * Not decisions, called from the UI directly: none. An import's own commit and the steps that follow it (and a market refresh)
 * are not decisions, but the Import page runs them through core (importers/statementImport.ts), as the folder import does.
 */
const NOT_DECISIONS: string[] = [];

/** Decisions still made directly, one line per file and function: none. A new one is an action, not an entry here. */
const PENDING_PART_2: string[] = [];

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    if (statSync(p).isDirectory()) return sources(p);
    return /\.tsx?$/.test(f) && !/\.test\.tsx?$/.test(f) ? [p] : [];
  });
}

/** The code without comments and import statements, which name functions without calling them. */
function code(text: string): string {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:"'`])\/\/.*$/gm, "$1")
    .replace(/^\s*import\s[\s\S]*?\sfrom\s+["'][^"']+["'];?/gm, "");
}

/** Every direct call to a function that changes data, as "file: function". */
export function directMutations(): string[] {
  const found = new Set<string>();
  for (const dir of SCANNED) {
    for (const path of sources(join(ROOT, dir))) {
      const file = relative(ROOT, path);
      const text = code(readFileSync(path, "utf8"));
      for (const m of text.matchAll(REPO_MUTATION)) found.add(`${file}: repo.${m[1]}`);
      for (const m of text.matchAll(CORE_CALL)) found.add(`${file}: ${m[1]}`);
    }
  }
  return [...found].sort();
}

describe("decision coverage", () => {
  const found = directMutations();

  it("finds no direct change of data in the UI outside an action, other than those still to be wired", () => {
    const allowed = new Set([...NOT_DECISIONS, ...PENDING_PART_2]);
    expect(found.filter((f) => !allowed.has(f))).toEqual([]);
  });

  it("lists no site that no longer calls directly (take it off the list)", () => {
    const at = new Set(found);
    expect([...NOT_DECISIONS, ...PENDING_PART_2].filter((f) => !at.has(f))).toEqual([]);
  });

  it("the wired pages go through actions", () => {
    for (const page of ["src/features/accounts/AccountsPage.tsx", "src/features/transactions/TransactionsPage.tsx", "src/features/settings/SettingsPage.tsx"]) {
      expect(found.filter((f) => f.startsWith(page))).toEqual([]);
    }
  });

  it("every action is registered under its own kind", () => {
    for (const [kind, def] of Object.entries(ACTIONS)) expect(def.kind).toBe(kind);
  });
});
