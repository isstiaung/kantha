// Generates the files other apps write, in their own layouts, all synthetic (no real account, amount or name):
//
//   fixtures/interop/ghostfolio-export_like.json Ghostfolio's JSON export: an IBKR account (buy, dividend, sale, interest, fee) and
//                                                another (a fund under an id of its price source's own, an item)
//   fixtures/interop/ghostfolio_activities_like.csv  Ghostfolio's CSV import layout (Code, Action…; day-first dates, no account)
//   fixtures/interop/maybe_trades_like.csv       Maybe's trades CSV (month-first dates, a negative qty a sale)
//
//   node scripts/fixtures/interop-exports.mjs

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const dir = join(here, "..", "..", "fixtures", "interop");
mkdirSync(dir, { recursive: true });

const csv = (rows) =>
  rows
    .map((r) =>
      r
        .map((c) =>
          /[",\n]/.test(String(c))
            ? `"${String(c).replace(/"/g, '""')}"`
            : String(c),
        )
        .join(","),
    )
    .join("\n") + "\n";
writeFileSync(
  join(dir, "ghostfolio-export_like.json"),
  JSON.stringify(
    {
      meta: { date: "2023-06-01T00:00:00.000Z", version: "dev" },
      platforms: [
        { id: "p-1", name: "Interactive Brokers", url: "https://example.com" },
      ],
      accounts: [
        {
          id: "acc-1",
          name: "Main",
          currency: "USD",
          platformId: "p-1",
          balance: 0,
          isExcluded: false,
        },
        {
          id: "acc-2",
          name: "Second",
          currency: "USD",
          platformId: null,
          balance: 0,
          isExcluded: false,
        },
      ],
      activities: [
        {
          accountId: "acc-1",
          comment: null,
          fee: 1,
          quantity: 10,
          type: "BUY",
          unitPrice: 130,
          currency: "USD",
          dataSource: "YAHOO",
          date: "2023-01-10T00:00:00.000Z",
          symbol: "AAPL",
        },
        {
          accountId: "acc-1",
          comment: null,
          fee: 0,
          quantity: 10,
          type: "DIVIDEND",
          unitPrice: 0.23,
          currency: "USD",
          dataSource: "YAHOO",
          date: "2023-02-10T00:00:00.000Z",
          symbol: "AAPL",
        },
        {
          accountId: "acc-1",
          comment: "trim",
          fee: 1,
          quantity: 4,
          type: "SELL",
          unitPrice: 150,
          currency: "USD",
          dataSource: "YAHOO",
          date: "2023-03-01T00:00:00.000Z",
          symbol: "AAPL",
        },
        {
          accountId: "acc-1",
          comment: null,
          fee: 0,
          quantity: 1,
          type: "INTEREST",
          unitPrice: 12.5,
          currency: "USD",
          dataSource: "MANUAL",
          date: "2023-03-31T00:00:00.000Z",
          symbol: "11111111-2222-3333-4444-555555555555",
        },
        {
          accountId: "acc-1",
          comment: "platform fee",
          fee: 5,
          quantity: 0,
          type: "FEE",
          unitPrice: 0,
          currency: "USD",
          dataSource: "MANUAL",
          date: "2023-04-01T00:00:00.000Z",
          symbol: "66666666-7777-8888-9999-000000000000",
        },
        {
          accountId: "acc-2",
          comment: null,
          fee: 0,
          quantity: 120,
          type: "BUY",
          unitPrice: 25.4,
          currency: "USD",
          dataSource: "SAMPLE_PRICES",
          date: "2023-01-18T00:00:00.000Z",
          symbol: "sample-fund",
        },
        {
          accountId: "acc-2",
          comment: "a watch",
          fee: 0,
          quantity: 1,
          type: "ITEM",
          unitPrice: 5000,
          currency: "USD",
          dataSource: "MANUAL",
          date: "2023-05-01T00:00:00.000Z",
          symbol: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
        },
      ],
    },
    null,
    2,
  ) + "\n",
);

writeFileSync(
  join(dir, "ghostfolio_activities_like.csv"),
  csv([
    [
      "Date",
      "Code",
      "DataSource",
      "Currency",
      "Price",
      "Quantity",
      "Action",
      "Fee",
      "Note",
    ],
    [
      "15-09-2021",
      "MSFT",
      "YAHOO",
      "USD",
      "300",
      "2",
      "buy",
      "0.5",
      "first lot",
    ],
    ["01/10/2021", "MSFT", "YAHOO", "USD", "0.56", "2", "dividend", "0", ""],
    [
      "2021-11-01",
      "LOAN-1",
      "MANUAL",
      "USD",
      "1000",
      "1",
      "liability",
      "0",
      "car loan",
    ],
  ]),
);

writeFileSync(
  join(dir, "maybe_trades_like.csv"),
  csv([
    [
      "date",
      "ticker",
      "exchange_operating_mic",
      "currency",
      "qty",
      "price",
      "account",
      "name",
    ],
    [
      "01/16/2024",
      "VTI",
      "ARCX",
      "USD",
      "10",
      "230",
      "Brokerage",
      "Vanguard Total Stock Market ETF",
    ],
    [
      "02/20/2024",
      "VTI",
      "ARCX",
      "USD",
      "-4",
      "240",
      "Brokerage",
      "Vanguard Total Stock Market ETF",
    ],
  ]),
);

console.log(`wrote fixtures to ${dir}`);
