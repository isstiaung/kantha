import { useContext, type ReactNode } from "react";
import { useLocation, useNavigate } from "react-router";
import { Button, EmptyState, loadGate, PageHeader } from "@/ui/primitives";
import { t, type StringKey } from "@/strings";
import { useTax, type TaxData } from "./useTax";
import { YearPanel } from "./YearPanel";
import { Schedule112APanel } from "./Schedule112APanel";
import { WhatIfPanel } from "./WhatIfPanel";
import { HarvestPanel } from "./HarvestPanel";
import { AdvancePanel } from "./AdvancePanel";
import { SettingsPanel } from "./SettingsPanel";
import { ShownAt, useViewState } from "@/app/viewState";
import { JUMP } from "@/app/trail";

const TABS = ["year", "schedule", "whatIf", "harvest", "advance", "settings"] as const;
export type TaxTab = (typeof TABS)[number];
const TAB_KEY: Record<TaxTab, StringKey> = {
  year: "tax.tabs.year",
  schedule: "tax.tabs.schedule",
  whatIf: "tax.tabs.whatIf",
  harvest: "tax.tabs.harvest",
  advance: "tax.tabs.advance",
  settings: "tax.tabs.settings",
};

/**
 * What every panel is given. `go` opens another tab, for example Settings from a figure that needs the slab rate: a jump
 * (trail.ts), so the app's Back returns to the tab it was made from, as it was left.
 */
export interface TaxPanelProps {
  tax: TaxData;
  go: (tab: TaxTab) => void;
}

/** The router's state of a stop a panel's jump led to: the tab it opens. */
type TaxJump = typeof JUMP & { tab: TaxTab };
const jumpedTo = (state: unknown): TaxTab | null => {
  const tab = typeof state === "object" && state !== null ? (state as { tab?: unknown }).tab : undefined;
  return TABS.find((k) => k === tab) ?? null;
};

export function TaxPage() {
  const { tax, queries } = useTax();
  const at = useContext(ShownAt);

  const waiting = loadGate(queries, { failed: t("tax.page.loadWhat") });
  if (waiting) return waiting;
  if (!tax || tax.analytics.input.transactions.length === 0) {
    return (
      <>
        <PageHeader title={t("tax.page.title")} />
        <EmptyState title={t("tax.page.emptyTitle")} hint={t("tax.page.emptyHint")} />
      </>
    );
  }

  // each stop of the page draws its tabs anew: one a jump led to opens on the tab it was for, and one come back to on the tab left
  return <TaxTabs key={at?.stop ?? ""} tax={tax} />;
}

function TaxTabs({ tax }: { tax: TaxData }) {
  const navigate = useNavigate();
  const opened = jumpedTo(useLocation().state);
  const [tab, setTab] = useViewState<TaxTab>("tab", () => opened ?? "year");
  // a panel's own way to another tab is a stop of its own; choosing a tab above is not
  const go = (to: TaxTab) => {
    if (to !== tab) void navigate("/tax", { state: { ...JUMP, tab: to } satisfies TaxJump });
  };

  const panel: Record<TaxTab, () => ReactNode> = {
    year: () => <YearPanel tax={tax} go={go} />,
    schedule: () => <Schedule112APanel tax={tax} go={go} />,
    whatIf: () => <WhatIfPanel tax={tax} go={go} />,
    harvest: () => <HarvestPanel tax={tax} go={go} />,
    advance: () => <AdvancePanel tax={tax} go={go} />,
    settings: () => <SettingsPanel tax={tax} go={go} />,
  };
  return (
    <>
      <PageHeader
        title={t("tax.page.title")}
        subtitle={t("tax.page.subtitle")}
        actions={
          <div className="flex gap-1">
            {TABS.map((k) => (
              <Button key={k} variant={k === tab ? "primary" : "secondary"} onClick={() => setTab(k)}>
                {t(TAB_KEY[k])}
              </Button>
            ))}
          </div>
        }
      />
      {panel[tab]()}
    </>
  );
}
