import { createHashRouter } from "react-router";
import { Layout } from "./Layout";
import { NotFoundPage, RouteError } from "./RouteError";
import { DashboardPage } from "@/features/dashboard/DashboardPage";
import { AccountsPage } from "@/features/accounts/AccountsPage";
import { InstrumentsPage } from "@/features/instruments/InstrumentsPage";
import { TransactionsPage } from "@/features/transactions/TransactionsPage";
import { ImportPage } from "@/features/import/ImportPage";
import { SourcesPage } from "@/features/sources/SourcesPage";
import { SettingsPage } from "@/features/settings/SettingsPage";
import { MarketPage } from "@/features/market/MarketPage";
import { TransfersPage } from "@/features/transfers/TransfersPage";
import { ReconcilePage } from "@/features/reconcile/ReconcilePage";
import { ReturnsPage } from "@/features/returns/ReturnsPage";
import { CashFlowPage } from "@/features/cashflow/CashFlowPage";
import { TaxPage } from "@/features/tax/TaxPage";
import { SpendingPage } from "@/features/spending/SpendingPage";
import { CardsPage } from "@/features/cards/CardsPage";
import { CardPage } from "@/features/cards/CardPage";
import { AllocationPage } from "@/features/allocation/AllocationPage";
import { GoalsPage } from "@/features/goals/GoalsPage";
import { DEMO } from "@/demo/demo";
import { DemoImportPage } from "@/demo/DemoImportPage";
import { DemoSettingsPage } from "@/demo/DemoSettingsPage";
import { FixedIncomePage } from "@/features/fixedincome/FixedIncomePage";

export const router = createHashRouter([
  {
    path: "/",
    Component: Layout,
    children: [
      {
        // Pathless route: a page crash or an unknown address renders here, inside the layout.
        ErrorBoundary: RouteError,
        children: [
      { index: true, Component: DashboardPage },
      { path: "accounts", Component: AccountsPage },
      { path: "instruments", Component: InstrumentsPage },
      { path: "transactions", Component: TransactionsPage },
      { path: "returns", Component: ReturnsPage },
      { path: "cash-flow", Component: CashFlowPage },
      { path: "spending", Component: SpendingPage },
      { path: "cards", Component: CardsPage },
      { path: "cards/:id", Component: CardPage },
      { path: "tax", Component: TaxPage },
      { path: "allocation", Component: AllocationPage },
      { path: "goals", Component: GoalsPage },
      { path: "market", Component: MarketPage },
      { path: "fixed-income", Component: FixedIncomePage },
      { path: "transfers", Component: TransfersPage },
      { path: "reconcile", Component: ReconcilePage },
      { path: "import", Component: DEMO ? DemoImportPage : ImportPage },
      { path: "sources", Component: SourcesPage },
      { path: "settings", Component: DEMO ? DemoSettingsPage : SettingsPage },
      { path: "*", Component: NotFoundPage },
        ],
      },
    ],
  },
]);
