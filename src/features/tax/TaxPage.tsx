import { type ReactNode } from "react";
import { Button, EmptyState, loadGate, PageHeader } from "@/ui/primitives";
import { t, type StringKey } from "@/strings";
import { useTax, type TaxData } from "./useTax";
import { YearPanel } from "./YearPanel";
import { Schedule112APanel } from "./Schedule112APanel";
import { WhatIfPanel } from "./WhatIfPanel";
import { HarvestPanel } from "./HarvestPanel";
import { AdvancePanel } from "./AdvancePanel";
import { SettingsPanel } from "./SettingsPanel";
import { useViewState } from "@/app/viewState";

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

/** What every panel is given. `go` opens another tab, for example Settings from a figure that needs the slab rate. */
export interface TaxPanelProps {
  tax: TaxData;
  go: (tab: TaxTab) => void;
}

export function TaxPage() {
  const { tax, queries } = useTax();
  const [tab, setTab] = useViewState<TaxTab>("tab", "year");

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

  const panel: Record<TaxTab, () => ReactNode> = {
    year: () => <YearPanel tax={tax} go={setTab} />,
    schedule: () => <Schedule112APanel tax={tax} go={setTab} />,
    whatIf: () => <WhatIfPanel tax={tax} go={setTab} />,
    harvest: () => <HarvestPanel tax={tax} go={setTab} />,
    advance: () => <AdvancePanel tax={tax} go={setTab} />,
    settings: () => <SettingsPanel tax={tax} go={setTab} />,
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
