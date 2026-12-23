// A document guide shown step by step: used under an open item on To settle and under a source on Sources.
import type { DocumentGuide } from "@/core/settle";
import { ACCOUNT_TYPE_LABELS } from "@/ui/labels";
import { t } from "@/strings";

/** The steps, format, range, account, file name and notes of one guide; `period` is the stretch the item asks for. */
export function GuideDetails({ g, period }: { g: DocumentGuide; period?: string | null }) {
  return (
    <dl className="mt-1 grid grid-cols-[5rem_1fr] gap-x-3 gap-y-1 rounded-md bg-neutral-50 p-2 dark:bg-neutral-900">
      <dt className="text-neutral-500">{t("reconcile.guide.steps")}</dt>
      <dd>{g.steps}</dd>
      <dt className="text-neutral-500">{t("reconcile.guide.format")}</dt>
      <dd>{g.format}</dd>
      <dt className="text-neutral-500">{t("reconcile.guide.askFor")}</dt>
      <dd>{period ? t("reconcile.guide.askForPeriod", { period, range: g.range }) : g.range}</dd>
      {g.account && (
        <>
          <dt className="text-neutral-500">{t("reconcile.guide.importInto")}</dt>
          <dd>{g.accountType ? t("reconcile.guide.account", { account: g.account, type: ACCOUNT_TYPE_LABELS[g.accountType] }) : g.account}</dd>
        </>
      )}
      {g.saveAs && (
        <>
          <dt className="text-neutral-500">{t("reconcile.guide.saveAs")}</dt>
          <dd className="font-mono">~/Documents/statements/{g.saveAs}</dd>
        </>
      )}
      {g.notes && g.notes.length > 0 && (
        <>
          <dt className="text-neutral-500">{t("reconcile.guide.notes")}</dt>
          <dd>
            <ul className="list-disc pl-4">
              {g.notes.map((n) => (
                <li key={n}>{n}</li>
              ))}
            </ul>
          </dd>
        </>
      )}
    </dl>
  );
}
