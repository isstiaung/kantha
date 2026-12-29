# Contributing

Pull requests are welcome. For anything larger than a fix, open an issue first so we can agree on the approach.

## Never share real financial data

This matters more than any other rule here.

- Do not attach or paste a real statement, export, screenshot, database or setup file, in an issue, a pull request or a test. Not a
  "cleaned" one either: amounts and dates identify people too.
- Fixtures and tests use **invented** values. Copy the *layout* of a statement (headings, columns, date format, how lines wrap), then
  make up every name, number, date and amount.
- The same goes for comments and commit messages.

To show the layout of a file the app cannot read, `scripts/statement-dump.sh` writes a masked copy on your own Mac. It masks names
and long numbers but keeps amounts, so use it to work from, never to share.

## Setting up

You need Node 22, Rust (through [rustup](https://rustup.rs)) and, on a Mac, the Xcode command-line tools. For Windows and Linux see
[what Tauri needs](https://tauri.app/start/prerequisites/); Windows also needs Perl, such as [Strawberry Perl](https://strawberryperl.com).

```sh
npm install
npm run dev          # the app in a browser, on made-up data, nothing saved
npm run tauri dev    # the desktop app
npm test
npm run typecheck
```

`npm run dev` is enough for most work on pages. Add `?data=worst`, `demo`, `many`, `one` or `empty` to the address to switch the sample data.

## House rules

- Money and quantities are `Decimal` in code and text in SQLite. Never summed in SQL. A JavaScript number is only for what is an estimate or a drawing anyway (a projection, a yield, a rate of return, a chart), and for the cells of an exported workbook.
- `src/core/` imports nothing from Tauri or the browser, so all of it runs in tests.
- Every fix is a general rule with a test, never a special case for one person's data.
- Everything must come back the same when someone deletes their data and imports the same files again.
- Text people see lives in `src/strings/en/`, but for a reader's notes on a file, which are in the reader. See [src/strings/README.md](src/strings/README.md).
- To change the database, edit `src/core/db/schema.ts`, then run `npm run db:generate -- --name what-changed`. Never edit `drizzle/` by hand.
- A new reader for a statement needs a fixture and a test of everything it reads. [docs/DESIGN.md](docs/DESIGN.md) explains how readers work.
- Something only you need can go in an add-on, built into your own copy of the app: see Add-ons in [docs/DESIGN.md](docs/DESIGN.md). Property is
  one that ships with the app, and shows how.

## Making a release

Set the new version in `src-tauri/tauri.conf.json`, `src-tauri/Cargo.toml` and `package.json`, and run `cargo check` in `src-tauri`, which puts it in
`Cargo.lock` too. Merge it, then push a tag of the same name (`git tag v0.2.0 && git push origin v0.2.0`). GitHub builds the app, installs and opens it on a Mac, on Windows and on Linux, and publishes it if all three work.

## Licence

By contributing you agree that your work is licensed under the [MIT licence](LICENSE).
