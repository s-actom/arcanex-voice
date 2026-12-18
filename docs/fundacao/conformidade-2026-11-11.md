<a name="conformidade-do-deskvoice-com-a-fábrica-desklabs"></a>

# ARCANEX Voice conformance with the DeskLabs Factory checklist

- **Assessment date:** 2026-11-11
- **Commit assessed:** `f018499` (branch `develop`). Its tree matches `main` at `fb50506`
  (`git diff --stat fb50506 f018499` was empty), which passed CI.
- **Checklist:** DeskLabs Factory at commit `30797dc` (`conformidade.md`, 154 items).
- **Assessor:** an audit agent that had not worked on the code. No fixes were made during the
  assessment.

<a name="como-foi-medido"></a>

## Assessment method

- For file-based checks, the assessor opened the file during this session. The evidence cites paths
  and line numbers.
- For command-based checks, the assessor ran the command during this session.
- For runtime checks, the assessor ran only what did not require a live deployment, Docker, or a
  provider key:
  - `bash install/test/run.sh`: 10 files, 424 checks, zero failures with mocked Docker.
  - `bash install/install.sh --dry-run --yes` with example responses exited 0 and created no files.
  - `bash -n` reported no syntax errors in the scripts in `install/`.
  - Inspected tests covering the behavior. Database tests (`*.db.test.ts`) and repository checks
    were not run because dependencies were not installed in this checkout. Evidence for those comes
    from the test source and the successful CI run for the same `main` tree
    (`ci push main success fb50506`, retrieved with `gh run list`).
- GitHub access was read-only (`gh api`, `gh pr list`, `gh run list`).
- The owner reported a real installation on a shared VPS provided by the partner on 11/11/2026,
  using the single-line command without prompts, and a voice conversation with a real engine through
  a test client. No browser or carrier call was exercised. The merge queue and onboarding flow had
  not been exercised and no version had been published.

<a name="contagem"></a>

## Totals

| Result | Level F | Level C | Total |
|---|---|---|---|
| Conforming | 81 | 1 | 82 |
| Nonconforming | 57 | 0 | 57 |
| Not applicable | 0 | 11 | 11 |
| Documented exception | 0 | 0 | 0 |
| Unverified | 4 | 0 | 4 |
| **Total** | **142** | **12** | **154** |

No item was marked as a documented exception. None of the observed deviations had a decision record
under `docs/decisions/`. Three were listed as known limits: 6.7 in `SECURITY.md:79`, the missing
`/voice-ws` check in `docs/decisions/0008-chamada-pelo-navegador.md:34`, and building on the VPS in
the installer messages. Those notes did not include alternatives or the accepted cost.

The four unverified items (8.8, 8.9, 11.1, and 11.3) need a system running on a fresh install or a
freshly created server.

<a name="itens-f-não-conformes-em-ordem-de-dano"></a>

## Nonconforming level F items by impact

<a name="1-pode-causar-prejuízo-a-quem-instala-ou-usa"></a>

### 1. Potential harm to installers or operators

| Order | Item | Finding |
|---|---|---|
| 1 | 6.7 | Owner lockouts could be repeated. Five failed password submissions for the owner's email would lock dashboard sign-in for 15 minutes. |
| 2 | 8.5 | A single click removed a do-not-call number without confirmation. The same applied to the AI key, WhatsApp connector, and webhook. |
| 3 | 8.6 | Without team management, invitations, or password changes, the team shared the owner's account (being addressed in `feat/equipe-e-convites`). |
| 4 | 2.16 | Carrier calls had a per-call AI limit only. There was no aggregate limit by time period or concurrent calls. |
| 5 | 11.16 | The installer finished without checking that the new account could sign in. |
| 6 | 11.5 | The installer reported "pronto" and printed the URL without verifying external reachability. Its probe ran inside the containers. |
| 7 | 11.6 | Health output had no rows for proxy-to-dashboard, proxy-to-`/voice-ws`, dashboard-to-database, or routines-to-database. |
| 8 | 8.4 | Dashboard health omitted the routines worker. Summaries, notifications, and approval expiry could all stop while health remained green. |
| 9 | 12.3 | The installer saved `stable` as the version, so two otherwise identical installations could run different images without recording which. |
| 10 | 12.2 | If no published image was available, the installer and updater warned and built on the VPS instead of failing. |
| 11 | 12.4 | Image name and version formatting appeared in three files. Publishing two tags compensated for their disagreement. |
| 12 | 3.3 | `postgres:17-alpine` and `caddy:2-alpine` were mutable tags. A later installation could pull different images with no repository change. |
| 13 | 11.19 | The install kit did not verify its originating folder, so a second clone could run the installer against the existing Compose project. |
| 14 | 11.12 | No route displayed the running version, which left support without that information. |
| 15 | 9.8 | Transcript retention had no documented duration or purge routine. |
| 16 | 7.8 | The public health endpoint counted lines and keys across organizations, exposing one organization's aggregate state to another. |
| 17 | 8.10 | Only the phone line had a connection test. Incorrect AI keys appeared on the first call, and WhatsApp connector or webhook errors appeared on first delivery. |
| 18 | 11.13 | There was one real installation on the partner's VPS and none on a different provider. |
| 19 | 13.5 | The repository was published ahead of the live installation. The installation defect remained public until PR #3. |

<a name="2-afirma-mais-do-que-faz"></a>

### 2. Claims that exceeded the evidence

| Order | Item | Finding |
|---|---|---|
| 20 | 10.5 | `GOVERNANCE.md` prohibited self-approval and required the merge queue. The author merged PRs #2, #3, and #4 by admin bypass without review. |
| 21 | 5.10 | Three documents claimed the check rejected SQL outside `packages/core`. It only rejected `import pg` and `.query(`; 49 files outside core contained SQL. |
| 22 | 5.18 | Claims about CI lacked matching jobs. Updating from the latest release was skipped, and the confirmation "teste da tela" did not exist. |
| 23 | 1.7 | The README did not list "falar com o agente pelo navegador" and still said VPS installations and real engines awaited evidence. |
| 24 | 11.17 | The README omitted where installation had been verified and what to do in other environments. |
| 25 | 9.1 | The destructive action doctrine claimed enforcement "no teste da tela". The living system doctrine omitted its originating example. |
| 26 | 5.2 | `AGENTS.md` said every convention had a check or test. 13 of the 16 linked to neither. |
| 27 | 2.4 | The installer's final partner line did not identify its link as a partnership link. |
| 28 | 12.10 | The design promised documentation in three languages. Only the README was available in all three. |

<a name="3-cercas-e-jobs-que-faltam"></a>

### 3. Missing checks and jobs

| Order | Item | Finding |
|---|---|---|
| 29 | 5.16 | CI built the three images but did not start them, so a startup crash could pass. |
| 30 | 12.1 | No repository check rejected a production service without a published image. |
| 31 | 8.3 | No test reconciled the dashboard screens with the menu. `/calls/talk` was missing from it. |
| 32 | 4.2 | No repository check enforced UI restrictions on libraries, fonts, or colors outside tokens. |
| 33 | 4.5 | The dashboard build downloaded fonts from Google and could not build without access to that service. |
| 34 | 5.13 | The `changes` job lacked the step that assigns the cause of the failure. |
| 35 | 5.19 | One test used the real clock (`queue.db.test.ts:63`). |

<a name="4-documentos-que-faltam"></a>

### 4. Missing documents

| Order | Item | Finding |
|---|---|---|
| 36 | 6.1 | There was no authentication decision table documenting implemented and excluded features. |
| 37 | 6.9 | The "Limites conhecidos" section omitted missing two-factor authentication, API tokens, invites, dashboard password changes, and email recovery. |
| 38 | 8.1 | No inventory separated dashboard-managed settings from server-managed settings. |
| 39 | 8.11 | Settings were not documented by installation, organization, or agent scope. |
| 40 | 2.12 | The implementer guide omitted the contract, machine capacity, customer access, and escalation contact. |
| 41 | 2.13 | The cost guide gave a method without a monthly estimate for the recommended setup. |
| 42 | 3.4 | Idle memory and disk usage had not been recorded. |
| 43 | 3.1 | Dashboard, proxy, packaging, monorepo, and built-in authentication lacked decision records with alternatives and costs. |
| 44 | 4.1 | There was no design system document. |
| 45 | 4.7 | There was no record of the owner approving the visual direction. |
| 46 | 1.4 | The vision's non-goals did not reference their tests, checks, or review criteria. |
| 47 | 9.2 | The living system adoption did not identify the automated gate or paired evidence. |
| 48 | 9.3 | Three manual invariants were omitted without written reasons. |
| 49 | 9.9 | The coding agent doctrine was named `operacao-de-agentes.md`. Packaging and paired verification had no doctrine. |
| 50 | 10.3 | Product rules 4, 5, and 6 gave no rationale. |
| 51 | 12.11 | The release process did not require checking guides. |
| 52 | 13.2 | The design's error table had 14 rows. `licoes.md` had 13 groups and 102 lessons. |
| 53 | 13.3 | The independent review report was not retained. |
| 54 | 13.4 | No record mapped each independent review blocker to the change that closed it. |
| 55 | 13.7 | There was no complete end-to-end record through the actual entry points. |
| 56 | 13.8 | The assessed commit did not include the owner's usage record. This audit drafted it without committing. |
| 57 | 13.9 | The assessed commit did not include the list of paths never exercised. This audit drafted it without committing. |

---

<a name="1-visão"></a>

## 1. Vision

| No. | Requirement | Result | Evidence | Smallest fix |
|---|---|---|---|---|
| 1.1 | `VISION.md` covers the thesis, name, beliefs, audience, model, non-goals, voice, and direction | Conforming | `VISION.md:7` (thesis), `:20` (name), `:58` (beliefs), `:75` (audiences), `:85` (model), `:107` (failure cases), `:117` (voice), `:128` (direction) | — |
| 1.2 | The thesis addresses the outcome | Conforming | `VISION.md:9`: "A ligação não é o produto. É o começo de um trabalho." | — |
| 1.3 | Each part of the central phrase points to a component | Conforming | `VISION.md:33-38` has four parts, each with a component | — |
| 1.4 | Each non-goal points to an enforcement mechanism | Nonconforming | `VISION.md:109-115` and `docs/specs/2026-11-10-fundacao-design.md:59-65` list five non-goals without corresponding tests, checks, or review items. Reviewers have no place to verify them. | Add a column with `call-session.db.test.ts` (`engine_failed`), `env-vars-have-defaults`, `install/test/07-healthcheck.sh`, the cost cap test, `outbound-policy.db.test.ts`, and governance rule 3. |
| 1.5 | Separates three kinds of exclusion | Conforming | Outside the foundation: `docs/specs/2026-11-10-fundacao-design.md:48-55`. Outside the current horizon: `ROADMAP.md:45-48`. Permanently excluded: `GOVERNANCE.md:50-58` and the statement "Não é adiamento. É regra de produto" in `ROADMAP.md:49-50`. | — |
| 1.6 | Records the boundary with each sibling project | Conforming | `docs/decisions/0001-fronteira-com-o-deskcomm.md` | — |
| 1.7 | The README gives the extent of verification for each feature | Nonconforming | The table existed at `README.md:94-107` but omitted "falar com o agente pelo navegador". None of the three READMEs had "navegador", even though PR #4 introduced the capability. Stale rows included `README.md:106` ("instalação em VPS aguardando prova real") and `:104` (real engines tested only with a stub server). Readers could not tell the browser call had never been exercised in a browser. | Add browser calling, verified with a test client and real engine, and update the two stale rows in all three languages. |

<a name="2-modelo-de-negócio"></a>

## 2. Business model

| No. | Requirement | Result | Evidence | Smallest fix |
|---|---|---|---|---|
| 2.1 | Names the partner in the vision and in a README block before the command | Conforming | `VISION.md:90` and `README.md:29-36`, before the command at `:43` | — |
| 2.2 | Identifies the partnership link and says another VPS works the same way | Conforming | `README.md:33` ("pelo link da parceria") and `:35-36` | — |
| 2.3 | No folder, file, or variable uses the partner name | Conforming | `git ls-files \| grep -i hostgator` found nothing. Searching for "install" found 27 files. The partner name appears only as text in `install/install.sh:389` and in its test at `install/test/03-network.sh:37`. | — |
| 2.4 | Uses one wording for the offer | Nonconforming | Of ten link mentions, nine identify the partnership. At `install/install.sh:389` the link follows "VPS recomendada pelo projeto, se um dia for trocar" without saying it is a partnership link. | Replace the text on line 389 with "parceira do projeto (link de parceria)". |
| 2.5 | The installer mentions the partner only under a tested condition | Conforming | `install/_common.sh:295-300` (`partner_hint_allowed`) and `install/test/03-network.sh:33-37`. Ran 23 checks, all passing. | — |
| 2.6 | Product rules include "Caminho genérico nunca sabotado" and "sem recurso pago". | Conforming | `GOVERNANCE.md:66-74` (rules 5 and 6) | — |
| 2.7 | No telemetry | Conforming | `VISION.md:94`, `GOVERNANCE.md:68-69`, and `Dockerfile:35,40` (`NEXT_TELEMETRY_DISABLED=1`). The installer contacts three external services to discover the public IP (`install/_common.sh:385`) but sends no usage data. | — |
| 2.8 | Cost guide | Conforming | `docs/guides/custos.md` (accounts `:10-16`, estimating `:54-70`, measuring `:72-80`, capping `:82-96`) | — |
| 2.9 | Implementer guide | Conforming | `docs/guides/ganhar-dinheiro-implementando.md` | — |
| 2.10 | The dashboard shows provider cost and enforces the operator's cap | Conforming | Measurement and cap: `apps/voice/src/call-session.ts:186-213`; test at `apps/voice/src/call-session.db.test.ts:355` (event `cost_ceiling_reached`). Period totals: `apps/panel/src/app/api/v1/system/costs/route.ts`, tested in `rules.db.test.ts:548`. Default cap: 500 cents in `db/migrations/20261110T230000_foundation.sql:100`. CI on `main` passed. Only AI cost is measured, as noted in `docs/guides/custos.md:80`. The assessor did not see the dashboard with a real engine. | — |
| 2.16 | Every path that incurs cost has an aggregate cap | Nonconforming | Browser: three concurrent calls per organization (`apps/voice/src/web-calls.ts:29,90`). Outbound: daily cap per line (`outbound-policy.db.test.ts:93`). Carrier inbound: `apps/voice/src/inbound.ts:40-64` only refuses for a missing or disabled agent, without a period or concurrency cap (no "concurr", "simult", or "limit" match in the file). Simultaneous calls multiply total spend by the per-call cap. | Set a per-organization inbound concurrency limit editable from the dashboard, with refusals recorded in the timeline. |
| 2.11 | Custom branding at runtime | Not applicable | The project has no white-label resale feature. | — |
| 2.12 | The implementer guide answers all seven questions | Nonconforming | Covers pricing (`:60-113`), who pays (`:89-102`), and forecast spend (`:101-102` and `custos.md:54-70`). Omits contracts except for "defina por escrito" (`:86`), server capacity, customer access, and escalation contacts. | Add four short sections to the guide, one per missing question. |
| 2.13 | Monthly cost estimate for the recommended setup, with method and free tiers | Nonconforming | `docs/guides/custos.md:56-60` describes the method. `:105-107` says it publishes no figures. There is no estimate or free-tier guidance. | Add a dated VPS and monthly call-volume estimate, with a line for each provider's free tier. |
| 2.15 | Monthly cost measured during real usage | Not applicable | Applies after first production use. There was neither production usage nor a carrier call. | — |
| 2.14 | Documented real case | Not applicable | Same condition as 2.15. | — |

## 3. Stack

| No. | Requirement | Result | Evidence | Smallest fix |
|---|---|---|---|---|
| 3.1 | Decision record for each structural choice | Nonconforming | Records cover telephony and language (`0002`), database and queue (`0003`), schema (`0005`), and organization structure (`0006`). The dashboard (Next.js), proxy (Caddy), packaging, monorepo, and built-in authentication only appear as choices in `docs/specs/2026-11-10-fundacao-design.md:142-153`, without alternatives or costs. | Add a short record for each missing choice or one covering the dashboard and packaging stack. |
| 3.2 | The system starts without third-party service accounts | Conforming | `install/_common.sh:101-128` generates every value without third-party credentials. The owner reported installing on 11/11 without a provider key (PR #3). The machine was shared and was not a clean server. | — |
| 3.3 | Third-party dependencies use pinned versions | Nonconforming | `deploy/docker-compose.yml:24` (`postgres:17-alpine`) and `:117` (`caddy:2-alpine`) use mutable tags. Asterisk is pinned by digest (`:91`). Installs on different dates can use different versions. | Pin both images to exact versions or digests, as for Asterisk. |
| 3.4 | Idle memory and disk usage recorded | Nonconforming | The repository had no record and neither value was measured. It was unknown whether the system fit the partner's smallest VPS. | Measure idle usage on the live VPS with `docker stats` and `df` and record it in `docs/fundacao/instalacao-real.md`. |
| 3.5 | The highest-risk component ran first | Conforming | `docs/decisions/0002-asterisk-e-audiosocket.md:31` notes that the AudioSocket bridge came from ARCANEX CRM. Attribution is in `CREDITS.md:15-16`. | — |

## 4. Design system

| No. | Requirement | Result | Evidence | Smallest fix |
|---|---|---|---|---|
| 4.1 | Design system document | Nonconforming | There is only `apps/panel/src/design/tokens.css` and a line in `docs/specs/2026-11-10-fundacao-design.md:150-151`. | Document the visual direction and the reasons for each restriction. |
| 4.2 | Each automated restriction has a repository check | Nonconforming | None of the 15 checks covers libraries, fonts, or colors. The existing configuration is `apps/panel/src/app/globals.css:6`, which removes the default palette. | Add a check rejecting literal color values in `.tsx`. |
| 4.3 | Components use semantic tokens only | Conforming | Searching dashboard `.ts` and `.tsx` for `#hex`, `rgb(`, `hsl(`, or `oklch(` found no matches. The same search in `tokens.css` found 17 lines. | — |
| 4.4 | One source for tokens | Conforming | `apps/panel/src/design/tokens.css`; `globals.css:5-33` exposes those tokens. | — |
| 4.5 | Fonts are versioned and the build does not download them | Nonconforming | `apps/panel/src/app/layout.tsx:2,9-10` uses `next/font/google` with no font files in the repository, so the build depends on an external service. | Commit both font files and switch to `next/font/local`. |
| 4.6 | Interface text lives only in dictionaries for the declared languages | Conforming | `fences/ui-text-lives-in-dictionaries.test.ts`; the `en` and `es` dictionaries take their types from `pt-BR` (`apps/panel/src/i18n/en/login.ts:1-3`), so missing keys fail `typecheck`. | — |
| 4.7 | The owner approved the visual direction | Nonconforming | No approval record. The design marks visual identity as an implementer decision (`:150`). | Add a dated owner approval line to the design system document. |

<a name="5-engenharia"></a>

## 5. Engineering

| No. | Requirement | Result | Evidence | Smallest fix |
|---|---|---|---|---|
| 5.1 | One authoritative document referenced by the others | Conforming | `AGENTS.md:3-6` and `CLAUDE.md:1` (`@AGENTS.md`). `.cursor/rules/deskvoice-guias.mdc` repeats only the skill table, checked by `skills-mirror-is-in-sync`. | — |
| 5.2 | Each convention identifies how it is enforced | Nonconforming | `AGENTS.md:66` says every convention has a check or test. Only convention 4, part of 7, and conventions citing a doctrine point to anything. Conventions 5, 6, 8, 9, 10, 11, 12, 13, 15, and 16 cite no check, test, or "cobrada na revisão". | Add a "quem cobra" column with a path or "revisão". |
| 5.3 | Each antipattern cites the incident that motivated it | Conforming | `AGENTS.md:108-130` contains 16 items, each with a failure or reason. | — |
| 5.4 | Definition of done in two lists | Conforming | `AGENTS.md:154-192` | — |
| 5.5 | One timestamped migration path | Conforming | `fences/migrations-are-timestamped-and-unique.test.ts` checks this. The only tracked `.sql` outside fixtures is `db/migrations/20261110T230000_foundation.sql`. | — |
| 5.6 | One file per component | Conforming | `fences/one-file-per-piece.test.ts` covers tools, engines, and routines. Each screen imports its area's three dictionaries separately (`apps/panel/src/i18n/provider.tsx:14-22`). | — |
| 5.7 | A notification-driven queue with no requeueing just to wait | Conforming | `apps/routines/src/runner.ts:122` (`listenTasks`) and `:85-91` (schedules the next `run_at`). None of the five routines called `enqueueTask`. | — |
| 5.8 | Every environment variable has a default | Conforming | `fences/env-vars-have-defaults.test.ts` and `fences/env-allowlist.ts` | — |
| 5.9 | Every repository check records an owner, reason, and review date | Conforming | `fences/fences-have-owner-and-review-date.test.ts`; all 15 files start with those three fields. | — |
| 5.10 | Each repository check enforces what its documentation claims | Nonconforming | `fences/no-raw-sql-outside-core.test.ts:8-9` rejects `import pg` and `.query(`. Broader claims appear in `docs/doctrine/isolamento.md:38` ("Não se escreve SQL fora de `packages/core`"), `:61`, `docs/doctrine/cercas.md:77`, and `AGENTS.md:162`. Searching `apps` and `packages/tools` outside tests found SQL in 49 files. `SECURITY.md:83-85` describes the check accurately. Also, `cercas.md:81` claims "documento não aponta para arquivo que não existe", but `docs-point-to-existing-files.test.ts:14-18` skips `install/README.md` and `.changes/`. Finally, `cercas.md:72-87` lists 14 checks when there are 15, omitting `system-access-is-allowlisted`. | Change the four claims to cover direct database connections and add the 15th check to the table. |
| 5.11 | One required aggregate check | Conforming | `gh api repos/s-actom/ARCANEX Voice/rulesets/27031185`: `required_status_checks: [{"context":"ready"}]`; `.github/workflows/ci.yml:336-360` | — |
| 5.12 | Contribution checks cover the paths changed by the contribution | Conforming | `.github/workflows/ci.yml:32-82` selects checks by changed path. Expired checks only warn on PRs (`fences/fences-have-owner-and-review-date.test.ts:47-52`). | — |
| 5.13 | Each job indicates the source of a failure | Nonconforming | Seven jobs have the explanation step (`ci.yml:98,152,193,222,252,279,326`), but `changes` (`:32-82`) does not. `images` and `install` omit `setup-outcome` so they always blame "esta mudança". If `changes` fails, `ready` links to an unexplained job failure. | Add the `explain-failure` step to `changes`. |
| 5.14 | CI tests a fresh install | Conforming | `ci.yml:134-135`: "Instalação nova (todas as migrations num banco vazio)". Run `ci push main success fb50506`. | — |
| 5.20 | CI tests updates from the latest release and has run that step | Not applicable | There is no published version (`gh api .../tags` returned 0). The step exists but is skipped (`ci.yml:136-143`). | — |
| 5.15 | CI runs the main workflow end to end without credentials | Conforming | `ci.yml:164-201` runs `apps/voice/src/simulated-call.db.test.ts`; CI on `main` passed. `pnpm demo` exists in `package.json` but CI does not run it. The assessor skipped it because it needs Docker. | — |
| 5.16 | CI builds and starts the images | Nonconforming | `ci.yml:241-251` says "Construir as três imagens, sem publicar". No step starts a container, so failures on startup can reach installers. | Start each built image with PostgreSQL and wait for its health endpoint. |
| 5.17 | Secret scanning in CI and before commits | Conforming | `ci.yml:287-334` pins Gitleaks version and digest. The local hook is `.agents/skills/deskvoice-contribuir/scripts/hooks/pre-commit:13-33` and runs only once a clone has used `arm-hooks.sh`. | — |
| 5.18 | Every "o CI prova X" claim names a job that runs it | Nonconforming | (a) `docs/decisions/0005-um-caminho-de-schema.md:45-46` and `docs/doctrine/versionamento.md:140-141` claim CI upgrades from the latest release, but the step has always been skipped. (b) `docs/doctrine/destrutivo-pede-confirmacao.md:99-100` says "no teste da tela". The dashboard has no UI test; its eight test files cover routes and functions. (c) For `AGENTS.md:162` ("SQL cru"), see 5.10. (d) `install/README.md:3-4` claims no script says "pronto" before checking. See 11.5. None of these claims names a job. | Name the job or test for each claim, stating "pulado até a primeira versão" where applicable, and replace "teste da tela" with "revisão". |
| 5.19 | Tests avoid wall-clock time, fixed ports, and host time zones | Nonconforming | `packages/core/src/queue.db.test.ts:63` compares with `Date.now()` with 60 s of slack. The assessor found no fixed listening port or host time zone dependence. Ten places wait 10 to 50 ms in wall-clock time (`setTimeout(resolve, N)`). | Compare with the database clock within the same query instead of `Date.now()`. |

<a name="6-autenticação"></a>

## 6. Authentication

| No. | Requirement | Result | Evidence | Smallest fix |
|---|---|---|---|---|
| 6.1 | Authentication decision table includes excluded features | Nonconforming | The design has one line (`docs/specs/2026-11-10-fundacao-design.md:149`). Searches for "segundo fator", "token de API", "convite", and "recupera" in `.md` files found no decision records. | Add a table to the design or a decision record with the nine items from chapter 06. |
| 6.2 | One function determines access by role | Conforming | `apps/panel/src/server/context.ts:164-166` defines `requireRole`, called at `:208`. The route search for `.role`, `role ===`, and `role !==` found no inline comparisons. `ui/me.tsx:9` compares the role in the browser only to hide buttons. | — |
| 6.3 | A new installation reaches the first useful screen without an undocumented security step | Conforming | There is no second factor or forced password change. Sign-in creates a session and returns its cookie (`auth/login/route.ts:46-47`; test at `auth.db.test.ts:24`). Browser behavior was not observed. | — |
| 6.4 | The installer creates the first user and does not receive the password as an argument | Conforming | `install/install.sh:320-326` passes the password over stdin. `apps/routines/src/cli/create-owner.ts:73-80` accepts only `--password-stdin`. The case at `create-owner.db.test.ts:55` checks that rerunning does not create another owner. | — |
| 6.5 | Emergency password recovery invalidates sessions | Conforming | `apps/routines/src/cli/reset-password.ts:36` and `reset-password.db.test.ts:31`. `install/test/09-reset-password.sh` ran all 18 checks successfully. No real server run was observed. | — |
| 6.6 | Sign-in does not reveal whether an account exists | Conforming | `auth/login/route.ts:36-41` returns the same message and checks a decoy hash. The case is at `auth.db.test.ts:39`. | — |
| 6.7 | Rate limiting does not let someone lock another user's account by email | Nonconforming | `auth/login/route.ts:18-27` counts attempts by email. The test at `auth.db.test.ts:52` says "blocks the e-mail after five failures, even with the right password". The limitation is noted in `SECURITY.md:79-82`. It can lock the owner out based on their email address. | Count attempts by email and source address together, keeping the per-address limit. |
| 6.8 | Operator secrets are encrypted at rest | Conforming | `apps/panel/src/server/settings.ts:32-37,52,74` and `trunks/route.ts:18`, with tests in `rules.db.test.ts:74,186`. | — |
| 6.9 | "limites conhecidos" states which security capabilities are absent | Nonconforming | `SECURITY.md:68-96` lists eight limits. It omits two-factor authentication, API tokens, invites, team management, password changes via the dashboard, and recovery by email. | Add six lines to the section. |
| 6.10 | Optional second factor | Not applicable | No two-factor authentication is implemented. | — |
| 6.11 | API token | Not applicable | No public API with tokens is implemented. | — |
| 6.12 | The server validates the session on every request | Conforming | `context.ts:143-159` reads the session and checks expiry. `handle` calls it at `:207`. The test is at `auth.db.test.ts:110`. | — |
| 6.13 | Every security setting in the dashboard has a test of its effect | Conforming | Caller ID trust: `send_whatsapp.db.test.ts:43` sends when enabled, and `:169` confirms by default. Approval default: `request_approval.db.test.ts:82-108`. Outbound calls: `outbound-policy.db.test.ts:46,51`. Recording notice: `call-session.db.test.ts:250-279`. | — |
| 6.14 | A failed security-setting read keeps the last good value | Conforming | There is no cache. Each use reads settings in the transaction (`packages/tools/src/settings.ts:4-7`). A read failure stops the operation. Missing or invalid settings use the strictest value (`approval.ts:30`, `send_whatsapp.ts:131`). | — |

<a name="7-multiempresa"></a>

## 7. Multi-tenancy

| No. | Requirement | Result | Evidence | Smallest fix |
|---|---|---|---|---|
| 7.1 | Every scoped table belongs to an organization | Conforming | `fences/every-table-has-organization-id.test.ts` and the catalog test in `packages/core/test/isolation.db.test.ts:123`. | — |
| 7.2 | One data access entry point, with direct access rejected | Conforming | `packages/core/src/with-org.ts:10-13`; `fences/no-raw-sql-outside-core.test.ts` rejects `import pg` and `.query(` | — |
| 7.3 | Only listed files can use system access | Conforming | `fences/system-access-is-allowlisted.test.ts` verifies the ten files and their rationales in `fences/system-access-allowlist.ts`. | — |
| 7.4 | The test checks the catalog and attempts cross-organization access | Conforming | `packages/core/test/isolation.db.test.ts:40-52` checks the catalog, `:170-227` checks cross-organization read, update, move, delete, and insert, and `:164` rejects a table without a fixture factory. | — |
| 7.5 | The test uses the application role in a database set up through the installer migration path | Conforming | `isolation.db.test.ts:111-116` verifies `deskvoice_app` has no `BYPASSRLS`. `scripts/test-db-setup.ts:46` applies migrations with `runMigrations`, used by the `migrate` service. The test supplies the role passwords itself. | — |
| 7.6 | Foreign keys include the organization where needed | Conforming | `db/migrations/20261110T230000_foundation.sql:59,117-118,140,153,169-170,187,203,238` and `isolation.db.test.ts:343`. | — |
| 7.7 | Shared resources use a fail-closed ownership rule | Conforming | `docs/decisions/0007-endereco-de-operadora-compartilhado.md` and `apps/voice/src/trunks.test.ts:119,135,232`. | — |
| 7.8 | No route assumes a single organization | Nonconforming | The public endpoint at `apps/panel/src/app/api/v1/system/health/route.ts:16` counts AI keys across organizations, and `:28-31` counts all lines. With multiple organizations, one without an engine key can see "motor configurado". Any visitor can see the installation-wide count of lines with problems. | Return session organization state in the dashboard and only component health on the public endpoint. |
| 7.9 | Organization identity comes from a session, key, or secret | Conforming | Dashboard routes use `session.organizationId` in `context.ts:213`. Searches for `organizationId` in `app/api` found session-derived values. The internal dashboard-to-voice API accepts organization in the body and authenticates with `INTERNAL_TOKEN` (`apps/voice/src/internal-api.ts:36-39,90-92`); see "Para a Fábrica". | — |
| 7.10 | The application role cannot bypass isolation | Conforming | `foundation.sql:15` sets `nobypassrls noinherit`. `isolation.db.test.ts:144` checks role memberships and `:302` verifies no switch to the system role. | — |
| 7.11 | Append-only audit | Not applicable | There is no audit table. | — |

<a name="8-administração"></a>

## 8. Administration

| No. | Requirement | Result | Evidence | Smallest fix |
|---|---|---|---|---|
| 8.1 | Every operator setting has a screen or a written decision to keep it on the server | Nonconforming | There is no inventory. User and password management (`install/reset-password.sh`), domain, public IP, scheduled backups, and updates stay on the server without a recorded decision. | Add an inventory under `docs/` with dashboard settings and server settings, including the reasons for the latter. |
| 8.2 | Every entity created in the dashboard can be edited and removed there | Conforming | Agent: `agents/[id]/route.ts:11,17`. Line: `trunks/[id]/route.ts:6,41`. Number: `phone-numbers/[id]/route.ts:9,21`. Do-not-call: `do-not-call/route.ts:12,23`. Test coverage: `rules.db.test.ts:321-407`. Buttons appear at `agents/[id]/page.tsx:240` and `line/page.tsx:97,212`. The assessor did not exercise them in a browser. | — |
| 8.3 | Every screen has a menu entry backed by a test | Nonconforming | The menu has seven entries (`apps/panel/src/ui/shell.tsx:29-37`). No test reads dashboard page paths from disk. The menu omits `calls/talk/page.tsx`. | Test the files under `app/(app)/**/page.tsx` against `NAV`, with explicit exceptions. |
| 8.4 | The health screen shows each component and connection | Nonconforming | The route returns five rows: dashboard, database, Asterisk, line, and engine (`system/health/route.ts:38`). It omits the routines worker and proxy, so an unavailable worker is invisible to operators. | Add a routines worker health row, for example time since the oldest queued task. |
| 8.5 | Destructive actions ask for confirmation naming the target | Nonconforming | Agent (`i18n/pt-BR/agents.ts:43`), line, and number (`line.ts:46,52`) name the target in confirmation. Do-not-call removal (`outbound/page.tsx:174`), AI key removal (`settings/page.tsx:52`), WhatsApp connector removal (`:224`), and webhook removal (`:276`) run without confirmation. The doctrine requires confirmation for do-not-call removal (`docs/doctrine/destrutivo-pede-confirmacao.md:45-46`). An unintended click can make it possible to contact someone who opted out. | Apply the same confirmation flow used for agents and lines to those four actions. |
| 8.6 | Dashboard team and role management | Nonconforming | No user screen or route. Searching "invite", "convite", "team", and "equipe" in `app`, `ui`, and `server` found only browser calling. **In progress on `feat/equipe-e-convites`.** | Finish the work already on that branch. |
| 8.7 | Separate installation administration | Not applicable | The dashboard serves one organization. | — |
| 8.8 | The dashboard explains every default protection | Unverified | A fresh running installation was unavailable. Source shows refusals with events and notices (`inbound.ts:57-58`, `outbound.ts:51`, `web-calls.ts:204`) and explanatory text at `i18n/pt-BR/agents.ts:24`. The browser was not checked. | — |
| 8.9 | Empty states explain why and errors name the affected item | Unverified | The assessor did not open the screens. Dictionaries contain empty states for agents, approvals, calls, costs, numbers, and webhooks (`i18n/pt-BR/*.ts`). `outbound.ts:29` says only "A lista está vazia." | — |
| 8.10 | Each integration has a connection test and third-party setup guide | Nonconforming | The phone line has a check (`trunks/[id]/check/route.ts`, tested in `rules.db.test.ts:512`). There is no test route for AI keys, WhatsApp connectors, or webhook settings. `settings/[key]/route.ts` only saves. `docs/guides/primeira-ligacao.md:93-104` does not explain where to get the key, what plan is required, or carrier setup time. | Add an AI key test button and a guide paragraph for each provider. |
| 8.11 | Each setting documents its scope | Nonconforming | The design lacks a scope table. In source, `settings` is per organization and limits are per agent. | Add a design table for setting, scope, and where to configure it. |
| 8.12 | Every administration route validates the caller's role | Conforming | All 15 write routes in `app/api/v1` declare `configure: true`. `rules.db.test.ts:39` tests operator access on all configuration routes, with another case at `:394`. | — |

<a name="9-doutrinas"></a>

## 9. Doctrines

| No. | Requirement | Result | Evidence | Smallest fix |
|---|---|---|---|---|
| 9.1 | Every doctrine cites its origin and enforcement method | Nonconforming | Seven of nine include both. The origin of `docs/doctrine/sistema-vivo.md` is in `AGENTS.md:123` but absent from the doctrine. `destrutivo-pede-confirmacao.md:99-100` points to a UI test that does not exist. | Add a "De onde vem" section to the living system doctrine and replace "teste da tela" with "revisão". |
| 9.2 | Living system adoption identifies the purpose, unit, boundary, gate, and paired measures | Nonconforming | `sistema-vivo.md:11-12` gives purpose and unit, and invariants 4 and 7 give the boundary. It names no automated gate beyond the PR checklist at `:98-110` and gives no pair of measures. | Name a gate, such as the simulated call test, and name one efficiency metric and one harm metric. |
| 9.3 | An omitted invariant has a written rationale | Nonconforming | The manual has nine invariants plus a timing rule. `sistema-vivo.md:21-96` includes seven. Nothing explains excluding feedback, purpose-limited information, or the timing rule. | Include them or document the reason for omitting each. |
| 9.4 | The four domain questions have written answers | Conforming | Abuse and regulated channels: `docs/doctrine/ligacoes-de-saida.md`. Personal data: `docs/guides/conformidade-brasil.md:43-52,59-67`. Irreversible actions on someone's behalf: `destrutivo-pede-confirmacao.md:83-93`. These answers are spread across three files. | — |
| 9.5 | Risky capabilities default to off and code enforces the limits | Conforming | `outbound-policy.db.test.ts:51` covers the default disabled state and `:59,70,93,116,127` cover individual refusals. `rules.db.test.ts:278` requires purpose and legal basis. See also `create-owner.db.test.ts:17`. | — |
| 9.6 | A documented legal control comes with a compliant default | Conforming | `apps/voice/src/call-session.ts:75,282` uses the default recording notice when settings are empty. Covered in `call-session.db.test.ts:279` and for browser calls in `web-calls.db.test.ts:194`. | — |
| 9.7 | The operator selects the default approval outcome | Conforming | `packages/tools/src/approval.ts:24-31` and `request_approval.db.test.ts:82` show that the model does not choose the default. | — |
| 9.8 | Documents who is responsible for data and how retention is enforced | Nonconforming | Responsibility is documented in `docs/guides/conformidade-brasil.md:8,51-52`. The guide leaves retention to the operator. There is no retention period or transcript purge routine. Cleanup removes only completed tasks (`apps/routines/src/runner.ts:119`), so transcripts remain indefinitely. | State the absence of automatic retention and document manual deletion, or add configurable retention. |
| 9.9 | Inherited doctrines use the names in the chapter 09 table | Nonconforming | Six names match. "Trabalho de agentes no repositório" uses `operacao-de-agentes.md`, a filename used for a different topic in the sibling product. Packaging and paired verification doctrines are absent. | Rename the file and update its links. `docs-point-to-existing-files` detects remaining broken references. |
| 9.10 | Doctrine skill | Conforming | `.agents/skills/deskvoice-doutrina/SKILL.md` | — |

<a name="10-contribuição"></a>

## 10. Contributions

| No. | Requirement | Result | Evidence | Smallest fix |
|---|---|---|---|---|
| 10.1 | Repository hosted under an organization | Conforming | `gh api repos/s-actom/ARCANEX Voice`: `owner_type: Organization` | — |
| 10.2 | The five project documents | Conforming | Opened all five files: `CONTRIBUTING.md`, `GOVERNANCE.md`, `CREDITS.md`, `SECURITY.md`, and `CODE_OF_CONDUCT.md`. | — |
| 10.3 | Product rules explain their rationale | Nonconforming | `GOVERNANCE.md:25-26` says each rule has a rationale. Rules 1, 2, 3, and 7 give one or refer to a doctrine. Rules 4 (`:60-64`), 5 (`:66-69`), and 6 (`:71-74`) do not. | Add one sentence of rationale to each of the three rules. |
| 10.4 | The decision request format includes a default and a deadline | Conforming | `GOVERNANCE.md:86-115` | — |
| 10.5 | Approval by someone other than the author, with a merge queue | Nonconforming | The live ruleset allowed organization admin bypass (`gh api .../rulesets/27031185`: `bypass_actors: OrganizationAdmin, pull_request`; `scripts/github/apply-ruleset.sh:49-51`). `gh pr list` showed `reviewDecision: REVIEW_REQUIRED` for PRs #2, #3, and #4, merged by their author. `gh run list` showed no `merge_group` runs. Nothing named a reviewer under a sole maintainer. Three changes reached `main` without independent review. | Record who reviews, allowing a distinct review agent, and remove `bypass_actors`. |
| 10.6 | Contribution skill offers read-only preflight and hooks | Conforming | `.agents/skills/deskvoice-contribuir/scripts/preflight.sh:4,146` exits 0; `hooks/pre-commit` and `hooks/pre-push` are available. | — |
| 10.7 | Tools use the original repository as their comparison base | Conforming | `preflight.sh:28`, `pre-commit:8`, and `pre-push:8` use `upstream/main` when available. See `who-am-i.sh:14,37`. | — |
| 10.8 | The welcome workflow gives no review and checks out no code | Conforming | `.github/workflows/welcome.yml` has no `uses` and is covered by `fences/welcome-does-not-checkout.test.ts`. All four runs skipped because PRs came from the same repository, so no welcome comment had been sent. | — |
| 10.9 | The contribution template defines what counts as project work | Conforming | `CONTRIBUTING.md:102-108`; `.github/PULL_REQUEST_TEMPLATE.md:17-26` | — |
| 10.10 | Skills in a neutral folder with verified mirrors | Conforming | `.agents/skills/`; `fences/skills-mirror-is-in-sync.test.ts` | — |
| 10.11 | Triage procedure | Not applicable | The queue had one PR, now closed. | — |
| 10.12 | Who responds, how soon, and in which channel | Conforming | `CONTRIBUTING.md:116-123` identifies one person, up to three business days, in the PR or issue. See `SECURITY.md:13-14` for security. Discussions has no response deadline. | — |

<a name="11-instalação"></a>

## 11. Installation

| No. | Requirement | Result | Evidence | Smallest fix |
|---|---|---|---|---|
| 11.1 | One-line installation on a newly provisioned server | Unverified | The one-liner ran once on a shared machine. No clean server was tested. | — |
| 11.2 | No step asks the operator to edit a file | Conforming | The real installation used environment variables for answers and generated three environment files (`install/_common.sh:101-128`). When another proxy owns ports 80/443, it asks for one line in that proxy's configuration (`install/install.sh:351-364`), outside ARCANEX Voice. | — |
| 11.3 | Running the installer again changes nothing | Unverified | The test covers only secrets (`install/test/02-env-and-templates.sh:30-31`). No test ran `install.sh` outside the mock. A comparison of two runs on a real installation was missing. | — |
| 11.4 | Dry run and unattended modes | Conforming | `bash install/install.sh --dry-run --yes` exited 0 with an empty target directory. `install/test/04-dry-run.sh` passed 42 checks. | — |
| 11.5 | Scripts verify success through the user-facing path before claiming it | Nonconforming | `install/install.sh:335-350` waits for health and prints the URL. The probe runs inside the containers (`install/healthcheck.sh:61,75`, `http://127.0.0.1:3000` and `:8090`). It does not check the public URL, Caddy, or its certificate, so it can print "Painel: https://..." while the domain is unreachable. | Request the public URL at the end and show a clear warning if it does not respond. |
| 11.6 | Health shows each connection and exits according to severity | Nonconforming | Exit codes 0, 1, and 2 are in `install/healthcheck.sh:122-128`. `07-healthcheck.sh` passed 51 checks. Only voice-to-Asterisk has its own connection row (`:77-85`). Missing rows are proxy-to-dashboard, proxy-to-`/voice-ws` (noted in `docs/decisions/0008-chamada-pelo-navegador.md:34`), dashboard-to-database (the dashboard row is always `ok`, `system/health/route.ts:38`), and routines-to-database (`:89` checks only "processo rodando"). | Add rows for public URL reachability, `/voice-ws`, and the routines database connection. |
| 11.7 | Installer writes with explicit file permissions | Conforming | `install/_common.sh:83-92` sets 600, `:154` sets 644, `:165` sets 700, and `:280` sets 600. The `umask 077` case in `install/test/02-env-and-templates.sh:56` ran with 58 checks and no failures. | — |
| 11.8 | Restore verifies backups and row counts verify restore | Conforming | See `install/backup.sh:65-73` and `install/restore.sh:72-84,115-124`. `install/test/06-backup-restore.sh` passed 65 checks on mocked Docker. This audit did not exercise a real PostgreSQL restore. | — |
| 11.9 | An update has been exercised between two releases | Not applicable | No version has been published. | — |
| 11.10 | Diagnostics mask secrets | Conforming | `install/diagnose.sh:88` passes output through `mask_secrets`. `install/test/05-diagnose.sh` passed 23 checks. | — |
| 11.11 | Detects an existing proxy | Conforming | `install/install.sh:171-198`; `install/test/04-dry-run.sh:10-27` | — |
| 11.12 | The running version is visible externally | Nonconforming | The image receives `APP_VERSION` (`Dockerfile:22-23,28-29,44-45`). A search of `.ts` and `.tsx` found no code reading it. No endpoint returns it. | Return `APP_VERSION` on public health. |
| 11.13 | Installed on the partner's VPS and another provider's | Nonconforming | One install on the partner's test VPS (PR #3), with no other provider tested. The audit drafted a record at `docs/fundacao/instalacao-real.md`. | Install on another provider and add evidence to the record. |
| 11.14 | Install kit errors give a reason and the next command | Conforming | `install/_common.sh:38-43` (`die "<o que>" "<o que fazer>"`); `:49-53` includes the script and line on unexpected failure. | — |
| 11.15 | Defaults warn when a feature is not suitable for production | Conforming | Without a domain, the installer warns that HTTPS is unavailable (`install/install.sh:222-223`). The simulator warning is at `:383-384`, and the unpublished image warning at `:307`. | — |
| 11.16 | Installer verifies the created account can sign in | Nonconforming | `install/install.sh:320-326` checks only that the owner exists in the database with `owner_exists` at `:72-76`. It never attempts to sign in. | Before the `unset` at line 328, use the password still in memory for a final request to `/api/v1/auth/login`. |
| 11.17 | The README identifies verified environments and describes what to do elsewhere | Nonconforming | `README.md:63` asks for "Ubuntu 22.04 ou mais nova". It does not identify a verified provider, architecture, or install mode, or explain what to do on Debian, ARM, a local machine, or managed hosting. `README.md:106` still says VPS installation awaits evidence. | Add a short table with verified environments, dates, methods, and what is known for unverified ones. |
| 11.18 | Secrets are provided only to processes that use them | Conforming | `install/_common.sh:13-16,101-128`; `deploy/docker-compose.yml:16,48` passes `migrate.env` only to `migrate`; test at `02-env-and-templates.sh:24`. | — |
| 11.19 | The kit refuses to run from a different installation directory | Nonconforming | `require_install` in `install/_common.sh:310-316` only checks for environment files in the current folder. A search for "pasta da instala" and "working_dir" in `install/` found no source-folder check. The Compose project name is fixed in `deploy/docker-compose.yml:12`, so running `install.sh` in another clone can generate new secrets while controlling the same containers. | Read the folder of the running `deskvoice` project using `docker compose ls` and refuse if it differs. |
| 11.20 | Each published port is needed in its deployment mode | Conforming | With Caddy it publishes 80, 443, 5060/udp, and the audio range (`deploy/docker-compose.yml:96-98,123-124`). With another proxy, bind the voice port to `127.0.0.1` (`install/_common.sh:266-282`), covered by `04-dry-run.sh:66-67`. | — |

<a name="12-distribuição"></a>

## 12. Distribution

| No. | Requirement | Result | Evidence | Smallest fix |
|---|---|---|---|---|
| 12.1 | Repository check requires a published image for each production service | Nonconforming | No such check existed among the 15 files in `fences/`. | Add a check of `deploy/docker-compose.yml` to reject a production service without an `image`. |
| 12.2 | After the first release, installation fails clearly when the image is missing | Nonconforming | `install/install.sh:305-311` and `install/update.sh:102-107` build on the VPS when `pull` fails, including after a first release. | Once a version tag exists, return an error with the command to run. |
| 12.3 | Installation records a numeric release version | Nonconforming | `install/_common.sh:105` writes `DESKVOICE_VERSION=stable`. `install/test/08-update.sh:15` confirms "Atual: stable". | Resolve the channel to a release number during installation and record that number. |
| 12.4 | Image name and version format come from one source | Nonconforming | The prefix appears in `.github/workflows/publish-image.yml:26`, `install/_common.sh:106`, and `deploy/docker-compose.yml:44,55,67,83`. CI uses `X.Y.Z`, the updater uses `vX.Y.Z`, and `publish-image.yml:89-94` publishes both to compensate. | Use one shared file and one format. |
| 12.5 | Images are available for the declared architectures | Conforming | `publish-image.yml:87` lists `linux/amd64,linux/arm64`. The workflow had never run. `ROADMAP.md:74` still lists "Imagens ARM" as open. | — |
| 12.6 | Tags come only from CI on the default branch | Conforming | `.github/workflows/release.yml:102-165` tags on a `push` to `main` only for a commit from a same-repository `release/<versão>` PR. | — |
| 12.7 | Release notes are assembled from fragments and version is calculated | Conforming | `fences/release-fragments-are-valid.test.ts`, `scripts/release/version.ts:12-24`, and four fragments in `.changes/`. | — |
| 12.8 | The "Exige ação" section is part of the fragment | Conforming | `.changes/README.md` documents it under "Quando o operador precisa agir". Both `.changes/falar-com-o-agente.md` and `.changes/instalacao-em-servidor-endurecido.md` include `## Requer atenção` with the command. | — |
| 12.9 | The entire release runs through CI | Not applicable | No release had been cut (`gh api .../releases` returned 0). | — |
| 12.10 | Documentation and dashboard cover the declared languages | Nonconforming | The dashboard has three dictionaries. The design declares pt-BR, English, and Spanish (`docs/specs/2026-11-10-fundacao-design.md:144-146`). Only the README covers all three. `CONTRIBUTING` covers two and other docs only pt-BR, acknowledged in `ROADMAP.md:77`. | State which documents are translated or complete the missing translations. |
| 12.11 | How-to guidance lives in the repository and is checked for each release | Nonconforming | Six guides live in `docs/guides/`. Searching `docs`, `.agents/skills`, `.changes/README.md`, and `.github` found no release step for reviewing them. | Add "guias conferidos contra esta versão" to the release PR template in `release.yml:88-97`. |

<a name="13-método"></a>

## 13. Method

| No. | Requirement | Result | Evidence | Smallest fix |
|---|---|---|---|---|
| 13.1 | Foundation design separates owner and implementer decisions | Conforming | `docs/specs/2026-11-10-fundacao-design.md:3-4,24-35,142-153` | — |
| 13.2 | The error table covers each lesson from `licoes.md` | Nonconforming | `docs/specs/2026-11-10-fundacao-design.md:123-140` has 14 rows without lesson IDs or enforcement links. `licoes.md` has groups A through M. | Add one row per lesson, with the path or "ainda não cobrado". |
| 13.3 | Independent review was completed and its report retained | Nonconforming | `fences/system-access-is-allowlisted.test.ts:3-4` cites "achado da revisão fria de 2026-11-11", establishing that it happened. The repository has no copy of the report. | Save the report in `docs/fundacao/revisao-fria.md`. |
| 13.4 | Each resolved blocker points to its fix | Nonconforming | Without a report, there is no list. Traces remain in the check above and in `docs/decisions/0007`. | Include a blocker-to-commit table alongside the report. |
| 13.5 | Real installation preceded publication | Nonconforming | The repository became public at 2026-11-11T12:09Z (the `created_at` from `gh api`). PR #3 fixed the installation defect at 13:47Z. The installation record was created only during this audit. | Record the owner's written acceptance of the historical deviation and apply the rule to the next project. |
| 13.6 | Lessons shared back with DeskLabs Factory | Conforming | The Factory at `30797dc` contains ARCANEX Voice lessons E7–E11 and K1–K15 (`licoes.md:74-78,141-155`). | — |
| 13.7 | One end-to-end pass through real entry points before and after independent review | Nonconforming | No record. The team had a voice conversation with a real engine through a test client. They did not exercise a browser or carrier call. | Make a call through the actual browser and retain the output. |
| 13.8 | The owner used the product and recorded what they could not do | Nonconforming | The file was absent at the assessed commit. This audit drafted `docs/fundacao/uso-pelo-dono.md` without committing. | Commit the file. |
| 13.9 | Inventory of configured but untested capabilities | Nonconforming | The assessed commit did not include this file. The list existed only in the Factory's `referencia.md`. This audit drafted `docs/fundacao/nao-exercitado.md` without committing. | Commit the file. |

---

<a name="o-que-referenciamd-afirma-sobre-o-deskvoice-conferido"></a>

## Verification of ARCANEX Voice claims in `referencia.md`

<a name="configurado-e-ainda-não-exercitado"></a>

### "Configurado e ainda não exercitado" (Configured but not exercised)

| Claim | Verification |
|---|---|
| The CI upgrade step never ran | Confirmed: `ci.yml:139-143`; zero tags. |
| Merge queue configured but no contribution used it | Confirmed. The ruleset contains `merge_queue`, and there were zero `merge_group` runs. |
| Image publishing and release cuts never ran | Correct in effect. `release.yml` ran four times on `push` to `main` without creating a tag. `publish-image.yml` never ran. |
| Images for a second architecture | Confirmed |
| The updater never updated an installation | Confirmed. With no tag, `update.sh:40` stops with "Ainda não há nenhuma versão publicada". |
| The welcome workflow never ran | Imprecise. The workflow triggered four times, but the job skipped same-repository PRs and never posted a comment. |
| Only unattended mode ran on a real machine | Confirmed from the owner's account |
| Shared machine only | Confirmed from the owner's account |
| Main workflow with real providers ran only under simulation | **Out of date.** A real voice engine powered a conversation through a test client on 11/11. Browser and carrier calling were still unverified. |
| The dashboard shows zero cost for real engines | Unconfirmed. Both engines have pricing and emit usage (`gemini-live.ts:66-73,130-133` and `openai-realtime.ts:61-68,126-127`). The assessor did not see the dashboard for a real call. |

<a name="onde-a-referência-diverge"></a>

### "Onde a referência diverge" (Differences from the reference)

Confirmed as written: 4.1, 4.7, 4.5, 5.16, 6.1, 6.9, 8.3, 8.6 (fix in progress), 9.3, 12.1, 12.2,
12.3, 13.5, and the branch ruleset script.

Outdated or imprecise claims:

- **9.8:** The reference says "num guia, e não numa doutrina". The requirement accepts a guide. The
  finding is that retention is neither documented nor enforced.
- **10.5:** The reference says "primeiras contribuições". There were now three PRs (#2, #3, and #4),
  all merged by their author with review pending.
- **"Ainda não medidos":** The audit evaluated the whole list. Item 2.12 omits more than contracts,
  as noted in its row. Item 2.15 is level C and its condition has not occurred. Item 11.16 is
  confirmed.

Deviations observed here and omitted from the reference: 1.4, 1.7, 2.4, 2.13, 2.16, 3.1, 3.3, 3.4,
4.2, 5.2, 5.10, 5.13, 5.18, 5.19, 6.7, 7.8, 8.1, 8.4, 8.5, 8.10, 8.11, 9.1, 9.2, 9.8 (retention),
9.9, 10.3, 11.5, 11.6, 11.12, 11.13, 11.17, 11.19, 12.4, 12.10, 12.11, 13.2, 13.3, 13.4, 13.7, 13.8,
and 13.9.

---

<a name="para-a-fábrica"></a>

## Notes for DeskLabs Factory

<a name="itens-ambíguos"></a>

### Ambiguous items

- **2.4.** "As ocorrências dizem o mesmo" has no criteria. Chapter 02, rule 2 calls for different
  wording in the overview block, requirements table, cost guide, and installer output. Check instead
  that each mention clearly identifies the partnership.
- **2.10.** "Todo custo de provedor" includes carrier and VPS invoices the product cannot measure.
  ARCANEX Voice measures AI use and explains that scope. Suggested wording: "custo que o produto origina
  e consegue medir".
- **2.14 and 2.15.** "Primeiro uso real" needs a definition. It is unclear whether a test
  installation or a test-client conversation qualifies.
- **5.13.** Clarify whether "Cada job" includes the path selection job and aggregator.
- **5.14.** "O CI instala do zero" could refer to the full product. The chapter 05 table describes
  database setup.
- **5.15.** The suggested evidence is "o comando de demonstração". ARCANEX Voice CI runs the main
  workflow test. The separate `pnpm demo` command is not part of CI.
- **7.9.** An internal API between product services takes the organization from the body and
  authenticates a shared secret that does not scope the organization. Clarify whether "nunca do
  corpo" covers service-to-service requests.
- **7.8.** Public health describes the installation. Clarify what it can disclose when there are two
  organizations.
- **8.1.** "O inventário" has no required name or path.
- **1.4.** Clarify whether the enforcement links must be in `VISION.md` itself.

<a name="itens-impossíveis-de-conferir-do-jeito-indicado"></a>

### Items that cannot be checked using the prescribed evidence

- **6.3, 8.2, 8.4, 8.5, 8.8, and 8.9** ask for UI execution. Without a browser test, reading source
  can establish absence for 8.4 and 8.5 but cannot prove working behavior. Point to a browser test
  so reviewers can assess a concrete file.
- **12.2 and 12.11** are level F but assume a release exists ("depois da primeira versão", "a cada
  versão"). Before that, only the documented mechanism can be reviewed.
- **13.5** cannot be corrected after publication. State how to handle the historical deviation.
- **11.1 and 11.13** require a newly provisioned server and two VPS providers. The audit can only
  read the results. Both could require a "registro com evidência".

<a name="itens-duplicados"></a>

### Overlapping requirements

- **5.10 and 5.18:** A check weaker than its documentation fails both items.
- **11.13 and 13.5:** Both require the record of a real installation.
- **13.9 and `referencia.md`:** The untested-path inventory is required by both the Factory and the
  product. Lesson K11 points to `referencia.md`. Use one source.
- **11.5, 11.16, and rule 3 of chapter 11:** All require "conferir pelo caminho do usuário".

<a name="onde-o-deskvoice-contraria-a-régua-por-uma-razão-que-parece-boa"></a>

### Deviations with a rationale worth keeping

- **6.14.** The checklist says "manter o último valor bom". ARCANEX Voice reads each value on use and
  fails the operation if reading fails. There is no cached value to become stale and no permissive
  fallback. This was marked conforming for the result. Rewrite the item in terms of the intended
  result.
- **5.12.** Expired dates warn on PRs and fail only on `main`
  (`fences/fences-have-owner-and-review-date.test.ts:47-52`). This applies the chapter 05 rule to
  the check and could be documented as an example.

<a name="defeitos-que-a-lista-não-pegaria"></a>

### Defects outside the checklist

- **The dashboard has no browser tests.** Doctrines refer to "teste da tela", yet no checklist item
  explicitly requires a test that drives a browser.
- **No test exercises the real write path of `install.sh`,** even with the Docker stub. Kit tests
  cover functions and dry run. The path that writes files, launches services, and creates the user
  ran only in a live install.
- **K9 and the implementation disagree.** `licoes.md` says "sem domínio, o painel sobe só local" and
  cites `install/install.sh`. At the assessed commit the dashboard without a domain served its IP
  without HTTPS (`install/install.sh:249,261`), as the test confirmed
  (`install/test/04-dry-run.sh:61-65`: "sem domínio: publica para fora"). Local-only mode requires
  `DESKVOICE_PANEL_LOCAL_ONLY=yes`. K9 is not covered by the checklist, and 11.15 passes because a
  warning exists.
- **No checklist item covers K12.** `.github/dependabot.yml` groups minor releases and does not
  address majors. PR #1 proposed a major upgrade on day one.
- **The secret scan hook is optional.** Item 5.17 passes if a hook exists, but it works only in a
  clone initialized with `arm-hooks.sh`.
- **9.9 checks names only.** Chapter 09 lists packaging and paired verification as inherited
  doctrines. ARCANEX Voice lacks both and no item requires their existence.
