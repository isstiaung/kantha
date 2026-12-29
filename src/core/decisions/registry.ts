// An action: one decision's kind, the payload the journal keeps, and the apply that both the click and the replay run.

import type { Db } from "@/core/db/drizzle";
import type { IsoDate, IsoTimestamp } from "@/core/model/dates";
import type { AccountRef } from "./refs";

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
  /**
   * The accounts whose statement files the decision depends on: it requires only the files imported into them when it was
   * made (an account's own rows, its closing). Null, or no function, requires every file imported then (a step across accounts:
   * transfers, Add all, To settle, or one naming an instrument an import may bring). An empty list requires none (settings,
   * goals, targets, presets).
   */
  accounts?(payload: NoInfer<P>): AccountRef[] | null;
  /**
   * Applying it again after a failure cannot double anything (it finds or adopts what it would make, or sets a value): a replay
   * tries it again once what it needed may be there. Without, a decision that could not apply stays so.
   */
  retry?: boolean;
}

/**
 * Kinds of decision that make an account together with the holding it is for (accountWithHolding.ts), from one form. None of the
 * app's own; an add-on's (src/addons/property).
 */
export const ACCOUNT_WITH_HOLDING_KINDS: ReadonlySet<string> = new Set();

/** Without `prepare`, the input is the payload. */
export function defineAction<K extends string, P extends Payload, R, I = P>(def: ActionDef<K, I, P, R>): ActionDef<K, I, P, R> {
  return def;
}

export type AnyAction = ActionDef<string, any, any, any>;
export type InputOf<A> = A extends ActionDef<string, infer I, any, any> ? I : never;
export type PayloadOf<A> = A extends ActionDef<string, any, infer P, any> ? P : never;
export type ResultOf<A> = A extends ActionDef<string, any, any, infer R> ? R : never;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isAccountRef = (v: Record<string, unknown>): boolean => typeof v.institution === "string" && typeof v.name === "string" && typeof v.type === "string" && typeof v.currency === "string";
const isInstrumentRef = (v: Record<string, unknown>): boolean => "isin" in v && typeof v.kind === "string" && "symbol" in v && typeof v.name === "string";

/**
 * The accounts a payload names, for `accounts`: every account ref in it. Null when it also names an instrument (an import of
 * another account may be what brings it) or names no account.
 */
export function accountsNamedIn(payload: unknown): AccountRef[] | null {
  const out: AccountRef[] = [];
  let instrument = false;
  const walk = (v: unknown): void => {
    if (Array.isArray(v)) v.forEach(walk);
    else if (isObject(v)) {
      if (isInstrumentRef(v)) instrument = true;
      else if (isAccountRef(v)) out.push(v as unknown as AccountRef);
      else Object.values(v).forEach(walk);
    }
  };
  walk(payload);
  return instrument || out.length === 0 ? null : out;
}

/** For `accounts`: the decision requires no statement file. */
export const noAccounts = (): AccountRef[] => [];
