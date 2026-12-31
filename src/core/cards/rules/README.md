# Card rules

What a card's issuer publishes about what the card earns, written as data. The Cards pages use a rule only where a card's
statements print nothing of what was earned; a figure a statement prints is always shown as printed, and a rule is never used
beside it. docs/DESIGN.md ("Points worked out from an issuer's published rule") says how a rule is applied.

## Adding a card

1. Find the issuer's own document that states the earn rate: its terms and conditions or its "most important terms", not a
   review site. Add every card of that document the app can tell apart, not only one.
2. Add an entry to the issuer's file here (`amex.ts`), or make a new file for a new issuer and add its list to `CARD_RULES`
   in `index.ts`.
3. Run `npx vitest run src/core/cards`. `rules.test.ts` checks every entry: it names a source and the day it was read, its
   versions follow one another without overlapping, and no card's name leads to two rules.

## What an entry says

```ts
{
  issuer: "American Express",          // the issuer as the app names it on the card's account (the reader's institution)
  names: ["Platinum Card"],            // the card's name exactly as its statements print it, in every form met
  programme: "Membership Rewards",     // the programme, as the issuer names it
  source: { title, url, checked },     // the issuer's document, and the day you read it (YYYY-MM-DD)
  rules: [                             // one version a span of days, oldest first
    {
      from: "2025-06-12",              // the first day it held for; leave out where the document gives none
      to: "2026-03-31",                // the last day; leave out while it is in force
      base: { points: 1, per: 50 },    // points for every whole 50 rupees of a purchase
      classes: {                       // only the kinds the issuer treats differently
        fuel: null,                    // earns nothing
        utilities: { points: 1, per: 50, capAMonth: 10000 }, // its own rate, with a limit for a calendar month
      },
      overseasTimes: 3,                // a purchase in another currency earns its rate times this
    },
  ],
}
```

- **The name decides.** A rule is used for a statement whose issuer and whole printed card name are the entry's, compared
  without marks (®, ™, ℠), capitals and spacing. The name is what the statement's reader records as the card's product: see
  the reader's test for the form it takes.
- **When the issuer changes its rule**, end the current version with `to` and add a new one with `from`. Never edit the old
  version's figures: purchases of those days were earned under them.
- **Kinds of purchase** are the ones in `EARN_CLASSES` (`types.ts`), read by `classes.ts` from how Spending files the payee.
  A kind the issuer names that the app cannot tell from a statement (a wholesaler, a wallet top-up) is not added as a class
  on a guess: leave the card out, or leave that kind at the base rate and say so in a comment above the entry.
- **Leave out what is not a rate on a purchase**: bonuses for reaching a spend, offers, welcome points. The pages say these
  are not counted.
- A rule is the issuer's published figure. Never fit one to what a person's own balance shows.
