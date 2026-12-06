# Read the preflight report

`scripts/preflight.sh` reports what each item measures. Follow its current output if this
reference and the script disagree. Items below are in script order.

```bash
git fetch origin            # on a fork: git fetch upstream
bash .agents/skills/deskvoice-contribuir/scripts/preflight.sh
```

The script does not change anything and always exits with 0. Output lines begin with `ok`,
`WARNING`, or `-` (information). Run the command on the following `$ …` line to
verify a result yourself.

## Baseline

The script compares the branch with `upstream/main` if present or `origin/main` otherwise.
On a fork, use the project repository's baseline. The fork's `main` may be behind.

| Output | Meaning | Action |
|---|---|---|
| `NOT MEASURED: run this command from an Arcanex Voice checkout.` | The current directory is outside a Git repository | Change to the clone |
| `NOT MEASURED: missing origin/main in this checkout.` (or `upstream/main`) | The remote branch has never been fetched | Run `git fetch origin` or `git fetch upstream` |
| `NOT MEASURED: this branch has no common ancestor with …` | The branch started from unrelated history | Start with `git switch -c <branch> origin/main` and move the work |

These cases report that the baseline could not be measured.

## 1. Branch

- `current branch is 'main'` means the branch needs a name before opening a PR. A fork's `main`
  can contain private installation changes. Use `git switch -c fix/describe-the-fix`.
- `N commit(s) behind origin/main` means CI tested the preview at the time of the last push.
  It does not rerun as `main` advances, and it cannot run a conflicting preview. Use
  `git merge origin/main` and avoid `reset --hard` and `push --force`.
- `files also changed on main may conflict` identifies overlapping changes. Merge now and read both
  sides of any conflict. Rerun `pnpm verify` and commit the resolution.

## 2. Secrets in the diff

Preflight checks the branch commits and uncommitted changes. It excludes repository-check
fixtures because they include deliberate examples of invalid input.

- `new line(s) match a secret format` means a new line looks like a private key, cloud
  key, AI key, or GitHub or Slack token. Revoke a real secret at the provider first. A later
  deletion does not remove it from Git history. Replace an example with a value that does
  not resemble a key, such as `"example-value"`. Operators enter keys in the panel and the
  database stores them encrypted.
- `Gitleaks found a match in branch commits` is a finding the CI `secrets` job will reject.
  Run the printed command to locate it. If Gitleaks is unavailable locally, CI performs the
  full scan.
- `environment file in the diff` means an environment file was added. Keep installer-generated
  secrets in `.env` out of Git. `.env.example` can be committed. Unstage an environment file
  from tracking with `git rm --cached <file>`.

The `pre-commit` hook catches the same secret formats and `.env` when committing. See
[Install the hooks](../SKILL.md#step-2-install-the-hooks-once-per-clone). Preflight also covers
work committed before installing the hooks.

## 3. Console calls

`new line(s) use console.*` flags output that `pnpm lint` rejects. Record call activity
on the timeline using `recordEvent`. Command-line scripts use `process.stdout.write`.

## 4. New environment variables

`variable(s) missing from fences/env-allowlist.ts` means a new environment read is not on the list.
Put operator configuration in `settings` and expose it in the panel. Environment variables are
for installation startup, such as database addresses, ports, and installer-generated secrets.
Add them to `fences/env-allowlist.ts` as `generated` if the installer generates the value or
`default` if the installation can start without it. See `deskvoice-doutrina` for the rule.

Preflight scans new lines under `apps/` and `packages/` for `env.NAME`, `env?.NAME`, and
`env["NAME"]`. Other forms are covered by `env-vars-have-defaults` in `pnpm fences`.

## 5. Migrations

Put migrations in `db/migrations/YYYYMMDDTHHMMSS_slug.sql`. The timestamp determines the order.

- `is already published on main` means operators may already have run that version. Restore the
  published file and add a forward migration.
- `does not match YYYYMMDDTHHMMSS_slug.sql` means the name is invalid. The slug uses lowercase
  letters, numbers, and underscores. Use
  `git mv <file> "db/migrations/$(date -u +%Y%m%dT%H%M%S)_describe_the_change.sql"`.
- `uses a timestamp already on main` means migration order would be ambiguous. Generate
  a fresh UTC timestamp with `date -u +%Y%m%dT%H%M%S`.
- `ok … (name and timestamp are available on main …)` confirms the name and timestamp against `main`.
  Maintainers handle any collision between open PRs at merge time.

New tables need `organization_id` per `every-table-has-organization-id`. Run `pnpm test:db`
using the [test database instructions](receita-e2e-local.md).

## 6. Release notes

- `CHANGELOG.md is generated from release fragments` means the generated changelog was edited directly. Undo the
  edit and write a [release fragment](../SKILL.md#step-7-write-a-release-fragment).
- `the diff changes the product and has no fragment` means the diff touches `packages/`, `apps/`,
  `db/`, `install/`, or `deploy/` without a fragment. Write one if operators will notice the
  change. If you omit it, the maintainers write it.
- `fragment found` confirms it exists. Run `pnpm release:check` to confirm the format.

## 7. Skills

- `.claude/skills is generated` means the change touches the generated mirror alone.
  Change `.agents/skills` and run `pnpm skills:sync`. `skills-mirror-is-in-sync` checks this.
- `skill changed. Run pnpm skills:sync before committing` is a reminder to include the generated
  mirror. New skills need `agents/openai.yaml` for `skills-have-codex-manifest` and an entry in
  the skill tables in `AGENTS.md`, `.cursor/rules/deskvoice-guias.mdc`, and
  `.agents/rules/deskvoice-guias.md`.

## After preflight

Preflight runs no tests. The last line names the CI checks to run.

```bash
pnpm verify      # lint, type checks, repository checks, and unit tests
pnpm test:db     # for database changes (requires Docker)
```

See the [local test recipe](receita-e2e-local.md) for requirements and unavailable checks.
The reviewer verifies the failing control from Step 5, screen evidence from Step 6, and the
[product rules](../../../../GOVERNANCE.md).
