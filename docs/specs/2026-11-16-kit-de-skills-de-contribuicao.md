<a name="kit-de-skills-de-contribuição-o-que-o-deskcommcrm-tem-e-o-deskvoice-ainda-não"></a>

# Contributor skill kit for upstream ARCANEX Voice

- **Status.** All five parts landed on `main`: part 1 in #318 (`ec353ad`), part 2 in #322
  (`30b43b7`), part 3 in #372 (`4de49bb`), part 4 in #375 (`d0dcc7d`), and part 5 in #379
  (`0210f1d`). At `0210f1d`, `pnpm skills:sync` leaves no diff and `pnpm fences` passes. Loading
  in fresh Claude Code, Codex, and Cursor sessions was unverified. See section 7.
- **Date.** 2026-11-16.
- **Request.** The owner described roadmap item R9 on November 13: "o kit de skills de
  contribuição que vai embutido no projeto, para quem clonar o projeto e quiser contribuir já vir
  com aquele carregamento automático de skill. Isso já tem no ARCANEX CRM."
- **Revisions compared.** ARCANEX Voice at `e775a21` and ARCANEX CRM at `9dea1ee29`. Both file lists
  came from `git ls-tree -r origin/main` on that date.

<a name="1-problema"></a>

## 1. Problem

Keep the existing kit. The six skills in `.agents/skills/` are mirrored to `.claude/skills` by
`pnpm skills:sync`. Automatic loading uses `.claude/settings.json`, `.codex/hooks.json`,
`.cursor/rules/deskvoice-guias.mdc`, and `.agents/rules/deskvoice-guias.md`. The
`deskvoice-contribuir` skill already contains preflight, `who-am-i.sh`, `arm-hooks.sh`,
the `pre-commit`, `pre-push`, and `session.sh` hooks, and the references `depois-do-pr.md`
and `erros-recorrentes.md`.

| ARCANEX CRM component | State in ARCANEX Voice | Planned part |
|---|---|---|
| `agents/openai.yaml` in all 10 skills | Absent from all six skills | 1 |
| `deskcomm-contribuir/references/pre-voo.md` | `preflight.sh` exists. The reference explaining its checks is missing. | 1 |
| `deskcomm-contribuir/references/receita-e2e-local.md` | Missing | 1 |
| `deskcomm-contribuir/scripts/hooks/avisar-identidade.sh`, called by `pre-commit` | Missing | 1 |
| `deskcomm-contribuir/scripts/hooks/check-migration-triple.sh` | Out of scope. ARCANEX Voice does not use migration triples. The `pre-commit` hook and `migrations-are-timestamped-and-unique` repository check enforce names and timestamps. | |
| `.claude/commands/triagem-de-pr.md` and `triagem-medidor`, `triagem-reprodutor`, `triagem-cetico` agents | Missing | 2 |
| `.claude/commands/deskcomm-gov-loop.md` and `gov-implementer`, `gov-verifier` agents | Missing | 3 |
| `deskcomm-metricas`, `deskcomm-prompt`, `sistema-vivo` | Missing | 4 and 5 |
| `deskcomm-cliente-novo`, `deskcomm-curso`, `deskcomm-extensao`, `deskcomm-saas`, `deskcomm-operacao` | Out of scope. The applicable procedures already live in `deskvoice-operar` and `deskvoice-instalar`. | |

<a name="2-regras-que-valem-para-todas-as-fatias"></a>

## 2. Rules for all parts

1. **Adapt upstream material.** At PR time, every name, path, command, route, event, table, and
   key in the kit must exist in ARCANEX Voice's `origin/main`. Label planned items and cite the issue
   or PR that introduces them. Verify against `origin/main` with `git grep` and include the result
   in the PR body.
2. **Names.** Use `deskvoice-<assunto>` for skills. `pnpm skills:sync` clears only the mirrored
   files that start with `deskvoice-` (`scripts/sync-skills.ts`). Use English names for scripts
   and hooks, as in `preflight.sh` and `who-am-i.sh` under convention 15 of `AGENTS.md`. The
   original design used Brazilian Portuguese for references, following the reference files of its day.
3. **Mirror.** Run `pnpm skills:sync` after every change to `.agents/skills/`.
   `pnpm skills:sync --check` reports "espelho fiel" on the PR commit.
4. **Discoverability.** Add each skill to the "Situação → skill" table in `AGENTS.md`, the tables
   in `.cursor/rules/deskvoice-guias.mdc` and `.agents/rules/deskvoice-guias.md`, and the "Outras
   skills" line in `session.sh`. Keep the two rules tables identical.
5. **Session hook.** Print the skill list at most once per day, in contributor clones only. Add
   the skill name to the current list.
6. **Credit.** In the existing ARCANEX CRM section of `CREDITS.md`, credit the text or structure
   each part borrows and say whether it contributed adapted text or a lesson.
7. **Scope.** Keep `apps/`, `packages/`, `db/`, `install/`, and `.github/workflows` out of these
   changes. If a part needs any of them, stop and request a decision under section 6.
8. **Release fragment.** Add `.changes/<slug>.md` to each part with `impact: nothing_changes` and
   `section: added`, following `.changes/README.md`. The text addresses contributors because
   there is no change for existing installations.

<a name="3-as-fatias"></a>

## 3. Implementation parts

<a name="fatia-1-o-arquivo-do-codex-e-o-que-falta-em-deskvoice-contribuir"></a>

### Part 1. Codex manifests and missing contributor references

**Contract**

- Add `agents/openai.yaml` to each of the six skills using ARCANEX CRM's format.
  Include `interface.display_name`, `interface.short_description` (one line in the original pt-BR
  locale), `interface.default_prompt` (original example: "Use a skill deskvoice-… e …"),
  and `policy.allow_implicit_invocation: true`. Base the text on the `description` in each
  `SKILL.md` and describe only capabilities the skill has.
- Add `fences/skills-have-codex-manifest.test.ts` with an owner, rationale, and review date.
  Every skill directory in `.agents/skills/` must have an `agents/openai.yaml` with all four
  fields readable by `yaml`. A fixture must fail when the manifest is missing. This catches
  omitted manifests when parts 4 and 5 add skills.
- In `references/pre-voo.md`, explain each current `preflight.sh` check, its purpose, and what to
  do if it fails. Link to it from step 4 of `SKILL.md`.
- In `references/receita-e2e-local.md`, show how to start the test database (`pnpm db:test:up`),
  then run `pnpm test:db`, `pnpm demo`, and `pnpm test:e2e`. State which checks need Docker
  or a Playwright browser, and record any skipped checks under "Não medido" in the PR. Take
  command and environment variable names from `package.json` on `origin/main`.
- `scripts/hooks/warn-identity.sh` follows `avisar-identidade.sh`. An empty email address or
  one matching `root@`, `@localhost`, `@vps*`, `@srv*`, or `@*.local` causes a warning on
  stderr. It always exits with 0. `pre-commit` calls it with `|| true`. Add it to the "Só
  avisa" column of the step 2 hook table.

**Acceptance**

- In a test clone, `root@vps-teste` causes a warning and the commit still succeeds. A person's
  email address commits without a warning. Include the output in the PR.
- `pnpm verify` passes. The new repository check fails if an `openai.yaml` is removed. Include
  the failure output in the PR.

<a name="fatia-2-a-triagem-de-pr-só-lendo"></a>

### Part 2. Read-only PR triage

**Contract**

- `.claude/commands/deskvoice-triagem-de-pr.md` takes the PR number. It reads `AGENTS.md`,
  `CONTRIBUTING.md`, and `GOVERNANCE.md` from `origin/main` using
  `git show origin/main:<arquivo>`, checks out the PR in a disposable worktree
  (`gh pr checkout` inside `git worktree add`), runs three subagents, and prints a draft in
  the `GOVERNANCE.md` format. The original form is "Parecer de revisão (sessão distinta da que
  escreveu)", with the reviewed head, verdict, and **Não medido**.
- The opening instructions tell the reviewer to publish by hand if desired. The command never
  uses `gh pr comment`, `gh pr review`, `gh pr merge`, `gh pr close`, `gh pr edit`, or
  `git push`, and never approves fork CI. It directs security findings to `SECURITY.md`.
- Agents live in `.claude/agents/` with `tools: Read, Bash, Grep, Glob`; they have neither
  `Write` nor `Edit`.
  - `deskvoice-triagem-medidor` measures the diff against the `main` criteria. It covers the
    Definition of Done's "O que o CI não vê" list, all 16 antipatterns, the product rules in
    `GOVERNANCE.md` (core versus niche, mass outreach, SSH, telemetry, and existing installations),
    the `.changes/` fragment, and credit. It pairs each claim with a command and output.
  - `deskvoice-triagem-reprodutor` runs `pnpm verify` and, with Docker available, `pnpm test:db`
    when the change touches the database. It deliberately breaks the new test to show that it
    fails, then leaves the worktree without committing.
  - `deskvoice-triagem-cetico` challenges the draft using the upstream rejection criteria.
    It rejects missing "Não medido" sections, unmeasured requests, symbol presence as proof,
    empty `grep` without a positive control, and exit codes read through pipes. ARCANEX Voice's
    product rules already cover the equivalent of ARCANEX CRM's "eixo self-host".
- For `install/`, `.github/`, `Dockerfile`, dependencies, authentication, isolation, and
  updates, the draft requests a second maintainer review and omits an approval verdict.

**Acceptance**

- Running the command on a real open ARCANEX Voice PR in a fresh Claude Code session prints a draft
  and leaves GitHub untouched. Check that the output of
  `gh api repos/s-actom/ARCANEX Voice/issues/<n>/comments` and the review list match
  before and after the run. Include the session in the PR without secrets.
- The command fails acceptance if it cites `triagem/TRIAGEM.md`, `triagem:*` labels, or any
  ARCANEX CRM file, or if it publishes anything.

<a name="fatia-3-implementar-e-verificar-uma-fatia-de-desenho"></a>

### Part 3. Implement and verify one design part

**Contract**

- `.claude/commands/deskvoice-fatia.md` takes the `docs/specs/` design path and part number.
  It reads the design and `AGENTS.md` from `origin/main`, gives the contract and acceptance
  criteria verbatim to the implementer, then calls the verifier. It repeats until approval
  or three rounds. It hands the worktree and report to the user. It neither runs `git push`
  nor opens a PR.
- `.claude/agents/deskvoice-implementador.md` can `Write` and `Edit`. It handles one part,
  makes the smallest change, demonstrates that the test fails under a deliberate break, adds
  the fragment, and runs `pnpm verify`. It reads the conventions in ARCANEX Voice's `AGENTS.md`
  to avoid duplicating them. Those include `withOrg`, migration timestamps, default values,
  dictionary-based UI copy, and one file per component. ARCANEX CRM's RLS, `getUser`, migration
  triples, and `baseline.sql` are outside scope.
- `.claude/agents/deskvoice-verificador.md` has neither `Write` nor `Edit`. It challenges the
  result against the design's acceptance criteria and "O que o CI não vê", reruns the most
  decisive measurement, and returns APROVADO or REPROVADO with findings and **Não medido**.
- Leave `loop/LOOP.md`, `features.json`, `update-feature.ts`, and ARCANEX CRM's "lane" out of
  this feature. The design and PR hold the state.
- The board requested an additional change while reviewing #318 in part 1.
  `deskvoice-contribuir/scripts/hooks/warn-identity.sh` reads the actual author via
  `git var GIT_AUTHOR_IDENT`. Reading only `git config user.email` warned incorrectly if an
  override such as `GIT_AUTHOR_EMAIL` or `-c user.email=…` supplied a valid address, and missed
  a `root@` address from the environment. If `git var` fails because the identity is unknown,
  treat it as an empty email and warn. Keep exit code 0, the `pre-commit` hook's `|| true`,
  and the `@vps*` rule.

**Acceptance**

- In a fresh Claude Code session, the developer chooses a small, already shipped part of an
  existing design and uses a disposable worktree. The implementer produces the change, the
  verifier issues a verdict with "Não medido", and the command publishes nothing to GitHub.
- For the hook, include this evidence in the PR. With `user.email=root@vps-teste` in `git config`,
  both `GIT_AUTHOR_EMAIL=pessoa@exemplo.com.br git commit` and
  `git -c user.email=pessoa@exemplo.com.br commit` run without warning. With a person's email
  in `git config`, `GIT_AUTHOR_EMAIL=root@vps-teste git commit` warns. No email also warns.
  All cases exit with 0. The two part 1 `git config` cases still apply.

<a name="fatia-4-as-skills-de-doutrina-e-de-métricas"></a>

### Part 4. Doctrine and metrics skills

**Contract**

- `deskvoice-sistema-vivo` applies `docs/doctrine/sistema-vivo.md` to a new component. Follow
  its questions in order and show where to check each answer in the code. Link to the doctrine
  so it remains the source of the rule. Add a link from `deskvoice-doutrina` to the new skill.
- `deskvoice-metricas` reads installation metrics against stated criteria. Use the existing
  screens and routes first: `/api/v1/system/costs`, `/api/v1/calls`,
  `/api/v1/system/health`, and the call analysis in `calls/[id]`. Use aggregate, read-only SQL
  filtered by `organization_id` as a fallback. Keep transcripts, names, and phone numbers out of
  model context. Define the period, time zone, measurement, and exclusions for each figure. Use
  the `outbound_policy` time zone just as the costs route does. Report an action. For "a IA está
  respondendo mal", direct the operator to part 5. Link to the `deskvoice-operar` cost-screen
  instructions.
- Adapt the `deskcomm-metricas` references on access, LGPD, queries, measurement, and pitfalls
  to ARCANEX Voice's tables. Run every query against the test database with `pnpm db:test:up` and
  test seed data. Include the output in the PR body.

**Acceptance.** Both skills appear in fresh Claude Code and Codex sessions. All reference queries
run against the test database and cite existing tables and columns.

<a name="fatia-5-afinar-o-agente-de-voz"></a>

### Part 5. Tune the voice agent

**Contract**

- `deskvoice-agente-de-voz` diagnoses complaints such as "as respostas da IA estão ruins" with
  operational data. The `origin/main` of this design has the agent's `instructions` field, the
  post-call analysis in `calls/[id]` and `analysis_not_done`, and the call timeline. The
  vocabulary field in the panel is still draft PR #290. Use it if #290 lands before this part.
- As delivered by #379, a signed-in operator can read the vocabulary through
  `GET /api/v1/agents/<id>` (`data.vocabulary`). The skill must never use `POST`/`PATCH` with
  anyone's session or provide browser-console code to paste into an owner or administrator
  session. The latter is a self-XSS pattern. Until #290 lands, show the current and proposed
  lists, obtain approval, and return a record with the agent, date, old and new lists, and
  approval. The operator can apply it when the screen exists.
- Adapt the diagnosis, instruction structure, and antipattern references from `deskcomm-prompt`
  for voice. Use short speech, omit Markdown from spoken replies, render numbers and email
  addresses for speech, provide an audible error under antipattern 15, and treat vocabulary
  as a hint that the provider may ignore.
- Show the operator the current and proposed instructions and obtain approval before changing
  any production agent. Explain how to measure the effect by comparing analysis of N calls
  before and after the change.

**Acceptance.** On a test installation with a simulated agent (`pnpm demo` or a dashboard
simulated call), the skill completes the diagnosis using existing fields, routes, and screens.

<a name="4-critério-de-aceite-do-conjunto"></a>

## 4. Kit acceptance

After cloning ARCANEX Voice and opening Claude Code, Codex, or Cursor, a contributor sees the short
startup note once. These example requests were in Portuguese: "vou abrir um PR", "triar o PR 225",
"as respostas da IA estão ruins", and "como está a operação". Each request loads the matching
skill or command and only refers to items that exist in ARCANEX Voice.

Reject the kit if any of these happen.

- A skill or command references a ARCANEX CRM name, route, table, or command absent from ARCANEX Voice.
- The hook prints at each session start or prints for the maintainer.
- Triage publishes anything on GitHub.
- A skill duplicates the doctrine, creating a second source that can diverge.
- The metrics skill gives a model a transcript or phone number.

<a name="5-o-que-fica-de-fora"></a>

## 5. Out of scope

- `.github/workflows`.
- The owner's Paperclip agent instructions. Repository agents neither replace nor reference them.
- `check-migration-triple.sh` and the ARCANEX CRM product skills listed in section 1.
- Changes to `session.sh` beyond the skill list.
- An autonomous implementation loop (`gov-loop`) in the repository.

<a name="6-pedidos-de-decisão"></a>

## 6. Decision requests

None. If a part needs changes outside documentation, `.claude/`, `.agents/`, `.cursor/`,
`fences/` (the part 1 check), `CREDITS.md`, and `.changes/`, stop and queue the decision for
the Lead. The default is to leave the change outside this part.

<a name="7-não-medido"></a>

## 7. Unverified items

- None of the five parts verified `agents/openai.yaml` loading in a fresh Codex session or against
  Codex documentation. ARCANEX CRM already used the format. Part 1 called for a fresh session
  check; it remains open as noted in the status.
- The `.claude/` subagents and commands had not run in ARCANEX Voice. The frontmatter
  (`tools`, `model: inherit`, `description`) came from ARCANEX CRM.
- The designer read the opening of `triagem-de-pr.md`, `deskcomm-gov-loop.md`,
  `gov-implementer.md`, `triagem-cetico.md`, and `deskcomm-metricas/SKILL.md`. Only
  `avisar-identidade.sh` and two `openai.yaml` files were read in full.
- Cursor uses its rules and skills instead of `agents/openai.yaml` or `.claude/`. Automatic
  `.agents/skills/` loading in that version of Cursor was unverified.
- A reading of `docs-point-to-existing-files` indicated that it scans the root, `docs/`, and
  `.agents/`, with no verified coverage of `.claude/agents` or `.claude/commands`. Review
  those links directly.
