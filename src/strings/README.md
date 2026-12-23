# The app's text

Every word the app shows is in `src/strings/en/*.json`, one file a part of the app, and is asked for by its key: `t("cashflow.payers.title")` reads `payers.title` in `cashflow.json`. `terms.json` holds words several parts share.

## Adding or changing a text
- Add the text to the JSON file of its part and use `t("part.group.name", { value })`. Keys are typed: a key that is not in the English catalog does not compile.
- Values go in as `{name}` placeholders. Format money, dates and numbers in code and pass the result in.
- A number of things gets forms, chosen by `count`: `"rows": { "one": "{count} row", "other": "{count} rows" }`. A `"zero"` form is optional.
- One text a sentence. Never glue a sentence from fragments.
- Never call `t()` at the top level of a module: the language is set after modules load.
- Text the app writes into the database and later recognises a row or a link by (the narration of a row it creates, a link's note) is not in the catalog and must not be reworded: saved decisions name rows by it.
- Every key used must exist and be given every placeholder.

## Adding a language
Make a folder beside `en` named by the language's code (`hi`, `ta`), holding the same files with whatever is translated; register it with `addCatalog(code, catalog)` where the app starts. Anything not translated is shown in English. The choice appears under Settings once a second language is registered.

## One term per idea
Every text follows these. Where a new text needs an idea that is here, use its term.

## Voice
- The reader is "you / your" everywhere, in options too ("Your own account", "Paid back to you"), never "me / my / I", never "the owner". The program is "the app".
- Sentence case everywhere: headings, buttons, table headers, badges ("Imported", "Active", "Due now"). No Title Case.
- Full sentences end with a full stop. Labels, headers, buttons and badges do not.
- "…" (one character) for an ellipsis, never "...". "and", never "&". A date range is "a to b". No contractions in errors ("Cannot", "Could not", "Do not").
- No developer words in visible text: mirror, counterpart, plug, leg, batch, hash, checkpoint, parser, parse, commit, no-op, dup, delta, schema, replay, enum values or ids shown raw.

## Money
| Idea | Term | Never |
|---|---|---|
| Money earned from work | **Pay** | salary, take-home, earned income; "Income" for a payer |
| Pay + interest + dividends − tax paid | **Income** | earnings |
| What was spent, net of money back | **Spending** (figure); "spent" as a verb | expenses, outflow |
| Gross money leaving, before money back | **Money out** (only as a part of Spending) | |
| Anything that comes off spending | **Money back** (the figure); a **refund** from a shop; **paid back to you** by a person or a payer; **cashback** from a card or app | other money in, reimbursement, money in |
| Income less spending | **Saved**; **Savings rate** | kept |
| Into / out of investments | **Put in**, **Taken out**, **Net invested** | contributed, net contributions, net in, external flows, withdrawn |
| Someone who pays you | **Payer** | |
| Someone you paid | **Payee** (a shop or a person) | party, merchant (as the general word) |

## Accounts and statements
| Idea | Term | Never |
|---|---|---|
| Who holds an account | **Institution** (bank, broker, card issuer only when that kind is meant) | provider, platform (as the general word) |
| The file an institution issues | **Statement** | export, report, document, raw file, file (when a statement is meant) |
| Bringing one in | **Import** (verb and noun); the app **reads** a statement; a statement it cannot read: "Could not read" | load, upload, parse, commit, bring in |
| What the app reads a statement with | **Reader**; one you define: "your own column layout" | parser, column mapper, preset, mapping (as nouns for the reader) |
| A file the app writes for you | **Export** | report, snapshot |
| A line of a statement before it is imported | **Row** | line, entry, record |
| An entry in the app's ledger | **Transaction** | row (once imported), leg, entry |
| A balance a statement prints | **Statement balance** | checkpoint, closing balance |
| Lines the app adds so balances agree | **Opening balance**; **Balance adjustment** | plug, balance line, gap line |
| A stretch with no statement | **Gap** (only this meaning) | |
| Outcome of an import | **Imported**, **Already imported**, **Skipped**, **Failed**, **Could not read**, **Needs a password** | dup, duplicate, nothing new, not parsed, no-op |

## Transfers
| Idea | Term | Never |
|---|---|---|
| Money moved between your own accounts | **Transfer** | move (as the noun), internal |
| Joining its two transactions | **Link** (verb and noun), **Unlink**, **Linked** | pair, match, matched, paired |
| A link the app suggests | **Possible transfer** | possible pair, candidate |
| The side the app creates where no statement shows it | **Other side** | counterpart, mirror |
| Keeping a link the app doubts | **Keep** | confirm |

## Cards
"Credit card" at first mention on a page, then "card". A statement's amount to pay is the **bill**; paying it is a **card payment**; what is unpaid is what the card **owes** (never outstanding, due amount).

## Holdings
| Idea | Term | Never |
|---|---|---|
| A thing that can be held (fund, share, deposit, bond) | **Instrument** | security, scheme, asset |
| Your position in one | **Holding** | position |
| What something is worth | **Value**; on a day: "Value today", "Value on {date}" | worth today, worth now, market value, current value |
| Everything you have less what you owe | **Net worth** | |
| Investments only | **Portfolio** | |
| Rise in value | **Gain**; **Realised gain**; rate of it: **Return** (XIRR, TWR named as such) | profit, P&L, growth |
| Price of one unit | **Price**; **NAV** for a mutual fund | quote, rate (for a price) |
| Where prices come from | **Price source** | feed, source (alone) |
| A price you typed | **Price entered by hand** | manual price, manual |
| No price / an old one | **No price**; **Old price** | unpriced, stale |
| Rates | **Interest rate**, **Exchange rate**, each spelled out | rate (alone), FX, yield (unless a bond's yield is meant) |
| A range of dates | **Period** | window |
| Classification | **Asset class**, **Sub-class**, **Geography**, **Currency**, each spelled out in headers | Class, Geo, Ccy |

## Checking
The page is **Reconcile** in the menu and in its title (never "Reconciliation"). Its list of things for you to do is **To settle**; an item is **due**, **overdue** or **missing**; a list with nothing in it says "Nothing to settle". Problems with the data are listed under **Needs attention** on every page that shows them (never "Data health"). Two figures **agree** or **differ**; the amount they differ by is the **difference** (never delta, gap, off, mismatch).

## More fixed words
| Idea | Term | Never |
|---|---|---|
| The text a statement prints on a transaction | **Narration** | description, the bank's text |
| How many units | **Quantity** in headers and labels, "units" in a sentence | Qty |
| What a cash account holds | **Balance** | account value |
| What a holding or an investment account is worth | **Value** | balance (for holdings) |
| Days between two transactions | "{n} days apart" | day gap, window |
| The two sides of a transfer | **From** and **To** | money out / money in, outflow / inflow, legs |
| A payment from someone else through NEFT, IMPS or RTGS | **bank payment** | bank transfer (a transfer is only between your own accounts) |
| Saying yes to a possible transfer | **Link**; saying no: **Not a transfer** | Confirm, Reject, classify |
| Invested as a share of income | **Invested rate** | Of income |

## Actions
| Idea | Term | Never |
|---|---|---|
| Open a form for a new thing | "+ {Thing}" | |
| Finish adding a new thing | **Add** | Create |
| Finish changing a thing | **Save** | Apply, Update, OK |
| Choosing from a list or a file | **Choose** | Pick, Select, Tick, Set |
| Destroying data for good | **Delete** | |
| Taking one thing off a list (a rule, a saved password, a link) | **Remove** | |
| Going back to the app's own reading of something you marked | **Undo** | Reset, Clear |
| Leaving a dialog without doing it | **Cancel**; a step back in a flow: **Back** | Close (for cancel) |
| Saying what something counts as | **Counts as** (a payer, a credit), **Filed under** (a payee's category) | mark (in visible text) |

## Errors
Begin "Could not {do it}." Say why if known. End with "Nothing was changed." when that is so (one wording only). Validation: "{Field} must be …".

## Numbers of things
Never build a plural by hand (`${n === 1 ? "" : "s"}`); give the text forms in the catalog: `{ "one": "{count} transaction", "other": "{count} transactions" }` and call `t(key, { count })`.
