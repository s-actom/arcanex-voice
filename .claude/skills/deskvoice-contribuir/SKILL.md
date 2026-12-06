---
name: deskvoice-contribuir
description: "Prepare changes and pull requests for Arcanex Voice, including branch freshness, migrations, tests, release fragments, and contributor hooks. Use before contributing, committing, resolving conflicts with main, or investigating failed CI checks."
---

# Contribute to Arcanex Voice

Use the same criteria locally that reviewers and CI will apply to the pull request.

## Working rules

- Report findings and let the contributor act on them. Git hooks block costly mistakes
  such as adding a secret to history, pushing to `main`, or colliding migrations.
- Support each claim with the command and observed output. Say which checks you could not run
  and why, such as a database test without Docker.
- Verify that a regression test fails when the fix it guards is removed.

## Step 0. Check the contributor role

```bash
bash .agents/skills/deskvoice-contribuir/scripts/who-am-i.sh
```

- `mantenedor: ...` means the GitHub CLI account has write access to the project repository.
  Use this guide only if the maintainer asks for it by name.
- `contribuidor: ...` means this workflow applies. Read the explanation and whether `origin`
  points to the main repository or a fork.

## Step 1. Check the branch against upstream main

```bash
git fetch origin
B=$(git merge-base origin/main HEAD)
echo "atraso=$(git rev-list --count $B..origin/main) proprios=$(git rev-list --count $B..HEAD)"
```

- Start a branch from the project repository's `origin/main`, for example
  `git switch -c fix/describe-the-fix origin/main`. Keep the fork's `main` out of the PR.
  It may contain changes specific to your installation.
- If the branch is behind, use `git merge origin/main`. Never use `reset --hard` or `push --force`.
- On a fork, `origin` points to your fork. Add the project repository as the baseline with
  `git remote add upstream https://github.com/s-actom/arcanex-voice.git && git fetch upstream`.
- Coding assistants use a disposable worktree outside the main checkout. See the
  [agent operations rule](../../../docs/doctrine/operacao-de-agentes.md).

## Step 2. Install the hooks once per clone

```bash
bash .agents/skills/deskvoice-contribuir/scripts/arm-hooks.sh
```

| Hook | Blocks | Warns about |
|---|---|---|
| `pre-commit` | Recognized key formats, a committed `.env`, migrations outside the `YYYYMMDDTHHMMSS_slug.sql` convention, duplicate timestamps, and edits to published migrations | An empty author email or a machine identity (`root@…`, `@localhost`, `@vps…`, `@srv…`, or `@….local`), which cannot credit the contributor. See `scripts/hooks/warn-identity.sh` |
| `pre-push` | A direct push to `main` | Branches behind `origin/main` |

The script copies hooks from `upstream/main` or `origin/main` into `.git`, so they apply across
branches. Fetch and run it again after hooks change on `main`. The script preserves a custom
`core.hooksPath`. Use `--disarm` to remove its hooks.

## Step 3. Check scope before coding

1. Read the conventions and antipatterns in [AGENTS.md](../../../AGENTS.md) on `origin/main`.
   Use `deskvoice-doutrina` to understand a rule.
2. Find the issue with `gh issue list --search "<topic>"`. Claim an available issue with
   **"pego esta"** before coding. If no issue exists, open one describing the problem. Avoid
   duplicating work on an assigned issue.
3. For a tool, use `deskvoice-ferramenta`. For an engine, use `deskvoice-motor-de-voz`.
   Either addition is one new file, discovered by directory.
4. A change to a product rule for your use case starts as a question in the issue. Use the
   decision format in [GOVERNANCE.md](../../../GOVERNANCE.md).

## Step 4. Run preflight

```bash
git fetch origin
bash .agents/skills/deskvoice-contribuir/scripts/preflight.sh
```

Preflight measures and always exits with 0. It reports whether the branch is behind, which files
both branches changed, secrets in the diff, new `console.log` calls, environment variables missing
from `fences/env-allowlist.ts`, invalid or published migrations, manual changes to
`CHANGELOG.md`, release fragments, and the skill mirror. Read the
[preflight reference](references/pre-voo.md) for what each line means and how to respond.

Run the checks CI runs and read the summary.

```bash
pnpm verify                        # lint, type checks, repository checks, and unit tests
pnpm test:db    # for database changes (requires Docker and starts and removes a disposable Postgres instance)
```

Without Docker, or to rerun against an existing test database, see the
[local end-to-end recipe](references/receita-e2e-local.md). A failed repository check describes
what to fix. Run `pnpm fences` by itself for a quick check.

## Step 5. Prove the regression test can fail

For a behavior change, keep a regression test beside the code (`*.test.ts`, or `*.db.test.ts`
with a real database). Inject a `Clock`, bind to port `0`, and avoid depending on the machine's
time zone.

Commit first so you can restore the working changes, then use a failing control.

1. Undo only the changed line the test protects.
2. Predict which tests will fail and how many.
3. Run `pnpm vitest run --project unit <path>` and compare against the prediction.
4. Restore the product file with `git restore <file>`.

Put the observed failure count and prediction in the PR body.

## Step 6. Check the user journey

For panel changes, start the panel and follow the user's steps. `pnpm verify` does not open a
browser. Attach a screenshot to the PR, in both themes for a style change. Use `pnpm demo` to
populate the timeline without a trunk or an AI key.

For changes on the call path, run `pnpm vitest run --project unit apps/voice`. Check that the
activity appears in the timeline, each failure includes a spoken fallback, and cost is measured.
If you cannot verify a screen, say what you checked and what remains in the PR.

### Browser tests

`apps/panel/test/e2e` covers sign-in, configuration, call simulation, invitations, and confirmations
before deletion. CI runs these tests against the installation it creates in the `install` job.
Run affected tests before the PR. They require a running panel and create data, so use a disposable
test installation. See the [local recipe](references/receita-e2e-local.md) for setup and diagnosis.

Use role and label selectors (`getByRole`, `getByLabel`) with text imported from the English
dictionary. Wait for state and have each test create the data it uses. Verify that a test fails
when its confirmation is removed or when "Saved." appears without saving.

## Step 7. Write a release fragment

If an operator notices the change, add `.changes/<slug>.md`.

```markdown
---
impact: new_capability
section: added
title: Describe what the operator can now do
---

One paragraph for an operator who has never seen the code. Credit: @your-username.
```

- `impact` is `nothing_changes` for a fix, `new_capability` for a new capability, or
  `operator_action` when an update needs operator action. That last value requires
  `## Action required`.
- `section` is `added`, `changed`, or `fixed`.
- Validate with `pnpm release:check`. See the [fragment format](../../../.changes/README.md).
- Leave `CHANGELOG.md` and the version number to release automation.
- If you submit a PR without a fragment, the maintainers write it.

After editing a skill, run `pnpm skills:sync` and include the mirror with the source change.

## Step 8. Open the PR

- Write the title in English using Conventional Commits and describe the user-facing result,
  for example `fix(voice): play a fallback when the engine disconnects`.
- In the body, explain what changes for the user, add `Closes #N`, and report your measurements
  (the `pnpm verify` summary, failing control, and screenshot) and what you could not check.
- Enable "Allow edits by maintainers" so they can fix conflicts or add a fragment. Run
  `git pull --no-rebase` before your next push.
- Check authorship with `git log --format='%an <%ae>' origin/main..HEAD | sort -u`. A commit
  under a machine identity such as `root@server` will not appear on your profile.

```bash
git push -u origin HEAD
gh pr create --repo s-actom/arcanex-voice --fill
```

## Step 9. After opening the PR

Read the [post-PR guide](references/depois-do-pr.md) for what failing CI means and what
maintainers handle. See [recurring mistakes](references/erros-recorrentes.md) for common findings.

## Limits

- Never use `git reset --hard` or `push --force`, or rebase a published commit.
- Leave published migrations untouched. Fix them through a new migration.
- Enable features in the panel. Keep environment-variable workarounds and manual VPS file edits
  out of the operator workflow.
- Keep secrets, real phone numbers, and customer data out of tests, examples, and logs.
- Leave a PR open if your only concern is that a fork PR caused noise. Forks are a contribution path.
