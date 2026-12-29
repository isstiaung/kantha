// The way out of a wait for the system's keyring. On Linux it may ask for its own password in a window of its
// own and wait for as long as that takes. When it has not answered after a moment, this says so over whatever page asked, and
// offers to go on without it.
import { useSyncExternalStore } from "react";
import { t } from "@/strings";
import { Button, Dialog } from "@/ui/primitives";
import { savedPasswords } from "./savedPasswords";

export function KeyringWait() {
  const waiting = useSyncExternalStore(savedPasswords.onWaiting, savedPasswords.waiting, savedPasswords.waiting);
  const goOn = () => savedPasswords.goOnWithout();
  return (
    <Dialog open={waiting} onClose={goOn} title={t("imports.keyringWait.title")} width="max-w-md">
      <div className="space-y-3 text-sm">
        <p>{t("imports.keyringWait.what")}</p>
        <p>{t("imports.keyringWait.goOn")}</p>
        <div className="flex justify-end">
          <Button variant="primary" onClick={goOn}>
            {t("imports.keyringWait.action")}
          </Button>
        </div>
      </div>
    </Dialog>
  );
}
