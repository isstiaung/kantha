// The app's own PDF password prompt for imports the app runs file after file (a folder, a rebuild): `ask` resolves to the
// password typed and whether to save it, or null when the user skips the file. It appears only when no saved password opens
// the file. Saved means the system's own password store (the Keychain on a Mac), by the owner's choice per password;
// unticked, the caller keeps the password in memory for its run only.
import { useRef, useState, type ReactNode } from "react";
import type { PasswordAnswer } from "@/core/importers/folder";
import type { PasswordPlace } from "@/core/importers/savedPasswords";
import { Button, Checkbox, Dialog, Field, Input } from "@/ui/primitives";
import { savedPasswords } from "./savedPasswords";

interface Pending {
  filename: string;
  reason: "needed" | "incorrect";
  /** A new form for every question, so the field starts empty. */
  n: number;
}

/** Where a password ticked "save" would go: the system's store, or "memory" (the browser preview); null when it cannot be saved. */
export function saveTarget(): PasswordPlace | "memory" | null {
  return savedPasswords.problem() === null ? (savedPasswords.place ?? "memory") : null;
}

/**
 * The prompt's form: the password field, the choice to save it, Skip and Open. `defaultSave` is the choice made last time
 * (ticked the first time).
 */
export function PasswordForm({ filename, reason, defaultSave, onAnswer }: { filename: string; reason: "needed" | "incorrect"; defaultSave: boolean; onAnswer: (answer: PasswordAnswer | null) => void }) {
  const [value, setValue] = useState("");
  const [save, setSave] = useState(defaultSave);
  const target = saveTarget();
  const saving = target !== null && save;
  const hint =
    target === null
      ? "Used for this import only, then forgotten. Passwords cannot be saved on this computer right now; Settings says why."
      : !saving
        ? "Used for this import only, then forgotten."
        : target === "memory"
          ? "Kept until this page is closed and tried on later statements before you are asked."
          : `Kept in ${target.store} and tried on later statements before you are asked. You can remove it in Settings.`;
  return (
    <form
      className="flex flex-col gap-3"
      onSubmit={(e) => {
        e.preventDefault();
        if (value !== "") onAnswer({ password: value, save: saving });
      }}
    >
      <div className="text-sm">
        <span className="font-medium">{filename}</span> is password-protected.
        {reason === "incorrect" && <span className="ml-1 text-red-700 dark:text-red-400">That password did not work.</span>}
      </div>
      <Field label="Password" hint={hint}>
        <Input type="password" value={value} onChange={(e) => setValue(e.target.value)} autoFocus autoComplete="off" />
      </Field>
      {target !== null && <Checkbox label={target === "memory" ? "Remember this password until the page is closed" : `Save this password on ${target.computer}`} checked={save} onChange={(e) => setSave(e.target.checked)} />}
      <div className="flex justify-end gap-2">
        <Button type="button" onClick={() => onAnswer(null)}>
          Skip this file
        </Button>
        <Button type="submit" variant="primary" disabled={value === ""}>
          Open
        </Button>
      </div>
    </form>
  );
}

export function usePasswordPrompt(): readonly [(filename: string, reason: "needed" | "incorrect") => Promise<PasswordAnswer | null>, ReactNode] {
  const [pending, setPending] = useState<Pending | null>(null);
  const resolver = useRef<((answer: PasswordAnswer | null) => void) | null>(null);
  const asked = useRef(0);
  // the choice to save carries from one question to the next in a run
  const lastSave = useRef(true);
  const ask = (filename: string, reason: "needed" | "incorrect") =>
    new Promise<PasswordAnswer | null>((resolve) => {
      resolver.current?.(null);
      resolver.current = resolve;
      setPending({ filename, reason, n: ++asked.current });
    });
  const answer = (given: PasswordAnswer | null) => {
    if (given && saveTarget() !== null) lastSave.current = given.save;
    resolver.current?.(given);
    resolver.current = null;
    setPending(null);
  };
  const dialog = (
    <Dialog open={pending !== null} onClose={() => answer(null)} title="PDF password" width="max-w-md">
      {pending && <PasswordForm key={pending.n} filename={pending.filename} reason={pending.reason} defaultSave={lastSave.current} onAnswer={answer} />}
    </Dialog>
  );
  return [ask, dialog] as const;
}
