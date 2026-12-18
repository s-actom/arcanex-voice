<a name="governança-do-deskvoice"></a>

# Arcanex Voice governance

Triage applies the rules in this document. When a rule leaves a question open, file a decision
request with a default that applies if nobody replies. This lets contributors proceed without
waiting for the project owner on routine decisions, a problem ARCANEX CRM encountered.

<a name="quem-decide-o-quê"></a>

## Decision authority

| Role | Who | Decisions |
|---|---|---|
| Project owner | ARCANEX ([Gonçalo Ferro](https://github.com/s-actom)) | Vision, positioning, license, major versions, product rules, and appointing or removing maintainers |
| Maintainers | People invited by the owner who have write access | Merges through the queue, releases, responses to security advisories, and technical decision requests |
| Triage | Maintainers and agents working under this document | Classify issues and PRs, apply product rules, request changes, and decline work the rules exclude |
| Contributors | Anyone | Decide what goes in their own PR and propose changes to these rules |

AI agents follow the same triage rules as people, plus the [agent operations rule](docs/doctrine/operacao-de-agentes.md).
The project owner decides major versions, licensing, and changes to product rules.

<a name="regras-de-produto"></a>

## Product rules

Triage can apply these rules without waiting for the owner. Use the reason behind each rule to
resolve situations it does not explicitly mention.

<a name="1-o-que-entra-no-núcleo-e-o-que-é-ferramenta"></a>

### 1. Core, tools, and engines

The **core** covers what every installation needs to handle a call and act on it: answering,
conversation, tool execution, human input, transfers, logging, cost tracking, post-call work,
installation, and updates.

Put an integration with an external system or provider in its own **tool or engine** file.
Examples include scheduling, CRM, payments, and a new voice model. General-purpose tools can
live in the repository and should fit the existing core interfaces. If a change to `apps/voice`
or `packages/core` supports only one use case, put it in a tool or engine.

<a name="2-código-de-nicho-nunca-no-núcleo"></a>

### 2. Industry-specific behavior stays outside the core

Keep business rules for clinics, real estate, and other industries in agent instructions and
tools. Even a configurable rule adds a branch every other installation carries and nobody tests.

<a name="3-nada-que-facilite-disparo-em-massa"></a>

### 3. No features that facilitate mass dialing

The project excludes dialing-list imports, autodialers, relaxed outbound caps, do-not-call
bypasses, and number rotation intended to evade blocking. This rule applies to all use cases.
See the [outbound call rule](docs/doctrine/ligacoes-de-saida.md).

<a name="4-nada-que-exija-ssh-para-ligar-um-recurso"></a>

### 4. Enable and configure features from the panel

New environment variables need a default or a value from the installer. A PR that adds a
feature stays open until the panel supports it, or ships with the panel change.

<a name="5-sem-recurso-pago-sem-telemetria"></a>

### 5. Free features and no telemetry

Features work without a paid license, project key, or project-hosted service. Installations do
not send usage data.

<a name="6-o-caminho-genérico-nunca-é-sabotado"></a>

### 6. Keep installation equivalent across providers

The installer and code provide the same capabilities on supported VPS providers.

<a name="7-quem-já-instalou-não-é-surpreendido"></a>

### 7. Tell operators which upgrades require action

If a change requires an operator to take action, use the action field in the release fragment.
See the [versioning rule](docs/doctrine/versionamento.md).

<a name="pedido-de-decisão"></a>

## Decision requests

If no product rule resolves the question, triage opens a decision issue using this format. A
default with a deadline keeps work moving.

```markdown
## Decision: <the question in one sentence>

**Decision maker:** project owner | maintainers
**Work waiting on this:** <PR, issue, or roadmap area>

### Options
- **A.** <option>. Cost: <implementation and maintenance cost>.
- **B.** <option>. Cost: <implementation and maintenance cost>.
- **C.** Make no change. Cost: <what we would give up>.

### Recommendation
<A, B, or C> because <reason tied to a user need>.

### Default if nobody responds within <N> days: <option>

### Unverified
<what you have yet to check that could change the decision>
```

- Give every option a cost, including making no change.
- Include a default and a deadline. If no one replies, proceed with the default when the
  deadline passes. A new request can revisit the decision.
- Choose a reversible default. If every option is irreversible, state that the issue must wait
  for a decision and that the deadline does not run.
- Fill in **Unverified**. If you have checked everything relevant, say what you checked and how.
- Record architecture decisions in `docs/decisions/`.

<a name="um-único-caminho-de-merge"></a>

## Merge process

- After the initial import, changes reach `main` through pull requests, including changes by
  the owner. The ruleset requires approval and the `ready` check with the branch up to date.
- Changes to paths listed in [CODEOWNERS](.github/CODEOWNERS) also require code owner review.
  A new push dismisses stale approval. Approve only the reviewed revision.
- PR checks measure the diff. Checks on `main` measure the entire repository. Maintainers give a
  failing `main` priority over individual PRs.
- A different person or agent verifies the change. GitHub requires an approving review from an
  eligible account other than the PR author. For a release PR opened by GitHub Actions, a maintainer
  can approve after reviewing the verified changes.
- The project owner explicitly approves any major release.

<a name="como-está-hoje-com-um-mantenedor-só"></a>

### Review records

Use "Review verdict (separate authoring session)" when recording an independent agent review.
Include the reviewed commit and the checks run. Keep open security findings off the PR and share
them privately under the security policy.

The original ARCANEX Voice organization used a merge queue and recorded independent reviews under
"Parecer de revisão (sessão distinta da que escreveu)". The Arcanex Voice personal repository
requires an up-to-date branch and successful checks before merging. See
[GitHub merge queue availability](https://docs.github.com/en/pull-requests/how-tos/merge-and-close-pull-requests/merging-a-pull-request-with-a-merge-queue).

<a name="avisos-de-segurança"></a>

## Security advisories

- Report vulnerabilities privately. See [the security policy](SECURITY.md).
- Maintainers respond, prepare a fix on a private branch, and publish the advisory with the fixed version.
- A security fix may skip the normal public review window. It still runs the same tests.
- The advisory credits the reporter if they wish.

<a name="conduta"></a>

## Conduct

The [Code of Conduct](CODE_OF_CONDUCT.md) applies to all roles.

<a name="como-mudar-este-documento"></a>

## Changing this document

Open a PR. Changes to product rules or roles require the project owner's approval. The file's
history records the decisions.
