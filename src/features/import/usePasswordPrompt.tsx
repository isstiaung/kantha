// The app's own PDF password prompt for imports the app runs file after file (a folder, a rebuild): `ask` resolves to the
// password typed, or null when the user skips the file. Never stored; the caller keeps it in memory for its run only.
import { useRef, useState, type ReactNode } from "react";
import { Button, Dialog, Field, Input } from "@/ui/primitives";

interface Pending {
  filename: string;
  reason: "needed" | "incorrect";
}

export function usePasswordPrompt(): readonly [(filename: string, reason: "needed" | "incorrect") => Promise<string | null>, ReactNode] {
  const [pending, setPending] = useState<Pending | null>(null);
  const [value, setValue] = useState("");
  const resolver = useRef<((pw: string | null) => void) | null>(null);
  const ask = (filename: string, reason: "needed" | "incorrect") =>
    new Promise<string | null>((resolve) => {
      resolver.current?.(null);
      resolver.current = resolve;
      setValue("");
      setPending({ filename, reason });
    });
  const answer = (pw: string | null) => {
    resolver.current?.(pw);
    resolver.current = null;
    setPending(null);
  };
  const dialog = (
    <Dialog open={pending !== null} onClose={() => answer(null)} title="PDF password" width="max-w-md">
      {pending && (
        <form
          className="flex flex-col gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            answer(value);
          }}
        >
          <div className="text-sm">
            <span className="font-medium">{pending.filename}</span> is password-protected.
            {pending.reason === "incorrect" && <span className="ml-1 text-red-700 dark:text-red-400">That password did not work.</span>}
          </div>
          <Field label="Password" hint="Used to open the files of this run, then forgotten; it is not saved anywhere.">
            <Input type="password" value={value} onChange={(e) => setValue(e.target.value)} autoFocus autoComplete="off" />
          </Field>
          <div className="flex justify-end gap-2">
            <Button type="button" onClick={() => answer(null)}>
              Skip this file
            </Button>
            <Button type="submit" variant="primary" disabled={value === ""}>
              Open
            </Button>
          </div>
        </form>
      )}
    </Dialog>
  );
  return [ask, dialog] as const;
}
