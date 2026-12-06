# Run database, simulated-call, and browser tests locally

`pnpm verify` needs Node and pnpm. The remaining suites have the requirements below. Check
the root `package.json` and `.github/workflows/ci.yml` for the current commands.

| Command | What it runs | Requires | CI job |
|---|---|---|---|
| `pnpm test:db` | All `*.db.test.ts` tests against migrated Postgres | Docker or a separate Postgres 17 database | `db` |
| `pnpm demo` | A simulated call from start to finish, with its timeline | The same database as `test:db` | `simulated-call` via `apps/voice/src/simulated-call.db.test.ts` |
| `pnpm test:e2e` | Browser tests from `apps/panel/test/e2e` in Chromium | A running test panel and Playwright's Chromium | `install`, against the installation it started |

## If you cannot run a check

You can open the PR without running a suite locally if you lack Docker, a place to run a panel,
or time. In the PR's **Not measured** section, name the exact command and why you skipped it.
For example, "I did not run `pnpm test:db` because Docker is unavailable." CI runs all three.

## Test database

### Docker

```bash
pnpm test:db
```

With no variables set, `test:db` starts disposable Postgres 17, applies migrations, runs tests,
and removes the container. See `scripts/test-db-setup.ts`. Each execution gets a distinct
container name so concurrent suites can run independently.

For one file, use `pnpm vitest run --project db <path>.db.test.ts`.

### Reuse a database across runs

Keep the container up while repeating the suite to avoid startup time.

```bash
pnpm db:test:up                      # prints the owner URL using an available port
export TEST_DATABASE_URL=<a URL que ele imprimiu>
pnpm test:db                         # rerun as needed
pnpm db:test:down                    # when finished
```

With only `TEST_DATABASE_URL` set, setup treats it as the owner URL. It sets test passwords for
`deskvoice_app` and `deskvoice_system` and derives `TEST_SYSTEM_DATABASE_URL` and
`TEST_MIGRATION_DATABASE_URL`. Set all three to use them as supplied.

### Without Docker

`TEST_DATABASE_URL` can point to your own disposable Postgres 17 database. Migrations run
against it, and tests create and delete data. Start it in a temporary directory using Step 1
of the disposable panel recipe, then create an empty database.

```bash
TEST_DATABASE_URL=postgres://postgres@127.0.0.1:<port>/<database> pnpm test:db
```

Keep the database for a live installation out of this workflow.

## Simulated call

```bash
pnpm demo
```

The demo uses the same disposable database and `TEST_DATABASE_URL` behavior as `test:db`.
It runs a call and prints the timeline the panel would show. It needs no trunk, AI key, or Asterisk.
CI checks this path with
`pnpm vitest run --project db apps/voice/src/simulated-call.db.test.ts`.

## Browser tests

`apps/panel/test/e2e` covers sign-in, configuration, call simulation, invitations, and
confirmation before deletion. Tests create data in an already running panel. Use a disposable
test installation.

Configure these variables from `apps/panel/test/e2e/playwright.config.ts`.

- `DESKVOICE_E2E_URL` is the panel URL and defaults to `http://127.0.0.1:3080`.
- `DESKVOICE_E2E_EMAIL` and `DESKVOICE_E2E_PASSWORD` are the test owner credentials.
  Supply them as variables and keep them out of files.

Install Playwright's Chromium once per machine.

```bash
pnpm --filter ./apps/panel exec playwright install --only-shell chromium
```

### Disposable panel without Docker

Use Postgres 17 from Homebrew in a temporary directory. Choose unused ports and create
disposable secrets.

1. Initialize `initdb -D <tmp>/pg -U postgres --auth=trust --no-locale`. Add
   `lc_messages = 'C'` to `postgresql.conf`. Start with
   `pg_ctl -D <tmp>/pg -o "-p <port> -k '' -c listen_addresses=127.0.0.1" start` and create the
   database with `createdb`.
2. Set `MIGRATION_DATABASE_URL=postgres://postgres@127.0.0.1:<port>/<database>`,
   `APP_DB_PASSWORD`, and `SYSTEM_DB_PASSWORD`. Run
   `pnpm --filter @deskvoice/routines run migrate`.
3. Set `DATABASE_URL` and `SYSTEM_DATABASE_URL` for `deskvoice_app` and `deskvoice_system`.
   Set `DESKVOICE_SECRET_KEY` with `openssl rand -hex 32`. Set `ARI_PASSWORD`,
   `INTERNAL_TOKEN`, and `WAHA_API_KEY` (any test value so the WhatsApp panel shows the
   expected state). Set `PUBLIC_URL` and `VOICE_INTERNAL_URL`, use free ports for
   `VOICE_INTERNAL_PORT`, `VOICE_WEB_PORT`, and `AUDIOSOCKET_PORT`, and set
   `ASTERISK_TRUNKS_FILE` inside the temporary directory.
4. Create the owner with
   `printf '%s' "$DESKVOICE_E2E_PASSWORD" | pnpm --filter @deskvoice/routines run create-owner -- --email "$DESKVOICE_E2E_EMAIL" --name "Test Owner" --organization "Test Company" --password-stdin`.
5. Start voice with `pnpm --filter @deskvoice/voice start`. It retries the Asterisk connection
   if unavailable, and the simulated call still works.
6. Build the panel with `pnpm --filter ./apps/panel build`. From `apps/panel`, run
   `npx next start -H 127.0.0.1 -p <port>`. In the November 12, 2026 run, `next dev` repeatedly
   reloaded pages and caused the test failures.
7. Install Chromium if needed with
   `pnpm --filter ./apps/panel exec playwright install --only-shell chromium`.
8. Run `DESKVOICE_E2E_URL=http://127.0.0.1:<port> pnpm test:e2e` with the owner email and
   password from Step 4.

Stop the processes afterward, including Postgres with `pg_ctl -D <tmp>/pg stop`, and remove
the temporary directory.

### Investigate a browser test failure

- Find the trace under `apps/panel/test/e2e/test-results/` and use
  `pnpm --filter ./apps/panel exec playwright show-trace <file>`.
- In CI, download the `testes-de-tela` artifact from the `install` job for the report, traces, and
  screenshots.
- The Settings test assumes an installer-generated `WAHA_API_KEY`. Without it, WhatsApp
  appears unavailable instead of uninstalled and the test fails.
