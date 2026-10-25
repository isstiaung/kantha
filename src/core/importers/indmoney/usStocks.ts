// INDmoney US stocks transaction statement (CSV/XLSX). Header names drift between
// app versions, so columns are matched loosely: Date, Transaction Type, Ticker /
// Symbol, Company, Quantity, Price (USD), Amount (USD), Exchange Rate, Amount (INR).
//
// Rows are in USD (the INDmoney wallet is a USD cash account):
//   BUY / SELL      fractional quantities, amount = Amount (USD) or qty × price
//   DIVIDEND        gross dividend credited to the wallet
//   TAX             US withholding ("Dividend Tax"), attributed to the ticker
//   DEPOSIT         wallet funding (INR→USD remittance): raw.fxRate and raw.amountInr are
//                   kept so the transfer matcher can pair it with the bank debit
//   WITHDRAWAL      repatriation to the bank, same raw fields
//   FEE             platform / remittance charges when they appear as rows

import { ZERO } from "@/core/model/decimal";
import { parseDate } from "../generic/parse";
import type { CanonicalRow } from "../types";
import { cellAt, dec, emptyResult, finishResult, findColumn, gridFor, isBlankRow, isPdfInput, rawOf } from "../bespoke/helpers";
import type { BespokeParser, ParseInput } from "../bespoke/types";

interface Cols {
  date: number;
  type: number;
  ticker: number;
  company: number;
  quantity: number;
  price: number;
  amountUsd: number;
  fxRate: number;
  amountInr: number;
}

function columns(headers: readonly string[]): Cols {
  return {
    date: findColumn(headers, ["date", "transaction date", "trade date", "order date", /^date\b|transaction date|trade date|settlement date/]),
    type: findColumn(headers, ["transaction type", "type", "txn type", "activity", /transaction type|txn type|activity|^type$/]),
    ticker: findColumn(headers, ["ticker", "symbol", "stock symbol", /^ticker|^symbol/]),
    company: findColumn(headers, ["company", "company name", "stock name", "name", "security", /company|stock name|security name/]),
    quantity: findColumn(headers, ["quantity", "qty", "units", "shares", /quantity|^qty|shares|units/]),
    price: findColumn(headers, ["price usd", "price", "price per share usd", "avg price usd", /price.*usd|^price$|price per share/]),
    amountUsd: findColumn(headers, ["amount usd", "total amount usd", "net amount usd", "value usd", "amount", /amount.*usd|total.*usd|value.*usd|^amount$/]),
    fxRate: findColumn(headers, ["exchange rate", "fx rate", "conversion rate", "usd inr rate", /exchange rate|fx rate|conversion rate|usd.?inr/]),
    amountInr: findColumn(headers, ["amount inr", "total amount inr", "inr amount", "value inr", /amount.*inr|total.*inr|value.*inr|inr amount/]),
  };
}

const HEADERS = { required: [/date/, /type|activity/, /ticker|symbol|company/, /usd|amount|price/] };

function detectScore(input: ParseInput): number {
  if (isPdfInput(input)) return 0;
  const grid = gridFor(input, HEADERS);
  if (!grid) return 0;
  const c = columns(grid.headers);
  if (c.date < 0 || c.type < 0 || (c.ticker < 0 && c.company < 0)) return 0;
  if (c.amountUsd < 0 && c.price < 0) return 0;
  // Needs a USD/FX signal: Zerodha's tradebook shares the date/type/symbol/qty/price shape.
  const usdish = grid.headers.some((h) => /usd|inr|exchange rate|fx/i.test(h));
  const named = /indmoney|ind money/i.test(input.filename);
  if (!usdish && !named) return 0;
  let score = 0.75;
  if (c.fxRate >= 0 || c.amountInr >= 0) score += 0.1;
  if (usdish) score += 0.05;
  if (named) score += 0.1;
  return Math.min(1, score);
}

function typeFor(label: string): CanonicalRow["type"] | null {
  const t = label.toLowerCase();
  if (/withholding|dividend tax|\btax\b|tds/.test(t)) return "TAX";
  if (/dividend|distribution/.test(t)) return "DIVIDEND";
  if (/\bbuy\b|bought|purchase/.test(t)) return "BUY";
  if (/\bsell\b|sold|redemption/.test(t)) return "SELL";
  if (/deposit|fund(s)?\s*added|wallet (credit|funding|load)|remittance|add funds|credit|transfer in|top ?up/.test(t)) return "DEPOSIT";
  if (/withdraw|payout|repatriat|debit|transfer out/.test(t)) return "WITHDRAWAL";
  if (/fee|charge|commission/.test(t)) return "FEE";
  return null;
}

export const indmoneyUsStocks: BespokeParser = {
  id: "indmoney_us_stocks",
  label: "INDmoney US stocks transactions",
  accountTypes: ["broker"],

  async detect(input) {
    return detectScore(input);
  },

  async parse(input, opts) {
    const result = emptyResult();
    const grid = gridFor(input, HEADERS);
    if (!grid) {
      result.warnings.push("Not a tabular file");
      return result;
    }
    const c = columns(grid.headers);
    if (c.date < 0 || c.type < 0) {
      result.warnings.push("Missing date or transaction type column");
      return result;
    }
    // The wallet is USD regardless of the account record; only fall back to INR when the file has no USD amounts at all.
    const currency = c.amountUsd >= 0 || c.price >= 0 ? "USD" : opts.accountCurrency || "USD";

    grid.rows.forEach((row, rowIndex) => {
      if (isBlankRow(row)) return;
      const sheetRow = grid.headerRow + 2 + rowIndex;
      const date = parseDate(cellAt(row, c.date), "auto");
      const label = cellAt(row, c.type);
      if (!date) {
        if (label) result.warnings.push(`Row ${sheetRow}: unparsable date "${cellAt(row, c.date)}"; skipped`);
        return;
      }
      const type = typeFor(label);
      if (!type) {
        result.warnings.push(`Row ${sheetRow}: unknown transaction type "${label}"; skipped`);
        return;
      }
      const ticker = cellAt(row, c.ticker).toUpperCase();
      const company = cellAt(row, c.company);
      const quantity = dec(cellAt(row, c.quantity));
      const price = dec(cellAt(row, c.price));
      const amountUsd = dec(cellAt(row, c.amountUsd));
      const fxRate = dec(cellAt(row, c.fxRate));
      const amountInr = dec(cellAt(row, c.amountInr));

      let amount = amountUsd?.abs() ?? null;
      if (amount === null && quantity !== null && price !== null) amount = quantity.abs().times(price);
      if (amount === null && amountInr !== null && fxRate !== null && !fxRate.isZero()) amount = amountInr.abs().div(fxRate);
      if (amount === null) {
        result.warnings.push(`Row ${sheetRow}: no USD amount for "${label}"; skipped`);
        return;
      }

      const raw = rawOf(grid, row);
      if (fxRate !== null) raw.fxRate = fxRate.toFixed();
      if (amountInr !== null) raw.amountInr = amountInr.abs().toFixed();

      const canonical: CanonicalRow = { tradeDate: date, type, amount, fees: ZERO, taxes: ZERO, currency, rowIndex, raw };
      const hasInstrument = ticker !== "" || company !== "";
      if (hasInstrument && type !== "DEPOSIT" && type !== "WITHDRAWAL") {
        canonical.instrumentRef = ticker ? (company ? { symbol: ticker, name: company } : { symbol: ticker }) : { name: company };
      }
      if (type === "BUY" || type === "SELL") {
        if (quantity === null) {
          result.warnings.push(`Row ${sheetRow}: ${type} without quantity`);
        } else {
          canonical.quantity = quantity.abs();
          canonical.price = price ?? (quantity.isZero() ? ZERO : amount.div(quantity.abs()));
        }
        canonical.narration = `${type} ${quantity?.abs().toFixed() ?? "?"} ${ticker || company} @ ${canonical.price?.toFixed() ?? "?"} USD`;
      } else if (type === "DEPOSIT" || type === "WITHDRAWAL") {
        canonical.narration = `${label}${amountInr !== null ? ` (INR ${amountInr.abs().toFixed()}${fxRate !== null ? ` @ ${fxRate.toFixed()}` : ""})` : ""}`;
      } else {
        canonical.narration = `${label}${ticker ? ` ${ticker}` : company ? ` ${company}` : ""}`;
      }
      result.rows.push(canonical);
    });
    return finishResult(result);
  },
};
