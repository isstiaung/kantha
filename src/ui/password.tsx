// A field for a password that opens the app or a backup. What is typed is never put into React state: it stays in
// the input alone, is read once for the one call it is for, and is wiped as soon as that call has it. A page knows only whether
// something has been typed. The words for a problem sit right under the field and are announced.
import { forwardRef, useEffect, useId, useImperativeHandle, useRef, useState, type ReactNode } from "react";
import { t } from "@/strings";
import { Button, Dialog, Input } from "./primitives";

export interface PasswordHandle {
  /** What is typed right now. */
  value(): string;
  /** Wipes the field. */
  clear(): void;
  focus(): void;
}

interface PasswordFieldProps {
  label: string;
  hint?: string;
  /** What is wrong with this field, shown under it and announced. */
  error?: string | null;
  /** Told whenever the field goes between empty and not. */
  onFilled?: (filled: boolean) => void;
  /** `current-password` for a password that exists, `new-password` for one being chosen. */
  autoComplete?: "current-password" | "new-password";
  autoFocus?: boolean;
  disabled?: boolean;
}

export const PasswordField = forwardRef<PasswordHandle, PasswordFieldProps>(function PasswordField(
  { label, hint, error, onFilled, autoComplete = "current-password", autoFocus, disabled },
  ref,
) {
  const input = useRef<HTMLInputElement>(null);
  const id = useId();
  useImperativeHandle(
    ref,
    () => ({
      value: () => input.current?.value ?? "",
      clear: () => {
        if (input.current) input.current.value = "";
        onFilled?.(false);
      },
      focus: () => input.current?.focus(),
    }),
    [onFilled],
  );
  const described = [hint ? `${id}-hint` : null, error ? `${id}-error` : null].filter(Boolean).join(" ");
  return (
    <div className="flex flex-col gap-1">
      <label htmlFor={id} className="text-xs font-medium text-neutral-600 dark:text-neutral-400">
        {label}
      </label>
      <Input
        ref={input}
        id={id}
        type="password"
        autoComplete={autoComplete}
        autoCapitalize="off"
        autoCorrect="off"
        spellCheck={false}
        autoFocus={autoFocus}
        disabled={disabled}
        aria-invalid={error ? true : undefined}
        aria-describedby={described === "" ? undefined : described}
        onInput={(e) => onFilled?.(e.currentTarget.value !== "")}
      />
      {hint && (
        <span id={`${id}-hint`} className="text-[11px] text-neutral-500">
          {hint}
        </span>
      )}
      {/* always in the page, so that a text put into it is announced */}
      <span id={`${id}-error`} role="alert" className={error ? "text-xs text-red-700 dark:text-red-400" : "sr-only"}>
        {error ?? ""}
      </span>
    </div>
  );
});

export interface AskPasswordWords {
  title: string;
  message: ReactNode;
  label: string;
  /** The button that goes on. */
  action: string;
  /** Said under the field when the password given before was not the one. */
  wrong: string;
}

/**
 * The app's own dialog asking for one password (never the browser's prompt). `ask(wrong)` resolves to what was typed, or to
 * null when the dialog was cancelled or closed; `wrong` says the one given before was not it.
 */
export function useAskPassword(words: AskPasswordWords): readonly [(wrong: boolean) => Promise<string | null>, ReactNode] {
  const [asking, setAsking] = useState<{ wrong: boolean } | null>(null);
  const [filled, setFilled] = useState(false);
  const resolver = useRef<((password: string | null) => void) | null>(null);
  const field = useRef<PasswordHandle>(null);
  // the page went away with the question open: answered as a cancel, so what asked does not wait for ever
  useEffect(() => () => resolver.current?.(null), []);
  const ask = (wrong: boolean) =>
    new Promise<string | null>((resolve) => {
      resolver.current?.(null);
      resolver.current = resolve;
      setFilled(false);
      setAsking({ wrong });
    });
  const close = (password: string | null) => {
    field.current?.clear();
    resolver.current?.(password);
    resolver.current = null;
    setAsking(null);
  };
  const dialog = (
    <Dialog open={asking !== null} onClose={() => close(null)} title={words.title} width="max-w-md">
      {asking && (
        <form
          className="flex flex-col gap-3 text-sm"
          onSubmit={(e) => {
            e.preventDefault();
            const typed = field.current?.value() ?? "";
            if (typed !== "") close(typed);
          }}
        >
          <div>{words.message}</div>
          <PasswordField ref={field} label={words.label} error={asking.wrong ? words.wrong : null} onFilled={setFilled} autoFocus />
          <div className="flex justify-end gap-2">
            <Button onClick={() => close(null)}>{t("terms.actions.cancel")}</Button>
            <Button type="submit" variant="primary" disabled={!filled}>
              {words.action}
            </Button>
          </div>
        </form>
      )}
    </Dialog>
  );
  return [ask, dialog] as const;
}
