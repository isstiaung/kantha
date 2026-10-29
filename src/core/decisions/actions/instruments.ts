// Instruments by hand: create, edit, delete. Defined here; the Instruments page is wired to them in part 2.

import type { Instrument } from "@/core/db/schema";
import * as repo from "@/core/repo";
import { describeInstrument, instrumentRefOf, need, resolveInstrument, type InstrumentRef } from "../refs";
import { defineAction } from "../registry";
import { changedFields } from "./fields";

export const instrumentCreate = defineAction({
  kind: "instrument.create",
  apply: (db, p: repo.InstrumentInput): Promise<Instrument> => repo.createInstrument(db, p),
  describe: (p) => `Create instrument ${describeInstrument({ isin: p.isin ?? null, kind: p.kind, symbol: p.symbol ?? null, name: p.name })}`,
});

type InstrumentUpdate = { instrument: InstrumentRef; patch: Partial<repo.InstrumentInput> };

export const instrumentUpdate = defineAction({
  kind: "instrument.update",
  async prepare(db, input: { id: string; patch: Partial<repo.InstrumentInput> }): Promise<InstrumentUpdate> {
    const current = await repo.getInstrument(db, input.id);
    if (!current) throw new Error("Instrument not found");
    return { instrument: await instrumentRefOf(db, input.id), patch: changedFields(current, input.patch) };
  },
  apply: async (db, p: InstrumentUpdate) => repo.updateInstrument(db, need(await resolveInstrument(db, p.instrument)).id, p.patch),
  describe: (p) => `Edit instrument ${describeInstrument(p.instrument)}${Object.keys(p.patch).length ? `: ${Object.keys(p.patch).join(", ")}` : ""}`,
});

export const instrumentDelete = defineAction({
  kind: "instrument.delete",
  prepare: async (db, input: { id: string }): Promise<{ instrument: InstrumentRef }> => ({ instrument: await instrumentRefOf(db, input.id) }),
  apply: async (db, p: { instrument: InstrumentRef }) => repo.deleteInstrument(db, need(await resolveInstrument(db, p.instrument)).id),
  describe: (p) => `Delete instrument ${describeInstrument(p.instrument)}`,
});
