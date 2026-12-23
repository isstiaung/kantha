// The app's own "are you sure?": the desktop WebView does not answer the browser's prompt(), and confirm() is not to be
// relied on either. `ask` resolves true when the user confirms, false when they cancel or close the dialog.
import { useRef, useState, type ReactNode } from "react";
import { t } from "@/strings";
import { Button, Dialog } from "./primitives";

interface Pending {
  message: ReactNode;
  confirmLabel: string;
}

export function useConfirm(): readonly [(message: ReactNode, confirmLabel?: string) => Promise<boolean>, ReactNode] {
  const [pending, setPending] = useState<Pending | null>(null);
  const resolver = useRef<((ok: boolean) => void) | null>(null);
  const ask = (message: ReactNode, confirmLabel = t("app.confirm.continue")) =>
    new Promise<boolean>((resolve) => {
      resolver.current?.(false);
      resolver.current = resolve;
      setPending({ message, confirmLabel });
    });
  const close = (ok: boolean) => {
    resolver.current?.(ok);
    resolver.current = null;
    setPending(null);
  };
  const dialog = (
    <Dialog open={pending !== null} onClose={() => close(false)} title={t("app.confirm.title")} width="max-w-md">
      {pending && (
        <div className="space-y-4 text-sm">
          <div>{pending.message}</div>
          <div className="flex justify-end gap-2">
            <Button onClick={() => close(false)}>{t("terms.actions.cancel")}</Button>
            <Button variant="danger" onClick={() => close(true)}>
              {pending.confirmLabel}
            </Button>
          </div>
        </div>
      )}
    </Dialog>
  );
  return [ask, dialog] as const;
}
