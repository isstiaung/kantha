// Ghostfolio's activities: its CSV import layout (date, symbol / code / ticker, type / action, quantity / qty / shares /
// units, unitPrice / price, fee / commission, currency, account, dataSource, comment / note; header case and spacing ignored),
// or its JSON export ({ accounts, platforms, activities: [...] }). Also Maybe's trades CSV (date MM/DD/YYYY, ticker, qty, a
// negative qty a sale, price, currency, account).
//
//   BUY / SELL   a BUY / SELL of the symbol at unitPrice in the currency, the fee its fees
//   DIVIDEND     a DIVIDEND naming the asset: quantity × unitPrice (Ghostfolio writes the shares and the dividend per share)
//   INTEREST     INTEREST in money: quantity × unitPrice
//   FEE          a FEE in money: the fee, else quantity × unitPrice
//   ITEM, LIABILITY and any other type: not booked, listed (an item or a debt is a manual value in this app)
// A symbol is a listed share or fund in the row's currency; a row whose symbol is not a ticker is not booked, listed. Dates in
// Ghostfolio's CSV are day first
// (or ISO), in its JSON ISO instants, dated by their day in India; Maybe's month first. Each account the file names is a part
// of it, placed like the owner's own record's: "Platform · Account" when the export names the platform. Not a statement:
// no openings, plugs or closing checks.

import { ZERO, type Dec } from "@/core/model/decimal";
import type { AccountType, InstrumentKind } from "@/core/model/enums";
import type { CanonicalRow } from "@/core/importers/types";
import { sheetCells } from "@/core/importers/generic/parseFile";
import { isPdf } from "@/core/importers/loadGrid";
import type {
  AccountHint,
  BespokeParser,
  InstrumentSeen,
  ParseInput,
  ParseOptions,
  ParseResult,
} from "../bespoke/types";
import {
  cashRow,
  magnitude,
  signed,
  sortRows,
  tradeRow,
  type RowBase,
} from "../readerKit";
import {
  labelNames,
  parseAccountLabel,
  type TemplateAccount,
} from "../template/template";
import {
  GHOSTFOLIO_SOURCE,
  byRow,
  momentOf,
  withContentIdentity,
  type DateOrder,
} from "./shared";

export { GHOSTFOLIO_SOURCE };

/** One activity, as either layout gives it (strings, as written). */
interface Activity {
  line: number;
  date: string;
  type: string;
  symbol: string;
  quantity: string;
  unitPrice: string;
  fee: string;
  currency: string;
  dataSource: string;
  comment: string;
  account: TemplateAccount | null;
  raw: Record<string, string>;
}

interface Read {
  tool: "Ghostfolio" | "Maybe";
  order: DateOrder;
  activities: Activity[];
  labels: TemplateAccount[];
}

const norm = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

type Col =
  | "date"
  | "symbol"
  | "type"
  | "quantity"
  | "unitPrice"
  | "fee"
  | "currency"
  | "account"
  | "dataSource"
  | "comment";
const ALIASES: Record<Col, readonly string[]> = {
  date: ["date"],
  symbol: ["symbol", "code", "ticker"],
  type: ["type", "action"],
  quantity: ["quantity", "qty", "shares", "units"],
  unitPrice: ["unitprice", "unit price", "price"],
  fee: ["fee", "commission"],
  currency: ["currency"],
  account: ["account"],
  dataSource: ["datasource", "data source"],
  comment: ["comment", "note"],
};

function columns(names: readonly string[]): Partial<Record<Col, number>> {
  const col: Partial<Record<Col, number>> = {};
  for (const [k, aliases] of Object.entries(ALIASES) as [
    Col,
    readonly string[],
  ][]) {
    const j = aliases.map((a) => names.indexOf(a)).find((x) => x >= 0);
    if (j !== undefined) col[k] = j;
  }
  return col;
}

function cellsOf(input: ParseInput): string[][] {
  if (isPdf(input.bytes, input.filename) || looksJson(input)) return [];
  try {
    return sheetCells(input.bytes, input.filename).cells;
  } catch {
    return [];
  }
}

function looksJson(input: ParseInput): boolean {
  if (/\.json$/i.test(input.filename)) return true;
  for (const b of input.bytes.subarray(0, 64)) {
    if (
      b === 0x20 ||
      b === 0x0a ||
      b === 0x0d ||
      b === 0x09 ||
      b === 0xef ||
      b === 0xbb ||
      b === 0xbf
    )
      continue;
    return b === 0x7b;
  }
  return false;
}

const label = (platform: string, name: string): TemplateAccount | null =>
  parseAccountLabel(
    platform && name ? `${platform} · ${name}` : name || platform,
  );

/** The CSV layouts: Ghostfolio's (a type column, and dataSource or unitPrice to tell it from any trade list), or Maybe's trades. */
function readCsv(input: ParseInput): Read | null {
  const cells = cellsOf(input);
  for (let i = 0; i < Math.min(cells.length, 20); i++) {
    const names = cells[i]!.map(norm);
    const col = columns(names);
    const ghostfolio =
      col.type !== undefined &&
      col.symbol !== undefined &&
      col.quantity !== undefined &&
      col.unitPrice !== undefined &&
      col.date !== undefined &&
      (names.includes("datasource") ||
        names.includes("data source") ||
        names.includes("unitprice") ||
        names.includes("unit price"));
    const maybe =
      col.type === undefined &&
      names.includes("ticker") &&
      names.includes("qty") &&
      names.includes("price") &&
      col.date !== undefined;
    if (!ghostfolio && !maybe) continue;
    const headers = cells[i]!;
    const activities: Activity[] = [];
    for (let r = i + 1; r < cells.length; r++) {
      const row = cells[r]!;
      if (row.every((x) => x.trim() === "")) continue;
      const get = (k: Col) =>
        col[k] !== undefined ? (row[col[k]!] ?? "").trim() : "";
      const raw: Record<string, string> = {};
      headers.forEach((h, j) => {
        if (h.trim()) raw[h.trim()] = row[j] ?? "";
      });
      const qty = get("quantity");
      const type = maybe
        ? signed(qty)?.isNegative()
          ? "SELL"
          : "BUY"
        : get("type");
      activities.push({
        line: r + 1,
        date: get("date"),
        type,
        symbol: get("symbol"),
        quantity: qty,
        unitPrice: get("unitPrice"),
        fee: get("fee"),
        currency: get("currency"),
        dataSource: get("dataSource"),
        comment: get("comment"),
        account: label("", get("account")),
        raw,
      });
    }
    return withLabels({
      tool: maybe ? "Maybe" : "Ghostfolio",
      order: maybe ? "mdy" : "dmy",
      activities,
      labels: [],
    });
  }
  return null;
}

/** Ghostfolio's JSON export: its activities, each account named by the export's own list (and its platform's name). */
function readJson(input: ParseInput): Read | null {
  if (!looksJson(input)) return null;
  let doc: unknown;
  try {
    doc = JSON.parse(
      new TextDecoder().decode(input.bytes).replace(/^\uFEFF/, ""),
    );
  } catch {
    return null;
  }
  const d = doc as {
    activities?: unknown;
    accounts?: unknown;
    platforms?: unknown;
  };
  if (
    !Array.isArray(d.activities) ||
    !d.activities.every(
      (a) => a && typeof a === "object" && "type" in a && "date" in a,
    )
  )
    return null;
  const str = (v: unknown) =>
    v === null || v === undefined ? "" : String(v).trim();
  const platforms = new Map(
    (Array.isArray(d.platforms) ? d.platforms : []).map(
      (p: Record<string, unknown>) => [str(p.id), str(p.name)],
    ),
  );
  const accounts = new Map(
    (Array.isArray(d.accounts) ? d.accounts : []).map(
      (a: Record<string, unknown>) => [
        str(a.id),
        label(platforms.get(str(a.platformId)) ?? "", str(a.name)),
      ],
    ),
  );
  const activities: Activity[] = (
    d.activities as Record<string, unknown>[]
  ).map((a, i) => {
    const raw = Object.fromEntries(
      Object.entries(a).map(([k, v]) => [
        k,
        typeof v === "object" && v !== null ? JSON.stringify(v) : str(v),
      ]),
    );
    const profile = (a.SymbolProfile ?? {}) as Record<string, unknown>;
    return {
      line: i + 1,
      date: str(a.date),
      type: str(a.type),
      symbol: str(a.symbol) || str(profile.symbol),
      quantity: str(a.quantity),
      unitPrice: str(a.unitPrice),
      fee: str(a.fee),
      currency: str(a.currency) || str(profile.currency),
      dataSource: str(a.dataSource) || str(profile.dataSource),
      comment: str(a.comment),
      account: accounts.get(str(a.accountId)) ?? null,
      raw,
    };
  });
  return withLabels({
    tool: "Ghostfolio",
    order: "dmy",
    activities,
    labels: [],
  });
}

function withLabels(r: Read): Read {
  const labels = new Map<string, TemplateAccount>();
  for (const a of r.activities)
    if (a.account && !labels.has(a.account.label.toLowerCase()))
      labels.set(a.account.label.toLowerCase(), a.account);
  r.labels = [...labels.values()];
  if (r.labels.length === 1)
    for (const a of r.activities) a.account ??= r.labels[0]!;
  return r;
}

const readFile = (input: ParseInput): Read | null =>
  readJson(input) ?? readCsv(input);

/** What the symbols of one of Ghostfolio's price sources are. An add-on that knows another source can add it to the list below. */
export interface DataSource {
  kind: InstrumentKind;
  /** What a new account that trades nothing else is made as. */
  accountType: AccountType;
  /** The ticker of a symbol as the source writes it, when it is another. */
  symbolOf?: (symbol: string) => string;
}
const LISTED: DataSource = { kind: "equity", accountType: "broker" };
/** By the source's name in capitals: those whose symbols are read however they are written (none named, Yahoo's, the user's own). */
export const DATA_SOURCES: ReadonlyMap<string, DataSource> = new Map(["", "YAHOO", "MANUAL"].map((name) => [name, LISTED]));
/** Any other source is read by its tickers alone. */
const sourceOf = (a: Activity) => DATA_SOURCES.get(a.dataSource.trim().toUpperCase()) ?? (/[a-z]/.test(a.symbol) ? undefined : LISTED);

/** Book one activity; a message of why it books nothing. */
function readActivity(
  a: Activity,
  r: Read,
  accountCurrency: string,
  rows: CanonicalRow[],
  seen: Map<string, InstrumentSeen>,
): string | null {
  const type = a.type.toUpperCase();
  const at = `row ${a.line} (${[a.date, type, a.quantity, a.symbol].filter(Boolean).join(" ")})`;
  const moment = momentOf(a.date, r.order, 0);
  if (moment === "ambiguous")
    return `${at}: not booked: the date "${a.date}" may be read day first or month first: write it as YYYY-MM-DD`;
  if (!moment) return `${at}: not booked: "${a.date}" is no date`;
  const qty = magnitude(a.quantity);
  const price = magnitude(a.unitPrice);
  const fee = magnitude(a.fee);
  if (qty === null || price === null || fee === null)
    return `${at}: not booked: its quantity, price or fee is no number`;
  const currency = (a.currency || accountCurrency).toUpperCase();
  const from = sourceOf(a);
  if (a.symbol && !from)
    return `${at}: not booked: "${a.symbol}" is not the ticker of a share or fund: write its rows in the app's own CSV template`;
  const symbol = (from?.symbolOf?.(a.symbol) ?? a.symbol).toUpperCase();
  const note = a.comment.replace(/\s+/g, " ");
  const b = (narration: string): RowBase => ({
    tradeDate: moment.tradeDate,
    ...(moment.tradeAt ? { tradeAt: moment.tradeAt } : {}),
    currency,
    narration: note ? `${narration} · ${note}` : narration,
    rowIndex: a.line - 1,
    raw: { ...a.raw, line: String(a.line) },
  });
  const see = () => {
    if (!seen.has(symbol))
      // a listed share is in the money its rows are in
      seen.set(symbol, from && from.kind !== "equity" ? { symbol, kind: from.kind } : { symbol, kind: "equity", currency });
  };
  const amount = qty.times(price);
  const feeRow = (on: string) => {
    if (fee.gt(0))
      rows.push(
        cashRow("FEE", b(`Fee ${fee.toFixed()} ${currency} on ${on}`), fee),
      );
  };
  switch (type) {
    case "BUY":
    case "SELL": {
      if (!symbol) return `${at}: not booked: no symbol`;
      if (qty.isZero()) return `${at}: not booked: no quantity`;
      rows.push(
        tradeRow(
          type,
          b(
            `${type} ${qty.toFixed()} ${symbol} @ ${price.toFixed()} ${currency}`,
          ),
          symbol,
          qty,
          price,
          amount,
          fee,
        ),
      );
      see();
      return null;
    }
    case "DIVIDEND": {
      if (amount.isZero())
        return `${at}: not booked: no amount (quantity × unit price)`;
      const row = cashRow(
        "DIVIDEND",
        b(
          `Dividend ${amount.toFixed()} ${currency}${symbol ? ` from ${symbol}` : ""}`,
        ),
        amount,
      );
      if (symbol) {
        row.instrumentRef = { symbol };
        see();
      }
      rows.push(row);
      feeRow(`the dividend from ${symbol}`);
      return null;
    }
    case "INTEREST": {
      if (amount.isZero())
        return `${at}: not booked: no amount (quantity × unit price)`;
      rows.push(
        cashRow(
          "INTEREST",
          b(`Interest ${amount.toFixed()} ${currency}`),
          amount,
        ),
      );
      feeRow("the interest");
      return null;
    }
    case "FEE": {
      const paid: Dec = fee.gt(0) ? fee : amount;
      if (paid.isZero()) return `${at}: not booked: no amount`;
      rows.push(
        cashRow(
          "FEE",
          b(`Fee ${paid.toFixed()} ${currency}${symbol ? ` (${symbol})` : ""}`),
          paid,
          ZERO,
        ),
      );
      return null;
    }
    case "ITEM":
    case "LIABILITY":
      return `${at}: not booked: ${type === "ITEM" ? "an item" : "a liability"} is kept in this app as a manual value: enter it as one`;
    default:
      return `${at}: not booked: the type "${a.type}" is none the app books (BUY, SELL, DIVIDEND, INTEREST, FEE)`;
  }
}

export const ghostfolioActivities: BespokeParser = {
  id: GHOSTFOLIO_SOURCE,
  label: "Ghostfolio activities (CSV or JSON export), or Maybe's trades",
  accountTypes: ["broker", "bank"],
  // the owner's list of trades and income kept in another app, not a statement of the account's money
  cashMovements: false,

  async detect(input: ParseInput): Promise<number> {
    return readFile(input) ? 0.95 : 0;
  },

  async parse(input: ParseInput, opts: ParseOptions): Promise<ParseResult> {
    const file = readFile(input);
    if (!file)
      return {
        rows: [],
        warnings: [
          "Not a Ghostfolio activities file: it needs date, symbol, type, quantity and unitPrice",
        ],
        checkpoints: [],
        instrumentsSeen: [],
      };
    const warnings: string[] = [];
    const same = (x: string, y: string) =>
      x.trim().toLowerCase() === y.trim().toLowerCase();
    const forAccount = (a: Activity): boolean => {
      if (file.labels.length === 0) return true;
      if (!a.account) return false;
      if (opts.part !== undefined) return same(a.account.label, opts.part);
      if (!opts.account || file.labels.length === 1) return true;
      return labelNames(a.account, opts.account);
    };
    const mine = file.activities.filter(forAccount);
    if (
      opts.account &&
      opts.part === undefined &&
      file.labels.length > 1 &&
      mine.length === 0
    ) {
      warnings.push(
        `None of its rows is for ${opts.account.institution} · ${opts.account.name}: the accounts it names are ${file.labels.map((l) => l.label).join(", ")}`,
      );
    }
    const rows: CanonicalRow[] = [];
    const listed: string[] = [];
    const seen = new Map<string, InstrumentSeen>();
    for (const a of mine) {
      const why = readActivity(
        a,
        file,
        opts.accountCurrency.toUpperCase(),
        rows,
        seen,
      );
      if (why) listed.push(why);
    }
    const first = file.labels.map((l) => l.label).sort()[0];
    if (
      file.labels.length > 1 &&
      (opts.part === undefined ||
        (first !== undefined && same(opts.part, first)))
    ) {
      for (const a of file.activities)
        if (!a.account)
          listed.push(
            `row ${a.line} (${[a.date, a.type, a.symbol].filter(Boolean).join(" ")}): not booked: no account named`,
          );
    }
    const toFill = byRow(listed);
    if (toFill.length > 0)
      warnings.push(
        `${toFill.length} row${toFill.length === 1 ? "" : "s"} of this ${file.tool} file listed on To settle: ${toFill.join("; ")}`,
      );
    const accountHints: AccountHint[] = opts.account
      ? []
      : file.labels.map((l) => {
          // a new account trading only what sources of one type list is of that type, else a broker
          const types = new Set(
            file.activities
              .filter((a) => a.account && same(a.account.label, l.label) && /^(buy|sell)$/i.test(a.type))
              .map((a) => sourceOf(a)?.accountType),
          );
          return {
            institution: l.institution,
            ...(l.name ? { name: l.name } : {}),
            accountType: (types.size === 1 ? [...types][0] : undefined) ?? "broker",
            part: l.label,
          };
        });
    const instrumentsSeen = [...seen.values()].sort((x, y) =>
      x.symbol!.localeCompare(y.symbol!),
    );
    return {
      rows: sortRows(rows.map(withContentIdentity)),
      warnings,
      checkpoints: [],
      instrumentsSeen,
      ...(accountHints.length > 0 ? { accountHints } : {}),
      ...(toFill.length > 0 ? { toFill } : {}),
    };
  },
};
