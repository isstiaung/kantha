// Cards: what each credit card earned and what it cost, read from its statements. Pure over the ledger, Spending's reading of
// it, what each statement's import recorded of the card (importers/cards/facts.ts) and the rules issuers publish (rules/).
//
// Nothing here is typed in by anyone. Every figure is one of three kinds, and what a page shows of it says which:
//
//   - printed: a figure a statement prints (points earned, redeemed and left; a programme's bonus lines; cashback it says it
//     gave), added up over the statements dated in the days asked for.
//     A statement that prints nothing for a programme is listed blank beside the others, never left out: a reader leaves a
//     block it cannot read as expected unread, and that line is the only sign of it.
//   - added up: the card's own transactions as Spending counts them (purchases, refunds, charges, cashback credits), over the
//     days asked for, and the points a statement prints beside each of them.
//   - worked out: where a statement prints nothing of what was earned, and the app ships its issuer's published rule for the
//     card the statement names (rules/), the points that rule gives each purchase. Always named as worked out, never added to
//     a printed figure, and never made where a statement prints what was earned: what is printed is what happened.
//
// Money: every line is made of Spending's items for the account, so the lines add up to what Spending and Cash flow count for
// the card, to the paisa. Whether a purchase is to be reimbursed makes no difference here: the card earned on it either way.
//
// The return in rupees is what the card gave in money (cashback and reward credits among its transactions, and earnings a
// statement prints in rupees that it pays out elsewhere) less what it charged (its charges less those it waived). Points are
// never turned into rupees: they are counted beside it, in their own programme's unit.
//
// A statement's transactions are those its import brought; a transaction that came some other way (typed by hand, another
// file) is of the statement whose printed period holds its day. Where a statement says its earned figure is for other days
// (`earnedOver`), the transactions of those days are what it is set beside.

import type { Account, ImportBatch, Transaction } from "@/core/db/schema";
import { cardFactsOfParams, printedForeign, printedPoints, type CardFacts, type CardGiven, type CardRewards } from "@/core/importers/cards/facts";
import { D, ZERO, type Dec } from "@/core/model/decimal";
import { isIsoDate, type IsoDate } from "@/core/model/dates";
import type { SpendCategory, SpendItem, SpendParty } from "@/core/spending";
import { FEE_KINDS, type FeeKind } from "@/core/spending/fees";
import { CARD_RULES, cardRuleOf, earnClassOf, earnRuleOn, type CardRule, type EarnClass } from "./rules";

export interface Span {
  from: IsoDate;
  to: IsoDate;
}

/** One statement of a card, as its import recorded it. */
export interface CardStatement {
  /** The statement's day. */
  date: IsoDate;
  /** Its imports: more than one when the same statement was imported from two files. The first is the one its line leads to. */
  batchIds: string[];
  filename: string;
  importedAt: string;
  /** The period it prints, where its import recorded one. */
  covers: Span | null;
  /** The card's name as it prints it. */
  product: string | null;
  /** One entry a programme. */
  rewards: CardRewards[];
  given: CardGiven[];
}

/** What tells one programme from another across statements: what it counts, and its name whatever its capitals and spaces. */
export const programmeKey = (r: Pick<CardRewards, "programme" | "unit">): string => `${r.unit}:${(r.programme ?? "").replace(/\s+/g, " ").trim().toLowerCase()}`;

function spanOf(v: unknown): Span | null {
  if (typeof v !== "object" || v === null) return null;
  const { from, to } = v as { from?: unknown; to?: unknown };
  return typeof from === "string" && typeof to === "string" && isIsoDate(from) && isIsoDate(to) && from <= to ? { from, to } : null;
}

/** A statement's entries for one programme as one: a figure is the first printed, the bonus lines are all of them. */
function oneAProgramme(rewards: readonly CardRewards[]): CardRewards[] {
  const out = new Map<string, CardRewards>();
  for (const r of rewards) {
    const key = programmeKey(r);
    const was = out.get(key);
    if (!was) {
      out.set(key, { ...r, ...(r.bonus ? { bonus: [...r.bonus] } : {}) });
      continue;
    }
    const bonus = [...(was.bonus ?? []), ...(r.bonus ?? [])];
    out.set(key, { ...r, ...was, ...(bonus.length > 0 ? { bonus } : {}) });
  }
  return [...out.values()];
}

/**
 * The card's statements: the account's imports that recorded what a statement prints of its card, one a statement day,
 * oldest first. Two files of one statement are one statement; what it printed is read from the file whose name sorts
 * first, so the answer does not hang on the order they were imported in.
 */
export function cardStatements(accountId: string, batches: readonly ImportBatch[]): CardStatement[] {
  const byDay = new Map<IsoDate, { batch: ImportBatch; facts: CardFacts }[]>();
  for (const batch of batches) {
    if (batch.accountId !== accountId) continue;
    const facts = cardFactsOfParams(batch.params);
    if (!facts) continue;
    const list = byDay.get(facts.date);
    if (list) list.push({ batch, facts });
    else byDay.set(facts.date, [{ batch, facts }]);
  }
  return [...byDay]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([date, of]) => {
      of.sort((a, b) => a.batch.filename.localeCompare(b.batch.filename) || a.batch.id.localeCompare(b.batch.id));
      const { batch, facts } = of[0]!;
      return {
        date,
        batchIds: of.map((o) => o.batch.id),
        filename: batch.filename,
        importedAt: batch.importedAt,
        covers: of.map((o) => spanOf(o.batch.params.covers)).find((s) => s !== null) ?? null,
        product: facts.product ?? null,
        rewards: oneAProgramme(facts.rewards ?? []),
        given: facts.given ?? [],
      };
    });
}

/**
 * What a card's statements print of its rewards, over all of them:
 *   - `rows`: points beside each purchase
 *   - `summary`: a summary of what was earned, or of cashback given, and nothing beside the purchases
 *   - `balance`: a balance of points and nothing of what was earned
 *   - `nothing`: the statements were read and print nothing of rewards
 *   - `notRead`: the card has imports, and none recorded what its statement prints (made before the app read it, or of a file
 *     that carries none): importing the statements again from their folder records it, and duplicates nothing
 *   - `noStatements`: nothing of the card was imported at all
 */
export type CardPrints = "rows" | "summary" | "balance" | "nothing" | "notRead" | "noStatements";

/** A name the card's statements printed, and the statement days it was printed from and to. */
export interface ProductRun {
  product: string;
  from: IsoDate;
  to: IsoDate;
}

export interface CardRead {
  account: Account;
  statements: CardStatement[];
  /** Spending's items for the account, oldest first. */
  items: SpendItem[];
  parties: ReadonlyMap<string, SpendParty>;
  /** The account's transactions. */
  transactions: Transaction[];
  /** The statement day each transaction is of, where it is of one. */
  statementOf: ReadonlyMap<string, IsoDate>;
  /** The statements whose transactions carry printed points at all. */
  pointed: ReadonlySet<IsoDate>;
  prints: CardPrints;
  /** The names the statements printed, in order; one run when the name never changed, none when no statement prints one. */
  products: ProductRun[];
  /** The first day anything of the card is on; null when nothing is. */
  first: IsoDate | null;
}

export interface CardInput {
  account: Account;
  batches: readonly ImportBatch[];
  transactions: readonly Transaction[];
  /** Spending's reading of the whole ledger (`spending()`). */
  spent: { items: readonly SpendItem[]; parties: ReadonlyMap<string, SpendParty> };
}

const earns = (r: CardRewards): boolean => r.earned !== undefined || r.bonusTotal !== undefined || (r.bonus?.length ?? 0) > 0;
const inSpan = (day: IsoDate, s: Span): boolean => day >= s.from && day <= s.to;

/** Everything of one card that does not depend on the days asked for. */
export function readCard(input: CardInput): CardRead {
  const { account } = input;
  const statements = cardStatements(account.id, input.batches);
  const transactions = input.transactions.filter((t) => t.accountId === account.id);
  const items = input.spent.items.filter((i) => i.accountId === account.id);

  const ofBatch = new Map<string, IsoDate>();
  for (const s of statements) for (const id of s.batchIds) ofBatch.set(id, s.date);
  const statementOf = new Map<string, IsoDate>();
  const pointed = new Set<IsoDate>();
  for (const t of transactions) {
    const day = (t.importBatchId !== null ? ofBatch.get(t.importBatchId) : undefined) ?? statements.find((s) => s.covers !== null && inSpan(t.tradeDate, s.covers))?.date;
    if (day === undefined) continue;
    statementOf.set(t.id, day);
    if (printedPoints(t.raw) !== null) pointed.add(day);
  }

  const products: ProductRun[] = [];
  for (const s of statements) {
    if (s.product === null) continue;
    const last = products.at(-1);
    if (last && last.product === s.product) last.to = s.date;
    else products.push({ product: s.product, from: s.date, to: s.date });
  }

  const hasImport = input.batches.some((b) => b.accountId === account.id);
  const rewards = statements.flatMap((s) => s.rewards);
  const prints: CardPrints =
    statements.length === 0
      ? hasImport
        ? "notRead"
        : "noStatements"
      : pointed.size > 0
        ? "rows"
        : rewards.some(earns) || statements.some((s) => s.given.length > 0)
          ? "summary"
          : rewards.length > 0
            ? "balance"
            : "nothing";

  const days = [...transactions.map((t) => t.tradeDate), ...statements.map((s) => s.covers?.from ?? s.date)];
  const first = days.reduce<IsoDate | null>((a, d) => (a === null || d < a ? d : a), null);
  return { account, statements, items, parties: input.spent.parties, transactions, statementOf, pointed, prints, products, first };
}

// ── money ────────────────────────────────────────────────────────────────────────────────────────────────────────────────

/** Some of the card's items. `inr` is as Spending counts it: positive is money spent, negative is money that came back. */
export interface MoneyLine {
  inr: Dec;
  count: number;
  txnIds: string[];
}

export interface CardMoney {
  /** What was bought. */
  purchases: MoneyLine;
  /** Money back from the payees themselves (negative). */
  refunds: MoneyLine;
  /** Purchases less refunds. */
  spent: Dec;
  /** What the card charged, by kind of charge. */
  charges: Record<FeeKind, MoneyLine>;
  /** All of them. */
  charged: Dec;
  /** Charges waived or reversed (negative). */
  waived: MoneyLine;
  /** Cashback and reward credits among the card's transactions (negative). */
  given: MoneyLine;
  /** Payments into the card that no account here made (negative). */
  paidForYou: MoneyLine;
  /** What the card owed that none of its transactions account for: months with no statement here. */
  unseen: MoneyLine;
  /** Whatever else Spending counts on the card: what is left of a bill paid from a bank, a reimbursement paid into the card. */
  rest: MoneyLine;
  /** All of the above: what Spending counts for the card over the days. */
  total: Dec;
}

/** A line of the card's money. A kind of charge is named as Spending names it ("other" is the other charges); "rest" is whatever is none of these. */
export type MoneyKind = "purchases" | "refunds" | FeeKind | "waived" | "given" | "paidForYou" | "unseen" | "rest";

const FIXED_LINE: readonly [prefix: string, kind: MoneyKind][] = [
  ["=GIVEN:", "given"],
  ["=PAID:", "paidForYou"],
  ["=UNSEEN:", "unseen"],
];
const FEES = "=FEES:";

/** Which line of the card an item of Spending's is, by the party Spending gave it. */
export function moneyKindOf(item: Pick<SpendItem, "inr" | "party">, parties: ReadonlyMap<string, SpendParty>): MoneyKind {
  // a payee: somebody paid, or their money coming back
  if (!(parties.get(item.party)?.fixed ?? false)) return item.inr.lt(0) ? "refunds" : "purchases";
  if (item.party.startsWith(FEES)) {
    if (item.inr.lt(0)) return "waived";
    const kind = item.party.slice(item.party.lastIndexOf(":") + 1);
    return (FEE_KINDS as readonly string[]).includes(kind) ? (kind as FeeKind) : "rest";
  }
  return FIXED_LINE.find(([prefix]) => item.party.startsWith(prefix))?.[1] ?? "rest";
}

const noLine = (): MoneyLine => ({ inr: ZERO, count: 0, txnIds: [] });
const within = (items: readonly SpendItem[], from: IsoDate, to: IsoDate): SpendItem[] => items.filter((i) => i.date >= from && i.date <= to);

/** The card's money over [from, to], both days included: Spending's items for the account, each in one line. */
export function cardMoney(card: CardRead, from: IsoDate, to: IsoDate): CardMoney {
  const lines = new Map<MoneyKind, MoneyLine>();
  let total = ZERO;
  for (const i of within(card.items, from, to)) {
    const kind = moneyKindOf(i, card.parties);
    let l = lines.get(kind);
    if (!l) lines.set(kind, (l = noLine()));
    l.inr = l.inr.plus(i.inr);
    l.count++;
    l.txnIds.push(i.txnId);
    total = total.plus(i.inr);
  }
  const of = (kind: MoneyKind): MoneyLine => lines.get(kind) ?? noLine();
  const charges = Object.fromEntries(FEE_KINDS.map((k) => [k, of(k)])) as Record<FeeKind, MoneyLine>;
  return {
    purchases: of("purchases"),
    refunds: of("refunds"),
    spent: of("purchases").inr.plus(of("refunds").inr),
    charges,
    charged: FEE_KINDS.reduce((s, k) => s.plus(charges[k].inr), ZERO),
    waived: of("waived"),
    given: of("given"),
    paidForYou: of("paidForYou"),
    unseen: of("unseen"),
    rest: of("rest"),
    total,
  };
}

/** Every line of the card's money, in the order a page lists them: together they are `total`. */
export function moneyLines(m: CardMoney): { kind: MoneyKind; line: MoneyLine }[] {
  return [
    { kind: "purchases", line: m.purchases },
    { kind: "refunds", line: m.refunds },
    ...FEE_KINDS.map((kind) => ({ kind, line: m.charges[kind] })),
    { kind: "waived" as const, line: m.waived },
    { kind: "given" as const, line: m.given },
    { kind: "paidForYou" as const, line: m.paidForYou },
    { kind: "unseen" as const, line: m.unseen },
    { kind: "rest" as const, line: m.rest },
  ];
}

// ── the return in rupees ─────────────────────────────────────────────────────────────────────────────────────────────────

export interface CardReturn {
  /** Purchases less refunds: what each figure is set against. */
  spent: Dec;
  /** Cashback and reward credits among the card's transactions. */
  credits: Dec;
  /** Earnings the statements dated in the days print in rupees (a programme counted in money). */
  printed: Dec;
  /** How many statements printed some. */
  printedOn: number;
  /** credits + printed. */
  back: Dec;
  /** Charges less those waived. */
  cost: Dec;
  /** back − cost. Points are no part of it. */
  net: Dec;
  /** Each per ₹100 spent; null when nothing was spent. */
  per100: { back: Dec; cost: Dec; net: Dec } | null;
}

const statementsIn = (card: CardRead, from: IsoDate, to: IsoDate): CardStatement[] => card.statements.filter((s) => s.date >= from && s.date <= to);

export function cardReturn(card: CardRead, money: CardMoney, from: IsoDate, to: IsoDate): CardReturn {
  let printed = ZERO;
  let printedOn = 0;
  for (const s of statementsIn(card, from, to)) {
    const earned = s.rewards.filter((r) => r.unit === "money" && r.earned !== undefined);
    if (earned.length === 0) continue;
    printedOn++;
    for (const r of earned) printed = printed.plus(r.earned!);
  }
  const credits = money.given.inr.neg();
  const back = credits.plus(printed);
  const cost = money.charged.plus(money.waived.inr);
  const net = back.minus(cost);
  const per = (v: Dec): Dec => v.div(money.spent).times(100);
  return { spent: money.spent, credits, printed, printedOn, back, cost, net, per100: money.spent.gt(0) ? { back: per(back), cost: per(cost), net: per(net) } : null };
}

// ── points ───────────────────────────────────────────────────────────────────────────────────────────────────────────────

/** One programme on one statement of the card: its figures as printed, with the statement's transactions beside them. */
export interface StatementPoints {
  statement: CardStatement;
  /**
   * The statement prints figures for the programme. Where it prints none every figure below is null: the statement is
   * listed all the same, so that one whose figures were not read never passes for one that earned nothing.
   */
  printed: boolean;
  /** As printed; null where the statement prints none. */
  opening: Dec | null;
  /** What the statement says was earned: its earned figure, or where it prints none, the total of its programme table. */
  earned: Dec | null;
  /** Which of the two `earned` is; null when neither is printed. */
  earnedFrom: "earned" | "table" | null;
  redeemed: Dec | null;
  adjusted: Dec | null;
  closing: Dec | null;
  /** The day the balance is of: the day the statement says, else its own. */
  balanceOn: IsoDate;
  /** The statement says the balance is of a day other than its own. */
  balanceDayPrinted: boolean;
  /** How the balance moved since the statement before that printed one; null when either is missing. */
  moved: Dec | null;
  expiring: Dec | null;
  earnedInAll: Dec | null;
  /** The days the statement says its earned figure is for, where they are not its own period. */
  earnedOver: Span | null;
  /** The lines of the programme's bonus table, each exactly as printed: an issuer's correction may carry no sign. */
  bonusLines: { label: string; points: Dec }[];
  /** The bonus: the total the table prints, else its lines added up; null when it prints neither. */
  bonus: Dec | null;
  /** Which of the two `bonus` is. */
  bonusFrom: "total" | "lines" | null;
  /** The table prints a total and its lines do not add up to it. The total is what is used. */
  bonusLinesDiffer: boolean;
  /**
   * The points printed beside the statement's transactions (those of `earnedOver` where it says so), a refund's taken off;
   * null when none of them carries any, or when the statement has more than one programme and they cannot be told apart.
   */
  beside: Dec | null;
  besideTxnIds: string[];
  /**
   * Whether the points beside the transactions and the bonus add up to the earned figure the statement prints; null when
   * there is nothing to set against it (no earned figure, or no points beside the transactions).
   */
  agrees: boolean | null;
  /** Beside the transactions + bonus − earned, where they were compared. */
  difference: Dec | null;
}

export interface ProgrammePoints {
  key: string;
  /** The programme as the latest statement that prints it names it; null when the statements give it no name. */
  name: string | null;
  unit: "points" | "money";
  /**
   * No statement of the card prints what this programme earned: only a balance. Its figures are a balance that moved,
   * never earnings.
   */
  balanceOnly: boolean;
  /** Every statement of the card dated in the days, oldest first: one that prints nothing for the programme is there too. */
  statements: StatementPoints[];
  /** How many of them print figures for it. */
  printedOn: number;
  /** The first and the last statement day, of all the card's statements, that prints the programme. */
  span: Span;
  /** What the statements say was earned; null when none says. */
  earned: Dec | null;
  /** On how many statements that is the programme table's total, there being no earned figure. */
  earnedFromTable: number;
  redeemed: Dec | null;
  adjusted: Dec | null;
  /** The points beside the transactions; null where no statement's transactions carry any. */
  beside: Dec | null;
  besideTxnIds: string[];
  /** The bonus the statements print: each one's total, or its lines where it prints no total. */
  bonus: Dec | null;
  /** On how many statements the bonus is the table's lines added up, there being no total. */
  bonusFromLines: number;
  /** On how many statements the table's lines do not add up to the total it prints. */
  bonusLinesDiffer: number;
  /** The bonus lines as printed, added up under the issuer's own label, the most first. Not what `bonus` is made of where a total is printed. */
  bonusByLabel: { label: string; points: Dec }[];
  /** The latest balance printed, and the day it is of. */
  balance: { value: Dec; on: IsoDate; dayPrinted: boolean } | null;
  /** How the balance moved over the statements: the latest less the one before the first of them (the first's own where there is none before). */
  moved: { by: Dec; since: IsoDate } | null;
  /** What the latest statement says will lapse soon, where it says. */
  expiring: { value: Dec; date: IsoDate } | null;
  /** Earned since the card was issued, as the latest statement that prints it says. */
  earnedInAll: { value: Dec; date: IsoDate } | null;
  /** Statements where the points beside the transactions and the bonus could be set against a printed earned figure. */
  checked: number;
  /** Of them, those that agree. */
  agree: number;
}

const sumOf = (values: readonly (Dec | null | undefined)[]): Dec | null => {
  const some = values.filter((v): v is Dec => v !== null && v !== undefined);
  return some.length === 0 ? null : some.reduce((s, v) => s.plus(v), ZERO);
};

/** The points printed beside these transactions, and the transactions that carry any. */
function besideOf(txns: readonly Transaction[]): { points: Dec; txnIds: string[] } | null {
  let points = ZERO;
  const txnIds: string[] = [];
  for (const t of txns) {
    const p = printedPoints(t.raw);
    if (p === null) continue;
    points = points.plus(p);
    txnIds.push(t.id);
  }
  return txnIds.length === 0 ? null : { points, txnIds };
}

const blank = (statement: CardStatement): StatementPoints => ({
  statement, printed: false, opening: null, earned: null, earnedFrom: null, redeemed: null, adjusted: null, closing: null, balanceOn: statement.date, balanceDayPrinted: false, moved: null,
  expiring: null, earnedInAll: null, earnedOver: null, bonusLines: [], bonus: null, bonusFrom: null, bonusLinesDiffer: false, beside: null, besideTxnIds: [], agrees: null, difference: null,
});

/**
 * Every programme any statement of the card prints, over the statements dated in [from, to]: none when no statement is. Each
 * lists every one of those statements, blank where a statement prints nothing for the programme, so that a statement whose
 * figures were left unread (or a programme the card no longer has) shows as that and never lowers a total unseen.
 */
export function cardPoints(card: CardRead, from: IsoDate, to: IsoDate): ProgrammePoints[] {
  if (!card.statements.some((s) => s.date >= from && s.date <= to)) return [];
  const rowsOf = new Map<IsoDate, Transaction[]>();
  for (const t of card.transactions) {
    const day = card.statementOf.get(t.id);
    if (day === undefined) continue;
    const list = rowsOf.get(day);
    if (list) list.push(t);
    else rowsOf.set(day, [t]);
  }
  const keys = [...new Set(card.statements.flatMap((s) => s.rewards.map(programmeKey)))];
  const out: ProgrammePoints[] = [];
  for (const key of keys) {
    // every statement, whenever it was: a balance moves from the statement before, in the days asked for or not
    const lines: StatementPoints[] = [];
    const every: { statement: CardStatement; r: CardRewards }[] = [];
    let before: { value: Dec; on: IsoDate } | null = null;
    let since: { value: Dec; on: IsoDate } | null = null;
    for (const statement of card.statements) {
      const inDays = statement.date >= from && statement.date <= to;
      const r = statement.rewards.find((x) => programmeKey(x) === key);
      if (!r) {
        if (inDays) lines.push(blank(statement));
        continue;
      }
      every.push({ statement, r });
      const balanceOn = r.balanceOn ?? statement.date;
      const moved: Dec | null = r.closing !== undefined && before ? r.closing.minus(before.value) : null;
      if (inDays) {
        if (since === null && r.closing !== undefined) since = before ?? { value: r.closing, on: balanceOn };
        const bonusLines = r.bonus ?? [];
        const added = bonusLines.length > 0 ? bonusLines.reduce((s, b) => s.plus(b.points), ZERO) : null;
        // the total the table prints is the bonus; its lines are added up only where it prints none
        const bonus = r.bonusTotal ?? added;
        const earned = r.earned ?? r.bonusTotal ?? null;
        // the transactions the earned figure is for: the statement's own, or those of the days it names
        const earnedOver = r.earnedOver ?? null;
        const txns = earnedOver ? card.transactions.filter((t) => inSpan(t.tradeDate, earnedOver)) : (rowsOf.get(statement.date) ?? []);
        const beside = statement.rewards.length === 1 ? besideOf(txns) : null;
        const difference = r.earned !== undefined && beside !== null ? beside.points.plus(bonus ?? ZERO).minus(r.earned) : null;
        lines.push({
          statement,
          printed: true,
          opening: r.opening ?? null,
          earned,
          earnedFrom: r.earned !== undefined ? "earned" : r.bonusTotal !== undefined ? "table" : null,
          redeemed: r.redeemed ?? null,
          adjusted: r.adjusted ?? null,
          closing: r.closing ?? null,
          balanceOn,
          balanceDayPrinted: r.balanceOn !== undefined,
          moved,
          expiring: r.expiring ?? null,
          earnedInAll: r.earnedInAll ?? null,
          earnedOver,
          bonusLines,
          bonus,
          bonusFrom: r.bonusTotal !== undefined ? "total" : added !== null ? "lines" : null,
          bonusLinesDiffer: r.bonusTotal !== undefined && added !== null && !added.eq(r.bonusTotal),
          beside: beside?.points ?? null,
          besideTxnIds: beside?.txnIds ?? [],
          agrees: difference === null ? null : difference.isZero(),
          difference,
        });
      }
      if (r.closing !== undefined) before = { value: r.closing, on: balanceOn };
    }
    const latest = every.at(-1)!.r;
    const printed = lines.filter((l) => l.printed);
    const byLabel = new Map<string, Dec>();
    for (const l of printed) for (const b of l.bonusLines) byLabel.set(b.label, (byLabel.get(b.label) ?? ZERO).plus(b.points));
    const lastWith = <K extends "closing" | "earnedInAll">(k: K) => [...printed].reverse().find((l) => l[k] !== null) ?? null;
    const closing = lastWith("closing");
    const last = printed.at(-1) ?? null;
    const inAll = lastWith("earnedInAll");
    out.push({
      key,
      name: latest.programme ?? null,
      unit: latest.unit,
      balanceOnly: !every.some((e) => earns(e.r)),
      statements: lines,
      printedOn: printed.length,
      span: { from: every[0]!.statement.date, to: every.at(-1)!.statement.date },
      earned: sumOf(printed.map((l) => l.earned)),
      earnedFromTable: printed.filter((l) => l.earnedFrom === "table").length,
      redeemed: sumOf(printed.map((l) => l.redeemed)),
      adjusted: sumOf(printed.map((l) => l.adjusted)),
      beside: sumOf(printed.map((l) => l.beside)),
      besideTxnIds: [...new Set(printed.flatMap((l) => l.besideTxnIds))],
      bonus: sumOf(printed.map((l) => l.bonus)),
      bonusFromLines: printed.filter((l) => l.bonusFrom === "lines").length,
      bonusLinesDiffer: printed.filter((l) => l.bonusLinesDiffer).length,
      bonusByLabel: [...byLabel].map(([label, points]) => ({ label, points })).sort((a, b) => b.points.cmp(a.points) || a.label.localeCompare(b.label)),
      balance: closing ? { value: closing.closing!, on: closing.balanceOn, dayPrinted: closing.balanceDayPrinted } : null,
      moved: closing && since ? { by: closing.closing!.minus(since.value), since: since.on } : null,
      expiring: last && last.expiring !== null ? { value: last.expiring, date: last.statement.date } : null,
      earnedInAll: inAll ? { value: inAll.earnedInAll!, date: inAll.statement.date } : null,
      checked: printed.filter((l) => l.agrees !== null).length,
      agree: printed.filter((l) => l.agrees === true).length,
    });
  }
  // those printed in the days first, of them the ones that earn, then by name
  return out.sort((a, b) => Number(b.printedOn > 0) - Number(a.printedOn > 0) || Number(a.balanceOnly) - Number(b.balanceOnly) || a.key.localeCompare(b.key));
}

// ── where it earned ──────────────────────────────────────────────────────────────────────────────────────────────────────

export interface EarnLine<K extends string = string> {
  /** A payee's key, or a category. */
  key: K;
  /** Purchases less refunds. */
  spent: Dec;
  /** The points printed beside them, a refund's taken off. */
  points: Dec;
  /** Points per ₹100 spent; null when nothing was spent on balance. */
  per100: Dec | null;
  count: number;
  txnIds: string[];
}

export interface NoneLine {
  category: SpendCategory;
  spent: Dec;
  count: number;
  txnIds: string[];
}

export interface CardEarning {
  /** What the points are of: the one programme of the statements they are printed on; null when those name more than one. */
  programme: { name: string | null; unit: "points" | "money" } | null;
  /** All of it: the purchases and refunds, dated in the days, of statements whose transactions carry points. */
  total: EarnLine;
  byParty: EarnLine[];
  byCategory: EarnLine<SpendCategory>[];
  /** Purchases among them that earned none: nothing printed beside them, or a zero. */
  none: { spent: Dec; count: number; txnIds: string[]; byCategory: NoneLine[] };
  /** Points printed beside transactions that are no spending (a move between your own accounts, a payee set aside as your own account): left out of the lines above. */
  outside: { points: Dec; count: number; txnIds: string[] };
}

/**
 * Where the card earned over [from, to], for a card whose statements print points beside its purchases: Spending's payees
 * and categories, each with what was spent and the points beside it. Only the purchases and refunds of statements whose
 * transactions carry points at all are counted, so that a statement in a layout that prints none does not read as purchases
 * that earned nothing. Null when no such transaction falls in the days.
 */
export function cardEarning(card: CardRead, from: IsoDate, to: IsoDate): CardEarning | null {
  const txnById = new Map(card.transactions.map((t) => [t.id, t]));
  const ofPointed = (txnId: string): boolean => {
    const day = card.statementOf.get(txnId);
    return day !== undefined && card.pointed.has(day);
  };
  const line = <K extends string>(key: K): EarnLine<K> => ({ key, spent: ZERO, points: ZERO, per100: null, count: 0, txnIds: [] });
  const at = <K extends string>(lines: Map<K, EarnLine<K>>, key: K): EarnLine<K> => {
    let l = lines.get(key);
    if (!l) lines.set(key, (l = line(key)));
    return l;
  };
  const total = line("");
  const parties = new Map<string, EarnLine>();
  const categories = new Map<SpendCategory, EarnLine<SpendCategory>>();
  const none = new Map<SpendCategory, NoneLine>();
  const counted = new Set<string>();
  const days = new Set<IsoDate>();
  for (const i of within(card.items, from, to)) {
    if (!ofPointed(i.txnId)) continue;
    const kind = moneyKindOf(i, card.parties);
    if (kind !== "purchases" && kind !== "refunds") continue;
    // a transaction's points are counted once, whatever Spending made of it
    const points = counted.has(i.txnId) ? ZERO : (printedPoints(txnById.get(i.txnId)?.raw) ?? ZERO);
    counted.add(i.txnId);
    days.add(card.statementOf.get(i.txnId)!);
    for (const l of [total, at(parties, i.party), at(categories, i.category)]) {
      l.spent = l.spent.plus(i.inr);
      l.points = l.points.plus(points);
      l.count++;
      l.txnIds.push(i.txnId);
    }
    if (kind === "purchases" && points.isZero()) {
      let n = none.get(i.category);
      if (!n) none.set(i.category, (n = { category: i.category, spent: ZERO, count: 0, txnIds: [] }));
      n.spent = n.spent.plus(i.inr);
      n.count++;
      n.txnIds.push(i.txnId);
    }
  }
  const outside = { points: ZERO, count: 0, txnIds: [] as string[] };
  for (const t of card.transactions) {
    if (t.tradeDate < from || t.tradeDate > to || counted.has(t.id) || !ofPointed(t.id)) continue;
    const p = printedPoints(t.raw);
    if (p === null || p.isZero()) continue;
    outside.points = outside.points.plus(p);
    outside.count++;
    outside.txnIds.push(t.id);
    days.add(card.statementOf.get(t.id)!);
  }
  if (total.count === 0 && outside.count === 0) return null;
  const finished = <K extends string>(lines: Iterable<EarnLine<K>>): EarnLine<K>[] =>
    [...lines].map((l) => ({ ...l, per100: l.spent.gt(0) ? l.points.div(l.spent).times(100) : null })).sort((a, b) => b.points.cmp(a.points) || b.spent.cmp(a.spent) || a.key.localeCompare(b.key));
  // the programme the points are of: the statements they are printed on each name one, and all the same one
  const named = card.statements.filter((s) => days.has(s.date)).map((s) => (s.rewards.length === 1 ? s.rewards[0]! : null));
  const one = named.length > 0 && named.every((r) => r !== null && programmeKey(r) === programmeKey(named[0]!)) ? named.at(-1)! : null;
  const noneLines = [...none.values()].sort((a, b) => b.spent.cmp(a.spent) || a.category.localeCompare(b.category));
  return {
    programme: one ? { name: one.programme ?? null, unit: one.unit } : null,
    total: finished([total])[0]!,
    byParty: finished(parties.values()),
    byCategory: finished(categories.values()),
    none: { spent: noneLines.reduce((s, n) => s.plus(n.spent), ZERO), count: noneLines.reduce((s, n) => s + n.count, 0), txnIds: noneLines.flatMap((n) => n.txnIds), byCategory: noneLines },
    outside,
  };
}

// ── worked out from the issuer's rule ────────────────────────────────────────────────────────────────────────────────────

/** Why the rule gives a purchase nothing: it is of a class the issuer gives none for, or it is smaller than what one point takes. */
export type NoEarnWhy = EarnClass | "small";

export interface NoEarnLine {
  why: NoEarnWhy;
  spent: Dec;
  count: number;
  txnIds: string[];
}

/** One programme a card's rule works out, over some days. */
export interface CardWorked {
  /** The programme, as the rule names it. */
  programme: string;
  /** The rules used, in the order the card's statements name them: more than one where the card's name changed. */
  rules: CardRule[];
  /** How many statements dated in the days are worked out. */
  statements: number;
  /** All of it: the purchases and refunds, dated in the days, of statements that are worked out. */
  total: EarnLine;
  byParty: EarnLine[];
  byCategory: EarnLine<SpendCategory>[];
  /** Purchases among them the rule gives nothing for. */
  none: { spent: Dec; count: number; txnIds: string[]; byWhy: NoEarnLine[] };
  /** Purchases counted at the rule's rate for another currency. */
  overseas: { spent: Dec; points: Dec; count: number; txnIds: string[] };
  /** Purchases a month's limit cut short. */
  capped: { count: number; txnIds: string[] };
}

interface Worked {
  rule: CardRule;
  points: Dec;
  why: NoEarnWhy | null;
  overseas: boolean;
  capped: boolean;
}

/** The statements a rule is used for: those that print nothing of what was earned and name a card there is a rule for. */
function ruledStatements(card: CardRead, rules: readonly CardRule[]): Map<IsoDate, CardRule> {
  const out = new Map<IsoDate, CardRule>();
  for (const s of card.statements) {
    if (card.pointed.has(s.date) || s.rewards.some(earns) || s.given.length > 0) continue;
    const rule = cardRuleOf(card.account.institution, s.product, rules);
    if (rule) out.set(s.date, rule);
  }
  return out;
}

/** The rules used for any of the card's statements, in the order the statements name them. */
export function cardRules(card: CardRead, rules: readonly CardRule[] = CARD_RULES): CardRule[] {
  return [...new Set(ruledStatements(card, rules).values())];
}

/**
 * What the rule gives each purchase and refund of the card, whenever it was made: a month's limit counts every purchase of
 * the month, in the days asked for or not.
 *
 * A purchase earns `points` for every whole `per` rupees of it, counted on its own: what is left over earns nothing, and is
 * not carried to the next purchase. A refund takes off what the same amount would have earned. Issuers seldom say how they
 * count a part; this is the reading that never gives more than the rule's words do.
 */
function workedByTxn(card: CardRead, ruled: ReadonlyMap<IsoDate, CardRule>): Map<string, Worked> {
  const out = new Map<string, Worked>();
  if (ruled.size === 0) return out;
  const txnById = new Map(card.transactions.map((t) => [t.id, t]));
  // a transaction is one purchase, whatever Spending made of it
  const bought = new Map<string, { inr: Dec; first: SpendItem }>();
  for (const i of card.items) {
    const kind = moneyKindOf(i, card.parties);
    if (kind !== "purchases" && kind !== "refunds") continue;
    const b = bought.get(i.txnId);
    if (b) b.inr = b.inr.plus(i.inr);
    else bought.set(i.txnId, { inr: i.inr, first: i });
  }
  const month = new Map<string, Dec>();
  for (const [txnId, { inr, first }] of bought) {
    const day = card.statementOf.get(txnId);
    const rule = day === undefined ? undefined : ruled.get(day);
    const earn = rule ? earnRuleOn(rule, first.date) : null;
    if (!rule || !earn) continue;
    const t = txnById.get(txnId);
    const cls = earnClassOf(first.category, `${card.parties.get(first.party)?.name ?? ""} ${t?.narration ?? ""}`);
    const rate = cls !== null && earn.classes && cls in earn.classes ? earn.classes[cls]! : earn.base;
    const overseas = t !== undefined && (t.currency !== card.account.currency || printedForeign(t.raw));
    if (rate === null) {
      out.set(txnId, { rule, points: ZERO, why: cls as EarnClass, overseas, capped: false });
      continue;
    }
    const times = overseas ? (earn.overseasTimes ?? 1) : 1;
    let points = inr.abs().div(rate.per).floor().times(rate.points).times(times);
    if (inr.lt(0)) points = points.neg();
    let capped = false;
    if (rate.capAMonth !== undefined) {
      const key = `${rule.rules.indexOf(earn)}|${first.date.slice(0, 7)}|${cls ?? ""}`;
      const so = month.get(key) ?? ZERO;
      const left = D(rate.capAMonth).minus(so);
      const room = left.lt(0) ? ZERO : left;
      if (points.gt(room)) {
        points = room;
        capped = true;
      }
      month.set(key, so.plus(points));
    }
    out.set(txnId, { rule, points, why: inr.gt(0) && points.isZero() && !capped ? "small" : null, overseas: overseas && times !== 1, capped });
  }
  return out;
}

/**
 * What the card earned over [from, to] by its issuer's published rule, a programme at a time: none where no statement of the
 * card is worked out, or none of their purchases falls in the days. See `ruledStatements` for which statements are.
 */
export function cardWorked(card: CardRead, from: IsoDate, to: IsoDate, rules: readonly CardRule[] = CARD_RULES): CardWorked[] {
  const ruled = ruledStatements(card, rules);
  const worked = workedByTxn(card, ruled);
  if (worked.size === 0) return [];
  interface Acc {
    rules: Set<CardRule>;
    total: EarnLine;
    parties: Map<string, EarnLine>;
    categories: Map<SpendCategory, EarnLine<SpendCategory>>;
    none: Map<NoEarnWhy, NoEarnLine>;
    overseas: CardWorked["overseas"];
    capped: CardWorked["capped"];
  }
  const line = <K extends string>(key: K): EarnLine<K> => ({ key, spent: ZERO, points: ZERO, per100: null, count: 0, txnIds: [] });
  const at = <K extends string>(lines: Map<K, EarnLine<K>>, key: K): EarnLine<K> => {
    let l = lines.get(key);
    if (!l) lines.set(key, (l = line(key)));
    return l;
  };
  const programmes = new Map<string, Acc>();
  const counted = new Set<string>();
  for (const i of within(card.items, from, to)) {
    const w = worked.get(i.txnId);
    if (!w) continue;
    const kind = moneyKindOf(i, card.parties);
    if (kind !== "purchases" && kind !== "refunds") continue;
    let a = programmes.get(w.rule.programme);
    if (!a) programmes.set(w.rule.programme, (a = { rules: new Set(), total: line(""), parties: new Map(), categories: new Map(), none: new Map(), overseas: { spent: ZERO, points: ZERO, count: 0, txnIds: [] }, capped: { count: 0, txnIds: [] } }));
    a.rules.add(w.rule);
    // a transaction's points are counted once, whatever Spending made of it
    const once = !counted.has(i.txnId);
    const points = once ? w.points : ZERO;
    counted.add(i.txnId);
    for (const l of [a.total, at(a.parties, i.party), at(a.categories, i.category)]) {
      l.spent = l.spent.plus(i.inr);
      l.points = l.points.plus(points);
      l.count++;
      l.txnIds.push(i.txnId);
    }
    if (kind === "purchases" && w.why !== null) {
      let n = a.none.get(w.why);
      if (!n) a.none.set(w.why, (n = { why: w.why, spent: ZERO, count: 0, txnIds: [] }));
      n.spent = n.spent.plus(i.inr);
      n.count++;
      n.txnIds.push(i.txnId);
    }
    if (w.overseas) {
      a.overseas.spent = a.overseas.spent.plus(i.inr);
      a.overseas.points = a.overseas.points.plus(points);
      a.overseas.count++;
      a.overseas.txnIds.push(i.txnId);
    }
    if (w.capped && once) {
      a.capped.count++;
      a.capped.txnIds.push(i.txnId);
    }
  }
  const finished = <K extends string>(lines: Iterable<EarnLine<K>>): EarnLine<K>[] =>
    [...lines].map((l) => ({ ...l, per100: l.spent.gt(0) ? l.points.div(l.spent).times(100) : null })).sort((a, b) => b.points.cmp(a.points) || b.spent.cmp(a.spent) || a.key.localeCompare(b.key));
  const inOrder = cardRules(card, rules);
  return [...programmes].map(([programme, a]) => {
    const byWhy = [...a.none.values()].sort((x, y) => y.spent.cmp(x.spent) || x.why.localeCompare(y.why));
    return {
      programme,
      rules: inOrder.filter((r) => a.rules.has(r)),
      statements: statementsIn(card, from, to).filter((s) => ruled.get(s.date)?.programme === programme).length,
      total: finished([a.total])[0]!,
      byParty: finished(a.parties.values()),
      byCategory: finished(a.categories.values()),
      none: { spent: byWhy.reduce((s, n) => s.plus(n.spent), ZERO), count: byWhy.reduce((s, n) => s + n.count, 0), txnIds: byWhy.flatMap((n) => n.txnIds), byWhy },
      overseas: a.overseas,
      capped: a.capped,
    };
  });
}

// ── what the statements say the card gave ────────────────────────────────────────────────────────────────────────────────

export interface GivenLine {
  kind: CardGiven["kind"];
  /** What the statements dated in the days say they gave, added up. */
  amount: Dec;
  /** How many statements print it. */
  statements: number;
  /** The same since the card was issued, as the latest statement that prints it says. */
  inAll: { value: Dec; date: IsoDate } | null;
}

/**
 * Cashback and waivers as the statements dated in [from, to] print them. The transactions that paid them are among the
 * card's own, so these figures are shown beside the card's money and never added to it.
 */
export function cardGiven(card: CardRead, from: IsoDate, to: IsoDate): GivenLine[] {
  const out = new Map<CardGiven["kind"], GivenLine>();
  for (const s of statementsIn(card, from, to)) {
    const kinds = new Set<CardGiven["kind"]>();
    for (const g of s.given) {
      let l = out.get(g.kind);
      if (!l) out.set(g.kind, (l = { kind: g.kind, amount: ZERO, statements: 0, inAll: null }));
      l.amount = l.amount.plus(g.amount);
      if (!kinds.has(g.kind)) l.statements++;
      kinds.add(g.kind);
      if (g.inAll !== undefined) l.inAll = { value: g.inAll, date: s.date };
    }
  }
  return [...out.values()].sort((a, b) => a.kind.localeCompare(b.kind));
}

// ── one card over some days ──────────────────────────────────────────────────────────────────────────────────────────────

export interface CardView {
  from: IsoDate;
  to: IsoDate;
  /** The statements dated in the days, oldest first. */
  statements: CardStatement[];
  money: CardMoney;
  ret: CardReturn;
  points: ProgrammePoints[];
  earning: CardEarning | null;
  /** What the issuer's published rule gives, a programme at a time: none where the statements print what was earned, or there is no rule for the card. */
  worked: CardWorked[];
  given: GivenLine[];
}

export function cardOver(card: CardRead, from: IsoDate, to: IsoDate, rules: readonly CardRule[] = CARD_RULES): CardView {
  const money = cardMoney(card, from, to);
  return {
    from,
    to,
    statements: statementsIn(card, from, to),
    money,
    ret: cardReturn(card, money, from, to),
    points: cardPoints(card, from, to),
    earning: cardEarning(card, from, to),
    worked: cardWorked(card, from, to, rules),
    given: cardGiven(card, from, to),
  };
}

/** Every credit card account read, in the order the accounts are given. */
export function readCards(input: Omit<CardInput, "account"> & { accounts: readonly Account[] }): CardRead[] {
  return input.accounts.filter((a) => a.type === "credit_card").map((account) => readCard({ account, batches: input.batches, transactions: input.transactions, spent: input.spent }));
}
