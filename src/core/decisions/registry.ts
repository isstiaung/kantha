// An action: one decision's kind, the payload the journal keeps, and the apply that both the click and the replay run.

import type { Db } from "@/core/db/drizzle";
import type { IsoDate, IsoTimestamp } from "@/core/model/dates";

/** A payload as the journal and the setup file keep it: JSON, targets as refs, numbers as strings. */
export type Json = string | number | boolean | null | Json[] | { [k: string]: Json | undefined };
export type Payload = { [k: string]: Json | undefined };

export interface ApplyContext {
  /** When the decision was made: now for a click, the recorded moment on a replay. */
  recordedAt: IsoTimestamp;
  /** That moment's local date: what "today" meant to the decision. */
  today: IsoDate;
  replay: boolean;
}

export interface ActionDef<K extends string = string, I = unknown, P extends Payload = Payload, R = unknown> {
  kind: K;
  /** The UI's input (ids, Decimals) as the payload to keep: targets named by what they are. Runs before apply, on a click only. */
  prepare?(db: Db, input: I): Promise<P>;
  /** What the decision does. Throws TargetNotFound when a target is missing. */
  apply(db: Db, payload: P, ctx: ApplyContext): Promise<R>;
  /** One line for Settings → Setup. */
  describe(payload: P): string;
  /**
   * It rewrites the ledger or rebuilds from it: a click takes the ledger lock (src/core/ledgerLock.ts) around it. A replay does
   * not: its caller holds the lock (the import page's commit, Load setup).
   */
  ledger?: boolean;
}

/** Without `prepare`, the input is the payload. */
export function defineAction<K extends string, P extends Payload, R, I = P>(def: ActionDef<K, I, P, R>): ActionDef<K, I, P, R> {
  return def;
}

export type AnyAction = ActionDef<string, any, any, any>;
export type InputOf<A> = A extends ActionDef<string, infer I, any, any> ? I : never;
export type PayloadOf<A> = A extends ActionDef<string, any, infer P, any> ? P : never;
export type ResultOf<A> = A extends ActionDef<string, any, any, infer R> ? R : never;
