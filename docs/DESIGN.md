# How Kantha works

What a contributor needs to know before changing behaviour. The rules that matter to one file only are stated in
the comments beside its code.

## The promises

1. **Exact.** Money and units are kept and added up as decimal numbers. Projections, yields and rates of return are estimates. A figure that cannot be exact says so and why.
2. **Replayable.** Files plus the decisions made in the app give the same ledger every time, whatever order the files come in.
3. **General.** A rule holds for anyone with that kind of statement. Nothing is special-cased for one person's data.
4. **Local.** Statements, transactions and balances never leave the computer. The only requests are for public prices and rates, which name the
   shares, funds and currencies asked about but not how much is held, and for the number of the latest version when the person asks for it or has
   turned on a daily check.
5. **Asks rather than guesses.** When evidence allows two readings, the app shows both and lets the person choose.

It does not trade, pay bills, sync, or serve several people at once.

## The ledger

One table of transactions, one row per event, with a type such as `BUY`, `DIVIDEND`, `DEPOSIT` or `MATURITY`. What the signs mean is written once,
at `TRANSACTION_TYPES` in `src/core/model/enums.ts`. Everything else, such as holdings, lots, returns and net worth, is worked out from it and can be
thrown away and made again.

- **Accounts** are where things are held; **instruments** are what is held, known by ISIN, exchange symbol or a price source's own id.
- **Lots** are first in, first out, per instrument and account, as Indian tax law has it. Moving a holding between accounts carries its lots along:
  a transfer is never a sale.
- **Transfer links** pair the two sides of money moved between a person's own accounts, so it is neither income nor spending.
- **Checkpoints** are balances and holdings a statement printed. The ledger is compared with them, never bent to them silently.
- **Decisions** are what a person did in the app: created an account, confirmed a pair, answered a question. Each is written to a journal before it
  applies, and can be saved to a setup file and replayed over the same statements. One Save is one decision: a form that makes two things (an option
  grant and its fair value, a property and its account, share and value) saves both or neither. While a decision is applied, by a click or a
  replay, each row it writes is noted as it was in the same transaction (`decision_undo`, empty otherwise). A step that fails takes back the
  others, and only the decision's own: what a price refresh wrote meanwhile stays. So saving again after an error starts from what was there
  before, and never makes a second. An app that closed in the middle takes back what was written when it opens, and applies the decision. Where
  taking back fails too (a full disk) the app says so, and nothing else is written to the ledger until it is done.

## Importing

```
file → which reader? → rows → known accounts and instruments → already here? → preview → save → match up → check
```

- **A reader** takes a file and returns rows. It touches no database and knows no one's name. It recognises a document by what the document prints. A
  file name can add to that where the print alone leaves a doubt.
- **Plain tables** go through the generic importer with a saved column layout. A reader of its own is only for documents with structure, such as a
  consolidated depository statement.
- **PDF tables** are rebuilt from where the words sit on the page: the header line gives the columns, and each later line falls into them.
- **The same row twice is one row.** Overlapping statements are normal. A row is known by its content and, where the statement prints one, its running
  balance.
- **Nothing is dropped quietly.** A line that cannot be read becomes a warning on the preview.
- **After saving**, the matching steps run: transfers between accounts, card bills, deposits, dividends and coupons, fund and pension payments. They use
  references, names, dates and amounts, and must give the same answer in any order of import.

- **What an import records of its file beside its rows** is the days the file covers and, for a card statement, what it prints of the card: its
  name and its rewards (`src/core/importers/cards/facts.ts`). Both are brought up to date in place when a reader learns to read more: the copy
  the import kept is read once more, or the file is met again in its folder, and nothing is imported twice (`src/core/importers/recorded.ts`).
  None of it is what the ledger is built on.

An import cut short by the app closing is finished or undone when it opens next. See [STATE-MACHINES.md](STATE-MACHINES.md).

## Add-ons

A folder in `src/addons/` with an `index.ts` that exports `ADD_ON` is built into the app and adds to what it knows: a reader for one more bank, say, or a
kind of holding with its prices and its guide. No file of the app changes: an add-on fills lists the app reads, before anything reads them. **Property**
ships with the app; Git ignores every other folder there, so each can be a repository of its own.

An add-on runs with everything the app can do, so use only one you have read and trust. How to use or write one: [ADD-ONS.md](ADD-ONS.md).

## What things are worth

| Holding | Value on a day |
|---|---|
| Listed shares and exchange-traded funds | last closing price |
| Mutual funds, NPS | units × published NAV |
| Fixed and recurring deposits | principal grown by the deposit's own compounding rule, up to maturity |
| Bonds | what is still owed plus interest built up since the last coupon |
| EPF, PPF | last statement balance plus contributions since |
| Physical gold | grams × purity × the Indian rate |
| Stock options | current value less strike price, for vested ones only |
| Property, and any asset valued by the person's own estimates | between two estimates, growing steadily; before the first, the first |
| Credit cards | what is owed, as a negative |

A value typed by hand and one worked out by the app are both dated; the newer wins. A price that has stopped updating is named as old.

Prices come from free public sources: exchanges, AMFI and mfapi.in, Yahoo Finance, Frankfurter for
the European Central Bank's rates, and IBJA for gold. They are
kept in the database, so the app works offline.

## Returns

- Returns cover **investment** accounts. Bank and card accounts count in net worth, so salary and groceries never look like gains.
- **XIRR** is the yearly return on your money, counting when it went in. **TWR** ignores when money came and went, for comparing with an index.
- Dividends, interest and coupons usually reach a bank account, not the broker. They are linked back to the holding and count in its return.
- **Realised gain** is from what was sold or redeemed. What an FD or RD pays over what was put in is interest, so it counts as income and never as a
  realised gain. What NPS units had gained when they left (for a charge, another scheme or a withdrawal) is a figure of its own beside it.
- Foreign holdings show their own return and the effect of the exchange rate apart.

## Cash flow, spending and tax

- **Cash flow** is money in from outside less money out, with own transfers, investments and card payments left out. **Spending** breaks the same
  entries down by payee and category; the two always add up to each other.
- What a person says of a name as a payer (Cash flow) and as a payee (Spending) is kept side by side; neither replaces the other. "Your own account
  elsewhere", said on Spending, covers the money sent there, and the money that comes back unless the name is set as pay on Cash flow.
- The lists of known companies and towns follow a written rule, such as companies that trade across India. A single local shop is the person's own to name.
- **Tax** covers capital gains, investment income and estimates. The law sits in dated tables. The rules on capital gains were checked against the
  Acts, the slab rates against the memoranda published with each Budget; what could not be confirmed is marked, and the page says so. Tax documents are compared with
  the ledger, and differences are explained, not corrected.
- **Spending to be reimbursed** (bought for an employer or a client, who pays it back) is said by the owner, of a payee or of one transaction;
  nothing in a statement's line says it. Such a row stays in every total, so Spending still agrees with Cash flow. "Your own" on Spending
  leaves it out from the day it was spent, with what was reimbursed, whenever that came; what was marked less what was reimbursed is what is
  still owed. A credit counts as reimbursed once Cash flow knows it is a reimbursement (its payer pays back, or the one credit is said to be
  one); until then what it paid for is still owed. Spending opens on everything, as Cash flow counts it, until something is marked. A mark
  is kept by the payee's name, the day and the amount as the statement prints them, never by a row's id; money back from the payee and an
  amount in another currency are kept apart from a purchase of the same figure (`src/core/spending/claims.ts`).

## Cards

A page for each credit card says what the card gave and what it cost, read from its statements (`src/core/cards/`). Nobody types anything in, nobody
picks their card from a list, and the page gives no advice.

- **Every figure is one of three kinds, and the page says which under each section.** Printed: a figure a statement prints, added up over the
  statements dated in the days chosen. Added up: the card's own transactions, over the same days. Worked out: what the issuer's published rule
  gives, only where a statement prints nothing of what was earned (below). The three are never added to one another.
- **Money ties to Spending.** Each line of a card (purchases, refunds, charges by kind, charges waived, cashback and reward credits, payments by
  someone else, months with no statement) is made of Spending's items for the account, so the lines add up to what Spending and Cash flow count for
  it, to the paisa. Whether a purchase is to be reimbursed makes no difference: the card earned on it either way.
- **The return in rupees** is money back less charges, each also per ₹100 spent (purchases less refunds). Money back is the cashback and reward
  credits among the card's transactions, plus earnings a statement prints in rupees and pays out elsewhere. Charges are less those waived. A credit
  worded as a waiver, "FSW" for a fuel surcharge among them, comes off the charges.
- **Points are never turned into rupees.** They are counted beside the return, a programme at a time, in the programme's own unit: earned,
  redeemed or transferred, adjusted or lapsed, the latest balance and the day it is of, what will lapse soon, and earned since the card was issued,
  each where printed.
- **What was earned splits** into what is printed beside the statement's transactions and the bonus the programme's table prints. The bonus is the
  total the table prints; its lines are shown exactly as printed under the issuer's own labels, and are added up only where no total is printed,
  which the page marks. Where a statement prints no earned figure but a table total, that total is shown as earned and marked. A statement's
  transactions are those its import brought, or those of the days it says its earned figure is for.
- **The check is shown, not hidden**: on how many statements what is printed beside the transactions and the bonus add up to the earned figure
  printed, with each statement that differs marked and by how much.
- **Every statement stays listed.** A statement that prints nothing for a programme is in that programme's table without figures, and the page
  counts such statements. A reader leaves unread a block that is not as it expects, and this is the only sign of it.
- **A balance is not earnings.** Where no statement of a card prints what a programme earned, its balances are listed by day with how each moved,
  worded as a balance that moved.
- **Where it earned**, for a card whose statements print a figure beside each purchase: by Spending's payee and category, what was spent, what was
  earned and that per ₹100; and the purchases that earned nothing. Only statements that print such figures are counted, so that a statement in a
  layout that prints none does not read as purchases that earned nothing.
- **What a card's statements print** is said at the top of its page: a figure beside each purchase, a summary only, a balance only, nothing, or not
  read yet, when no import of the card recorded it. Importing the statements again from their folder records it and duplicates nothing.
- **Cashback and waivers a statement prints as totals** are shown beside the card's money and never added to it: the credits they stand for are
  among the card's transactions.
- Two files of one statement are one statement. A figure leads to its transactions, and a statement's line to its import.

### Points worked out from an issuer's published rule

Some issuers print nothing of what a card earned on its statements and show it only behind a login. For those, the app ships the rule the issuer
publishes (`src/core/cards/rules/`, one file an issuer; its README says how an entry is written) and works the points out.

- **A rule is the issuer's own published terms as data**: the card's name as its statements print it, the programme, a base rate (points for every
  whole number of rupees of a purchase), the kinds of purchase the issuer treats differently (their own rate, a limit for a calendar month, or
  nothing), a multiple for purchases in another currency, the days each version held for, and the document it is from with the day it was read. A
  rule covers every card of the document it is read from that the app can tell apart, never only the cards somebody happens to hold.
- **A card is known by its statement.** The rule used is the one of the account's issuer whose name is the whole name the statement prints. A
  statement that names no card, or one there is no rule for, is not worked out.
- **Printed always wins.** A statement that prints what was earned (beside its purchases, in a summary, or as cashback given) is never worked out. A
  balance alone says nothing of what was earned, so such a statement is.
- **Each purchase is counted on its own**, as Spending counts it: whole lots of rupees earn, what is left over earns nothing, and a refund takes
  off what the same amount would have earned. Charges, cash and bill payments are no purchases. A month's limit counts every purchase of the
  calendar month, whichever days are asked for. A purchase is under the rule version of its own day.
- **The kind of a purchase is the app's reading** (`rules/classes.ts`): insurance is what Spending files under Insurance; fuel is a fuel seller
  among fuel, cabs and commute; electricity, water and gas are told from the rest of bills and recharges. An issuer goes by the merchant's
  category code, which statements seldom print, so the page lists the purchases the rule gave nothing for, by why, and filing a payee elsewhere on
  the Spending page moves them.
- **The page says it is worked out, by which rule, and what is left out**: the rule is shown line by line with its source and the day it was
  read; bonus points for reaching a spend, offers and instalment purchases are not counted, so the figure can be less than what was earned; and
  the rule is the one published now, which may have differed in earlier years.
- Nothing worked out is stored: it is derived each time from the transactions and the rules the app ships, so a corrected rule in a later version
  changes the figure, and importing everything again gives the same answer.

## Locking and safety

- One thing writes to the ledger at a time. The order is always: price refresh, then ledger lock, then decision journal. The ledger lock cannot be taken twice by the
  same work.
- With App lock on, the database (SQLCipher), the kept statements and working copies are encrypted under a random key, which the password or Touch ID unlocks.
- The check for a new version is off until it is turned on, and then asks GitHub at most once a day. The app downloads nothing itself. The page it opens
  is built from the app's own repository and a checked version number, never from the answer. The switch belongs to the computer, like Hide
  figures: backups, setup files and rebuilds leave it out, and deleting all data does not change it.
- Statement passwords, if saved, live in the system's password store (the Keychain, Windows Credential Manager, the Linux keyring) and are
  read only when needed.
- One copy of the app has the data open at a time. Before it reads anything, a copy takes the system's exclusive lock on `open.lock` in the
  app's folder and keeps it while it runs. The system lets go of it when the process ends, also after a crash. No restore and no delete
  removes the file. A second copy opens nothing, says that Kantha is already open, and can only close itself. On a disk that has no such
  locks the app opens without one. Tested in `src-tauri/src/vault_tests.rs`.
- A Linux desktop may have no keyring. Only then, and only with App lock on, they are in `statement-passwords.sealed` in the app's folder,
  encrypted under a key of its own drawn from the lock's random key. The rules, tested in `src-tauri/src/secrets.rs`:
  - "No keyring" is the message bus saying so: there is no session bus, or nothing on it is or can start `org.freedesktop.secrets`. A keyring
    that was installed and never set up counts as none too: it has no default collection, so nothing can be saved in it. One that
    is locked, refuses or fails is an error on screen, never a reason to put anything in the file.
  - The check has a time limit, for a bus may take a connection and never answer. A keyring may also wait for the person to answer a window
    of its own. After three seconds the app offers to go on without it; the wait holds up nothing else.
  - A new App lock password keeps the file. Turning App lock off deletes it, and so does deleting all data from the lock screen, since its key
    goes with the lock. "Delete all data" in Settings leaves it, as it leaves the system's store.
  - A file that cannot be opened (damaged, or under the lock the app had before a restore) is never written over. It goes only when the
    person chooses to forget it.
  - Once there is a keyring, what the file holds is put there and read back, and then the file is deleted. While that does not
    work, the file stays and still opens statements, the card in Settings says why, and nothing is added or removed.
  - It is in no backup, unlocked copy, setup file, journal or results file.

## The screens

- No page says "nothing here" while it is still loading, or when loading failed.
- A window that is saving cannot be closed; if saving fails, what was typed stays.
- Every page reached from another has a way back: a line that stays above the page names the page it goes back to (`src/app/WayBack.tsx`;
  Cmd+[ and Cmd+] on a Mac). Back leaves the page: a page that only changed its own query is one page. The one exception is a jump a page
  makes within itself for the reader (a Tax panel's button that opens another tab): that is a stop, and Back returns to the tab left. The way
  back outlives the window being loaded again (the app locking itself).
- A page come back to is as it was left: its period, filters, opened rows and scroll (`useViewState` in `src/app/viewState.ts`, for what a page
  shows, never for what is being typed into a form). A page opened from the menu starts fresh, the page on screen too. What was kept is
  forgotten when the data is replaced (a restore, a rebuild, all of it deleted).
- A figure, a name or a warning leads to what it is about. A name of an account or a holding opens its transactions; a transaction leads to
  its account, its holding, the other side of its transfer and the import it came from; an item that needs attention opens the page where it
  is put right, on its row. Transactions opened this way always says what it is showing, with a way to show everything
  (`TransactionsRowsState`).
- A page asked to land on a row scrolls it into view and marks it for a moment, once: coming back to that page later is to where the reader
  left it, not to the row again (`src/app/focusRow.ts`). A row that would be hidden (a closed FD, a list cut at its first rows) is shown.
- A page opened on part of its list (Reconcile on one source's items) says so in a line that also shows everything.
- Leaving a page with unfinished work on it (an import picked and not yet imported) asks first (`useAskBeforeLeaving`).
- Long work says what it is at in a window over the page, with a bar where its end is known, and never holds up the window.
- Dates read `24 Dec 2026`; rupees are grouped in lakhs and crores. Words are those an Indian bank's app would use.
- The online demo (`npm run build:demo`, `src/demo/`) is the same screens on the sample data, which always ends today. It makes no request beyond its own
  files, takes no statements and keeps nothing. None of it is in the desktop build.
- `?data=worst` on the development server shows long names, tiny and huge amounts, and one of each kind of trouble. Look at a changed page there too.
