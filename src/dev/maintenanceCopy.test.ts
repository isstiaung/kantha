// Opt-in: run the app's pending maintenance on a COPY of a real database (never the live one).
//   DB_COPY=… npx vitest run src/dev/maintenanceCopy.test.ts --silent=false
import { describe, it } from "vitest";
import { createDb } from "@/core/db/drizzle";
import { sqliteExecutor } from "@/core/db/testing";
import { runMaintenance } from "@/core/maintenance";

const file = process.env.DB_COPY;
describe.skipIf(!file)("maintenance on a copy", () => {
  it("runs", async () => {
    const db = createDb(sqliteExecutor(file!));
    console.log("ran:", await runMaintenance(db));
  }, 900_000);
});
