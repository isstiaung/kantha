# Working on this repo

- Read docs/DESIGN.md before changing behaviour, and update it when a rule it states changes.
- **Never write anyone's real finances into this repo**: not in code, comments, tests, fixtures, docs or commit messages. Fixtures copy a
  statement's layout; every name, number, date and amount in them is invented. Real statements and databases stay outside the repo folder.
- Every fix is a general rule with a test, never a special case for one person's data, and must give the same result when all files are
  imported again from nothing.
- Money and quantities: `Decimal` (decimal.js) in code, TEXT in SQLite, never summed in SQL. Dates are ISO `YYYY-MM-DD` strings.
- Ledger sign conventions live in `src/core/model/enums.ts` (the TRANSACTION_TYPES comment). Keep the engine and the importers consistent with them.
- `src/core/**` stays free of Tauri and DOM imports so it runs under Node in vitest. Tests use `testDb()` from `src/core/db/testing.ts`.
- Schema change: edit `src/core/db/schema.ts`, then `npm run db:generate -- --name <what>` (the `--` matters, npm eats `--name` otherwise).
  Never hand-edit `drizzle/`.
- Every importer has a fixture in `fixtures/` and tests of everything it reads.
- Text people see lives in `src/strings/en/`; read `src/strings/README.md` first.
- Verify with `npm test` and `npm run typecheck`; the Rust side with `cd src-tauri && cargo test`.
