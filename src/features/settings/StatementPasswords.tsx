// Settings → Statement passwords: the passwords saved for protected statement PDFs, by label only. A password
// is typed here or at the import's prompt, kept in the system's own password store, and never shown again.
import { useEffect, useState } from "react";
import type { SavedPassword } from "@/core/importers/savedPasswords";
import { savedPasswords } from "@/features/import/savedPasswords";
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
      <h2 className="mb-1 text-sm font-semibold">Statement passwords</h2>
      <p className="mb-3 text-xs text-neutral-500">
        Passwords for protected statement PDFs. Each one saved here is tried on a protected file before you are asked, so you type it once.{" "}
        {place
          ? `They are kept in ${place.store}, not in the app's database or its backups, so on another computer you are asked once again. A password is never shown here.`
          : "In the browser preview nothing is saved: they are kept until this page is closed."}
      </p>
      {problem !== null ? (
        <div className="flex flex-col items-start gap-2 text-xs">
          <div className="text-amber-700 dark:text-amber-400">
            Passwords cannot be saved on {place?.computer ?? "this computer"} right now. {problem.replace(/[.\s]+$/, "")}. Imports still work and ask for each password, as before.
          </div>
          <Button size="sm" disabled={busy} onClick={() => void read(true)}>
            Try again
          </Button>
        </div>
      ) : list === null ? (
        <div className="text-xs text-neutral-500">Reading…</div>
      ) : (
        <>
          {list.length === 0 ? (
            <div className="mb-3 text-xs text-neutral-500">None saved yet.</div>
          ) : (
            <ul className="mb-3 divide-y divide-neutral-200 text-sm dark:divide-neutral-800">
              {list.map((e) => (
                <li key={e.id} className="flex items-center justify-between gap-3 py-1.5">
                  <span className="min-w-0 break-words">{e.label}</span>
                  <Button
                    size="sm"
                    variant="ghost"
                    aria-label={`Remove the password ${e.label}`}
                    disabled={busy}
                    onClick={async () => {
                      if (await ask(<>Remove the saved password “{e.label}”? The next file that needs it will ask for it.</>, "Remove")) await change(() => savedPasswords.remove(e.id));
                    }}
                  >
                    Remove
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
            <Field label="What it opens" className="flex-1">
              <Input value={label} onChange={(e) => setLabel(e.target.value)} placeholder="HDFC card statements" maxLength={80} autoComplete="off" />
            </Field>
            <Field label="Password" className="flex-1">
              <Input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="new-password" />
            </Field>
            <Button type="submit" variant="primary" disabled={busy || password === "" || label.trim() === ""}>
              Save
            </Button>
          </form>
          <div className="mt-1 text-[11px] text-neutral-500">A password already saved is not saved twice: saving it again only changes what it is called.</div>
        </>
      )}
      <ErrorText error={error} />
    </Card>
  );
}
