# After opening the pull request

## What to expect

- On your first PR, GitHub may hold workflows until a maintainer approves them. Wait for that
  approval if checks have yet to appear.
- The welcome bot explains the contribution process. The message is automatic.
- A person responds within three business days.

## Required check

Protection for `main` requires `ready`. It passes when the applicable jobs pass. The `changes`
job decides what to run based on changed paths, so a documentation-only PR can skip the database
and image builds.

```bash
gh pr checks <number>            # all checks
gh pr checks <number> --watch    # watch until complete
gh run view <id-do-run> --log-failed
```

## Diagnose failed CI

1. Open the failing job. `ready` only aggregates other results.
2. On the Summary tab, read the likely cause and recommended action. The job says whether the
   failure points to the PR or to project infrastructure.
3. Read the log for the failed step.

| Job | When it runs | Local command |
|---|---|---|
| `verify` | Always | `pnpm verify` |
| `secrets` | Always | `gitleaks git --redact --log-opts="$(git merge-base origin/main HEAD)..HEAD" .` |
| `db` | Code changes | `pnpm test:db` starts and removes a disposable Postgres container. Requires Docker |
| `simulated-call` | Code changes | `pnpm vitest run --project unit apps/voice` |
| `build` | Code changes | `pnpm --filter ./apps/panel build` |
| `images` | Image code changes | `docker build --target panel .`, then repeat for `voice` and `routines` |
| `install` | Installer, deployment, or migration changes | `bash install/test/run.sh` |

If dependency installation, a base-image pull, or the job's Postgres startup fails, ask the
maintainers in the PR to rerun CI. There is one run per PR, and a new push cancels the previous run.

Fix lint, type, repository check, or test failures caused by the change. A repository check's
message describes the fix. Expired reviews reported by `fences-have-owner-and-review-date` are
warnings on PRs and are handled on `main`.

If `secrets` finds a real key, revoke it at the provider before doing anything else. Removing
the commit cannot make a public key private again. Tell the maintainers in the PR so they can
help clean up the branch history.

## Maintainer responsibilities

| Task | What maintainers do |
|---|---|
| Missing `.changes/` fragment | Write it with your credit |
| Conflict with `main` | Resolve it and preserve your commits. If maintainers merge `main` into your branch, run `git pull --no-rebase` before your next push |
| Migration timestamp collision | Rename a migration that collides with another open PR |
| Merge queue | Queue approved PRs for testing against the current `main`. Requeue PRs removed because of a conflict with another PR |
| First-PR workflows | Approve the workflow runs |

## Respond to requested changes

Push new commits to the same branch. Leave the PR open and avoid force-pushing so reviewers can
follow the changes. Reply to each review comment with the change or the reason you left it as is.
