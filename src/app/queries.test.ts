// After a save every page's figures are read again, whichever way it went: one opened while a save that fails was under way has
// read what was then taken back.
import { MutationObserver, QueryClient, QueryObserver } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";

vi.mock("./DbProvider", () => ({ useDb: () => ({}) }));
const { readAgain } = await import("./queries");

describe("a save read by a page meanwhile", () => {
  it.each([true, false])("saved: %s, the page ends with what is there", async (saved) => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let accounts = 1;
    const page = new QueryObserver(qc, { queryKey: ["accounts"], queryFn: async () => accounts, staleTime: Infinity });
    const save = new MutationObserver(qc, {
      mutationFn: async () => {
        accounts = 2;
        page.subscribe(() => undefined);
        await vi.waitFor(() => expect(page.getCurrentResult().data).toBe(2));
        if (saved) return;
        accounts = 1;
        throw new Error("disk full");
      },
      onSettled: readAgain(qc),
    });
    const said = await save.mutate().then(() => "saved", (e: Error) => e.message);
    expect(said).toBe(saved ? "saved" : "disk full");
    await vi.waitFor(() => expect(page.getCurrentResult().data).toBe(saved ? 2 : 1));
    page.destroy();
    qc.clear();
  });
});
