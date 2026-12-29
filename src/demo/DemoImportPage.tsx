import { t } from "@/strings";
import { Card, PageHeader } from "@/ui/primitives";
import { DownloadLink } from "./DemoFrame";

/** Import in the demo: what it does in the app, and no way to hand a web page a real statement. */
export function DemoImportPage() {
  return (
    <>
      <PageHeader title={t("app.menu.import")} />
      <Card className="max-w-xl p-4 text-sm">
        <h2 className="mb-1 font-semibold">{t("demo.import.title")}</h2>
        <p className="mb-3 text-neutral-600 dark:text-neutral-400">{t("demo.import.why")}</p>
        <p className="mb-3 text-neutral-600 dark:text-neutral-400">{t("demo.import.inTheApp")}</p>
        <DownloadLink />
      </Card>
    </>
  );
}
