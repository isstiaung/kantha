import { useEffect, useRef } from "react";
import { NavLink, Outlet, useLocation } from "react-router";
import { DEMO } from "@/demo/demo";
import { DemoFrame } from "@/demo/DemoFrame";
import { KeyringWait } from "@/features/import/KeyringWait";
import { isTauri } from "@/platform/env";
import { Logo } from "@/ui/Logo";
import { t, type StringKey } from "@/strings";
import { useAccounts, useAppSettings } from "./queries";
import { RunGuard } from "./runGuard";
import { HideFiguresControl } from "./HideFiguresControl";
import { NewVersionNotice } from "./NewVersionNotice";
import { ImportLeftOutNotice, UnfinishedNotice } from "./UnfinishedNotice";
import { LockControl, useVault } from "./VaultGate";
import { ShownAt } from "./viewState";
import { BackLink, useWayBack } from "./WayBack";

// the menu, in sentence case; "Reconcile" is the page's name everywhere. In groups, in the order the pages always had
const nav: readonly { group: StringKey | null; pages: readonly { to: string; label: StringKey }[] }[] = [
  {
    group: "app.menuGroups.overview",
    pages: [
      { to: "/", label: "app.menu.dashboard" },
      { to: "/returns", label: "app.menu.returns" },
      { to: "/cash-flow", label: "app.menu.cashFlow" },
      { to: "/spending", label: "app.menu.spending" },
      { to: "/cards", label: "app.menu.cards" },
      { to: "/tax", label: "app.menu.tax" },
      { to: "/allocation", label: "app.menu.allocation" },
      { to: "/goals", label: "app.menu.goals" },
    ],
  },
  {
    group: "app.menuGroups.records",
    pages: [
      { to: "/transactions", label: "app.menu.transactions" },
      { to: "/transfers", label: "app.menu.transfers" },
      { to: "/accounts", label: "app.menu.accounts" },
      { to: "/instruments", label: "app.menu.instruments" },
      { to: "/fixed-income", label: "app.menu.fixedIncome" },
    ],
  },
  {
    group: "app.menuGroups.data",
    pages: [
      { to: "/market", label: "app.menu.marketData" },
      { to: "/import", label: "app.menu.import" },
      { to: "/sources", label: "app.menu.sources" },
      { to: "/reconcile", label: "app.menu.reconcile" },
    ],
  },
  { group: null, pages: [{ to: "/settings", label: "app.menu.settings" }] },
];

/** A credit card's own page: "/cards/<the account's id>". */
const CARD_PAGE = /^\/cards\/([^/]+)$/;

/**
 * The name of the page at `path` (its query left out): the menu's, or for a card's page the card's own name (`cardName`,
 * by the account's id; "the card" until the accounts are known); null for an address that is no page.
 */
function pageName(path: string, cardName: (id: string) => string | null): string | null {
  const at = path.split("?")[0]!;
  const card = CARD_PAGE.exec(at);
  if (card) return cardName(decodeURIComponent(card[1]!)) ?? t("cards.page.backName");
  const page = nav.flatMap((g) => g.pages).find((p) => p.to === at);
  return page ? t(page.label) : null;
}

export function Layout() {
  const settings = useAppSettings();
  // App lock: how long the app waits before it locks itself is a setting, read once the data is open
  const lockAfter = settings.data?.lockAfterMinutes;
  const { setLockAfter } = useVault();
  useEffect(() => {
    if (lockAfter !== undefined) setLockAfter(lockAfter);
  }, [lockAfter, setLockAfter]);
  const main = useRef<HTMLElement>(null);
  const page = useRef<HTMLDivElement>(null);
  const { back, shownAt, startAfresh } = useWayBack(main, page);
  const here = useLocation().pathname;
  // a card's page is named by its card: Back from its transactions says which card it goes back to
  const accounts = useAccounts().data;
  const nameOf = (path: string) => pageName(path, (id) => accounts?.find((a) => a.id === id && a.type === "credit_card")?.name ?? null);
  const shell = (
    <div className="flex h-full">
      <aside className="flex w-52 shrink-0 flex-col border-r border-neutral-200 bg-white dark:border-neutral-800 dark:bg-neutral-900">
        <div className="flex items-center gap-2.5 px-4 py-4 text-sm font-semibold tracking-tight">
          <Logo size={24} />
          {t("app.name")}
        </div>
        <nav className="flex min-h-0 flex-1 flex-col overflow-y-auto px-2">
          {nav.map((g) => (
            <div key={g.group ?? "rest"} role="group" aria-label={g.group ? t(g.group) : undefined} className="mb-2.5 flex flex-col gap-px">
              {g.group && (
                <div aria-hidden className="px-2 pb-0.5 text-[11px] font-medium text-neutral-500">
                  {t(g.group)}
                </div>
              )}
              {g.pages.map((n) => (
                <NavLink
                  key={n.to}
                  to={n.to}
                  end={n.to === "/"}
                  // the page on screen, asked for again: it starts as it does from anywhere else in the menu
                  onClick={() => {
                    if (n.to === here) startAfresh();
                  }}
                  className={({ isActive }) =>
                    `rounded-md px-2 py-1 text-sm ${
                      isActive
                        ? "bg-neutral-900 text-white dark:bg-neutral-100 dark:text-neutral-900"
                        : "text-neutral-700 hover:bg-neutral-100 dark:text-neutral-300 dark:hover:bg-neutral-800"
                    }`
                  }
                >
                  {t(n.label)}
                </NavLink>
              ))}
            </div>
          ))}
        </nav>
        <HideFiguresControl />
        <LockControl />
      </aside>
      <KeyringWait />
      {/* positioned: text kept only for a screen reader (sr-only) is absolute, and unless this box holds it, it stretches the window
          itself far down the page and the whole layout scrolls away */}
      <main ref={main} className="relative min-w-0 flex-1 overflow-auto">
        {!DEMO && !isTauri() && (
          <div className="border-b border-amber-200 bg-amber-50 px-6 py-1.5 text-xs text-amber-800 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-300">
            {t("app.preview.before")} <code>{t("app.preview.command")}</code> {t("app.preview.after")}
          </div>
        )}
        <UnfinishedNotice />
        <ImportLeftOutNotice />
        <NewVersionNotice />
        <div ref={page} className="mx-auto max-w-7xl px-6 py-6">
          <BackLink to={back} nameOf={nameOf} />
          <RunGuard>
            {/* asked for afresh, the page is drawn anew: nothing of the last turn is left on it */}
            <ShownAt.Provider key={shownAt.turn} value={shownAt}>
              <Outlet />
            </ShownAt.Provider>
          </RunGuard>
        </div>
      </main>
    </div>
  );
  return DEMO ? <DemoFrame>{shell}</DemoFrame> : shell;
}
