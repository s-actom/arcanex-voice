<a name="doutrina-das-cercas"></a>

# Repository checks

<a name="o-que-é-uma-cerca"></a>

## What the repository checks enforce

A repository check, called a fence in the code, enforces a structural rule. Ordinary tests check
what the product does. Fences check whether every table has an organization, environment
variables have defaults, and documentation links point to existing files.

Each check has its own file in `fences/`. Run them with `pnpm fences`. They also run in
`pnpm verify` and CI.

<a name="toda-cerca-tem-dono-motivo-e-data-de-revisão"></a>

## Every check has an owner, reason, and review date

Each file starts with three comment fields:

- **Owner** answers for false failures and decides whether to keep the check.
- **Reason** identifies the actual failure the check prevents, in a sentence a new contributor can understand.
- **Review date** tells the owner when to check whether the reason still applies.

Use the fields that the `fences-have-owner-and-review-date` check parses.

<a name="por-quê"></a>

### Why include ownership

DeskcommCRM had checks that still failed otherwise valid PRs after the original failure had
become impossible. Nobody removed them because the original reason and decision maker were
unclear. Recording both makes it possible to review and retire old checks.

<a name="a-revisão"></a>

### Reviewing a check

On the review date, the owner records the decision in the check's header:

| Situation | Action |
|---|---|
| The reason still applies | Set the next review date |
| The reason changed | Update the check and its reason |
| The reason no longer applies | Remove the check |

<a name="check-de-pr-só-mede-o-diff"></a>

## PR checks measure the diff

DeskcommCRM had valid PRs go red because of files unrelated to the change, clock-dependent tests,
or several PRs pushing the repository over a cumulative threshold. Contributors could not tell
whether they had caused a failure and sometimes spent hours trying to fix someone else's change.

1. Run checks of cumulative state, such as total size or warning count, on `main`. Maintainers
   fix red runs on `main` without blocking unrelated contributions.
2. Each CI job states whether its failure came from the PR or another cause.
3. Inject a clock, use port `0`, and avoid depending on the machine time zone. Fix a flaky test
   before relying on its result.

<a name="as-cercas-da-fundação"></a>

## Foundation checks

| Check | Rule |
|---|---|
| `every-table-has-organization-id` | Every product table belongs to an organization. See [data isolation](isolamento.md) |
| `migrations-are-timestamped-and-unique` | Migration filenames have unique timestamps. See [one schema path](um-caminho-de-schema.md) |
| `migrations-come-after-the-last-release` | Unreleased migrations use a timestamp greater than the highest timestamp in the last `vX.Y.Z` tag. The check explains a missing tag when running locally, such as in a shallow clone or a fork, and fails if `GITHUB_ACTIONS` is set |
| `env-vars-have-defaults` | New environment variable values have defaults or come from the installer |
| `no-raw-sql-outside-core` | SQL stays in `packages/core` |
| `no-conflict-markers` | Check for merge conflict markers left in files |
| `workflows-declare-permissions` | Every workflow declares its permissions |
| `skills-mirror-is-in-sync` | `.claude/skills` matches `.agents/skills` |
| `docs-point-to-existing-files` | Relative documentation links resolve to existing files |
| `fences-have-owner-and-review-date` | Each check records its owner, reason, and review date |
| `ui-text-lives-in-dictionaries` | Interface text stays in dictionaries |
| `release-fragments-are-valid` | Release fragments follow the format. See [versioning](versionamento.md) |
| `released-fragments-do-not-return` | Published titles in `CHANGELOG.md` cannot return as release fragments |
| `moved-notice-leaves-after-one-version` | A moved-section notice appears only in the release that shipped the move. The check identifies it by the fragment title in `CHANGELOG.md`. See [configuration center design, part 7](../specs/2026-11-20-central-de-configuracao.md) |
| `one-file-per-piece` | Tools, engines, and routines have no shared index. See [one file per component](um-arquivo-por-peca.md) |
| `workflows-cancel-superseded-runs` | A new CI run cancels the previous run for the same PR |
| `welcome-does-not-checkout` | The welcome workflow has repository permissions and must never check out fork code |
| `third-party-images-are-pinned` | Pin digest for third-party images in production Compose (database, Asterisk, Caddy), `Dockerfile` bases (`FROM`), and CI job `services` and `container` sections |
| `logs-have-a-ceiling` | The production Compose logging configuration has `max-size` and `max-file`. Asterisk mounts the kit's `logger.conf` and logs to standard output only |
| `image-name-has-one-source` | Compose, installation, and release tools read image URLs from `deploy/images.env`. An installation version is a number |
| `every-workspace-is-typechecked` | Root `pnpm typecheck` includes every workspace, including tests. The check resolves the root and called package tsconfigs and fails on omitted `src/**/*.ts(x)` files. Scripts accept only `tsc -p <tsconfig>` and `pnpm --filter ./<package> typecheck`, joined with `&&` |

See `fences/` for the current inventory.

<a name="quando-criar-uma-cerca"></a>

## When to add a check

Add a check for a problem that happened in this project or DeskcommCRM, that can be detected
mechanically from the files, and whose failure message can tell the contributor what to do.
For rules that require judgment, add a human review item to [`AGENTS.md`](../../AGENTS.md).

<a name="cerca-que-falha-de-vez-em-quando"></a>

## Investigate intermittent failures

Use `scripts/fence-soak.sh` to capture a failing run. It runs the checks repeatedly, 40 times by
default, with a CPU-intensive command running in parallel. It writes the full output of failed
rounds.

```bash
# Run 40 rounds with pnpm typecheck in parallel.
bash scripts/fence-soak.sh

# Run more rounds for a rare failure.
bash scripts/fence-soak.sh 120
```

Find the output in `${TMPDIR:-/tmp}/fence-soak/<timestamp>/`:

| File | Contents |
|---|---|
| `falhas/rodada-N.log` | Full output for a failing round, including the test name. Attach it to the issue |
| `falhas/rodada-N.ambiente.txt` | Load, memory, HEAD, worktree status, and processes from that round |
| `resumo.txt` | Rounds, failures, and minimum, median, and maximum run times |

On 4 vCPUs with type checking in parallel, rounds took about 4 seconds and 120 rounds took 11
minutes. The script writes outside the repository so repository-wide scans do not read earlier
logs. CI runs the fences once as part of `pnpm verify`. Use the loop when investigating locally.

Use the first failed round to find dependencies on clock, port, temporary files, run order, or
a concurrent filesystem change. Changing `testTimeout` or marking a check `skip` only hides the
symptom. Show that the repaired check fails on a deliberately broken case in a disposable copy.

<a name="quando-uma-cerca-reprova-o-seu-pr"></a>

## When a check fails on your PR

1. Read the failure message for the next action.
2. If the check is wrong or failing on an unrelated file, explain in the PR and tag the check's owner.
3. Ask the owner about any exception. Record the reason and review date the same way as for the check.
