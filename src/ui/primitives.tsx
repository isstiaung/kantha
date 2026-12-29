import { t } from "@/strings";
import { forwardRef, useEffect, useLayoutEffect, useRef, useState, type ButtonHTMLAttributes, type InputHTMLAttributes, type ReactNode, type SelectHTMLAttributes, type TextareaHTMLAttributes } from "react";
import { onDialogClosed } from "./dialogClose";
import { loadState, type Loadable } from "./loadState";

type Variant = "primary" | "secondary" | "ghost" | "danger";

const variants: Record<Variant, string> = {
  primary: "bg-neutral-900 text-white hover:bg-neutral-700 dark:bg-neutral-100 dark:text-neutral-900 dark:hover:bg-white",
  secondary:
    "border border-neutral-300 bg-white text-neutral-900 hover:bg-neutral-50 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-100 dark:hover:bg-neutral-800",
  ghost: "text-neutral-700 hover:bg-neutral-100 dark:text-neutral-300 dark:hover:bg-neutral-800",
  danger: "border border-red-300 text-red-700 hover:bg-red-50 dark:border-red-800 dark:text-red-400 dark:hover:bg-red-950",
};

export function Button({
  variant = "secondary",
  size = "md",
  className = "",
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: Variant; size?: "sm" | "md" }) {
  const sz = size === "sm" ? "px-2 py-1 text-xs" : "px-3 py-1.5 text-sm";
  return (
    <button
      type="button"
      className={`inline-flex items-center gap-1.5 whitespace-nowrap rounded-md font-medium transition-[color,background-color,border-color,opacity,scale] duration-[160ms] ease-out motion-safe:enabled:active:scale-[0.97] disabled:cursor-not-allowed disabled:opacity-50 ${sz} ${variants[variant]} ${className}`}
      {...props}
    />
  );
}

const fieldCls =
  "w-full rounded-md border border-neutral-300 bg-white px-2.5 py-1.5 text-sm text-neutral-900 outline-none focus:border-neutral-500 focus:ring-2 focus:ring-neutral-200 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-100 dark:focus:ring-neutral-700";

export const Input = forwardRef<HTMLInputElement, InputHTMLAttributes<HTMLInputElement>>(function Input(
  { className = "", ...props },
  ref,
) {
  return <input ref={ref} className={`${fieldCls} ${className}`} {...props} />;
});

export function Select({ className = "", children, ...props }: SelectHTMLAttributes<HTMLSelectElement>) {
  return (
    <select className={`${fieldCls} ${className}`} {...props}>
      {children}
    </select>
  );
}

export function Textarea({ className = "", ...props }: TextareaHTMLAttributes<HTMLTextAreaElement>) {
  return <textarea className={`${fieldCls} min-h-20 ${className}`} {...props} />;
}

export function Field({ label, hint, children, className = "" }: { label: string; hint?: string; children: ReactNode; className?: string }) {
  return (
    <label className={`flex flex-col gap-1 ${className}`}>
      <span className="text-xs font-medium text-neutral-600 dark:text-neutral-400">{label}</span>
      {children}
      {hint && <span className="text-[11px] text-neutral-500">{hint}</span>}
    </label>
  );
}

export function Checkbox({ label, ...props }: InputHTMLAttributes<HTMLInputElement> & { label: string }) {
  return (
    <label className="flex items-center gap-2 text-sm">
      <input type="checkbox" className="h-4 w-4 rounded border-neutral-300" {...props} />
      {label}
    </label>
  );
}

export function PageHeader({ title, subtitle, actions }: { title: string; subtitle?: string; actions?: ReactNode }) {
  return (
    <div className="mb-5 flex items-end justify-between gap-4">
      <div>
        <h1 className="text-xl font-semibold tracking-tight">{title}</h1>
        {subtitle && <p className="mt-0.5 text-sm text-neutral-500">{subtitle}</p>}
      </div>
      {actions && <div className="flex items-center gap-2">{actions}</div>}
    </div>
  );
}

export function Card({ children, className = "" }: { children: ReactNode; className?: string }) {
  return (
    <div className={`surface-card rounded-lg border border-neutral-200 bg-white dark:border-neutral-800 dark:bg-neutral-900 ${className}`}>
      {children}
    </div>
  );
}

export function Badge({ children, tone = "neutral" }: { children: ReactNode; tone?: "neutral" | "green" | "red" | "amber" | "blue" }) {
  const tones = {
    neutral: "bg-neutral-100 text-neutral-700 dark:bg-neutral-800 dark:text-neutral-300",
    green: "bg-emerald-50 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-300",
    red: "bg-red-50 text-red-700 dark:bg-red-950 dark:text-red-300",
    amber: "bg-amber-50 text-amber-800 dark:bg-amber-950 dark:text-amber-300",
    blue: "bg-sky-50 text-sky-700 dark:bg-sky-950 dark:text-sky-300",
  };
  return <span className={`inline-flex shrink-0 whitespace-nowrap rounded px-1.5 py-0.5 text-[11px] font-medium ${tones[tone]}`}>{children}</span>;
}

export function EmptyState({ title, hint, action }: { title: string; hint?: string; action?: ReactNode }) {
  return (
    <div className="flex flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-neutral-300 px-6 py-14 text-center dark:border-neutral-700">
      <div className="text-sm font-medium">{title}</div>
      {hint && <div className="max-w-sm text-xs text-neutral-500">{hint}</div>}
      {action}
    </div>
  );
}

/** What a page shows in place of its content while its figures load or when they failed to load: never an empty state, which would
 * read as "you have nothing". Null when every query has its data. `what` is the whole text shown when a query failed
 * (`{ failed: "Could not load the accounts" }`); with none it says the page could not be loaded. A bare string is the old way, the
 * end of "Could not load …", kept until every page gives its whole text. */
export function loadGate(queries: readonly Loadable[], what?: { failed: string }): ReactNode {
  const state = loadState(queries);
  if (state.step === "failed") {
    const title = what?.failed ?? t("app.load.failedPage");
    return (
      <div className="flex flex-col gap-2">
        <div className="text-sm font-medium">{title}</div>
        <ErrorText error={state.error} />
        <div className="text-xs text-neutral-500">{t("app.load.hint")}</div>
      </div>
    );
  }
  if (state.step === "loading") return <div className="after-a-wait text-sm text-neutral-500">{t("terms.state.loading")}</div>;
  return null;
}

/**
 * A table in its frame. While it fits, its headings stay in view as the page scrolls; when it is wider than its place it scrolls
 * sideways, and `pinned` keeps its last column (the rows' buttons) in view. One box cannot do both: a box that scrolls sideways
 * is also what its headings would stick to.
 */
export function Table({ children, className = "", pinned = false }: { children: ReactNode; className?: string; pinned?: boolean }) {
  const box = useRef<HTMLDivElement>(null);
  const [wide, setWide] = useState(false);
  useLayoutEffect(() => {
    const el = box.current;
    const table = el?.querySelector("table");
    if (!el || !table) return;
    const measure = () => setWide(table.offsetWidth > el.clientWidth + 1);
    measure();
    const seen = new ResizeObserver(measure);
    seen.observe(el);
    seen.observe(table);
    return () => seen.disconnect();
  }, []);
  // positioned: text kept only for a screen reader is absolute, and must be held by this box or it widens the page (as in Layout)
  return (
    <div ref={box} className={`relative ${wide ? "table-wide overflow-x-auto" : "table-fits overflow-clip"} ${pinned ? "table-pinned" : ""} rounded-lg border border-neutral-200 dark:border-neutral-800 ${className}`}>
      {/* separate: a collapsed border does not travel with a heading that stays in view */}
      <table className="w-full border-separate border-spacing-0 text-sm">{children}</table>
    </div>
  );
}

/** A name a bank or a fund wrote, of any length: two lines at most, the whole of it on hover. */
export function LongName({ text, className = "" }: { text: string; className?: string }) {
  return (
    <div title={text} className={`line-clamp-2 min-w-32 max-w-64 whitespace-normal break-words ${className}`}>
      {text}
    </div>
  );
}

/**
 * How far a long job is; with no `total`, that it is at work. The words beside it say the same, so a screen reader is not told twice.
 */
export function ProgressBar({ done = 0, total, className = "" }: { done?: number | undefined; total?: number | undefined; className?: string }) {
  if (total === undefined) {
    return (
      <div aria-hidden className={`h-1 w-full overflow-hidden rounded-full bg-neutral-200 dark:bg-neutral-800 ${className}`}>
        <div className="at-work h-full w-1/3 rounded-full bg-emerald-600 dark:bg-emerald-500" />
      </div>
    );
  }
  const part = total > 0 ? Math.min(1, Math.max(0, done / total)) : 0;
  return (
    <div aria-hidden className={`h-1 w-full overflow-hidden rounded-full bg-neutral-200 dark:bg-neutral-800 ${className}`}>
      <div className="h-full w-full origin-left rounded-full bg-emerald-600 transition-transform duration-200 ease-out motion-reduce:transition-none dark:bg-emerald-500" style={{ transform: `scaleX(${part})` }} />
    </div>
  );
}

/** The longest name a form takes. Only for what is typed: a name from a statement is kept as it is written there. */
export const NAME_MAX = 120;

export type SortDir = "asc" | "desc";
export interface SortState<K extends string = string> {
  by: K;
  dir: SortDir;
}

/** Click to sort by this column; click again to flip. Shows the arrow and exposes aria-sort. */
export function SortTh<K extends string>({
  col,
  sort,
  onSort,
  children,
  right = false,
  className = "",
  defaultDir = "asc",
}: {
  col: K;
  sort: SortState<K>;
  onSort: (s: SortState<K>) => void;
  children: ReactNode;
  right?: boolean;
  className?: string;
  /** Direction used the first time this column is picked (dates and amounts read better newest/largest first). */
  defaultDir?: SortDir;
}) {
  const active = sort.by === col;
  const arrow = active ? (sort.dir === "asc" ? "▲" : "▼") : "";
  return (
    <th
      aria-sort={active ? (sort.dir === "asc" ? "ascending" : "descending") : "none"}
      className={`border-b border-neutral-200 bg-neutral-50 px-0 py-0 text-xs font-medium text-neutral-600 dark:border-neutral-800 dark:bg-neutral-900 dark:text-neutral-400 ${right ? "text-right" : "text-left"} ${className}`}
    >
      <button
        type="button"
        className={`flex w-full items-center gap-1 px-3 py-2 hover:text-neutral-900 dark:hover:text-neutral-100 ${right ? "justify-end" : ""} ${active ? "text-neutral-900 dark:text-neutral-100" : ""}`}
        onClick={() => onSort({ by: col, dir: active ? (sort.dir === "asc" ? "desc" : "asc") : defaultDir })}
      >
        {children}
        <span className="w-2 text-[10px]" aria-hidden>
          {arrow}
        </span>
      </button>
    </th>
  );
}

/** Client-side sort for small tables. `key` maps a row to a comparable: string, number, Decimal (anything with `comparedTo`) or null. */
export function sortRows<T, K extends string>(rows: readonly T[], sort: SortState<K>, key: (row: T, by: K) => string | number | { comparedTo(o: unknown): number } | null | undefined): T[] {
  const dir = sort.dir === "asc" ? 1 : -1;
  return [...rows].sort((a, b) => {
    const x = key(a, sort.by);
    const y = key(b, sort.by);
    if (x == null && y == null) return 0;
    if (x == null) return 1; // blanks last either way
    if (y == null) return -1;
    if (typeof x === "object" && "comparedTo" in x) return x.comparedTo(y) * dir;
    if (typeof x === "number" && typeof y === "number") return (x - y) * dir;
    return String(x).localeCompare(String(y), undefined, { numeric: true, sensitivity: "base" }) * dir;
  });
}

export function Th({ children, right = false, className = "" }: { children?: ReactNode; right?: boolean; className?: string }) {
  return (
    <th
      className={`border-b border-neutral-200 bg-neutral-50 px-3 py-2 text-left text-xs font-medium text-neutral-600 dark:border-neutral-800 dark:bg-neutral-900 dark:text-neutral-400 ${
        right ? "text-right" : ""
      } ${className}`}
    >
      {children}
    </th>
  );
}

export function Td({ children, right = false, className = "", colSpan }: { children?: ReactNode; right?: boolean; className?: string; colSpan?: number }) {
  return (
    <td
      colSpan={colSpan}
      className={`border-b border-neutral-100 px-3 py-1.5 align-top dark:border-neutral-800/60 ${right ? "num text-right" : ""} ${className}`}
    >
      {children}
    </td>
  );
}

/**
 * Native <dialog> wrapper. `busy` is for a dialog whose work is under way and must not be walked away from (setting the app's
 * password): Esc and ✕ do nothing until it ends. A dialog opened inside this one closes alone.
 */
export function Dialog({ open, onClose, title, children, width = "max-w-xl", busy = false }: { open: boolean; onClose: () => void; title: string; children: ReactNode; width?: string; busy?: boolean }) {
  const ref = useRef<HTMLDialogElement>(null);
  // `dialog.close()` queues its `close` event instead of firing it synchronously. If the
  // dialog is re-opened before that event lands (e.g. a retry prompt), the stale event
  // would look like the user dismissing the new one. Count programmatic closes and swallow
  // exactly that many events.
  const pendingCloses = useRef(0);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (open && !el.open) {
      el.showModal();
      // showModal focuses the first focusable element, which is the Close button in the header.
      el.querySelector<HTMLElement>("input:not([type=hidden]):not([disabled]), select:not([disabled]), textarea:not([disabled])")?.focus();
    }
    if (!open && el.open) {
      pendingCloses.current += 1;
      el.close();
    }
  }, [open]);
  return (
    <dialog
      ref={ref}
      onCancel={(e) => {
        if (busy && e.target === e.currentTarget) e.preventDefault();
      }}
      onClose={(e) => {
        const act = onDialogClosed({ own: e.target === e.currentTarget, pendingCloses: pendingCloses.current, busy, open });
        if (act === "swallow") pendingCloses.current -= 1;
        else if (act === "reopen") ref.current?.showModal();
        else if (act === "close") onClose();
      }}
      // A click on the backdrop does nothing: a dialog closes only on ✕, Esc or the form's
      // own Cancel, so a stray click never throws away what was typed.
      className={`surface-card m-auto w-full ${width} rounded-xl outline-none border border-neutral-200 bg-white p-0 text-neutral-900 shadow-xl dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-100`}
    >
      <div className="flex items-center justify-between border-b border-neutral-200 px-5 py-3 dark:border-neutral-800">
        <h2 className="text-sm font-semibold">{title}</h2>
        <Button variant="ghost" size="sm" onClick={onClose} disabled={busy} aria-label={t("app.dialog.close")}>
          ✕
        </Button>
      </div>
      <div className="px-5 py-4">{children}</div>
    </dialog>
  );
}

export function ErrorText({ error }: { error: unknown }) {
  if (!error) return null;
  return <div className="rounded-md bg-red-50 px-3 py-2 text-xs text-red-700 dark:bg-red-950 dark:text-red-300">{error instanceof Error ? error.message : String(error)}</div>;
}

/** Why a row's own action failed, under the row's buttons: of one width, so a long reason does not push the table about. */
export function RowError({ error }: { error: unknown }) {
  if (!error) return null;
  return (
    <div className="ml-auto mt-1 w-64 whitespace-normal text-left">
      <ErrorText error={error} />
    </div>
  );
}
