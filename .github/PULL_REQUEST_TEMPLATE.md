<!--
  A pull request from a fork is the expected way to contribute.
  A maintainer will respond within three business days.
-->

## What this PR changes

<!-- Describe the change in one to three sentences from an Arcanex Voice user's perspective. If it resolves an issue, add Closes #123. -->

## Verification

<!-- Include the commands and what you observed, such as a passing `pnpm verify`, a test that
     fails without the fix, or a screenshot. Mention anything you could not verify. -->

---

### What maintainers handle

Leave any unfinished items below to the maintainers and mention what is pending.

| Item | Maintainer action |
|---|---|
| **Release fragment in `.changes/`** | If it is missing, we write the note for installation owners and credit you. |
| **Conflicts with `main`** | We resolve them and preserve your commits. Keep "Allow edits by maintainers" enabled. |
| **Migration timestamp** | If it conflicts with another PR you could not see, we rename it. |
| **Workflows awaiting approval on a first PR** | GitHub holds these workflows until a maintainer approves them. |

### CI checks

Run `pnpm verify` locally. The required check is `ready`.

- [ ] `pnpm verify` passes (lint, types, fences, and tests)
- [ ] `pnpm test:db` passes if this changes the database

### Manual checks

- [ ] A test fails without this change
- [ ] The call timeline shows what happened, and callers hear a response when something fails
- [ ] Existing installations can use the change without SSH or a new environment variable
- [ ] Any action required for existing installations is described above

<sub>See [AGENTS.md](../AGENTS.md) for the full contribution rules. If you use a coding assistant, ask it for the `deskvoice-contribuir` skill.</sub>
