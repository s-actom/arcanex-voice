<a name="governança-do-deskvoice"></a>

# Arcanex Voice governance

Triage applies the rules in this document. When a rule leaves a question open, file a decision
request with a default that applies if nobody replies. This lets contributors proceed without
waiting for the project owner on routine decisions, a problem DeskcommCRM encountered.

<a name="quem-decide-o-quê"></a>

## Decision authority

| Role | Who | Decisions |
|---|---|---|
| Project owner | [@s-actom](https://github.com/s-actom) | Vision, positioning, license, major versions, product rules, and appointing or removing maintainers |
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

- Code reaches `main` by PR through the **merge queue**. The rule applies to the project owner, too.
- The queue tests each PR against the state it will merge into, so separately passing PRs also
  pass together.
- PR checks measure the diff. Checks on `main` measure the entire repository. Maintainers give a
  failing `main` priority over individual PRs.
- A different person or agent approves the PR from the one who wrote it.
- The project owner explicitly approves any major release.

<a name="como-está-hoje-com-um-mantenedor-só"></a>

### Current workflow with one maintainer

Until a second maintainer or a GitHub review account can approve PRs:

- The maintainer account uses `--admin` to merge after the `ready` check passes on the PR head.
- An agent session separate from the author reviews the change. It starts without the author's
  working context, receives the author's description, checks the code, and gives a verdict.
  Since November 12, 2026, the verdict has been posted on the PR with the reviewed head. The
  historical heading is "Parecer de revisão (sessão distinta da que escreveu)". Use
  "Review verdict (separate authoring session)" for new comments. GitHub does not count the
  comment as an approval because the same account opens the PR.
- Before November 12, 2026, reviews ran in separate sessions and their records remained in the
  session conversation. The project did not repost them. Comments posted after merging would
  not prove a pre-merge review.
- Keep open security findings off the PR. Post only the summary and verdict, and share details
  privately until the fix lands.
- Once a second maintainer or a project bot can approve PRs in GitHub, remove the administrator
  bypass and resume the standard merge queue. Either account requires the owner's decision.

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
