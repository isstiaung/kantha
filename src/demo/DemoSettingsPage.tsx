import { ExportPanel } from "@/features/export/ExportPanel";
import { t } from "@/strings";
import { Card, PageHeader } from "@/ui/primitives";
import { DownloadLink } from "./DemoFrame";

/** Settings in the demo: the exports, which work in a browser too, and what only the app has. */
export function DemoSettingsPage() {
  return (
    <>
      <PageHeader title={t("settings.page.title")} />
      <ExportPanel />
      <Card className="mt-4 p-4 text-sm">
        <h2 className="mb-1 font-semibold">{t("demo.settings.title")}</h2>
        <p className="text-neutral-600 dark:text-neutral-400">{t("demo.settings.intro")}</p>
        <ul className="mb-3 list-disc pl-5 text-neutral-600 dark:text-neutral-400">
          <li>{t("demo.settings.backup")}</li>
          <li>{t("demo.settings.lock")}</li>
          <li>{t("demo.settings.passwords")}</li>
          <li>{t("demo.settings.rebuild")}</li>
        </ul>
        <DownloadLink />
      </Card>
    </>
  );
}
