import "./addons";
import React from "react";
import ReactDOM from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider } from "react-router";
import { router } from "./app/router";
import { DbProvider } from "./app/DbProvider";
import { VaultGate } from "./app/VaultGate";
import { KEEP_UNSHOWN_MS, staleTime, watchReadings } from "./app/freshness";
import { startHideFigures } from "./app/hideFigures";
import { startScreenShield } from "./app/screenShield";
import { isTauri } from "./platform/env";
import "./index.css";

// the test is written out, here and in DbProvider.tsx: with the DEMO constant the build would still add the file to the desktop app
if (import.meta.env.MODE === "demo") void import("./demo/demo.css");

// Hide figures: the kept choice is on the page before anything is drawn, the lock screen included
startHideFigures();
void startScreenShield();

const SampleDataSwitch = import.meta.env.DEV && !isTauri() ? React.lazy(async () => ({ default: (await import("./dev/sampleData")).SampleDataSwitch })) : null;

const queryClient = new QueryClient({
  defaultOptions: { queries: { staleTime, gcTime: KEEP_UNSHOWN_MS, retry: false } },
});

watchReadings(queryClient);

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <QueryClientProvider client={queryClient}>
      {/* App lock: while locked nothing under the gate is mounted, so the data is not opened and no query runs */}
      <VaultGate>
        <DbProvider>
          <RouterProvider router={router} />
          {SampleDataSwitch && (
            <React.Suspense>
              <SampleDataSwitch />
            </React.Suspense>
          )}
        </DbProvider>
      </VaultGate>
    </QueryClientProvider>
  </React.StrictMode>,
);
