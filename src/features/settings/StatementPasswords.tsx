// Settings → Statement passwords: the passwords saved for protected statement PDFs, by label only. A password
// is typed here or at the import's prompt, kept in the system's own password store, and never shown again.
import { useEffect, useState } from "react";
import type { SavedPassword } from "@/core/importers/savedPasswords";
import { savedPasswords } from "@/features/import/savedPasswords";
import { asWritten, t } from "@/strings";
import { Button, Card, ErrorText, Field, Input } from "@/ui/primitives";
import { useConfirm } from "@/ui/confirm";

/** What this page holds of an entry: never the password. */
type Shown = Pick<SavedPassword, "id" | "label">;
const shown = (list: readonly SavedPassword[]): Shown[] => list.map(({ id, label }) => ({ id, label }));

export function StatementPasswords() {
  const [ask, confirmDialog] = useConfirm();
  const [list, setList] = useState<readonly Shown[] | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [label, setLabel] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const place = savedPasswords.place;

  async function read(again: boolean) {
    setBusy(true);
    try {
      setList(shown(await (again ? savedPasswords.reload() : savedPasswords.list())));
      setProblem(savedPasswords.problem());
    } finally {
      setBusy(false);
    }
  }
  useEffect(() => {
    void read(false);
  }, []);

  async function change(fn: () => Promise<readonly SavedPassword[]>): Promise<boolean> {
    setBusy(true);
    setError(null);
    try {
      setList(shown(await fn()));
      return true;
    } catch (e) {
      setError(e);
      return false;
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card className="mt-4 p-4">
      {confirmDialog}
      <h2 className="mb-1 text-sm font-semibold">{t("settings.passwords.title")}</h2>
      <p className="mb-3 text-xs text-neutral-500">
        {t("settings.passwords.intro")} {place ? t("settings.passwords.savedIn", { store: place.store }) : t("settings.passwords.preview")}
      </p>
      {problem !== null ? (
        <div className="flex flex-col items-start gap-2 text-xs">
          <div className="text-amber-700 dark:text-amber-400">
            {t("settings.passwords.cannotSave", { computer: place?.computer ?? t("settings.passwords.thisComputer"), why: problem.replace(/[.\s]+$/, "") })}
          </div>
          <Button size="sm" disabled={busy} onClick={() => void read(true)}>
            {t("settings.passwords.tryAgain")}
          </Button>
        </div>
      ) : list === null ? (
        <div className="text-xs text-neutral-500">{t("terms.state.loading")}</div>
      ) : (
        <>
          {list.length === 0 ? (
            <div className="mb-3 text-xs text-neutral-500">{t("settings.passwords.none")}</div>
          ) : (
            <ul className="mb-3 divide-y divide-neutral-200 text-sm dark:divide-neutral-800">
              {list.map((e) => (
                <li key={e.id} className="flex items-center justify-between gap-3 py-1.5">
                  <span className="min-w-0 break-words">{e.label}</span>
                  <Button
                    size="sm"
                    variant="ghost"
                    aria-label={t("settings.passwords.removeAria", { label: asWritten(e.label) })}
                    disabled={busy}
                    onClick={async () => {
                      if (await ask(t("settings.passwords.removeConfirm", { label: asWritten(e.label) }), t("terms.actions.remove"))) await change(() => savedPasswords.remove(e.id));
                    }}
                  >
                    {t("terms.actions.remove")}
                  </Button>
                </li>
              ))}
            </ul>
          )}
          <form
            className="flex items-end gap-2"
            onSubmit={async (ev) => {
              ev.preventDefault();
              if (password === "" || label.trim() === "") return;
              if (await change(() => savedPasswords.add(label, password))) {
                setLabel("");
                setPassword("");
              }
            }}
          >
            <Field label={t("settings.passwords.opens")} className="flex-1">
              <Input value={label} onChange={(e) => setLabel(e.target.value)} placeholder={t("settings.passwords.opensPlaceholder")} maxLength={80} autoComplete="off" />
            </Field>
            <Field label={t("settings.passwords.password")} className="flex-1">
              <Input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="new-password" />
            </Field>
            <Button type="submit" variant="primary" disabled={busy || password === "" || label.trim() === ""}>
              {t("terms.actions.save")}
            </Button>
          </form>
          <div className="mt-1 text-[11px] text-neutral-500">{t("settings.passwords.savedOnce")}</div>
        </>
      )}
      <ErrorText error={error} />
    </Card>
  );
}
