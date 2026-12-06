# Recurring contribution mistakes

These issues came from months of DeskcommCRM pull request triage. Arcanex Voice has a rule for each.

| No. | What happened in DeskcommCRM | Arcanex Voice safeguard | What to do |
|---|---|---|---|
| 1 | Concurrent PRs chose the same sequential migration number. Migrations were renumbered 11 times in two months | Timestamped migrations, `migrations-are-timestamped-and-unique`, and the `pre-commit` hook | Use `db/migrations/$(date -u +%Y%m%dT%H%M%S)_o_que_muda.sql` as a filename pattern. Maintainers resolve collisions with open PRs |
| 2 | A separate schema baseline diverged from migrations | CI upgrades a populated database from the previous release using the same schema path | Leave published migrations untouched. New migrations must handle existing data. Correct the data before adding a constraint |
| 3 | New components collided in a central index | Directory discovery and `one-file-per-piece` | Add one file for a tool, engine, or routine. If an index needs changing, stop and check the pattern |
| 4 | Queries missing the company filter leaked data across companies | `withOrg`, `no-raw-sql-outside-core`, and `every-table-has-organization-id` | Use `ctx.q` or `withOrg`. Add `organization_id uuid not null` to a new table |
| 5 | A feature broke existing installations until someone added an environment variable over SSH | `env-vars-have-defaults` | Store operator configuration in `settings` and expose it in the panel. New required environment variables need a default in `loadConfig` |
| 6 | A handwritten changelog entry nearly published a release when a PR merged | Fragments in `.changes/` and an automatically calculated version | Leave `CHANGELOG.md` alone. Write a fragment or submit the PR without one |
| 7 | PRs from a fork's `main` carried branding, `.env`, and settings specific to the contributor's installation | `pre-push` hook and preflight | Create a named branch, for example `git switch -c fix/describe-the-fix origin/main` |
| 8 | Contributors closed their own PRs because they thought the destination was wrong. This happened six times, once losing a real fix | Automatic welcome and PR template | Keep the PR open. Workflows waiting for approval on a first PR are expected |
| 9 | Good PRs failed because tests used the real clock, fixed ports, the host time zone, or accumulated `main` state | Test with an injected `Clock` and port `0`. PR checks measure the diff, and job summaries identify the likely cause | Read the summary first. Keep direct clock reads out of tests |
| 10 | Behavior changed without a test, or a test passed without the fix | Failing control in Step 5 | Remove the fix, count the failures, restore, and record the result in the PR |
| 11 | Portuguese copy written directly into a component reached users of other languages | `ui-text-lives-in-dictionaries` | Put interface text in `apps/panel/src/i18n/<locale>/<feature>.ts` for all three languages |
| 12 | A screen saved a setting the engine never read | System integration requires a caller and consumer for every component | Cite the file that reads the setting written by the screen |
| 13 | Secrets and real personal data reached the repository | Hook and CI scans | Use invented data. If a real key leaks, revoke it first |
| 14 | A `root@server` author email hid the work from the contributor's profile | Authorship check in Step 8 | Set `git config user.email "<your account email>"` before committing |
| 15 | A product rule was changed in code for one use case | `GOVERNANCE.md` | Ask in the issue and state the default if nobody responds |
| 16 | A change worked on new installations but broke existing data | Upgrade check in the `db` job | Account for existing installations. If the upgrade requires action, use `impact: operator_action` and `## Action required` |
| 17 | A partial suite was reported as passing | The same sequence runs in `pnpm verify` and CI | Run all of `pnpm verify` and share the summary |

## Issues the contributor does not have to fix

- Workflows waiting for approval on a first PR.
- Jobs canceled by a later push.
- Failure to install dependencies, pull a base image, or start the job's database.
- A missing release fragment, conflict with `main`, or timestamp collision with an open PR.
