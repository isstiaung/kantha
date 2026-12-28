import { useState } from "react";
import { useDb } from "@/app/DbProvider";
import { runJob } from "@/app/jobs";
import { APP_FILE_NAME } from "@/core/appName";
import { exportCsvBundle, holdingsXlsx, netWorthPdf, zipFiles } from "@/core/export";
import { D } from "@/core/model/decimal";
import { today } from "@/core/model/dates";
import { pickSavePath, writeBytes } from "@/platform";
import { t, type StringKey } from "@/strings";
import { quantity } from "@/strings/format";
import { Button, Card, Field, Input } from "@/ui/primitives";
import { CANCELLED, useTask } from "@/ui/task";
import { TaskLine } from "@/ui/TaskLine";

type Job = "csv" | "xlsx" | "pdf";

const LABELS: Record<Job, StringKey> = { csv: "settings.export.csv", xlsx: "settings.export.holdings", pdf: "settings.export.netWorth" };

/** Three export buttons. Builds bytes in core, saves through the platform layer. Embedded in Settings. */
export function ExportPanel() {
  const { db } = useDb();
  const [asOf, setAsOf] = useState(today());
  const task = useTask();
  const busy = task.workingOn;

  const run = (job: Job, defaultName: string, extension: string, build: () => Promise<Uint8Array>) =>
    task.run(async (say) => {
      // Ask for the destination first so a cancel costs nothing.
      const what = t(LABELS[job]);
      const path = await pickSavePath({ defaultName, extensions: [extension], title: what });
      if (path === null) return CANCELLED;
      say(t("settings.export.building", { what }));
      const bytes = await runJob(t("settings.jobs.export"), build);
      say(t("settings.export.writing", { what, size: quantity(D(bytes.byteLength).div(1024), 0) }));
      await writeBytes(path, bytes);
      return t("settings.export.saved", { what, path });
    }, job);

  const stamp = asOf.replace(/-/g, "");

  return (
    <Card className="p-4">
      <h2 className="mb-1 text-sm font-semibold">{t("settings.export.title")}</h2>
      <p className="mb-3 text-xs text-neutral-500">{t("settings.export.intro")}</p>
      <div className="mb-3 flex flex-wrap items-end gap-3">
        <Field label={t("settings.export.asOf")} className="w-44">
          <Input type="date" value={asOf} max={today()} onChange={(e) => setAsOf(e.target.value || today())} />
        </Field>
      </div>
      <div className="flex flex-wrap gap-2">
        <Button
          variant="primary"
          disabled={busy !== null}
          onClick={() => run("csv", `${APP_FILE_NAME}-csv-${today().replace(/-/g, "")}.zip`, "zip", async () => zipFiles(await exportCsvBundle(db)))}
        >
          {busy === "csv" ? t("settings.export.exporting") : t("settings.export.csvButton")}
        </Button>
        <Button disabled={busy !== null || !asOf} onClick={() => run("xlsx", `holdings-${stamp}.xlsx`, "xlsx", () => holdingsXlsx(db, asOf))}>
          {busy === "xlsx" ? t("settings.export.exporting") : t("settings.export.holdingsButton")}
        </Button>
        <Button disabled={busy !== null || !asOf} onClick={() => run("pdf", `net-worth-${stamp}.pdf`, "pdf", () => netWorthPdf(db, asOf))}>
          {busy === "pdf" ? t("settings.export.exporting") : t("settings.export.netWorthButton")}
        </Button>
      </div>
      <TaskLine state={task.state} className="mt-3 break-all" />
    </Card>
  );
}
