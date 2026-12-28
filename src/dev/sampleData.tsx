// The switch between the demo data and the hardest realistic data (worst.ts), for looking at the pages in a browser preview:
// `?data=worst` in the address, kept over a reload. Loaded only by the dev server and never inside the app itself, which holds
// real data (DbProvider.tsx, main.tsx).
import type { Db } from "@/core/db/drizzle";

const CHOICES = { demo: "Demo data", worst: "Worst case", empty: "Empty", one: "One", many: "12,845 rows" } as const;
type Choice = keyof typeof CHOICES;

function chosen(): Choice | null {
  const c = new URLSearchParams(window.location.search).get("data");
  return c !== null && c in CHOICES ? (c as Choice) : null;
}

/** Fills the preview's empty database with the data the address names; nothing without one. */
export async function loadSampleData(db: Db): Promise<void> {
  const c = chosen();
  if (c === null || c === "empty") return;
  if (c === "demo") return (await import("./seed")).seedDemo(db);
  const worst = await import("./worst");
  await { worst: worst.seedWorst, one: worst.seedOne, many: worst.seedMany }[c](db);
}

export function SampleDataSwitch() {
  const now = chosen();
  return (
    <div style={{ position: "fixed", bottom: 12, left: "50%", transform: "translateX(-50%)", display: "flex", gap: 2, padding: 3, borderRadius: 8, background: "#d4d4d4", font: "12px system-ui", zIndex: 50 }}>
      {(Object.keys(CHOICES) as Choice[]).map((c) => (
        <button
          key={c}
          type="button"
          aria-pressed={c === now}
          onClick={() => {
            const to = new URL(window.location.href);
            to.searchParams.set("data", c);
            window.location.href = to.href;
          }}
          style={{ padding: "4px 10px", borderRadius: 6, color: "#171717", background: c === now ? "#fff" : "transparent" }}
        >
          {CHOICES[c]}
        </button>
      ))}
    </div>
  );
}
