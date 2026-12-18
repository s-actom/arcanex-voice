<a name="doutrina-de-versionamento"></a>

# Versioning rule

This rule defines how Arcanex Voice calculates release numbers, who can authorize a major release,
and what an operator can expect when updating an existing installation.

<a name="o-princípio-raiz"></a>

## Start with the operator

The release number starts with one question:

> **"O que o dono da VPS precisa fazer?"**

In English, what does the VPS operator need to do? An operator should be able to update without
reading a code diff while the business phone is still in use.

<a name="a-régua"></a>

## Impact and version number

| Effect on an existing installation | Fragment `impact` | Version change |
|---|---|---|
| The operator needs to do nothing and existing capabilities work the same way | `nothing_changes` | Increment the patch number |
| The operator needs to do nothing and Arcanex Voice gains a capability | `new_capability` | Increment the minor number |
| The operator needs to act | `operator_action` | Increment the minor number and highlight the action |

Only the project owner can explicitly authorize a major release. Release fragments, workflows,
and agents do not produce one.

<a name="o-teste-de-uma-linha"></a>

### The one-line test

Before choosing an impact, write the sentence an operator will read before updating:

- "You don't need to do anything." → `nothing_changes`.
- "You don't need to do anything. Arcanex Voice can now do X." → `new_capability`.
- "Before updating, you need to…" → `operator_action`. Name the action.

<a name="por-que-mudou-o-comportamento-não-é-a-régua"></a>

### Bug fixes and capabilities

A bug fix changes behavior by definition. Treating every behavior change as a capability would
make the release number useless for distinguishing fixes from new features. ARCANEX CRM ran into
this and adopted the operator's question as the test.

<a name="exige-ação-do-operador-é-campo-separado-do-número"></a>

## Operator action is a separate field

A small code change may require an operator to take action, and a large rewrite may require
none. Mark required actions in the release title and at the top of the notes, regardless of
the version number.

| Information | Question it answers | Reader |
|---|---|---|
| Version number | Does the release add a capability or fix what was already there? | People following the project |
| Action required | What do I need to do before or after updating? | Operators preparing to update |

Actions include running a command, filling in a new field in the panel, reconfiguring a trunk,
checking something with a carrier, and telling a team that a screen moved.

<a name="o-ideal-é-o-campo-vazio"></a>

### Updates should be automatic

Design updates so the operator does not have to intervene. If a change would require manual
file editing on the VPS, open an issue for a migration plan that automates the work. Use the
action field for exceptions that remain after that work.

<a name="fragmentos-em-changes"></a>

## Release fragments in `.changes/`

Generate the release notes and version from fragments. Each change includes a small file in
`.changes/` with three fields and a paragraph.

```markdown
---
impact: new_capability
section: added
title: The agent can transfer a call to a person
---

During a call, the agent can transfer to the number configured in the Agents screen.
Existing installations require no additional setup. Credit: Gonçalo Ferro.
```

| Field | Values | Purpose |
|---|---|---|
| `impact` | `nothing_changes`, `new_capability`, `operator_action` | Describes the effect on an existing installation |
| `section` | `added`, `changed`, `fixed` | Places the entry in the release notes |
| `title` | One sentence | Explains what changes in the operator's terms |

A fragment with `operator_action` must include an `## Action required` block that says exactly
what to do. The block is allowed only with `operator_action`.

At release time, the greatest impact determines the version, fragment titles become release
notes, action notices appear at the top, and the tool removes the included fragments. Keeping
one fragment per change avoids conflicts on the same changelog. See the [one-file rule](um-arquivo-por-peca.md).

1. Write one fragment for each change an operator notices. An internal refactor with no user impact can skip it.
2. Write the title in English for the operator. "The timeline shows each tool's cost" tells the reader what changed.
3. Choose impact based on the effect on an existing installation.
4. Let the release tool calculate the version from the fragments.
5. End the fragment paragraph with `Credit: Gonçalo Ferro.` to name the contributor.

See the [fragment format and commands](../../.changes/README.md). The `release-fragments-are-valid`
check rejects malformed fragments. `pnpm release:check` prints the version the current fragments
would produce.

Maintainers own the fragment for outside contributions. You can include a fragment if you know
how to write it. Otherwise, send the PR without it. See [Contributing](../../CONTRIBUTING.md).

<a name="quem-decide"></a>

## Decision authority

| Decision | Who decides |
|---|---|
| Change impact | The fragment author applies the impact table. The reviewer checks it |
| Release number | The release tool calculates it |
| Whether action is required | The fragment author. If unsure, mark it required |
| Major release | The project owner |
| Release timing | Maintainers |

<a name="verificação"></a>

## Verification

- The fragment check rejects malformed fragments.
- CI updates a populated installation from the last published release to the PR state. That
  verifies that the update can run without operator intervention.
- During review, check that the PR includes the one-line test.

<a name="documentos-relacionados"></a>

## Related documents

- [Schema migrations](um-caminho-de-schema.md) explains what the updater does to the database.
- [Governance](../../GOVERNANCE.md) explains how to tell operators when an upgrade needs action.
