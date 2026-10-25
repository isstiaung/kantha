// Error boundary and 404 for the page area. Both render inside Layout, so the
// sidebar survives a page crash and the user can navigate away instead of
// staring at react-router's developer error page.

import { isRouteErrorResponse, Link, useRouteError } from "react-router";
import { Button, Card, PageHeader } from "@/ui/primitives";

export function RouteError() {
  const error = useRouteError();
  if (isRouteErrorResponse(error) && error.status === 404) return <NotFoundPage />;
  const message = error instanceof Error ? error.message : String(error);
  return (
    <>
      <PageHeader title="Something went wrong" subtitle="This page hit an error while rendering. Your data is not affected." />
      <Card className="p-5">
        <pre className="mono max-h-40 overflow-auto whitespace-pre-wrap text-xs text-red-700 dark:text-red-400">{message}</pre>
        <div className="mt-4 flex gap-2">
          <Button variant="primary" onClick={() => window.location.reload()}>
            Reload
          </Button>
          <Link to="/" className="inline-flex items-center rounded-md border border-neutral-300 px-3 py-1.5 text-sm dark:border-neutral-700">
            Go to dashboard
          </Link>
        </div>
      </Card>
    </>
  );
}

export function NotFoundPage() {
  return (
    <>
      <PageHeader title="Page not found" subtitle="There is nothing at this address." />
      <Link to="/" className="text-sm underline">
        Back to the dashboard
      </Link>
    </>
  );
}
