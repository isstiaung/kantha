# Add-ons

An add-on teaches your copy of the app something new without changing any of its files: a reader for one more bank, say, or a kind of holding with its
prices, guide and tax rule. It is a folder in `src/addons/` whose `index.ts` exports `ADD_ON`, and it is built into the app. There can be as many as you like.

**Property** ([`src/addons/property/`](../src/addons/property/)) ships with the app, so every copy has it, the online demo too. Read it first.

> **An add-on is a program you run, not a setting.** It can do all that the app can: read your statements, balances, saved statement passwords and the
> files in your home folder, and write in Desktop, Documents and Downloads. Building the app, or running `npm test`, also runs its code on your computer,
> outside the app. One that lists no sites can still send data out, for example by opening a page in your browser. Nobody checks add-ons for you. Use one
> only if you wrote it, or have read all of it and trust who did. Read it again before you update it.

## Use one

```sh
git clone <the add-on's repository> src/addons/<name>
npm run tauri build
```

Git ignores every folder there but the app's own, so each add-on can be a repository of its own. To update one, pull in its folder and build again. To
take it out, delete the folder and build again.

Data made with an add-on needs that add-on. A copy without it changes nothing, and says which kinds it does not know. An add-on that cannot be put in is
named, with the reason, on the app's first page, and your data is not opened until it is corrected or taken out.

## Write one

```
src/addons/<name>/
  index.ts          exports ADD_ON
  strings/en.json   its texts, if it has any
  sites.txt         the sites it asks, if any
  *.test.ts         its tests, run with the app's by `npm test`
  fixtures/         made-up sample files for them
```

```ts
import { PARSERS } from "@/core/importers/bespoke/registry";
import { ADD_ON_INTERFACE, type AddOn } from "../types";
import { myBank } from "./reader";

export const ADD_ON: AddOn = {
  name: "my-bank",
  interface: ADD_ON_INTERFACE,
  install(fill) {
    fill.list(PARSERS, [myBank]);
  },
};
```

The app keeps what it knows in lists, and `fill` puts entries into them before anything reads them. The type checker says when an entry does not fit its
list. [`src/addons/types.ts`](../src/addons/types.ts) describes `fill`, and [`addons.test.ts`](../src/addons/addons.test.ts) has a small complete example.
If two add-ons replace the same entry, the later folder by name wins.

### Which lists to fill

Those in **bold** are needed: without them the app shows no name, or works out a wrong figure. The others depend on what you bring.

**A bank or card statement.** If it is a table (CSV or Excel), try the app first: you can match its columns on the import page, with no code. An entry in
`BUILTIN_PRESETS` does the same for good. A reader is for what a table of columns cannot say, or a PDF.

| List | In `src/` | What it is for |
|---|---|---|
| **`PARSERS`** | `core/importers/bespoke/registry.ts` | the reader (`BespokeParser` in `types.ts` beside it); `core/importers/readerKit.ts` has helpers |
| `CASH_STATEMENT_SOURCES` | `core/importers/hash.ts` | **needed if the same file was ever imported by its columns**: the reader's id, so its rows are not booked twice |
| `PARSER_FORMATS` | `core/settle/sources.ts` | the file types it reads, when not a table |
| `READER_DEFAULTS` | `core/importers/resolve.ts` | needed for a reader that brings holdings: what they are created as |
| `DOCUMENT_GUIDES`, `GUIDES_BY_ID` | `core/settle/catalogue.ts` | how to download the file (`guideOf`); fill both |
| `READER_GUIDES` | `core/importers/readerGuides.ts` | the guide that goes with the reader |
| `PLAN_SOURCES`, `STATEMENT_BY_SOURCE` | `core/settle/catalogue.ts` | its place in the import plan (`planSourceOf`), and its statement |

A reader's `warnings` stop nothing on the import page, but one that says a line was skipped or not read makes the folder import leave the file for the
person to look at (`isUnreadNote` in `core/importers/folder.ts` has the words). Check a printed running balance in the reader: `balanceContinuity`.

**A kind of account**

| List | In `src/` | What it is for |
|---|---|---|
| **`ACCOUNT_TYPES`**, **`ACCOUNT_TYPE_KEYS`** | `core/model/enums.ts`, `core/model/labelKeys.ts` | the kind, and its name |
| **`ACCOUNT_CLASS`** | `core/engine/valuation.ts` | the asset class its value counts in; cash if left out |
| **`PORTFOLIO_ACCOUNT_TYPES`** | `core/model/enums.ts` | needed if it counts in returns. One asset valued by hand goes in `HAND_VALUED_ACCOUNT_TYPES` instead |
| **`HOLDING_ACCOUNT_TYPES`** | `core/model/enums.ts` | needed if it holds investments |
| **`TRADES_SETTLED_OUTSIDE_TYPES`** | `core/holdings/cashless.ts` | needed if purchases are paid from a bank account and not from money kept in it. Left out, what was invested can show as nothing |
| `CASHLESS_ACCOUNT_TYPES` | `core/holdings/cashless.ts` | it never holds money |
| `CASH_LEDGER_ACCOUNT_TYPES` | `core/model/enums.ts` | its printed balance is its money alone |
| `PAYS_BACK_ACCOUNT_TYPES` | `core/model/enums.ts` | what it pays out is the owner's own money |
| `TYPE_WORD`, `GROUP_OF_ACCOUNT_TYPE`, `SOURCE_GROUPS` | `core/settle/catalogue.ts`, `core/settle/sources.ts` | its word, and its place on Sources |
| `STATEMENT_BY_TYPE`, `HOLDINGS_BY_TYPE` | `core/settle/catalogue.ts` | the guides for an account of the kind |
| `OWN_FORMS` | `features/accounts/ownForms.ts` | forms of its own to add and change one |

**A kind of holding, or an asset class**

| List | In `src/` | What it is for |
|---|---|---|
| **`INSTRUMENT_KINDS`**, **`INSTRUMENT_KIND_KEYS`** | `core/model/enums.ts`, `core/model/labelKeys.ts` | the kind, and its name |
| **`KIND_DEFAULTS`** | `features/instruments/kinds.ts` | what the form starts with |
| `KIND_IDENTIFIERS` | `features/instruments/kinds.ts` | the code its price is looked up by |
| `ESTIMATED_KINDS` | `core/engine/market.ts` | it is valued by estimates and no feed |
| **`ASSET_CLASSES`**, **`ASSET_CLASS_KEYS`**, **`ASSET_CLASS_COLORS`**, **`STACK_ORDER`** | `core/model/enums.ts`, `core/model/labelKeys.ts`, `features/dashboard/palette.ts` | all four, for a new asset class |

**Prices and rates**

| List | In `src/` | What it is for |
|---|---|---|
| **`PRICE_SOURCES`**, **`PRICE_SOURCE_KEY`** | `core/market/resolve.ts`, `core/market/types.ts` | the source, and its name |
| `FEED_KEY_PARTS` | `core/market/noFeed.ts` | what else, when changed, may make a holding's price found |
| `FX_SOURCES` | `core/market/resolve.ts` | a source of exchange rates |

**A site it asks** is a line in its `sites.txt`, such as `https://prices.example.com/*`. The build allows those and prints them. Requests to any other site
fail.

**Tax**

| List | In `src/` | What it is for |
|---|---|---|
| **`CLASS_OF_KIND`** | `core/tax/classify.ts` | needed for a new kind of holding: how a gain on it is taxed, or that it is not |
| **`TAX_CLASSES`**, **`GAIN_RULES`** | `core/tax/rules.ts` | both, for a rule of its own |
| `LONG_TERM_MONTHS` | `core/analytics/realised.ts` | the months to long-term, by asset class; 36 if left out |
| `NOT_REPORTED_SALES` | `core/taxdocs/compare.ts` | no depository or registrar reports its sales |

**Rows of its own.** `ACCOUNT_STEPS` (`core/importers/accountSteps.ts`) runs before and after each import into an account. A row the step books beside a
statement's row goes when that row goes. A row it writes afterwards must carry `raw: { addOnStep: "<the step's id>" }`: the app then never takes it for its
own, and a copy without the add-on knows it lacks one.

**Styles.** Tailwind classes work as in the app. **Texts** go through `fill.words`; `declare module "@/strings"`, as in Property, makes them known to the
type checker.
