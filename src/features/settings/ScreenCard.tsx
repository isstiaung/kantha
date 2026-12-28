import { useState, useSyncExternalStore } from "react";
import { figuresHidden, setFiguresHidden, subscribeFiguresHidden } from "@/app/hideFigures";
import { screenShielded, setScreenShielded, subscribeScreenShielded } from "@/app/screenShield";
import { isTauri } from "@/platform/env";
import { t } from "@/strings";
import { Card } from "@/ui/primitives";

/** Settings → When someone can see your screen: Hide figures, and keeping the window out of screen sharing. */
export function ScreenCard() {
  const hidden = useSyncExternalStore(subscribeFiguresHidden, figuresHidden, () => false);
  const shielded = useSyncExternalStore(subscribeScreenShielded, screenShielded, () => false);
  const [problem, setProblem] = useState<string | null>(null);
  return (
    <Card className="mt-4 p-4">
      <h2 className="text-sm font-semibold">{t("settings.screen.title")}</h2>
      <div className="mt-3 grid grid-cols-2 gap-4">
        <div className="flex flex-col gap-1">
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={hidden} onChange={(e) => setFiguresHidden(e.target.checked)} />
            {t("settings.screen.hideFigures")}
          </label>
          <span className="text-[11px] text-neutral-500">{t("settings.screen.hideFiguresHint")}</span>
        </div>
        <div className="flex flex-col gap-1">
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={shielded}
              disabled={!isTauri()}
              onChange={(e) => {
                setProblem(null);
                setScreenShielded(e.target.checked).catch((why: unknown) => setProblem(t("settings.screen.shieldFailed", { why: why instanceof Error ? why.message : String(why) })));
              }}
            />
            {t("settings.screen.shield")}
          </label>
          <span className="text-[11px] text-neutral-500">{t("settings.screen.shieldHint")}</span>
          {problem && <span className="text-[11px] text-red-600">{problem}</span>}
        </div>
      </div>
    </Card>
  );
}
