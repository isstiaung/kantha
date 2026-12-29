import type { ReactNode } from "react";
import { t } from "@/strings";
import { DOWNLOAD_URL } from "./demo";

/** Where to get the app itself. */
export function DownloadLink() {
  return (
    <a href={DOWNLOAD_URL} className="font-medium underline">
      {t("demo.download")}
    </a>
  );
}

/** The app under a line that stays in view on every page: this is a demo. */
export function DemoFrame({ children }: { children: ReactNode }) {
  return (
    <div className="demo flex h-full flex-col">
      <div role="note" className="shrink-0 border-b border-amber-200 bg-amber-50 px-6 py-1.5 text-xs text-amber-800 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-300">
        {t("demo.line")} <DownloadLink />
      </div>
      <div className="min-h-0 flex-1">{children}</div>
    </div>
  );
}
