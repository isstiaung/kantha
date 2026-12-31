// What a card's statement prints of the card and of what it gave, beside its rows: the name of the card, and its rewards as
// the issuer counts them (the points earned, redeemed and left; cashback and waivers as figures of their own). Nothing here
// is worked out: a figure the statement does not print is absent, and what a page shows of a card says which it had.
//
// Kept with the import of the statement (`import_batches.params.card`), so it goes when the import goes and comes back when
// the file is imported again; an import made before a reader read these is brought up to date in place (`recorded.ts`).

import { D, type Dec } from "@/core/model/decimal";
import { isIsoDate, type IsoDate } from "@/core/model/dates";

/** One programme's figures on one statement. Every figure is as printed; any may be absent. */
export interface CardRewards {
  /** The programme as the statement names it ("Shop & Smile", "eDGE Reward Points"). */
  programme?: string;
  /** What is counted: a programme's points, or money (earnings the issuer pays out as a balance in rupees). */
  unit: "points" | "money";
  opening?: Dec;
  earned?: Dec;
  /**
   * What left the balance by the owner's doing or the programme's paying it out: redeemed, disbursed, transferred to a
   * partner's programme. Where a statement prints one figure for these and for what lapsed, it is all here.
   */
  redeemed?: Dec;
  /** Adjusted, lapsed, expired or reversed, where the statement prints it apart from what was redeemed. */
  adjusted?: Dec;
  closing?: Dec;
  /** What the statement says will lapse within its next month, where it prints that. */
  expiring?: Dec;
  /**
   * The lines of a programme's table of bonus points, as printed (the issuer's own label of each, and its figure): what was
   * earned beyond the points printed beside the purchases. A marker line of the issuer's (one point for a milestone met) is a
   * line like any other.
   */
  bonus?: { label: string; points: Dec }[];
  /** The total that table prints under its lines, where it prints one. */
  bonusTotal?: Dec;
  /** The day a printed balance is of, where the statement says a day other than its own. */
  balanceOn?: IsoDate;
  /** The days the earned figure is for, where the statement says other than its own period (the calendar month before). */
  earnedOver?: { from: IsoDate; to: IsoDate };
  /** Earned since the card was issued, where printed. */
  earnedInAll?: Dec;
}

/** Money the statement says the card gave over its period, as a figure of its own (the rows that paid it are among its rows). */
export interface CardGiven {
  kind: "cashback" | "fuelWaiver";
  amount: Dec;
  /** The same since the card was issued, where printed. */
  inAll?: Dec;
}

export interface CardFacts {
  /** The statement's day. */
  date: IsoDate;
  /** The card's name as this statement prints it. */
  product?: string;
  rewards?: CardRewards[];
  given?: CardGiven[];
}

const FIGURES = ["opening", "earned", "redeemed", "adjusted", "closing", "expiring", "earnedInAll", "bonusTotal"] as const;
const num = (v: Dec | undefined) => (v === undefined ? undefined : v.toFixed());

/** The facts as an import records them: figures as text, nothing absent written. */
export function cardFactsParam(f: CardFacts): Record<string, unknown> {
  const clean = (o: Record<string, unknown>) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));
  return clean({
    date: f.date,
    product: f.product,
    rewards: f.rewards?.length
      ? f.rewards.map((r) => clean({ programme: r.programme, unit: r.unit, ...Object.fromEntries(FIGURES.map((k) => [k, num(r[k])])), balanceOn: r.balanceOn, earnedOver: r.earnedOver, bonus: r.bonus?.length ? r.bonus.map((b) => ({ label: b.label, points: b.points.toFixed() })) : undefined }))
      : undefined,
    given: f.given?.length ? f.given.map((g) => clean({ kind: g.kind, amount: g.amount.toFixed(), inAll: num(g.inAll) })) : undefined,
  });
}

const obj = (v: unknown): Record<string, unknown> | null => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
const day = (v: unknown): IsoDate | undefined => (typeof v === "string" && isIsoDate(v) ? v : undefined);
function figure(v: unknown): Dec | undefined {
  if (typeof v !== "string" || !/^-?\d+(\.\d+)?$/.test(v)) return undefined;
  return D(v);
}

/** The facts an import recorded; null when it recorded none, or what is there is not theirs. Tolerant: a part that does not read is left out. */
export function cardFactsOfParams(params: Record<string, unknown> | null | undefined): CardFacts | null {
  const card = obj(params?.card);
  const date = day(card?.date);
  if (!card || !date) return null;
  const out: CardFacts = { date };
  if (typeof card.product === "string" && card.product !== "") out.product = card.product;
  const rewards: CardRewards[] = [];
  for (const raw of Array.isArray(card.rewards) ? card.rewards : []) {
    const r = obj(raw);
    if (!r || (r.unit !== "points" && r.unit !== "money")) continue;
    const one: CardRewards = { unit: r.unit };
    if (typeof r.programme === "string" && r.programme !== "") one.programme = r.programme;
    for (const k of FIGURES) {
      const v = figure(r[k]);
      if (v !== undefined) one[k] = v;
    }
    const on = day(r.balanceOn);
    if (on) one.balanceOn = on;
    const over = obj(r.earnedOver);
    const from = day(over?.from);
    const to = day(over?.to);
    if (from && to && from <= to) one.earnedOver = { from, to };
    const bonus = (Array.isArray(r.bonus) ? r.bonus : []).flatMap((b) => {
      const line = obj(b);
      const points = figure(line?.points);
      return line && typeof line.label === "string" && line.label !== "" && points !== undefined ? [{ label: line.label, points }] : [];
    });
    if (bonus.length > 0) one.bonus = bonus;
    rewards.push(one);
  }
  if (rewards.length > 0) out.rewards = rewards;
  const given: CardGiven[] = [];
  for (const raw of Array.isArray(card.given) ? card.given : []) {
    const g = obj(raw);
    const amount = figure(g?.amount);
    if (!g || amount === undefined || (g.kind !== "cashback" && g.kind !== "fuelWaiver")) continue;
    const inAll = figure(g.inAll);
    given.push({ kind: g.kind, amount, ...(inAll !== undefined ? { inAll } : {}) });
  }
  if (given.length > 0) out.given = given;
  return out;
}

/**
 * The points a row's statement printed beside it (`raw["Reward Points"]`: "44", "+ 120", "-32", "1,234"); null where it
 * printed none. A refund's are negative, as printed.
 */
export function printedPoints(raw: Record<string, unknown> | null | undefined): Dec | null {
  const v = raw?.["Reward Points"];
  if (typeof v !== "string") return null;
  const text = v.replace(/[\s,]/g, "");
  if (!/^[+-]?\d+(\.\d+)?$/.test(text)) return null;
  return D(text.replace(/^\+/, ""));
}

/**
 * Whether a row's statement printed it as a purchase in another currency: the amount in that currency beside it
 * (`raw["Foreign Spending"]`, `raw["Foreign Amount"]`). A reader that reads a foreign-amount column keeps it under one of the two.
 */
export function printedForeign(raw: Record<string, unknown> | null | undefined): boolean {
  return ["Foreign Spending", "Foreign Amount"].some((k) => {
    const v = raw?.[k];
    return typeof v === "string" && v.trim() !== "";
  });
}
