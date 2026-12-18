# Release fragments

Add one Markdown file at `.changes/<slug>.md` for each change an operator will notice. The release
workflow uses those fragments to generate the next `CHANGELOG.md` entry, then removes them.

Separate fragments let contributors work on release notes without editing the same part of the
changelog. The release tool calculates the next version from the latest tag.

<a name="formato"></a>

## Format

```markdown
---
impact: new_capability
section: added
title: Agents can transfer calls to a human
---

The agent can transfer a call to the number configured in the dashboard under Agents. Existing
installations need no changes. Credit: Gonçalo Ferro.
```

| Field | Accepted values | Purpose |
| --- | --- | --- |
| `impact` | `nothing_changes`, `new_capability`, `operator_action` | Tells operators what the upgrade means for an existing installation |
| `section` | `added`, `changed`, `fixed` | Places the entry in the release notes |
| `title` | One sentence | Explains what changed and becomes the bold text at the beginning of the entry |

Write the body as a single paragraph for someone who operates ARCANEX Voice. End it with
`Credit: Gonçalo Ferro.`. Keep headings and file lists out of the paragraph.

<a name="quando-o-operador-precisa-agir"></a>

### When the operator needs to act

Use `impact: operator_action` and an `## Action required` section with explicit instructions.

```markdown
---
impact: operator_action
section: changed
title: Call audio uses a new port range
---

The new audio port range supports more concurrent calls. Credit: Gonçalo Ferro.

## Action required

Open UDP ports 10000 through 10400 on the VPS firewall before upgrading. Calls can connect without
audio while those ports are blocked.
```

Only `operator_action` fragments can include this section. The parser still accepts the legacy
markers `## Requer atenção` and `Crédito:` so open contributions can be processed.

<a name="a-régua-da-versão"></a>

## Version calculation

| Impact | Version change |
| --- | --- |
| `nothing_changes` | Patch |
| `new_capability` | Minor |
| `operator_action` | Minor, with an action notice in the release notes |

The largest change determines the next version. A major release requires the project owner's
explicit decision through `--major`. An operator action notice appears at the top of the notes
and in the release title regardless of the version increment.

<a name="comandos"></a>

## Commands

```bash
pnpm release:check                              # Validate fragments and preview the next version.
pnpm exec tsx scripts/release.ts cut            # Maintainers: generate the changelog and remove included fragments.
pnpm exec tsx scripts/release.ts cut --major    # Requires the project owner's decision.
```

`pnpm verify` runs `fences/release-fragments-are-valid.test.ts` to validate fragments and
`fences/released-fragments-do-not-return.test.ts` to catch titles already published in
`CHANGELOG.md`. Remove any previously published fragment from the pull request.

The [release workflow](../.github/workflows/release.yml) opens the `release/X.Y.Z` pull request.
Merging that pull request creates the tag.

<a name="não-sabe-se-precisa-de-fragmento"></a>

## When to add a fragment

Add one when an operator can see the change in the dashboard, on a call, during installation, or
in a bill. Tests, internal refactors, and contribution documentation need no fragment. If the
impact is unclear, the maintainer can add a fragment with your credit during review.
