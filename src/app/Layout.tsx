import { NavLink, Outlet } from "react-router";
import { isTauri } from "@/platform/env";
import { RunGuard } from "./runGuard";

const nav = [
  { to: "/", label: "Dashboard" },
  { to: "/returns", label: "Returns" },
  { to: "/cash-flow", label: "Cash flow" },
  { to: "/spending", label: "Spending" },
  { to: "/allocation", label: "Allocation" },
  { to: "/goals", label: "Goals" },
  { to: "/transactions", label: "Transactions" },
  { to: "/transfers", label: "Transfers" },
  { to: "/accounts", label: "Accounts" },
  { to: "/instruments", label: "Instruments" },
  { to: "/fixed-income", label: "Fixed income" },
  { to: "/market", label: "Market data" },
  { to: "/import", label: "Import" },
  { to: "/sources", label: "Sources" },
  { to: "/reconcile", label: "Reconcile" },
  { to: "/settings", label: "Settings" },
];

export function Layout() {
  return (
    <div className="flex h-full">
      <aside className="flex w-52 shrink-0 flex-col border-r border-neutral-200 bg-white dark:border-neutral-800 dark:bg-neutral-900">
        <div className="px-4 py-4 text-sm font-semibold tracking-tight">Kantha</div>
        <nav className="flex flex-col gap-0.5 px-2">
          {nav.map((n) => (
            <NavLink
              key={n.to}
              to={n.to}
              end={n.to === "/"}
              className={({ isActive }) =>
                `rounded-md px-2 py-1.5 text-sm ${
                  isActive
                    ? "bg-neutral-900 text-white dark:bg-neutral-100 dark:text-neutral-900"
                    : "text-neutral-700 hover:bg-neutral-100 dark:text-neutral-300 dark:hover:bg-neutral-800"
                }`
              }
            >
              {n.label}
            </NavLink>
          ))}
        </nav>
      </aside>
      <main className="min-w-0 flex-1 overflow-auto">
        {!isTauri() && (
          <div className="border-b border-amber-200 bg-amber-50 px-6 py-1.5 text-xs text-amber-800 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-300">
            Browser preview — in-memory database, lost on reload. Run <code>npm run tauri dev</code> for the real app.
          </div>
        )}
        <div className="mx-auto max-w-7xl px-6 py-6">
          <RunGuard>
            <Outlet />
          </RunGuard>
        </div>
      </main>
    </div>
  );
}
