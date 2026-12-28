import { useSyncExternalStore } from "react";
import { t } from "@/strings";
import { figuresHidden, subscribeFiguresHidden, toggleFiguresHidden } from "./hideFigures";

/** The side bar's switch for Hide figures: the same thing Cmd+Shift+H does, and it says which way it is now. */
export function HideFiguresControl() {
  const hidden = useSyncExternalStore(subscribeFiguresHidden, figuresHidden, () => false);
  return (
    <div className="border-t border-neutral-200 p-2 dark:border-neutral-800">
      <button
        type="button"
        onClick={() => toggleFiguresHidden()}
        aria-pressed={hidden}
        title={t("app.hideFigures.hint")}
        className="w-full rounded-md px-2 py-1.5 text-left text-sm text-neutral-700 hover:bg-neutral-100 dark:text-neutral-300 dark:hover:bg-neutral-800"
      >
        {hidden ? t("app.hideFigures.show") : t("app.hideFigures.hide")}
      </button>
    </div>
  );
}
