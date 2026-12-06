<a name="conformidade-do-deskvoice-com-a-fábrica-desklabs"></a>

# DeskVoice Compliance with the DeskLabs Factory

- **Assessment date** 2026-11-12
- **Assessed commit** `bfa6d6e` (branch `main`, after PR #30). CI for `main` passed on that commit.
  `gh run view 43166014545` reported `completed success` and all eight jobs succeeded.
- **Benchmark** DeskLabs Factory at commit `0b250fa` (`conformidade.md`, 208 items: 155 at Level F,
  43 at Level L, and 10 at Level C).
- **Assessors** Independent audit agents who did not write the code. No fixes were made during the
  assessment. The previous report from 11/11 is preserved at
  [`conformidade-2026-11-11.md`](conformidade-2026-11-11.md).

<a name="como-foi-medido"></a>

## Assessment method

- We reassessed every item against the `main` branch as it stood that day. We did not carry over the
  11/11 statuses.
- For file and reading items, the auditors opened the file during the assessment. The evidence gives
  the path and line.
- The auditors ran the following commands during the assessment. All passed.
  - `pnpm fences` (19 files, 41 tests)
  - `pnpm lint`, `pnpm typecheck`, and `pnpm test` (30 files, 342 tests)
  - `bash install/test/run.sh` (17 files, 1220 checks, 0 failures, using the installer test suite's
    mock Docker)
  - `bash install/install.sh --dry-run --yes` using sample answers in a scratch directory.
- The database tests (`pnpm test:db`) did not run locally because Docker was off and remained off.
  Their evidence consists of the test source and the `main` CI job for `bfa6d6e`.
- The auditors did not start the system or access a VPS. They counted runtime items as conforming
  only when they could point to evidence.
  - CI runs (`gh run list`, `gh run view`, and job logs)
  - published releases (`gh release list` returned `v0.1.0` and `v0.2.0`)
  - records in [`instalacao-real.md`](instalacao-real.md) and
    [`nao-exercitado.md`](nao-exercitado.md).
- Claims without traceable evidence were marked **Unverified**, with the evidence needed to verify
  them.
- The auditors used GitHub for read-only inspection (`gh api`, `gh pr list`, `gh run list`,
  `gh run view`, and `gh release list`). They also cloned the site repository into a scratch
  directory for read-only inspection.
- Level L items awaiting an owner decision were scored in their state at the time, with the
  outstanding decisions cited. These covered the site at deskvoice.com.br, the app domain, the
  default panel setup without a domain, and the autonomous agent team.

<a name="contagem"></a>

## Counts

| Result | Level F | Level L | Level C | Total |
|---|---|---|---|---|
| Conforming | 104 | 21 | 0 | 125 |
| Nonconforming | 46 | 21 | 0 | 67 |
| Unverified | 5 | 1 | 0 | 6 |
| Not applicable | 0 | 0 | 10 | 10 |
| Different decision | 0 | 0 | 0 | 0 |
| **Total** | **155** | **43** | **10** | **208** |

No item was marked "decidido diferente". Decision record `0009-autenticacao.md` documents the
consequence of email lockout (6.7). It omits the rejected alternative and the cost of departing from
the standard, so it does not qualify as a decision.

The 21 nonconforming Level L items were distributed as follows.

- **16 from section 15 (15.1 through 15.16).** The autonomous team awaited an owner decision. Item
  15.6, administrator bypass in the branch rule, applies regardless of whether the team exists.
- **3 for the site (14.3, 14.12, 14.14).** The latter two, language options and the course, also
  depended on pending decisions.
- **4.9 and 11.9.**

**Missing evidence for the six unverified items**

| Item | Level | Missing evidence |
|---|---|---|
| 2.19 | F | A fresh assistant session with no prior context and only the repository address. Nobody recorded one, and this assessment could not substitute for it. |
| 6.5 | F | `install/reset-password.sh` on a real installation. It ran only against mock Docker. A CI database test exercises the code. |
| 8.9 | F | A browser test or live run opening the empty lists on a fresh installation. |
| 11.3 | F | Two successive installer runs of the same version on a real installation, with their comparison recorded. |
| 11.8 | F | A restore on a real installation with a recorded count. Backups ran during upgrades. Restores ran only in simulation. |
| 12.12 | L | A browser click on the update button, either in a browser test against a mock agent or on a real installation. |

<a name="comparação-com-1111"></a>

## Comparison with 11/11

The benchmark grew from 154 to 208 items. 54 were new.

- 2.17 through 2.19, 4.8, 4.9, 5.21, 6.15, and 9.11
- 10.13, 11.21 through 11.25, and 12.12 through 12.19
- All of section 14 (site) and section 15 (autonomous team).

The benchmark also added Level L. On 11/11, 57 Level F items were nonconforming. On the assessment
date, 46 were nonconforming, with 13 more Level F items in the benchmark.

**18 items moved from Nonconforming to Conforming**

| Item | What changed |
|---|---|
| 1.7 | The README describes browser calling, WhatsApp, and updating through the panel in all three languages. |
| 2.4 | The installer's final line identifies the link as a partner link. |
| 2.16 | Incoming calls have an adjustable per-organization concurrency limit in the panel (PR #8). |
| 3.3 | Postgres and Caddy are pinned by digest and covered by repository check `third-party-images-are-pinned`. |
| 5.16 | The `install` job builds the images and starts every service on the runner. |
| 6.1 | `docs/decisions/0009-autenticacao.md` includes the decision table, including capabilities omitted from the design. |
| 8.4 | The "Saúde do sistema" screen has nine rows and a CI browser test (PR #30). |
| 8.5 | Every remove button asks for confirmation and names the target. |
| 8.6 | The panel supports team management, invitations, and roles (PR #5). |
| 11.5 | Each installer script checks the operator's path before reporting success. |
| 11.16 | The installer signs in through the panel with the owner it created. CI fails without "Login conferido". |
| 12.1 | Two repository checks together reject production services without published images. |
| 12.2 | An absent image for a published version produces an explicit error. Builds on the VPS are reserved for use before the first release or when `--build` is requested. |
| 12.3 | The installer saves the version number. A real installation recorded `0.1.0`. |
| 12.4 | Image addresses come only from `deploy/images.env`, and tag conversion comes only from `_common.sh`. |
| 13.5 | The record documents that the order was reversed. The item was changed to accept that order. |
| 13.8 | The owner's usage record was added to the repository. |
| 13.9 | The repository now lists what had not been exercised at the time. |

**Other status changes**

- **Not applicable to Conforming**. 5.20 (the upgrade from the latest release ran in CI) and 12.9
  (CI produced the entire 0.2.0 release).
- **Not applicable to Nonconforming**. 11.9. Releases exist, and automatic rollback had never run on
  a VPS.
- **Unverified to Conforming**. 8.8, based on browser tests against a fresh installation.
- **Unverified to Nonconforming**. 11.1. The installation record says it had never run on a clean
  machine.
- **Conforming to Nonconforming**. 4.3 and 12.6.
  - 4.3. PR #25 added a literal color in `whatsapp-panel.tsx:221`.
  - 12.6. The benchmark began requiring a repository tag rule. None existed at the time.
- **Conforming to Unverified**. 6.5 and 11.8. This assessment used a stricter standard for runtime
  items: evidence had to come from a run outside simulation.

The following items remained nonconforming, some with a smaller gap: 1.4, 2.12, 2.13, 3.1, 3.4, 4.1,
4.2, 4.5, 4.7, 5.2, 5.10, 5.13, 5.18, 5.19, 6.7, 6.9, 7.8, 8.1, 8.3, 8.10, 8.11, 9.1, 9.2, 9.3, 9.8,
9.9, 10.3, 10.5, 11.6, 11.12, 11.13, 11.17, 11.19, 12.10, 12.11, 13.2, 13.3, 13.4, and 13.7.

---

<a name="1-visão"></a>

## 1. Vision

| No. | Level | Requirement | Result | Evidence | Impact and smallest fix |
|---|---|---|---|---|---|
| 1.1 | F | `VISION.md` states the thesis, name, beliefs, audiences, model, non-goals, writing style, and direction. | Conforming | `VISION.md:7` (thesis), `:20` (name), `:58` (beliefs), `:75` (audiences), `:85` (model), `:107` (failure), `:117` (writing style), and `:128` (direction). | — |
| 1.2 | F | The thesis describes the outcome regardless of channel. | Conforming | `VISION.md:7-18`; `AGENTS.md:12-13`: "A ligação não é o produto, é o começo de um trabalho" | — |
| 1.3 | F | Each part of the central phrase points to a component. | Conforming | `VISION.md:31-38` names a component for each of the four parts: agent, limits and outbound policy, notification/approval and transfer, and outcome and queue. | — |
| 1.4 | F | Each non-goal points to the test, repository check, or review item enforcing it. | Nonconforming | `VISION.md:107-115` and `docs/specs/2026-11-10-fundacao-design.md:57-65` list five non-goals without references. `AGENTS.md:155-160` turns two of them into anti-patterns, also without references. The guards exist in code, including `call-session.db.test.ts:355` for the cost cap, `outbound-policy.db.test.ts:51` for outbound dialing, and repository check `env-vars-have-defaults` for SSH. | Reviewers cannot locate a non-goal's guard and may miss its removal. Add a "quem guarda" column to the design list giving each test or repository check path, or "revisão". |
| 1.5 | F | The three types of "não" are separate. | Conforming | Outside the foundation: `docs/specs/2026-11-10-fundacao-design.md:48-55`. Outside the planning horizon: `ROADMAP.md:46-50`. Permanently out of scope: `GOVERNANCE.md:50-58` (rule 3), and `ROADMAP.md:49` "Não é adiamento. É regra de produto". | — |
| 1.6 | F | A record defines the boundary with every sibling product. | Conforming | `docs/decisions/0001-fronteira-com-o-deskcomm.md` | — |
| 1.7 | F | The README states the extent of verification for each capability. | Conforming | `README.md:116-149` lists 20 capabilities and how far each was verified. Examples include "Falar com o agente" (`:138`, using a test client rather than a browser), WhatsApp pairing by QR code (`:145`), and updates from the panel (`:148`, "ainda sem prova numa instalação real"). All three languages share the same table (`grep -c '^\| '` counted 26 rows each). `:147` lagged behind the installation record, as `update.sh` had already updated real installations (`docs/fundacao/instalacao-real.md`, entry at 19:10). The README also states "backup e restauração conferidos à mão num Postgres real", which `docs/fundacao/nao-exercitado.md` says was never recorded. | Correct line 147 in all three languages. |


<a name="2-modelo-de-negócio"></a>

## 2. Business model

| No. | Level | Requirement | Result | Evidence | Impact and smallest fix |
|---|---|---|---|---|---|
| 2.1 | F | Name the partner in the vision and in a README block before the command. | Conforming | `VISION.md:90-91`. `README.md:37-44` appears before the command in `:51`. | — |
| 2.2 | F | The block says another VPS works the same way and identifies the link as a partner link. | Conforming | `README.md:41` ("pelo link da parceria") and `:43-44` ("Qualquer outra VPS com Docker funciona pelo mesmo comando, sem nenhuma diferença de recurso") | — |
| 2.3 | F | No folder, file, or variable uses the partner's name. | Conforming | `git ls-files \| grep -i hostgator` returned nothing. The same search for "install" found 47 files. Identifier searches (`hostgator_`, `[a-z_]hostgator`, `hostgator =`) found only test case `install/test/03-network.sh:51`, which supplies the name as text. The variables are neutral: `PARTNER_NAME`, `PARTNER_URL`, and `PARTNER_OFFER` (`install/partner.env:5-7`). | — |
| 2.4 | F | Every occurrence identifies it as a partner link and promises no additional capabilities. | Conforming | `grep -rn 52708-141-3-52` found 12 occurrences. Each describes the partnership: `README.md:41,71`, `README.en.md:44,74`, `README.es.md:46,76`, `AGENTS.md:31-35`, `.agents/skills/deskvoice-instalar/SKILL.md:30-36` (and its mirror), `docs/guides/custos.md:20-22`, `docs/guides/primeira-ligacao.md:42`, `install/README.md:28`, and `install/partner.env:6-7`. The installer now ends with "por link de parceria, que apoia o projeto" (`install/install.sh:625`). None promises additional capabilities. | — |
| 2.5 | F | The installer mentions the partner only under a tested condition. | Conforming | `install/install.sh:624` (only with `partner_hint_allowed`). `install/_common.sh:531-536`. `bash install/test/03-network.sh` recorded 32 passes and 0 failures, including "HostGator: não mostra" and "fabricante genérico: na dúvida não mostra". | — |
| 2.6 | F | "Caminho genérico nunca sabotado" and "sem recurso pago" are product rules. | Conforming | `GOVERNANCE.md:66-69` (rule 5) and `:71-74` (rule 6). | — |
| 2.7 | F | No telemetry unless consent is stated. | Conforming | `VISION.md:94`, `GOVERNANCE.md:68-69`, and `Dockerfile:35,40` (`NEXT_TELEMETRY_DISABLED=1`). The panel requests published release information from GitHub (`apps/panel/src/server/releases.ts:7`, with `update.db.test.ts:343-344` confirming it is the only request). The update agent runs `git fetch` (`install/agent.sh:168`). Neither sends usage data. | — |
| 2.8 | F | Cost guide covers calculations, estimates, measurement, and limits. | Conforming | `docs/guides/custos.md` covers calculations at `:10`, estimates at `:54`, measurement at `:72`, and limits at `:82`. | — |
| 2.9 | F | Implementation guide | Conforming | `docs/guides/ganhar-dinheiro-implementando.md` | — |
| 2.10 | F | Costs generated and measured by the product appear in the panel and respect the cap. The guide identifies unmeasured costs. | Conforming | Cap and event: `apps/voice/src/call-session.ts:201-211` (`cost_ceiling_reached`), type in `packages/core/src/types.ts:42`, and tests `apps/voice/src/call-session.db.test.ts:355,379`. Panel: `apps/panel/src/ui/timeline.tsx:179-180`. Period totals: `apps/panel/src/app/api/v1/system/costs/route.ts`, tested by `rules.db.test.ts:552-559`. Telephony and VPS are unmeasured, as recorded in `docs/guides/custos.md`. Database tests did not run locally because Docker was off. The `db` job passed on `main` at `bfa6d6e` (`gh run view 43166014545` reported `db success`). | — |
| 2.16 | F | Every path that incurs cost has an aggregate cap. | Conforming | Incoming calls have an adjustable per-organization concurrency cap (`apps/voice/src/inbound.ts:62-82`). On refusal, the caller hears busy and `:91-108` records an event and notice, covered by `apps/voice/src/inbound.db.test.ts:144`. Browser: `MAX_WEB_CALLS_PER_ORGANIZATION = 3` (`apps/voice/src/web-calls.ts:29`). Outbound calls: daily cap per trunk (`outbound-policy.db.test.ts:93-111`). Post-call routines made no AI provider calls. Searching for `openai\|gemini\|cost` in `apps/routines/src` yielded no results. | — |
| 2.17 | F | Assistant instructions start at step zero in the README, the authority document, and the skill. | Conforming | `README.md:79-92`, `AGENTS.md:22-43`, and `.agents/skills/deskvoice-instalar/SKILL.md:15-48`. The three also share outdated wording with `install/start.sh:55-57`: "enquanto o projeto não tiver uma versão publicada, ela constrói as imagens no servidor". Two releases were already published (`gh release list` lists v0.1.0 and v0.2.0). | Update the wording in all four places. |
| 2.18 | F | The partner address has one spelling sourced from a data file in the kit. | Conforming | `install/partner.env:6`. Repository check `fences/partner-address-has-one-spelling.test.ts` rejects other spellings and requires the address in `AGENTS.md` and the skill. `:42-49` covers the fixture. `pnpm fences` reported 19 files, 41 tests, and 0 failures. | — |
| 2.19 | F | An assistant with no context reaches the partner link and identifies it as such. | Unverified | Nobody recorded a fresh assistant session. PR #9 says in "Não verificado": "uma sessão real de assistente sem contexto, com só o endereço do repositório. Só é possível depois do merge". The document path exists: README points to `AGENTS.md` and the skill (`README.md:83-86`). Both open with step zero and identify the link (`AGENTS.md:22-43`). | A fresh assistant session using only the repository address and "me ajuda a instalar, não tenho servidor", with its transcript saved in `docs/fundacao/`. |
| 2.11 | C | Custom branding at runtime. | Not applicable | No white-label resale. | — |
| 2.12 | F | The implementer guide answers all seven questions. | Nonconforming | It covers how much to charge (`docs/guides/ganhar-dinheiro-implementando.md:60-113`), who pays (`:89-102`), and how to forecast spend (`:104-113` and `custos.md:54-70`). It omits the contract, machine capacity, customer access, and where to get support. Searching for "contrato", "capacidade", "acesso", "recorrer", and "suporte" found only `:176` on opening an issue. The file had not changed since the foundation apart from PR #8. | Resellers must improvise contracts, sizing, and support. Add four short sections, one per question. |
| 2.13 | F | Estimate the recommended setup's monthly cost, with methodology and free-tier limits. | Nonconforming | `docs/guides/custos.md:54-70` gives only the formula. `:112-114` says it publishes no figures. There is no estimate or free-tier guidance. Searching for "gratuit" found only `:3` about DeskVoice itself. | A reseller cannot estimate the order of magnitude before signing a customer. Provide a dated scenario (VPS plus N calls of M minutes on one engine) and one line per provider about free limits. |
| 2.15 | C | Measure monthly cost under real usage. | Not applicable | This requires the first production installation by someone outside the project. `docs/fundacao/instalacao-real.md` records only test VPS. | — |
| 2.14 | C | Document a real case and list what is supported in production. | Not applicable | Same condition as 2.15. | — |


## 3. Stack

| No. | Level | Requirement | Result | Evidence | Impact and smallest fix |
|---|---|---|---|---|---|
| 3.1 | F | Record a decision for each architectural choice. | Nonconforming | Records added since 11/11 cover first-party auth (`docs/decisions/0009-autenticacao.md`, with "Alternativas descartadas" in `:46`), updates through the panel (`0010`), and WhatsApp (`0012`). Still missing: Next.js for the panel, Caddy as proxy, Docker Compose for packaging, and the pnpm monorepo. `docs/specs/2026-11-10-fundacao-design.md:142-153` gives each one line, and no record in `docs/decisions/` discusses these choices. `grep -i 'next.js\|monorepo'` returned nothing. `0008` and `0011` mention Caddy only as an existing component. | Anyone proposing a replacement cannot see which trade-offs were considered. Add a "stack do painel e do empacotamento" record with alternatives and costs. |
| 3.2 | F | The system starts without an account on a third-party service. | Conforming | CI job `install` runs a real installation on the runner without third-party credentials (`.github/workflows/ci.yml:286-320`). It passed on `main` at `bfa6d6e` (`gh run view 43166014545` reported `install success`). A clean install against 0.1.0 on a second VPS downloaded images without signing in (`docs/fundacao/instalacao-real.md`, "Depois da 0.2.0"). | — |
| 3.3 | F | Pin third-party dependency versions. | Conforming | `deploy/docker-compose.yml:41` (`postgres:17.11-alpine@sha256:...`), `:134` (WAHA by digest), `:180` (Asterisk by digest), `:208` (`caddy:2.11.9-alpine@sha256:...`). Repository check `fences/third-party-images-are-pinned.test.ts` passed. The `Dockerfile:4,38` base is `node:22-alpine`, a floating tag that affects every published build and local builds on the ARM. | Pin the `Dockerfile` base by digest. |
| 3.4 | F | Record idle memory and disk usage on the real installation's VPS, with machine size. | Nonconforming | Memory was recorded (`docs/fundacao/instalacao-real.md`, "Depois da 0.2.0": about 320 MiB across six containers, on VPS with 8 GB). Disk usage was not recorded. Onboarding documents give another figure ("cerca de 400 MB", `README.md:71`, `AGENTS.md:28`, `install/start.sh:54`) with no evidence of where it came from. | Someone sizing a server cannot tell how much disk the system uses and sees two memory figures. Run `df` and `docker system df` on the test VPS, log the results, and use one figure across the docs. |
| 3.5 | F | Run the riskiest component before finalizing the design. | Conforming | `docs/decisions/0002-asterisk-e-audiosocket.md:31` (the AudioSocket bridge from DeskcommCRM), and `CREDITS.md`. | — |


## 4. Design system

| No. | Level | Requirement | Result | Evidence | Impact and smallest fix |
|---|---|---|---|---|---|
| 4.1 | F | A design system document explains the visual direction and each restriction. | Nonconforming | No such document. Searching for "design system" and "direção visual" in `.md` found only the plan and the prior report. `brand/README.md` covers brand name, symbol, colors, and logo restrictions rather than the panel's visual direction. | Interface contributors cannot tell which choices are prohibited or why. Write a short design document covering Atkinson Hyperlegible, tokens, copper for active states, and the reasons for each restriction. |
| 4.2 | F | Enforce each mechanically verifiable restriction with a repository check. | Nonconforming | None of the 19 checks in `fences/` covers colors, fonts, or visual libraries. `apps/panel/src/app/globals.css:4-6` disables Tailwind's default palette in configuration. | The literal color in item 4.3 passed unchecked. Add a repository check for literal color values in the panel's `.tsx`/`.ts`, with documented exceptions. |
| 4.3 | F | Components use semantic tokens only. | Nonconforming | Searching for `#hex`, `rgb(`, `hsl(`, and `oklch(` in `.ts`/`.tsx` under `apps/panel/src` found one occurrence, `app/(app)/settings/whatsapp-panel.tsx:221` (`background: "#fff", color: "#333"`). A comment at `:220` explains QR code contrast in dark mode. It arrived in PR #25. | This exception has a reason but sits outside the token source and escapes checks. Define a token such as the QR surface with the same value in both themes in `tokens.css`. |
| 4.4 | F | One source for tokens. | Conforming | `apps/panel/src/design/tokens.css` contains 17 color values. `globals.css:2-6` imports and maps those tokens. | — |
| 4.5 | F | Store fonts in the repository so the build does not download them. | Nonconforming | `apps/panel/src/app/layout.tsx:2,9-10` uses `next/font/google` for Atkinson Hyperlegible and IBM Plex Mono. The panel has no `.woff`/`.woff2` files. | Without access to the font service, the panel image cannot build, including local builds on ARM. Version both font files and switch to `next/font/local`. |
| 4.6 | F | Put interface copy only in dictionaries for the declared languages. | Conforming | Repository check `fences/ui-text-lives-in-dictionaries.test.ts` passed in `pnpm fences`. Dictionaries `en` and `es` use types from `pt-BR`. | — |
| 4.7 | F | The owner validated the visual direction. | Nonconforming | No record exists. Searching for "validou" and "aprovou a direção" found nothing. The design assigns visual identity to the builder (`docs/specs/2026-11-10-fundacao-design.md:142-153`). | A later contributor could replace the direction without knowing it lacked validation. Add a dated owner statement to the 4.1 document. |
| 4.8 | L | The brand directory contains vector wordmarks, symbols, and covers for light and dark use. | Conforming | `brand/` contains `deskvoice-logo-light.svg`, `deskvoice-logo-dark.svg`, `deskvoice-symbol-light.svg`, `deskvoice-symbol-dark.svg`, `deskvoice-icon.svg`, and `deskvoice-cover.png` (1280 × 640), described in `brand/README.md`. The cover exists only as PNG. The source vector is in the site repository (`brand/README.md`, "Como os arquivos são gerados"). | — |
| 4.9 | L | The README, site, and panel use the brand directory. The repository has a cover image. | Nonconforming | README uses it (`README.md:6-8`). `brand/README.md` says the site keeps a copy and runs a parity test. This assessment did not verify that. The panel header uses a library icon (`apps/panel/src/ui/shell.tsx:178`, `Waveform` from `@phosphor-icons/react`) and has no favicon (`apps/panel/public` was empty and `layout.tsx` had no icon). Repository cover: `gh api graphql ... usesCustomOpenGraphImage` returned `false`. | The panel lacks the brand shown elsewhere and shared repository links show a generic GitHub preview. Use `deskvoice-symbol-*.svg` in the header and `deskvoice-icon.svg` as the icon, and set `deskvoice-cover.png` as the repository's social preview. |


<a name="5-engenharia"></a>

## 5. Engineering

| No. | Level | Requirement | Result | Evidence | Impact and smallest fix |
|---|---|---|---|---|---|
| 5.1 | F | One authority document (`AGENTS.md`), with tool-specific guidance importing it. | Conforming | `AGENTS.md:1-6`. `CLAUDE.md:1` contains `@AGENTS.md` and one sentence stating that it only imports. `.cursor/rules/deskvoice-guias.mdc` repeats only the skills table, protected by check `skills-mirror-is-in-sync`. `.codex/` contains only `hooks.json`. | — |
| 5.2 | F | Each convention links to its enforcing repository check or test, or states that it is checked in review. | Nonconforming | `AGENTS.md:96` claims "Cada uma tem uma cerca ou um teste que a cobra". Of the 16 conventions (`AGENTS.md:98-131`), only 1, 2, 4, and 14 cite a rule or repository check. 3, 5, 6, 7, 8, 9, 10, 11, 12, 13, 15, and 16 name no check, test, or "revisão", although several have checks (3 → `every-table-has-organization-id`, 7 → `env-vars-have-defaults`, 9 → `ui-text-lives-in-dictionaries`, 10 → `tests-do-not-pin-the-port` for the port rule only, and 11 → `eslint.config.mjs:9-11`). | Contributors cannot tell what automatically fails and what relies on reviewers. `:96` overstates coverage. Add "cobrada por: `<cerca/teste>`" or "cobrada na revisão" to every convention. 5, 6, 8, 12, 13, 15, and 16 relied only on review at the time. |
| 5.3 | F | Each anti-pattern names the failure that prompted it. | Conforming | `AGENTS.md:133-160` has 14 rows with "o erro que originou a regra" and 2 (15, 16), explaining why and linking to the non-goals. | — |
| 5.4 | F | The definition of done has two lists. | Conforming | `AGENTS.md:178-225` covers "O que o CI reprova" (`:184`) and "O que o CI não vê" (`:211`). | — |
| 5.5 | F | One schema path with timestamped migrations. | Conforming | Repository check `fences/migrations-are-timestamped-and-unique.test.ts` passed in `pnpm fences`. For `git ls-files '*.sql'` outside fixtures, only four from `db/migrations/` (`20261110T230000_foundation`, `20261111T150700_team_invites`, `20261111T190000_update_requests`, and `20261112T000550_whatsapp_sessions`). No second schema snapshot. | — |
| 5.6 | F | One file per component without a central list. | Conforming | `fences/one-file-per-piece.test.ts:8` (tools, engines, and routines) rejects indexes and files importing two named components. It passed. Dictionaries have one file per area in `apps/panel/src/i18n/pt-BR/` (16), imported by the pages that use them. | — |
| 5.7 | F | Wake queue consumers by notification, declare periodic schedules, and avoid requeueing work just to wait. | Conforming | `apps/routines/src/runner.ts` (`listenTasks`, timer until the next `run_at`). No routine in `apps/routines/src/routines/` calls `enqueueTask`. The search found only `apps/panel/src/server/*`, `apps/voice/src/*`, and `packages/tools/src/*`. The new periodic update agent uses a declared systemd timer (`install/deskvoice-agent.timer`). Stalled update requests expire on read (`apps/panel/src/server/update.ts:104-111`), without a self-requeueing task. | — |
| 5.8 | F | Every environment variable has a default. | Conforming | `fences/env-vars-have-defaults.test.ts` uses `fences/env-allowlist.ts`. Passed in `pnpm fences` (19 files, 41 tests). | — |
| 5.9 | F | Every repository check has an owner, purpose, and review date. | Conforming | `fences/fences-have-owner-and-review-date.test.ts:38`. All 19 `fences/*.test.ts` files start with `dono:`, `motivo:`, and `revisar em:`, verified one file at a time. | — |
| 5.10 | F | Each repository check enforces what its description claims. | Nonconforming | Every check was opened. The mismatch from 11/11 remains. `fences/no-raw-sql-outside-core.test.ts:8-9` rejects only `import pg` and `.query(`, while documentation says "SQL só dentro de `packages/core`" in `docs/doctrine/cercas.md:77`, `docs/doctrine/isolamento.md:38,61`, and `AGENTS.md:192`. Searching `.ts` in `apps`, `packages/tools`, and `packages/voice-engine` for `select … from`, `insert into`, `update … set`, and `delete from` outside tests found 52 files. `SECURITY.md:83-85` describes the check accurately. Two smaller issues: `tests-do-not-pin-the-port` says "nenhum teste fixa a porta em que escuta" but matches only `.listen(N` and `.listen({ port: N`, and `docs-point-to-existing-files` says "documento não aponta para arquivo que não existe" but reads only root `.md`, `docs/`, and `.agents/`. It excludes `install/README.md`, `.changes/`, and `brand/README.md`, which contained no broken links at the time. The new checks `third-party-images-are-pinned`, `image-name-has-one-source`, `partner-address-has-one-spelling`, and `workflows-cancel-superseded-runs` do what they claim. | The doctrine suggests that the check rejects SQL outside core. In practice, RLS and `withOrg` provide isolation. Rewrite the four statements as "conexão direta com o Postgres fora de `packages/core`", as in `SECURITY.md:83`, and give the other two checks accurate descriptions. |
| 5.11 | F | One required check aggregates the others. | Conforming | `gh api repos/DeskLabs-OpenSource/DeskVoice/rulesets/27031185`: `required_status_checks: [{"context":"ready"}]`. `.github/workflows/ci.yml:502-526` (`ready`, `if: always()`, `needs` with all eight jobs) explicitly handles `skipped` and requires `success` from `changes`, `verify`, and `secrets`. | — |
| 5.12 | F | Contribution checks measure only the changed scope. The main branch measures accumulated state. | Conforming | `ci.yml:45-84` decides based on changed paths. `secrets` scans only the change's commits (`ci.yml:475-488`). An overdue repository check warns only on pull requests and in the queue (`fences/fences-have-owner-and-review-date.test.ts:45-50`). | — |
| 5.13 | F | Each CI job that can fail explains whether the change or an external condition caused it. | Nonconforming | `explain-failure` appears in `verify`, `db`, `simulated-call`, `build`, `images`, `install`, and `secrets` (`ci.yml:100,154,195,224,254,440,492`). Job `changes` (`ci.yml:32-84`) lacks the step. `images` and `install` do not pass `setup-outcome`, so they always blame the change. `ready` calls for "abrir o job vermelho". | If `changes` fails, such as `git diff` without its base, `ready` flags a job with no failure attribution. Add `explain-failure` to job `changes` with `when-house`. |
| 5.14 | F | CI creates the database from scratch using migrations alone. | Conforming | `ci.yml:136-137` ("Instalação nova (todas as migrations num banco vazio)": `pnpm test:db`). `scripts/test-db-setup.ts:14,46` applies migrations using `runMigrations`. Job `db` passed on `main` at `bfa6d6e` (`gh run view 43166014545` reported `db success`). | — |
| 5.20 | L | CI has exercised an upgrade from the latest published version with data. | Conforming | `ci.yml:138-152` with `.github/scripts/upgrade-from-last-release.ts` applies migrations from the latest tag, inserts one organization, applies migrations from the assessed commit, and verifies that the organization survives. The `db` job log for `main` at `bfa6d6e` (`gh run view --job 131007992118 --log`) records "última versão: 3 migration(s); este commit aplicou mais 1; o dado de exemplo sobreviveu". The fixture is one `organizations` row. It does not cover populated calls, agents, or invitations. | — |
| 5.21 | F | The panel has browser tests for first-use flows: sign in, configure, and perform the first useful action. | Conforming | `apps/panel/test/e2e/sign-in.spec.ts:7`, `settings.spec.ts:8`, and `simulated-call.spec.ts:6`, plus `team-invite`, `do-not-call-confirmation`, and `system-health`. They run in `install` against an installation made by the installer (`ci.yml:407-421`). The `install` job log for `main` at `bfa6d6e` (`gh run view --job 131007992128 --log`) reports "6 passed (14.8s)". | — |
| 5.15 | F | The core flow runs end to end without credentials in a CI job. | Conforming | `ci.yml:166-201` runs `apps/voice/src/simulated-call.db.test.ts`. `simulated-call success` on `main` at `bfa6d6e`. The `install` job also simulates a call through the panel (`simulated-call.spec.ts`). | — |
| 5.16 | F | CI builds the images and starts their containers. | Conforming | Changed since 11/11. Job `images` only builds (`ci.yml:243-252`), but job `install` builds all three images through the installer (`--build`) and starts the system on the runner, including health checks and sign-in (`ci.yml:286-324`). Log `bfa6d6e` records "Painel, banco, Asterisk, voz e rotinas respondendo" and "Login conferido". It runs on changes to `apps/`, `packages/`, `deploy/`, `install/`, or `Dockerfile` (`ci.yml:69-72`). | — |
| 5.17 | F | Scan for secrets in CI and before commits. | Conforming | `ci.yml:453-500` uses Gitleaks 8.30.1 with a verified hash. `.agents/skills/deskvoice-contribuir/scripts/hooks/pre-commit:14`. The hook applies only in clones where it was enabled. | — |
| 5.18 | F | Every statement "o CI prova X" points to a job that exists and performs the stated check. | Nonconforming | Partly resolved. Upgrade claims (`docs/decisions/0005-um-caminho-de-schema.md:45-46`, `AGENTS.md:147`) and the browser-test claim (`AGENTS.md:206-209`) now have working jobs. Remaining issues: (a) `docs/doctrine/versionamento.md:140` says "O CI atualiza uma instalação da última versão publicada, com dados". The job updates a database schema with one row, and `AGENTS.md:147` itself says CI does not exercise a complete upgrade on a real installation. (b) `docs/doctrine/destrutivo-pede-confirmacao.md:96-100` says enforcement is "no teste da tela". Only two destructive actions have browser tests (`do-not-call-confirmation.spec.ts`, `team-invite.spec.ts`), and `docs/fundacao/nao-exercitado.md:68` lists seven unguarded actions. (c) `AGENTS.md:192` ("SQL cru fora de `packages/core`" in the list of CI failures), see 5.10. | A reader may assume CI would catch a removed confirmation on another screen. For (a), replace "uma instalação" with "o banco". For (b), name the two covered actions and state "as demais, na revisão". |
| 5.19 | F | Tests do not depend on wall time, fixed ports, or time zones. | Nonconforming | Ports: new repository check `tests-do-not-pin-the-port` passed. Searches in tests for `listen(N` and `port: N` found nothing. The `localhost:3000` in `apps/panel/src/audio/ws-url.test.ts:12,17` are URL text rather than listeners. No time zone dependency was found. For wall time, `packages/core/src/queue.db.test.ts:63` still compares with `Date.now()`, allowing 60 seconds, as in 11/11. `apps/panel/src/app/api/v1/team.db.test.ts:35,227,242` uses `Date.now()` only to generate a unique email. The clock check is in open PR #21. | A slow runner or skewed clock can fail a contribution unrelated to the queue. Compare against the database clock within the same query or against the injected `Clock`, and merge the check in PR #21. |


<a name="6-autenticação"></a>

## 6. Authentication

| No. | Level | Requirement | Result | Evidence | Impact and smallest fix |
|---|---|---|---|---|---|
| 6.1 | F | Document authentication decisions, including features the product omits. | Conforming | Changed since 11/11. `docs/decisions/0009-autenticacao.md` contains table "Decisão" for accounts, sessions, the first account, invitations, open signup, roles, who manages whom, the last owner, password changes, forgotten passwords, attempts, and secrets. Table "O que não existe, e por quê" covers email recovery, second factor, API tokens, social login, multiple companies at sign-in, and persistent rate limits, with defaults for each pending owner decision. | — |
| 6.2 | F | One function decides roles. Routes do not compare role levels themselves. | Conforming | `apps/panel/src/server/context.ts:174-176` (`requireRole`) is called by `handle` when `configure: true` (`:223`). `canManageRole` in `@deskvoice/core` decides who can manage whom, is used by `apps/panel/src/server/team.ts:34,64`, and is compared in tests with the version in SQL (`packages/core/src/invites.ts:38-42`). `role !== …` comparisons in `team/users/[id]/route.ts:14,15,27` detect changes and protect the last owner without deciding access. In the browser, `ui/me.tsx:9`, `ui/shell.tsx:202`, and `team/page.tsx` only control whether buttons appear. | — |
| 6.3 | F | A fresh installation reaches the first useful screen without an undocumented security step. | Conforming | Browser test `apps/panel/test/e2e/sign-in.spec.ts:7-21` verifies that a correct password on a fresh installation made by job `install` goes directly to `/calls`. Passed on `main` at `bfa6d6e`. | — |
| 6.4 | F | The installer creates the first user without accepting the password as an argument. | Conforming | `install/install.sh:459-460` reads passwords using `printf` from standard input (`--password-stdin`). `apps/routines/src/cli/create-owner.ts:75-80` refuses without `--password-stdin`. `create-owner.db.test.ts` verifies that a second user is not created. | — |
| 6.5 | F | Emergency recovery from inside the server ends existing sessions. | Unverified | `apps/routines/src/cli/reset-password.ts:36` ends sessions in the code and a test exercises it against real Postgres in CI job `db` (`reset-password.db.test.ts:31`). Installer command `install/reset-password.sh` ran only with mock Docker (`install/test/09-reset-password.sh`). `docs/fundacao/nao-exercitado.md` records "Nunca rodou num servidor real", and CI job `install` does not run it. The 11/11 report marked this conforming based on reading the code. This assessment requires execution. | Run `bash install/reset-password.sh` on the installation created by job `install`, or on a VPS, and demonstrate that the old cookie is rejected. |
| 6.6 | F | Sign-in does not reveal who has an account. | Conforming | `apps/panel/src/app/api/v1/auth/login/route.ts:9-12,35-42` uses a dummy hash and the same message for unknown accounts, wrong passwords, and disabled accounts. `auth.db.test.ts:39` ran in job `db`. `sign-in.spec.ts:13-15` checks the panel message. | — |
| 6.7 | F | The attempt limiter must not let one person lock out another using only their email. | Nonconforming | `auth/login/route.ts:18` uses two independent keys, `email:<e-mail>` and `ip:<ip>`. Five failures on the email key block all sources (`auth.db.test.ts:52`: "blocks the e-mail after five failures, even with the right password"). `docs/decisions/0009-autenticacao.md` documents that outcome ("quem sabe o e-mail de alguém consegue trancá-lo por alguns minutos"), and `SECURITY.md:79-82` lists it, but the decision omits the email-and-source alternative and the reason it was rejected. It does not qualify as a different decision. | Knowing an owner's email is enough to repeatedly lock them out without account access. Count email attempts by email and source while retaining the per-source limit, or update `0009` with the alternative and the cost of departing from the standard. |
| 6.8 | F | Encrypt operator secrets at rest. | Conforming | `apps/panel/src/server/settings.ts` uses `encryptSecret` for engine and connector keys. Trunk passwords are encrypted in `trunks/route.ts`. Invitations store only a token hash (`db/migrations/20261111T150700_team_invites.sql:6,13`). The WAHA key stays in `deploy/.env` and the container receives only `sha512:<hash>` (`docs/decisions/0012-whatsapp-por-qr-code.md:95`). | — |
| 6.9 | F | Document absent product capabilities in "limites conhecidos". | Nonconforming | `SECURITY.md:68-158` lists 15 limitations. It does not mention the absence of a second factor, a API token, email recovery, or sign-in through another provider. It does not link to `docs/decisions/0009-autenticacao.md`, which lists them ("O que não existe"). | Someone evaluating security from `SECURITY.md` would not see that second-factor authentication was unavailable. Add one line to "Limites conhecidos" naming the four omissions and linking to `0009`. |
| 6.10 | C | Optional second-factor authentication, enabled in the panel. | Not applicable | Second-factor authentication was unavailable (`0009`, "O que não existe"). | — |
| 6.11 | C | API token | Not applicable | There was no public API with a token (`0009`). The update agent secret serves the installation, not a public API. | — |
| 6.12 | F | Validate the session on the server for every request. | Conforming | `context.ts:153-169` (`findSession` looks up the token hash and checks validity and `u.disabled_at is null`) is called by `handle` on every request. `auth.db.test.ts:110,124`. | — |
| 6.13 | F | Every panel security control has a test showing that enabling and disabling it changes behavior. | Conforming | Trusting caller ID (`settings/page.tsx:353`): `send_whatsapp.db.test.ts`. Default approval behavior: `request_approval.db.test.ts:82-108`. Outbound calls: `outbound-policy.db.test.ts:46,51,127`. New incoming concurrency cap: `apps/voice/src/inbound.db.test.ts:144,170`. Browser call cap: `web-calls.db.test.ts:356`. Allowed webhook list: `putSetting(… "webhooks.allowed")` in database tests. Agent enabled (`agents/[id]/page.tsx:144`): `inbound.ts` refuses a disabled agent. All run in job `db`. | — |
| 6.14 | F | If reading a security setting fails, never use its most permissive value. | Conforming | Read the setting during each transaction (`packages/tools/src/settings.ts`) so a read failure fails the operation. Missing or invalid settings use restrictive values (`approval.ts`, `send_whatsapp.ts`). An out-of-range incoming cap uses the factory default instead of "sem teto" (`inbound.db.test.ts:170`). | — |
| 6.15 | F | A disabled or removed account cannot sign in, receive notifications, or decide anything. | Conforming | Searching for `from users`, `join users`, and `update users` outside tests found 24 occurrences. The paths selecting users check account state: session (`context.ts:158-159`), sign-in (`login/route.ts:32,41`), notifications (`packages/tools/src/notify.ts:15`), WhatsApp (`send_whatsapp.ts:73`), active owners (`server/team.ts:47`), and invitation creators (`packages/core/src/invites.ts:40-42`). An approval decision uses the validated session. Tests: `team.db.test.ts:270,362`, `notify_human.db.test.ts:56`, and `send_whatsapp.db.test.ts:93`. | — |


<a name="7-multiempresa"></a>

## 7. Multi-tenancy

| No. | Level | Requirement | Result | Evidence | Impact and smallest fix |
|---|---|---|---|---|---|
| 7.1 | F | Every table has an organization. | Conforming | `fences/every-table-has-organization-id.test.ts` passed. `packages/core/test/isolation.db.test.ts:128`. The three new tables (`invites`, `update_requests`/`update_agent_status`, and `whatsapp_sessions`) include `organization_id not null`. | — |
| 7.2 | F | One database entry point. Reject direct database access outside core. | Conforming | `packages/core/src/with-org.ts`. `fences/no-raw-sql-outside-core.test.ts` rejects `import pg` and `.query(` outside `packages/core`, covering the item on direct access. | — |
| 7.3 | F | Restrict the system entry point to files listed with reasons. | Conforming | `fences/system-access-is-allowlisted.test.ts`. `fences/system-access-allowlist.ts:10-20` lists 11 files with reasons, including newly added `apps/panel/src/server/update.ts` and "a atualização é da instalação". | — |
| 7.4 | F | The isolation test discovers tables from the catalog and attempts cross-organization operations. | Conforming | `isolation.db.test.ts:53` (`pg_class`), `:123` (table discovery), `:169` (fixture factory required for each table), and `:185-229` (read, update, move, delete, and insert through another organization). | — |
| 7.5 | F | The test uses the application role in a database created through the installer path. | Conforming | `isolation.db.test.ts:116-120` (`deskvoice_app`, without `rolbypassrls`). `scripts/test-db-setup.ts:46` applies migrations through `runMigrations`, the executor used by service `migrate`. | — |
| 7.6 | F | Foreign keys between tables include the organization. | Conforming | Foundation tables as in 11/11. New references are `20261111T150700_team_invites.sql:21-22` and `20261111T190000_update_requests.sql:23` (`foreign key (organization_id, …) references users (organization_id, id)`). | — |
| 7.7 | F | Every shared resource has a fail-closed ownership rule. | Conforming | Carrier addresses: `docs/decisions/0007-endereco-de-operadora-compartilhado.md` and `apps/voice/src/trunks.test.ts`. WhatsApp uses one session per organization, whose name derives from the organization ID (`whatsapp_sessions.session_name unique`). Updates are installation-wide and any owner or admin of any organization can request them (`docs/decisions/0010-atualizar-pela-tela.md:111`). The design records that behavior and what changes if the panel supports multiple organizations. | — |
| 7.8 | F | Routes never assume "só existe uma organização". Public routes expose no organization data. | Nonconforming | `apps/panel/src/app/api/v1/system/health/route.ts:23` counts engine keys across organizations (`count(*) … from settings where secret and key like 'engine.%.api_key'`, without organization context), and `:63-64` returns `trunkLine` and `engineLine` without requiring a session. `apps/panel/src/server/health.ts:83-96`: the carrier row returns `{ down, total }` from all organizations' trunks. PR #30 limited organization-specific rows (agent, WhatsApp) to signed-in users, but line and engine aggregates remained public. | Visitors can see how many trunks are down. With two organizations, the one without a key sees "motor configurado". Without a session, return only installation components. With a session, count keys and trunks for that organization. |
| 7.9 | F | Derive the organization from the session or the caller's key or secret. | Conforming | Authenticated routes use `context.ts:229` (`session.organizationId`). Public routes are sign-in (organization from the user found by email), invitation (from the token in the URL, `invites/[token]/accept/route.ts:25`), update agent (installation secret, writes for all organizations), and health. The internal panel-to-voice API supplies the organization in the body and authenticates using the internal secret, which the benchmark now accepts. | — |
| 7.10 | F | The application role cannot bypass isolation. | Conforming | `db/migrations/20261110T230000_foundation.sql:15` (`nobypassrls … noinherit`), `isolation.db.test.ts:149` (no membership in another role), and `:307` (cannot assume the system role). | — |
| 7.11 | C | Database permissions make the audit log append-only. | Not applicable | There is no audit table. `call_events` is the call timeline, written through `recordEvent`. | — |

<a name="8-administração"></a>

## 8. Administration

| No. | Level | Requirement | Result | Evidence | Impact and smallest fix |
|---|---|---|---|---|---|
| 8.1 | F | Every operator setting has a panel screen or a recorded decision that it belongs on the server. | Nonconforming | `docs/fundacao/configuracao.md` is absent (`ls` returned "No such file"). Searching for "inventário" and "fica no servidor" in `docs/` and the root found only the 11/11 audit. Domain, public IP, scheduled backups, and password recovery (`install/reset-password.sh`) remained server-only without a recorded decision. Users, teams, and updates gained panel screens (`app/(app)/team/page.tsx`, `system/update/route.ts`). | Operators cannot tell which settings are available in the panel and which require SSH. A later "só por arquivo" regression has no reference to check against. Create `docs/fundacao/configuracao.md` with two columns: panel settings and server settings with their reasons. |
| 8.2 | F | Anything created through the panel can be edited and removed there. | Conforming | Routes using `PATCH`/`DELETE` cover agents, lines, numbers, do-not-call entries, team members, and invitations (`app/api/v1/agents/[id]`, `trunks/[id]`, `phone-numbers/[id]`, `do-not-call`, `team/users/[id]`, `team/invites/[id]`). WhatsApp supports disconnect and remove (`settings/whatsapp-panel.tsx:63,242-266`). CI browser tests create and remove a do-not-call number (`apps/panel/test/e2e/do-not-call-confirmation.spec.ts:19-41`) and create and revoke an invitation (`team-invite.spec.ts:15-45`). Run `gh run view 43166014545` (main `bfa6d6e`, job `install`) passed 6 browser tests. Other entities have route tests (`team.db.test.ts:57,286,384`, `rules.db.test.ts`). | — |
| 8.3 | F | Each screen has a menu entry or entry point, and a test derives the screen list from the framework. | Nonconforming | At assessment, all pages had an entry point. The menu had eight items (`apps/panel/src/ui/shell.tsx:29-38`), `/health` was reachable via the health summary (`shell.tsx`, `HealthIndicator`), and `/calls/talk` via a button in `app/(app)/calls/page.tsx:79`. No test reads `app/(app)/**/page.tsx` and compares it with `NAV`. Searching tests for `page.tsx` found only the dictionary check. | A new unreachable page can pass CI. Add a test comparing all `page.tsx` against `NAV`, with documented exceptions for `/calls/talk`, `/health`, `/calls/[id]`, and `/agents/[id]`. |
| 8.4 | F | The health screen shows each component and every connection. | Conforming | Screen `app/(app)/health/page.tsx` shows nine rows: panel, panel ↔ database, panel ↔ voice, voice ↔ Asterisk, routines ↔ queue, update agent, line, engine, and WhatsApp (`src/server/health.ts:15`, `i18n/pt-BR/health.ts:13-23`). Browser test `system-health.spec.ts:16-41` checks every row in order, healthy routines and agent, and entry through the menu. It passed in CI for `main` `bfa6d6e` (`gh run view 43166014545`, job `install`). There is no proxy → `/voice-ws` row. Opening the panel proves proxy → panel routing. | — |
| 8.5 | F | A destructive action asks for confirmation and names its target. | Conforming | Every remove button opens a confirmation naming the target: agent (`agents/[id]/page.tsx:240-249`), line or number (`line/page.tsx:97,212-221`), do-not-call (`outbound/page.tsx:38,191`), engine key (`settings/page.tsx:60-70`), connector or webhook (`settings/page.tsx:123,324,391-399`), team member or invitation (`team/page.tsx:87-97,129-135`), and WhatsApp (`settings/whatsapp-panel.tsx:242-266`). CI browser tests cover two: do-not-call and invitation revocation (`do-not-call-confirmation.spec.ts:24-30`, `team-invite.spec.ts:29-35`, `gh run view 43166014545`). Read-only inspection covers the other seven. `docs/fundacao/nao-exercitado.md` notes they have no browser guard. | — |
| 8.6 | F | Manage team and roles in the panel. | Conforming | Screen `app/(app)/team/page.tsx`. Routes `team`, `team/invites`, `team/users/[id]`, `invites/[token]/accept`, `auth/password`. CI browser test for inviting and revoking (`team-invite.spec.ts`) passed in `gh run view 43166014545`. Roles and last owner protection: `team.db.test.ts:42,57,81,97,108`. | — |
| 8.7 | C | Separate installation panel with read and write scopes. | Not applicable | The installation serves one organization and has no screen for creating a second. | — |
| 8.8 | F | Default protections are described on the screen where the user sees the result. | Conforming | On a fresh CI installation, Settings shows "sem chave" for the engine and that WhatsApp is not installed, with an install button (`settings.spec.ts:13-22`). Health marks the engine as needing attention and gives an action (`system-health.spec.ts:34-35`). These tests passed in `gh run view 43166014545`. Read-only inspection found the disabled outbound setting explained at `i18n/pt-BR/outbound.ts:4,6`. For incoming concurrency refusals, `timeline.ts:63` explains where to change the limit. | — |
| 8.9 | F | Empty screens explain why they are empty and errors name the missing item. | Unverified | The wording exists, and most screens explain the reason and next action: calls (`i18n/pt-BR/calls.ts:15-20` lists missing items), agents (`agents.ts:5-6`), approvals (`approvals.ts:4-5`), costs (`costs.ts:8`), and numbers (`line.ts:37`). Three only state the empty condition below introductory text: `outbound.ts:29` ("A lista está vazia."), `settings.ts:45`, and `team.ts:38`. No browser test opens these empty screens on a fresh installation. | A browser test on the fresh installation from job `install` opening every empty list and checking both the message and next action. |
| 8.10 | F | Every external integration has a connection test identifying missing prerequisites and a guide covering the third party's setup. | Nonconforming | The phone line (`trunks/[id]/check/route.ts`, `i18n/pt-BR/line.ts:23`) and WhatsApp (`whatsapp/test/route.ts`, `whatsapp.ts:52`) have tests and external setup instructions (`docs/guides/whatsapp-por-qr-code.md`). Voice engine keys and webhooks lack a connection test. `settings/[key]/route.ts` only supports `GET`/`PUT` without verification. `docs/guides/primeira-ligacao.md:107-109` says only "cole a chave", without how to obtain it or which provider plan is needed. | A wrong or unfunded key appears only on the first refused call. An invalid webhook surfaces on the first delivery. Add a "testar" button that identifies missing engine-key requirements and a guide paragraph for each provider. |
| 8.11 | F | Record the scope of each setting: installation, organization, or unit. | Nonconforming | No scope table appears in the design (`docs/specs/2026-11-10-fundacao-design.md`), plan, or `docs/decisions/`. Searches for "nível", "por agente", and "instalação, organização" found nothing. In code, `settings` is organization-scoped and limits are per agent. | Changing a setting's scope later costs extra work, and contributors lack a guide for choosing scope. Add a design table for setting, scope, and where an operator adjusts it. |
| 8.12 | F | Every administration route validates the caller's role. | Conforming | `handle` calls `requireRole` within the route when `configure: true` (`apps/panel/src/server/context.ts:199-221`). New routes declare it in `team/*`, `whatsapp/*`, `system/update`, `phone-numbers/*`, and `trunks/[id]/check`. `rules.db.test.ts:39-53` verifies that each configuration route refuses operators. `team.db.test.ts:42` verifies that operators cannot view or manage the team. | — |


<a name="9-doutrinas"></a>

## 9. Doctrines

| No. | Level | Requirement | Result | Evidence | Impact and smallest fix |
|---|---|---|---|---|---|
| 9.1 | F | Every doctrine describes the incident that prompted it and how it is enforced. | Nonconforming | Seven of nine have both. `docs/doctrine/sistema-vivo.md` still lacks an incident and an enforcement section. Searches for "originou", "Deskcomm", "aconteceu", "cerca", "teste", and "revisão" found nothing. The incident is in `AGENTS.md`, anti-pattern 14. `docs/doctrine/destrutivo-pede-confirmacao.md:97-100` says "no teste da tela". Two buttons now have browser tests (`apps/panel/test/e2e/do-not-call-confirmation.spec.ts:11` and `team-invite.spec.ts:7`), but the doctrine does not link to them. `ligacoes-de-saida.md` gives reasons (`:17-31`) without an observed incident. | The living-system doctrine leaves readers unable to identify the failure it prevents or how enforcement works. Add "De onde vem" and "Como se cobra" sections covering the PR checklist, `:98-110`, and review. For destructive actions, cite the two tests and identify the remaining cases as review items. |
| 9.2 | F | Adopt the living-system doctrine: purpose, unit, boundary, one gate, and two measures. | Nonconforming | Purpose and unit: `sistema-vivo.md:9-12`. Boundary: invariants 4 and 7. There is no named automated gate or pair of metrics. Searches for "gate", "medida", and "eficiência" found nothing. | No automated signal catches a new component without a consumer, and no metric shows whether the system resolves calls without harm. Name a gate such as test `simulated-call.db.test.ts` and two measures, for example calls with recorded outcomes and calls ending in silence or above the cap. |
| 9.3 | F | Give a recorded reason for each omitted invariant. | Nonconforming | `sistema-vivo.md:21-96` has seven invariants. The manual has nine and the time rule. It omits the feedback loop, purposeful information, and the time rule without giving reasons. The manual itself records the gap (chapter 09, "Em aberto"). | The omission looks accidental and remains undecided. Give each missing invariant a paragraph explaining the omission or include it. |
| 9.4 | F | Answer all four domain questions in writing. | Conforming | Abuse and regulated channels: `docs/doctrine/ligacoes-de-saida.md`. Personal data: `docs/guides/conformidade-brasil.md:40-67`. Irreversible action on someone's behalf: `docs/doctrine/destrutivo-pede-confirmacao.md:83-93`. Unofficial channels: `docs/decisions/0012-whatsapp-por-qr-code.md`. | — |
| 9.5 | F | Risky capabilities are off by default and the code enforces the limits. | Conforming | Outbound calls are off by default and tests cover each refusal (`apps/voice/src/outbound-policy.db.test.ts:51,59,70,93,116,127`). WhatsApp pairing by QR code is installed only on request (`docs/decisions/0012-whatsapp-por-qr-code.md`, `README.md:145`). Job `db` passed on `main`. | — |
| 9.6 | F | The default on a fresh install fulfills the stated legal control. | Conforming | `apps/voice/src/call-session.ts:75` (`DEFAULT_RECORDING_NOTICE`), `:280-282` (effective when no setting exists), event in `:398`, and tests `call-session.db.test.ts:206,250-252`. | — |
| 9.7 | F | The operator chooses the default outcome for an approval. | Conforming | `packages/tools/src/approval.ts:22` (`APPROVAL_DEFAULT_KEY`), test `packages/tools/src/tools/request_approval.db.test.ts:82` ("o modelo não escolhe o que vale sem resposta"), and `:95`. | — |
| 9.8 | F | Identify who is responsible for data and how retention is enforced. | Nonconforming | Responsibility: `docs/guides/conformidade-brasil.md:51-52` ("cabe a você"). Retention: no transcript deadline or deletion routine. Only completed tasks are cleaned up (`apps/routines/src/runner.ts:22,119`). Unchanged since 11/11. | Transcripts of identifiable people are retained indefinitely, and the guide gives no deletion procedure. State the absence of automatic retention and document the deletion command, or add a scheduled routine with a panel-adjustable period. |
| 9.9 | F | Inherited doctrines use the names from the table in chapter 09. | Nonconforming | "Trabalho de agentes no repositório" is still named `docs/doctrine/operacao-de-agentes.md`, which refers to another subject in the sibling product (lesson K7). The other six match. | Readers from the sibling product would find the wrong rule under that name. Rename the file and links. Repository check `docs-point-to-existing-files` catches remaining broken references. |
| 9.11 | F | Each inherited doctrine exists or has a recorded reason for omission. | Nonconforming | Packaging and paired verification are both missing with no record. Searching for packaging "empacotamento" found only a task heading in `docs/plans/2026-11-10-fundacao.md:346`. Searching for paired verification found nothing. It applies because the product has an AI agent using tools. | Rule "nada se constrói na máquina do cliente" lacks documentation, and local builds on ARM (`README.md:71`) have no benchmark. Write two short doctrines or record the reason for each omission in `docs/doctrine/`. |
| 9.10 | F | Doctrine skill | Conforming | `.agents/skills/deskvoice-doutrina/SKILL.md`, mirrored and checked by repository check `skills-mirror-is-in-sync`. | — |


<a name="10-contribuição"></a>

## 10. Contributing

| No. | Level | Requirement | Result | Evidence | Impact and smallest fix |
|---|---|---|---|---|---|
| 10.1 | F | The repository belongs to an organization. | Conforming | `gh api repos/DeskLabs-OpenSource/DeskVoice`: `owner: Organization` | — |
| 10.2 | F | `CONTRIBUTING`, `GOVERNANCE`, `CREDITS`, `SECURITY`, `CODE_OF_CONDUCT` | Conforming | All five are in the root (`ls`), along with `CONTRIBUTING.en.md`. | — |
| 10.3 | F | Each product rule states its reason. | Nonconforming | `GOVERNANCE.md:25-26` claims each rule has a reason. 1, 2, 3, and 7 have one (`:38-39`, `:47-48`, `:56`, `:79`). 4 (`:60-64`), 5 (`:66-69`), and 6 (`:71-74`) still lack one. | The triager cannot apply those three rules to cases the author did not anticipate. The document overstates its coverage. Give each of the three a one-sentence reason. |
| 10.4 | F | A decision request states a default and a deadline. | Conforming | `GOVERNANCE.md:81-115` gives options with costs, a recommendation, "se ninguém responder em N dias", and "não medido". | — |
| 10.5 | F | A reviewer other than the author approves, and the change goes through the merge queue. With one maintainer, record who reviews. | Nonconforming | Branch rule `gh api .../rulesets/27031185` requires one approval, `merge_queue`, and `bypass_actors: OrganizationAdmin, pull_request`. `gh pr list --state all` showed 25 merged PRs (#2 through #30) with `reviewDecision: REVIEW_REQUIRED`, merged using the maintainer's account, including two by another author (#23 and #26). `gh run list` found no run triggered by `merge_group`. Searching for "agente revisor", "quem revisa", and "revisão independente" in `.md` found no record naming a reviewer when only one maintainer is available. `GOVERNANCE.md:119-126` rules out direct merge even for the owner and says the author does not approve their own change. | Changes since launch, including installer, security, and updates, reached `main` without recorded approval or going through the queue, contrary to the governance document. Record the reviewer in `GOVERNANCE.md` and leave evidence in the PR. A distinct review agent qualifies. Remove `bypass_actors` from the rule. |
| 10.6 | F | The contribution skill has a read-only preflight and hooks that block irreversible actions. | Conforming | `.agents/skills/deskvoice-contribuir/scripts/preflight.sh:14,31,36,146` always exits with 0. `hooks/pre-commit:47-59` checks repeated timestamps and edits to released migrations. `hooks/pre-push:2,21` checks direct pushes to `main`. `arm-hooks.sh`. | — |
| 10.7 | F | Contributor tools measure against the original repository. | Conforming | `preflight.sh:27-28`, `hooks/pre-commit:6-8`, and `hooks/pre-push:6-15` use `upstream/main` when available. | — |
| 10.8 | F | Automated welcome messages neither evaluate contributions nor download external code. | Conforming | `.github/workflows/welcome.yml:5-6,10,13,21` has no checkout, no third-party action, and minimal permissions. Repository check `fences/welcome-does-not-checkout.test.ts` (`pnpm fences`: 19 files, 41 tests, 0 failures). Exercised on fork PR #21 (`isCrossRepository: true`, opened at 00:45:33Z). The automatic comment appeared at 00:45:43Z and described only the process. | — |
| 10.9 | F | The contribution template explains what work is in scope. | Conforming | `CONTRIBUTING.md:103-112` covers release fragment, conflicts, migration timestamp, and translation. `.github/PULL_REQUEST_TEMPLATE.md`. | — |
| 10.10 | F | Store skills in a tool-neutral directory and generate and check mirrors. | Conforming | `.agents/skills/` is the source. Repository check `fences/skills-mirror-is-in-sync.test.ts` passed (`pnpm fences`). | — |
| 10.11 | C | Triage procedure assigns measurement, reproduction, and skeptical review. | Not applicable | The queue has one open PR (#21). Maintainers read the entire contribution. | — |
| 10.12 | F | Publish who answers, the expected response time, and the channel. | Conforming | `CONTRIBUTING.md:118-125` promises a welcome in minutes and the first human response within 3 business days, on the PR or issue. `SECURITY.md` covers private reporting. | — |
| 10.13 | F | The dependency bot documents major upgrades and respects the declared minimum runtime version. | Nonconforming | `.github/dependabot.yml:1-12` groups only npm `minor` and `patch`. There is no `ignore` or `version-update:semver-major` rule, and nothing enforces minimum `engines.node >=22` (`package.json:8-9`). On its first day the bot opened PR #1 with a major upgrade, which was closed without merging. | Major upgrades arrive as separate PRs, and an upgrade requiring a newer Node could be accepted unnoticed. Add a `ignore` block for npm `semver-major` or a separate group with a written rule. Name who approves major dependency updates in `CONTRIBUTING`. |


<a name="11-instalação"></a>

## 11. Installation

| No. | Level | Requirement | Result | Evidence | Impact and smallest fix |
|---|---|---|---|---|---|
| 11.1 | F | One-line installation on a newly provisioned server. | Nonconforming | `docs/fundacao/instalacao-real.md` records two one-line installations (`install/get.sh`), both on shared test VPS. Section "O que continua sem prova depois da 0.2.0" says "Instalação numa máquina limpa: a segunda VPS também é compartilhada". CI job `install` uses a disposable runner, but starts with `--build` and skips `get.sh` (`.github/workflows/ci.yml:286-309`). | The end-to-end path for a fresh VPS without git or Docker, where `get.sh` installs both, had never run. Use the one-line command against a published release on a newly provisioned VPS and save its output in `instalacao-real.md`. |
| 11.2 | F | No installation step asks the user to edit a file. | Conforming | The installer creates three environment files and the exposure configuration (`install/_common.sh:181-212`, `:350-366`). It reads answers from prompts, environment variables, or `--answers` (`install/install.sh:51-57`). Real installations and CI job `install` used variables alone (`ci.yml:288-309`). With 80/443 from another proxy, the installer prints the rule to add to that proxy (`install.sh:584-591`), outside the DeskVoice files. Generated files say "Não edite" (`_common.sh:355`). | — |
| 11.3 | F | Running the installer again leaves the installation unchanged. | Unverified | Mock Docker tests cover secrets (`install/test/02-env-and-templates.sh:31`), version (`13-version.sh:59-60`), and preservation of port and exposure settings (`11-install-entry.sh:30-37`). `instalacao-real.md` records three reruns on an installation with data (13:48, 14:44, 17:10 in 11/11), each after code changes. None has a capture or compares successive runs of the same version. | Run `install.sh` twice on the same version and a real installation. Save before and after comparisons for `deploy/*.env`, the exposure configuration, and container identifiers. |
| 11.4 | F | Dry-run mode and unattended mode. | Conforming | The auditors ran `bash install/install.sh --dry-run --yes --force` against a scratch destination. It returned 0 and "Simulação concluída: nada foi alterado". Only the two files copied for the assessment remained in the destination. Tests: `install/test/04-dry-run.sh`. CI exercises unattended mode on a real installation (`ci.yml:309`). | — |
| 11.5 | F | No script reports success before checking through the operator's path. | Conforming | `install.sh` waits for health (`:473-486`), checks the single entry point (`:490-495`), requests health through the published port (`:501-529`), and signs in with the created owner (`:531-558`). It does not mark the address working if the domain cannot yet open (`:508-520`, `:564-573`). `update.sh` checks core health and entry point regressions (`:118-129`, `:214`), then the published port (`:222-226`). `reset-password.sh` reports "trocada" only after signing in with the new password (`:47-56`). `backup.sh` restores into a scratch database and counts rows (`:68-77`). `restore.sh` checks sha256 and counts before replacing the database (`:40`, `:72-84`). `agent.sh` uses installation state to report the outcome (`:325-330`). `healthcheck.sh` never reports an aggregate success (`:233-240`). `diagnose.sh`, `get.sh`, and `start.sh` make no installation success claims. Runtime evidence: job `install` 131007992128 (main `bfa6d6e`), "Endereço conferido: http://127.0.0.1:3080 respondeu" and "Login conferido". | — |
| 11.6 | F | Health reports each link between components and returns an exit code for severity. | Nonconforming | Exit codes 0, 1, and 2: `install/healthcheck.sh:217-224`. Covered links: voice → Asterisk ("Controle da telefonia", `:93-101`), Caddy → panel and Caddy → `/voice-ws` ("Entrada única", `:116-149`), and panel → WhatsApp (`:155-167`). The kit lacks panel → database (row "Painel" reads `panelLine()`, which does not query the database, `:85`, `apps/panel/src/app/api/v1/system/health/route.ts:19`) and routines → database ("Rotinas: processo rodando", `:105-106`). The panel route already calculates both using `database` and `routines`, with queue listeners (`health/route.ts:21-32,41`, `packages/core/src/queue.ts:82-86`). The kit reads only `panel`, `trunk`, and `engine` (`healthcheck.sh:77`). | The terminal reports routines that lost their database connection as "ok", including during automatic rollback of `update.sh`, which uses `--essential`. Have `healthcheck.sh` read `database` and `routines` from the panel's health route. |
| 11.7 | F | The installer sets explicit ownership and permissions on files read by other services. | Conforming | `install/_common.sh:87-99` (600), `:236-239` (644), `:248-249` (700), `:364` (600), `:124-126` and `:173-174` (ownership when run as root). Test with `umask 077`: `install/test/02-env-and-templates.sh:48-52`. | — |
| 11.8 | F | Verify backups by restoring and verify restores by comparing counts. | Unverified | Code: `install/backup.sh:68-77`, `install/restore.sh:40,72-84`, `_common.sh:603-621`. Mock Docker tests: `install/test/06-backup-restore.sh`. Backup ran on a VPS as part of updates (`instalacao-real.md`, 19:10: "Backup conferido"). Restore had never run on a real machine (`nao-exercitado.md`, "Backup e restauração: testados com um substituto do Docker... não há registro dessa conferência"). Automatic rollback, which restores data, had not run there either. | A restore on a real installation with the count-comparison output saved. |
| 11.9 | L | Exercise an upgrade with backup, health checks, and automatic rollback between two versions. | Nonconforming | Version upgrades ran in VPS (0.1.0, bridge from 0.1.0 to 0.2.0 on both test VPS, `instalacao-real.md`). Automatic rollback ran only against mock Docker (`install/test/08-update.sh:67-75`). `nao-exercitado.md` and `instalacao-real.md` ("A volta automática do `update.sh` numa VPS") say it had never run on a VPS. | If a release starts unhealthy on a real installation, recovery depends on a path previously exercised only in simulation. On a test VPS, record the output of an upgrade made to fail on purpose, for example from `--to` to a prerelease with a broken panel. |
| 11.10 | F | Mask secrets in diagnostics. | Conforming | `install/diagnose.sh:86-88` sends everything through `mask_secrets` before writing to disk. The filter in `_common.sh:731-753` covers the update agent secret and the WAHA key. Test: `install/test/05-diagnose.sh`. It had never run on a real machine (`nao-exercitado.md`), but the test exercises the full text filter. | — |
| 11.11 | F | Detect existing proxies. | Conforming | `install/install.sh:248-276` (`decide_proxy_mode`, `_common.sh:520-524`). Test `install/test/04-dry-run.sh:11-31` ("não disputa 80/443"). No recorded run on a real machine (`nao-exercitado.md`). | — |
| 11.12 | F | The running version is visible from outside. | Nonconforming | The running version comes from the process (`APP_VERSION`, `apps/panel/src/server/context.ts:59`) and appears only in `GET /api/v1/system/update`, which requires a session (`apps/panel/src/app/api/v1/system/update/route.ts:12-38`, `handle`). Public health returns no version (`system/health/route.ts:17-63`). `install/diagnose.sh:49` shows what is saved in `deploy/.env`, which can differ from the running version. | Support and monitors cannot identify the running version without panel access. The version in `.env` can differ from the running process. Add `version: deps.appVersion` to the public health response. |
| 11.13 | F | Install on the partner's VPS and on another provider. | Nonconforming | `instalacao-real.md` records the partner's test VPS and a "segunda VPS de teste" without naming its provider. `nao-exercitado.md`: "Instalação em VPS de outro provedor: Nunca". | The report has no evidence that the generic path works on another provider, Ubuntu image, or firewall. Install on a VPS from another provider and name the provider in the installation record. |
| 11.14 | F | Installer errors give the cause and the next command. | Conforming | `install/_common.sh:38-44` (`die "<o que>" "<o que fazer>"`). `:48-54` includes the script and line for unexpected errors. Every `die` call read in `install.sh`, `update.sh`, `restore.sh`, `backup.sh`, and `reset-password.sh` has its second argument. | — |
| 11.15 | F | Installer defaults warn before using a resource unsuitable for production. | Conforming | Without a domain, the default is local-only (`install.sh:323-344`). Open HTTP only on request, with a warning (`:361-370`). Build on VPS only before the first release, with a warning (`:178-181`). Memory below 2 GB triggers a warning (`:129`), as does using the sample agent with the simulated engine (`:615-617`). | — |
| 11.16 | F | The installer finishes by verifying that the new user can sign in. | Conforming | `install/install.sh:531-558` (`try_login`, `_common.sh:415-442`: login POST, an authenticated route, and logout). Refusing the newly created user is an error (`:550-553`). CI job `install` fails when "Login conferido" is absent (`ci.yml:310-313`). Run 131007992128 (main `bfa6d6e`) recorded "Login conferido: entrei pela tela de entrada com o e-mail ... a sessão valeu, e saí". Installer test: `install/test/16-install-proves-entry.sh`. | — |
| 11.17 | F | The README declares which environments were tested and what to do elsewhere. | Nonconforming | `README.md:71` names the operating system (Ubuntu 22.04+), the test machine (8 GB, 4 vCPU), and that ARM builds using `--build`. `:136-137` say "provado numa instalação real, sem domínio". It omits the installation providers, Debian 12 support in the installer (`_common.sh:319-323`) without a real test, and instructions for local machines or hosting control panels. | Operators on Debian, local machines, or hosting control panels cannot tell what is supported or what to do next. Add a short table to README listing tested environments with where, when, and how, and untested environments with instructions. |
| 11.18 | F | Separate secrets by consumer. The application does not receive the database owner's password. | Conforming | `install/_common.sh:13-16`, `:181-212` (`app.env` uses `DATABASE_URL` for role `deskvoice_app`, and the owner password appears only in `.env` and `migrate.env`). The update agent secret is panel-only (`_common.sh:112-115`, test `install/test/14-agent.sh:23`). | — |
| 11.19 | F | The kit refuses to run from outside the installation directory. | Nonconforming | Only the agent verifies the owning directory (`install/agent.sh:121-141` using label `com.docker.compose.project.working_dir`, test `14-agent.sh:54`). `install.sh`, `update.sh`, `restore.sh`, `backup.sh`, and `healthcheck.sh` use `require_install` (`_common.sh:584-590`), which checks only that environment files exist in the current directory. The Compose project name is fixed (`deploy/docker-compose.yml:26`: `name: deskvoice`). | `install.sh` from a second checkout generates new secrets and controls the same containers. `update.sh` or `restore.sh` from an old copy can change another directory's installation version or database. Move the `agent.sh:128-140` ownership check into `require_install`. |
| 11.20 | F | Every port the installer publishes has a purpose in that mode. | Conforming | Only Caddy publishes a web port (`_common.sh:345-366`, `apply_entry` `:473-483`). 80/443 with a domain, 80 only when requested by HTTP, and `127.0.0.1:<porta>` without a domain or behind another proxy. All six modes appear in `install/test/16-install-proves-entry.sh:32-75`. CI: "publicado: 127.0.0.1:3080:80" (run 131007992128). | — |
| 11.21 | F | CI runs the real installer with containers in a disposable environment through sign-in for the created user. | Conforming | Job `install` (`.github/workflows/ci.yml:263-421`) runs `install.sh --yes --build` on the runner and checks "Login conferido", local exposure, agent contact with the panel, and browser tests. Run 131007992128 on `main` `bfa6d6e` succeeded with "Pronto para configurar" and "6 passed" in the browser tests. It installs with `--build` instead of using published images. | — |
| 11.22 | F | Without a domain, the installer does not expose the sign-in page insecurely by default. | Conforming | `install/install.sh:320-344` uses `local` in `127.0.0.1` with no domain. Open HTTP only with `DESKVOICE_PANEL_PUBLIC_HTTP=yes` or explicit confirmation. Tests: `install/test/04-dry-run.sh:46` ("sem domínio: o padrão não anuncia o IP") and `16-install-proves-entry.sh:38-43`. Without a domain, CI requires exposure only on `127.0.0.1` (`ci.yml:314-320`). Run 131007992128 returned `127.0.0.1:3080:80`. Reinstallation preserves existing exposure and warns the operator (`install.sh:336-338,364-366`). | — |
| 11.23 | F | Everything the browser uses comes from the panel's origin. | Conforming | `deploy/Caddyfile:24-46` serves `/voice-ws` and the panel on the same origin. Only Caddy exposes a port (`_common.sh:345-349`). The installer removes the old voice port (`_common.sh:481-482`). Health row: "Entrada única" (`healthcheck.sh:116-149`). With no second port, there is no separate reachability test. | — |
| 11.24 | F | Provide an entry point people can run locally before provisioning a server. | Conforming | `install/start.sh` gives prerequisites, machine size, and the `partner.env` link identified as a partnership. It opens only with "s" and gives the next command. Test `install/test/12-start.sh:8-31`. The copy in `start.sh:43-46` and `AGENTS.md` still says "enquanto o projeto não tiver uma versão publicada, ela constrói as imagens no servidor" despite two published releases. | — |
| 11.25 | F | An option with no effect in a mode makes installation fail, every value is validated, and the reported address is the tested address. | Nonconforming | Panel options conform. Validate `DESKVOICE_PANEL_LOCAL_ONLY` and `DESKVOICE_PANEL_PUBLIC_HTTP` values up front (`install.sh:59-73`), fail on ineffective options (`:331-332`, `:349`), and test each mode (`install/test/04-dry-run.sh:51-115`). The advertised address comes from the saved exposure settings and fails if they differ (`:419-424`). Final output reports lack of external reachability (`:564-581`). Dry runs found two nonconforming options. `DESKVOICE_VERSION=9.9.9 ... --build` returned 0 and ignored the number without validation (`:158-164`). `DESKVOICE_APPLY_UFW=talvez` returned 0 without warning (`:379` only compares with `yes` and ignores it when ufw is inactive). | Requesting a version and `--build` together, or mistyping the firewall option, can silently skip the requested behavior. Without the applied firewall rule, the call stays silent. Reject `DESKVOICE_VERSION` with `--build`, validate `DESKVOICE_APPLY_UFW` against `yes` only, and state when it has no effect. |


<a name="12-distribuição"></a>

## 12. Distribution

| No. | Level | Requirement | Result | Evidence | Impact and smallest fix |
|---|---|---|---|---|---|
| 12.1 | F | Every production service has a published image. | Conforming | Two repository checks enforce this together. `fences/image-name-has-one-source.test.ts:30-39` requires services with `build` to point to `${DESKVOICE_IMAGE_PREFIX}/deskvoice-<alvo>:${DESKVOICE_VERSION}`, the published image address. `fences/third-party-images-are-pinned.test.ts:14-24` requires a digest-pinned image when a service has no `build`, and fails if there is no image. `pnpm fences` on the assessment reported 19 files, 41 tests, and 0 failures. Neither check says it enforces 12.1. | — |
| 12.2 | F | For a published version with no image, the installer fails with an explicit error. Build on a VPS only before the first release. | Conforming | `install/install.sh:440-446` stops when a published version cannot pull, showing "Nada foi instalado" and the next command. `install/update.sh:177-183` also restores the version without touching the database. Build only before any release (`install.sh:178-181`) or when `--build` is requested (`:158-160`). Test `install/test/13-version.sh:2-3,37-40`. `--build` remains an explicit option after the first release and a path for ARM (`README.md:71`). | — |
| 12.3 | F | Record a version number rather than a channel and install code matching the image version. | Conforming | Save the version only after pulling the images (`install.sh:448`), refuse code that differs from the tag (`:186-191`), and use `get.sh:41-49` to leave the checkout on the latest tag. Repository check against channels: `image-name-has-one-source.test.ts:27`. Runtime evidence: `instalacao-real.md` (19:10 after 0.1.0: `DESKVOICE_VERSION=0.1.0`, fresh installation against 0.1.0: "O clone ficou na tag; as três imagens baixaram sem login"). Three lines in `nao-exercitado.md` ("Nenhuma instalação real gravou um número: ainda não há versão publicada") lagged behind `instalacao-real.md`. | — |
| 12.4 | F | One source defines the image address and version format. | Conforming | Image address in `deploy/images.env:8`. Tag-to-version conversion only in `install/_common.sh:547-556` (`version_of_tag`, `tag_of_version`, `image_ref`), used by the installer kit and `publish-image.yml:52-65,97-104,140-143`. Repository check `fences/image-name-has-one-source.test.ts`. | — |
| 12.5 | F | Publish images for the declared architectures. | Conforming | Documented: amd64 images only, with ARM building locally (`README.md:71`, `install.sh:192-195`). Published: `platforms: linux/amd64` (`publish-image.yml:109`). Chapter 11 starts from "as duas comuns em VPS, desde a primeira versão". The narrower scope appears only in a comment (`publish-image.yml:11-13`) and `ROADMAP.md:75` without a decision record. | — |
| 12.6 | F | CI creates release tags only from main, publication rejects tags outside main, and the repository restricts who can create release tags. | Nonconforming | The first half is implemented. `release.yml:116-176` tags only on merge of a `release/<versão>` PR. `publish-image.yml:53-59` rejects tags on commits outside `main`. The second half is missing. `gh api "repos/DeskLabs-OpenSource/DeskVoice/rulesets?includes_parents=true&targets=tag"` returns 0 and the only rule (27031185) covers branches. The workflow states "Não há regra de tags no repositório" (`publish-image.yml:53-54`). | A writer can push `v9.9.9` to any commit on `main`. The release workflow accepts it, and installers and agents select the highest tag as latest (`_common.sh:563-567`), so new installations and `update.sh` would use it. Add tag rule `v*` in `scripts/github/apply-ruleset.sh` so only Actions can create it. |
| 12.7 | F | Release notes are assembled from fragments describing operator impact. Calculate the version number. | Conforming | `fences/release-fragments-are-valid.test.ts`, `scripts/release/version.ts` with tests, and `.changes/README.md:10-51`. Eight fragments in `.changes/`. | — |
| 12.8 | F | "Exige ação" is a fragment section containing the exact step. | Conforming | `.changes/README.md:34-51`: `impact: operator_action` requires `## Requer atenção` and rejects the opposite case. The release title shows the warning (`publish-image.yml:178-179`). | — |
| 12.9 | L | CI produces the entire release while main is green. | Conforming | 0.2.0. Stage 1 ran through the workflow on `main` `8110805` (run 43107195335), with `ci` on `main` green at that commit (43107018821). Stage 2 ran on merge (`release` 43108195951 at `b323873`, with `ci` 43108196062 green). Publication 43108243072 passed all jobs and released at 22:03:41. For 0.1.0, someone opened the release PR manually and publication required a rerun (`nao-exercitado.md`, run 43082962811 attempt 2). | — |
| 12.10 | F | Documentation and interface copy exist in the declared languages. | Nonconforming | Panel dictionaries: `pt-BR`, `en`, and `es` (`apps/panel/src/i18n/`). The design declares Brazilian Portuguese documentation with English and Spanish versions (`docs/specs/2026-11-10-fundacao-design.md:144-146`). Only README exists in all three, and CONTRIBUTING in two. `ROADMAP.md:78` acknowledges this. | English and Spanish readers lack the installation, operations, and cost guides. Record which documents are translated in the design (README and CONTRIBUTING), or translate the guides. |
| 12.11 | F | Keep "como fazer" in the repository and check it as part of releasing. | Nonconforming | `docs/guides/` has eight guides. Release PR wording (`release.yml:98-107`), `.changes/README.md`, `docs/doctrine/versionamento.md`, and the contribution skill do not mention checking them. Searching for "guia" in those files found no such check. | Guides can ship with stale screenshots or instructions after the panel changes. Add "guias de `docs/guides/` conferidos contra esta versão" to the release PR body. |
| 12.12 | L | Installation admins use the panel to update. Show the running version, next version, release notes, one button, and outcome. | Unverified | Routes `apps/panel/src/app/api/v1/system/update/route.ts` return the process version, advertised target, notes through the target, and password-protected request. Tests: `update.db.test.ts:169,308-353`. The browser test only checks that the section loads and shows the running version (`apps/panel/test/e2e/settings.spec.ts:17-18`). `README.md:148` and `nao-exercitado.md` record "O botão de atualizar nunca foi clicado num navegador" and no panel update on a real installation. | A browser test clicking Update against a mock agent and observing the result, or a recorded real panel update from 0.2.0 to the next version. |
| 12.13 | L | The application records an update request. A kit agent reads a yes or no and performs the update. | Conforming | `update/route.ts:42-47,80` only inserts the request. `install/agent.sh:16-18` never receives a command, version, or address. `:147-157,304-310` reads `update=true|false` and treats anything else as a failure without acting. Tests: `update.db.test.ts:85` and `install/test/14-agent.sh:46`. | — |
| 12.14 | L | Allow one update request at a time with a deadline. An accepted but unfinished request shows a failure. | Conforming | A unique index allows one open request (`db/migrations/20261111T190000_update_requests.sql:26`). Unclaimed and accepted requests can expire and produce a notice (`apps/panel/src/server/update.ts:16-18,104-111`). Tests: `update.db.test.ts:154-217`. | — |
| 12.15 | L | Persist agent communication failures and show when it is unresponsive. | Conforming | `install/agent.sh:72-83` writes a rotating log at `deploy/agent/agent.log` and reports `last-failure` to the panel on its next check-in. Panel: `update/route.ts:34` (`responding`) and `apps/panel/src/i18n/pt-BR/update.ts:14` ("não está respondendo desde..."). Tests: `update.db.test.ts:95` and `install/test/14-agent.sh:71-77,205-209`. | — |
| 12.16 | L | Published images pull anonymously on a machine that has never signed into the registry. | Conforming | Job `verify-public` (`publish-image.yml:124-151`) runs without authenticating on the runner. It passed for 0.2.0 (run 43108243072) and 0.1.0 once packages were public (43082962811). Both test VPS pulled without authentication (`instalacao-real.md`). | — |
| 12.17 | L | The tag step uses the commit that changed the version in the release notes regardless of whether it is the latest push. | Conforming | `release.yml:45-50` groups concurrency per commit so later pushes do not cancel the release. `:131-161` looks for the pushed commit that removed fragments and announced an untagged version. It checks the push's `HEAD^..HEAD`, so it would miss a multi-commit release PR. The repository accepts `merge` and `rebase`. | — |
| 12.18 | L | Publish the release page only after anonymous image pulls pass. | Conforming | `publish-image.yml:154-157` makes `release` depend on `verify-public`. `release.yml:173-174` creates no release from the tag. For 0.2.0, `verify-public` finished at 22:03:26 and the release followed at 22:03:41 (run 43108243072). | — |
| 12.19 | F | Updates restart a container when replacing one of its mounted configuration files, both on upgrade and rollback. | Nonconforming | Caddy restarts on upgrade (`update.sh:213`), rollback (`:143`), and when its mounted config differs from disk (`_common.sh:700-706`). `install/test/08-update.sh:28,74-75` counts both paths. Only a manual fix was recorded on a real installation. For Asterisk, five `deploy/asterisk/generated/` files are mounted individually (`deploy/docker-compose.yml:191-195`), and updates rewrite them (`update.sh:194`, `render_asterisk_config`, which writes a temporary file then renames it, `_common.sh:226-239`). No path restarts Asterisk on upgrade or rollback. Searching for `restart asterisk`, `core reload`, and `force-recreate` in `install/` and `apps/voice/src` found nothing, and no test counts those restarts. | No Asterisk template changed between released versions at assessment time (`git diff v0.1.0 origin/main -- deploy/asterisk` returned nothing). On the first such change, the new file will be on disk while Asterisk keeps the old one, and rollback will not regenerate the prior version's config. Restart Asterisk when the mounted and generated content differs on upgrade or rollback, as `converge_caddy` does, and assert both paths in `08-update.sh`. |

<a name="13-método"></a>

## 13. Method

| No. | Level | Requirement | Result | Evidence | Impact and smallest fix |
|---|---|---|---|---|---|
| 13.1 | F | The foundation design separates owner and builder decisions. | Conforming | `docs/specs/2026-11-10-fundacao-design.md:3,24,142` | — |
| 13.2 | F | Table "erros que esta fundação fecha" covers `licoes.md` lesson by lesson. | Nonconforming | `docs/specs/2026-11-10-fundacao-design.md:123-140` has 14 rows with no lesson IDs. `licoes.md` has groups A through O, with lessons E12 through E22 and K16 through K22 added after 11/11. The file has not changed since `7bab8af`. | Readers cannot tell which lessons DeskVoice closes. Add a row per lesson with its enforcing reference or "ainda não cobrado". |
| 13.3 | F | A cold review took place and its report was saved. | Nonconforming | `fences/system-access-is-allowlisted.test.ts:3-4` records a review. Its report is absent from the repository. `docs/fundacao/` has five files and no review, and searching for "parecer" found nothing. `docs/fundacao/ESTADO.md:13` reaches the same conclusion. | Nobody can confirm the review findings or whether they were closed. Save the report in `docs/fundacao/revisao-fria.md`. |
| 13.4 | F | Close every blocker and record the change that fixed it. | Nonconforming | Without the report, there is no blocker list. The repository check above and `docs/decisions/0007` are the available traces. | Add a blocker-to-commit table alongside the review report. |
| 13.5 | F | Perform a real installation before publication. If the order is reversed, record it and install immediately afterward. | Conforming | The order was reversed and documented: `docs/fundacao/instalacao-real.md`, "Ordem dos fatos" went public at 12:09 UTC, corrected at 13:47 UTC on 2026-11-11, `gh api repos/...`: `created_at 2026-11-11T12:09:00Z`. Installation happened that day, with evidence in PR #3. The benchmark wording changed after 11/11 to accept a recorded reversal. | — |
| 13.6 | L | Return new lessons to the Factory. | Conforming | `~/DeskLabs-Fabrica/licoes.md` contains lessons from DeskVoice through 0.2.0 and the address filter (E12 through E22, K16 through K22, commits `74a7e59` through `0b250fa` on 2026-11-11). They were committed directly to the Factory's main branch (`gh pr list -R DeskLabs-OpenSource/Fabrica` returned nothing) without a reviewed contribution. Lessons from PRs #26 through #30 were still missing. | — |
| 13.7 | F | Run an end-to-end flow through real entry points before and after the cold review. | Nonconforming | Post-installation records cover a simulated call through the installed panel and a voice call using a test client (`docs/fundacao/instalacao-real.md`, entries at 14:09 and 17:20). At assessment, CI drove a browser against a real installation (job `install`, step "Testes de tela pela entrada única", `ci.yml:407`, passed at `bfa6d6e`). No run output was saved or linked to the missing cold review report. `docs/fundacao/ESTADO.md:12` still leaves phase 6 open. | Evidence does not establish that the main flow survived the cold review. Save end-to-end output, including from CI, and date it against review report 13.3. |
| 13.8 | F | The owner used the product and recorded what they could not do. | Conforming | `docs/fundacao/uso-pelo-dono.md` records three attempts, where they stopped, and missing evidence. Column "Situação hoje" was stale: team management, invitations, and password changes landed in PR #5, but the file still says "Em correção no ramo". | Update the first two rows' statuses. |
| 13.9 | F | List configured capabilities that have not been exercised. | Conforming | `docs/fundacao/nao-exercitado.md` covers CI and releases, installation and operations, and the product. Some rows conflict with the installation record, for example "Instalação que grava o número da versão ... ainda não há versão publicada" against the upgrade to `DESKVOICE_VERSION=0.1.0` recorded in `instalacao-real.md`. | Review rows contradicted by 0.1.0 and 0.2.0. |

<a name="14-site"></a>

## 14. Website

The owner had not decided on the site address (deskvoice.com.br) or its languages. The site already
responded at `https://deskvoice.com.br` (`curl`: 200) from repository
`DeskLabs-OpenSource/deskvoice-site` (commit `e44c593`). The items below assess the implementation
at the time and leave those decisions open.

| No. | Level | Requirement | Result | Evidence | Impact and smallest fix |
|---|---|---|---|---|---|
| 14.1 | L | The site lives in a repository separate from the product. | Conforming | `gh repo list DeskLabs-OpenSource`: `deskvoice-site` with `homepageUrl` `https://deskvoice.com.br`. The site's `README.md:7-8` explains why. | — |
| 14.2 | L | Release notes come from the product repository and the site reports a read failure prominently. | Conforming | `lib/fonte.ts:17-21` (`ler` throws on a non-2xx response) and `:28-53` (`interpretarChangelog` throws on unknown format or missing version). `app/changelog/page.tsx` uses `lerChangelog`. The live `/llms.txt` shows "Versão atual: 0.2.0 (2026-11-11)". | — |
| 14.3 | L | A product release fails if its version does not appear on the site. | Nonconforming | Searching product `.github/workflows/*.yml` for "deskvoice.com.br" and "site" found no matches. `release.yml` and `publish-image.yml` finish without querying the site. | Releases can ship without appearing on the site or notifying anyone. Add a final step to `publish-image.yml` that fetches `https://deskvoice.com.br/changelog` and fails if the version is absent after the ten-minute revalidation delay. |
| 14.4 | L | Installation page commands and requirements match the kit. | Conforming | Commands: `lib/comandos.ts:1-16` with `tests/paridade.test.ts:23-29`. Every line must match exactly in the product's `README.md`, `install/README.md`, `docs/guides/atualizar.md`, or `CONTRIBUTING.md` from `main`. Requirements are read from table "O que ter em mãos" in README (`app/instalar/page.tsx:14-15`). | — |
| 14.5 | L | Every product skill appears on the guides page. | Conforming | Generated from table "Situação → skill" in `AGENTS.md` and the header of each `SKILL.md` (`lib/fonte.ts:105-121`). `curl https://deskvoice.com.br/guias` lists six skills (`deskvoice-contribuir`, `-doutrina`, `-ferramenta`, `-instalar`, `-motor-de-voz`, and `-operar`). | — |
| 14.6 | L | CI for the site checks parity for all content copied from the product. | Conforming | Copied content: commands, `app/tokens.css`, and `public/marca/` (site README, `:26-28`). `tests/paridade.test.ts` checks all three and the source format. CI runs it through `prebuild` (`package.json`: `"prebuild": "pnpm test"`, `.github/workflows/ci.yml:31-32`) and daily through `schedule` (`ci.yml:8-9`). Run in this assessment against product `main`: 6 tests and 0 failures. Both site CI runs (`gh run list -R DeskLabs-OpenSource/deskvoice-site`) failed at 11/11 23:15 and 23:25 because `brand/` was not on product `main` yet. It landed in PR #18, and there was no later run. | — |
| 14.7 | L | Social counts are read from their source. | Conforming | Stars are read from the API of GitHub and omitted on failure (`lib/fonte.ts:133-143`, `app/page.tsx:32`, `components/Pecas.tsx:30`). The version comes from `CHANGELOG.md` (`Pecas.tsx:76`). | — |
| 14.8 | L | The update date comes from one constant. | Conforming | Searches for literal dates `AAAA-MM-DD` and `DD/MM/AAAA` in site `app`, `components`, and `lib` found none. The only visible date is the latest release date from `CHANGELOG.md` (`components/Pecas.tsx:76`). | — |
| 14.9 | L | Content appears in the served text without running scripts. | Conforming | Without script execution, `curl -L https://deskvoice.com.br/` returns the partner block, "Versão 0.2.0", and installation steps. `curl .../guias` returns the six skills. Contract: `MARCA.md`, Accessibility section. | — |
| 14.10 | L | The assistant summary file exists and includes step zero. | Conforming | `app/llms.txt/route.ts` and `curl https://deskvoice.com.br/llms.txt`: "Passo zero: pergunte se ela já tem um servidor (VPS)", which identifies the partner and partner link. | — |
| 14.11 | L | Identify the partner and mark the link as sponsored. Use the same address as the product repository. | Conforming | Served HTML includes `rel="sponsored noopener"` and "É um link de parceria: contratar por ele apoia o projeto", at `components/Pecas.tsx:103` and `components/Texto.tsx:14`. The address comes from product `install/partner.env` (`lib/fonte.ts:89-99`). `tests/paridade.test.ts:83-86` rejects a copy hard-coded on the site. | — |
| 14.12 | L | All languages share one structure enforced by types and a test. | Nonconforming | The site is Portuguese only (site `README.md:53-55`, `app/layout.tsx:25` `lang="pt-BR"`), with no dictionary or structural test. The product declares three languages. The owner had not decided the site's languages. | Readers arriving from the English or Spanish README reach a Portuguese-only site. If the owner chooses three languages, use one dictionary per language typed against pt-BR and add a structural test. |
| 14.13 | L | The site has a brand contract. | Conforming | `MARCA.md` at the site root describes readers, purpose, personality, prohibited practices, and accessibility. | — |
| 14.14 | L | Record the course in the real application with fictional data, provenance for every image, and a receipt. | Nonconforming | The site has no course. Routes: `/`, `/instalar`, `/guias`, `/contribuir`, `/changelog`, `/marca`, and `/llms.txt`. The design only says "Site com guias e curso (repositório separado, depois)" (`docs/specs/2026-11-10-fundacao-design.md:50`), without the timing the criterion requires for deferral. | There is no screen-by-screen guide to using the panel. State when the course becomes due in the design, for example after the screens stabilize. |


<a name="15-equipe-autônoma"></a>

## 15. Autonomous team

The owner had not decided whether or how to run an autonomous agent team. Searching for
"equipe autônoma", "equipe de agentes", "orquestra", and "empresa própria" in product `.md` found
nothing. `gh repo list DeskLabs-OpenSource` returned `DeskVoice`, `Fabrica`, `.github`, and
`deskvoice-site`, with no repository for an agent organization. The Level L items below remained
nonconforming pending the decision. The report proposes no decision on the team's existence.

| No. | Level | Requirement | Result | Evidence | Impact and smallest fix |
|---|---|---|---|---|---|
| 15.1 | L | The product has its own organization in the orchestration tool, on a nonproduction VPS. | Nonconforming | No artifact was found in the search above. Owner decision pending. | Nobody maintains the project between the owner's sessions. The next step depends on the pending decision. |
| 15.2 | L | Store the organization's definition in a repository and test recreating it from there. | Nonconforming | The organization has no repository for its agent team. | Same finding. |
| 15.3 | L | Lead, contribution coordinator, reviewer, integrator, support, and installation steward. | Nonconforming | No organizational chart. | Same finding. Without a reviewer, there is also no reviewer for item 10.5. |
| 15.4 | L | Every agent instruction specifies what is outside its role and includes the shared contract sections. | Nonconforming | No agent instructions. | Same finding. |
| 15.5 | L | Provide a product bot account without workflow permissions or the owner's personal credentials. | Nonconforming | A bot account exists only to open the release PR (`.github/workflows/release.yml:14-15,84-87`, secret `RELEASE_BOT_TOKEN`, "só conteúdo e pull requests"). No agent team uses it. | Same finding. |
| 15.6 | L | The default-branch rule denies administrator bypass, and the team cannot write there without reviewed contributions. | Nonconforming | `gh api .../rulesets/27031185`: `bypass_actors: [{actor_type: OrganizationAdmin, bypass_mode: pull_request}]`. All 25 merged PRs still had review pending at merge (see 10.5). | An administrator, whether a person or agent with the credential, can merge without review. Remove `bypass_actors` independently of the team decision. |
| 15.7 | L | Grant each role only the credentials it uses. | Nonconforming | No roles defined. | Depends on the pending decision. |
| 15.8 | L | For each channel, document what the team can publish and what it leaves as a draft. | Nonconforming | No document. | Same finding. |
| 15.9 | L | Document which decisions and actions always remain with the owner. | Nonconforming | `GOVERNANCE.md:14,19-21` lists owner decisions and rules out agent decisions on major versions, licensing, or product policy. There is no team document listing what stays with the owner: credentials, publishing, and money. | Same finding. |
| 15.10 | L | The owner's decision channel has a health check and a fallback. | Nonconforming | No channel defined. | Same finding. |
| 15.11 | L | A monitor without AI pauses agents after repeated failures or when they hit the run cap. | Nonconforming | No monitor. | Same finding. |
| 15.12 | L | Back up the orchestration tool's database, key, and files, and alert on failure. | Nonconforming | No tool installed. | Same finding. |
| 15.13 | L | Measure capacity and complete a week with no run lost to quota. | Nonconforming | No record. | Same finding. |
| 15.14 | L | Agents use a separate account from the owner's working sessions. | Nonconforming | No agent account. | Same finding. |
| 15.15 | L | A high-frequency routine wakes an agent only when there is work. | Nonconforming | No routine. | Same finding. |
| 15.16 | L | Document the update procedure for the tool and pin the assistant version. | Nonconforming | No procedure. | Same finding. |
| 15.17 | C | Market observer with a dated report and sources. | Not applicable | There is no team, and the owner sets the roadmap (`ROADMAP.md`). The condition does not apply. | — |
| 15.18 | C | Autonomous development | Not applicable | Condition: the maintenance team operates stably for a month. There is no team. | — |


---

<a name="documentos-que-ficaram-atrás-do-código"></a>

## Documentation that lagged behind the code

These discrepancies do not fail any item by themselves. They are noted in the items listed below.

- **"Enquanto o projeto não tiver uma versão publicada, ela constrói as imagens no servidor"** (2.17
  and 11.24). The wording still appears in `AGENTS.md`, installation skill `deskvoice-instalar`,
  README, and `install/start.sh`, despite two published releases.
- **Conflicting idle memory figures** (3.4). Onboarding documents give "cerca de 400 MB". The real
  installation record gives about 320 MiB.
- **`nao-exercitado.md` contradicts `instalacao-real.md`** (12.3 and 13.9). For example, it says no
  real installation recorded a version number.
- **`README.md:147`** (1.7). It says backup and restore were manually checked on real Postgres, but
  there is no record.
- **`uso-pelo-dono.md`** (13.8). It still says "em correção" about team management and password
  changes, both delivered in PR #5.
- **`docs/doctrine/versionamento.md:140`** (5.18). It says CI updates "uma instalação". CI actually
  updates a database with one sample row.

---

<a name="para-a-fábrica"></a>

## Feedback for the Factory

<a name="itens-ambíguos-ou-difíceis-de-conferir"></a>

### Ambiguous or hard-to-verify items

- **3.3** asks auditors to read only the Compose file. This misses the `Dockerfile` base image
  (`node:22-alpine`, a floating tag).
- **4.8** does not say whether the cover must be a vector image. The GitHub social preview requires
  PNG or JPG.
- **5.16** can be satisfied by a job other than the image build. Here `install` brings the images
  up.
- **5.20** accepts "com dados" with a single row in `organizations`. It could require data in tables
  that hold user work.
- **6.5** needs to distinguish code proof from execution of the installer command. A CI database
  test proves the code. Chapter 06 requires running the command on a server, while the item itself
  does not say so.
- **6.7** should define what qualifies as "decidido diferente" when the record states the
  consequence but omits alternatives and costs.
- **7.7** gives no guidance for installation-wide operations. Here, an update requested by one
  organization applies to all, as stated in `0010`.
- **8.4** concerns a link the health page cannot show before the user reaches it. The item should
  say when a link may be checked only from the terminal.
- **8.5, 8.8, and 8.9**. Under rule "leitura só prova ausência", it is unclear whether browser tests
  need to cover every action or only the shared pattern.
- **10.5** "um agente revisor distinto conta", but the item does not require evidence on the PR.
  Without that record, agent review cannot be verified.
- **11.10 and 11.11** require execution, but the installer tests prove these logical properties.
  Separate them from items that depend on a real machine, such as 11.8.
- **12.1** uses two checks together, and neither description says it enforces 12.1.
- **12.2** says "construir na VPS só existe antes da primeira versão", while chapter 12 permits a
  build as an explicit fallback. The wording needs a single rule.
- **12.5** allows a product to narrow architectures without recording a decision and remain
  conforming because it measures against the declared list.
- **12.17** gives no instructions for a release PR merged with multiple commits. The repository
  accepts `merge` and `rebase`, and the step inspects only `HEAD^..HEAD`.
- **13.6** accepts lessons added by direct commit to the Factory's main branch without a reviewed
  contribution. That is how they were added here.
- **13.7** "antes e depois da revisão fria" depends on saving the review report (13.3).
- **14.6** does not require the latest site CI run to have passed. Both recorded runs failed and
  none ran afterward.
- **14.12** is ambiguous when the site has only one language. Either Nonconforming or Not applicable
  could fit.
- **Section 15**. All items depend on one owner decision, but the checklist has no
  "o dono decidiu não ter equipe" status.

<a name="defeitos-que-a-lista-não-pegaria"></a>

### Defects the checklist would miss

- **Outdated onboarding documentation** (see the section above). Nothing checks whether `AGENTS.md`,
  the install skill, and `start.sh` keep up with releases.
- **Outbound requests without usage data**. The panel checks release versions on GitHub and the
  agent runs `git fetch`. Neither is telemetry. Item 2.7 does not say whether these requests must be
  disclosed.
- **Configuration mounted as a single file**. 12.19 caught the Asterisk case because Caddy had
  already shown the defect. Nothing requires health checks to compare the live configuration with
  the file on disk.

---

<a name="as-dez-maiores-lacunas-de-nível-f-abertas"></a>

## Ten largest open Level F gaps

Ordered by the potential harm to people installing or using the product. Each row gives the smallest
fix.

| Rank | Item | Impact | Smallest fix |
|---|---|---|---|
| 1 | 11.19 | Running `install.sh`, `update.sh`, or `restore.sh` from a second checkout controls the same containers. The fixed Compose project name causes this, and the scripts can generate new secrets or change a live installation's version or database. | Bring the installation directory check from `install/agent.sh:121-141` into `require_install`. |
| 2 | 12.6 | There is no release tag rule. Pushing `v*` on an arbitrary `main` commit can publish it, and installers and updaters select the highest tag as latest. | Add tag rule `v*` in `scripts/github/apply-ruleset.sh` and allow only Actions to create tags. |
| 3 | 6.7 | Someone who knows the owner's email can fail the password check five times and lock them out of the panel repeatedly. | Count email failures by email and source address while keeping the per-address limit. |
| 4 | 11.1 (and 11.13) | The path from a fresh VPS (`get.sh` installing git and Docker against the published release) had not run on a clean machine or another provider. | Run the one-line installation on a newly provisioned VPS on another provider and save the output in `instalacao-real.md`. |
| 5 | 12.19 | Updates rewrite the five individually mounted Asterisk files without restarting Asterisk on upgrade or rollback. The first release changing a template would leave live calls on stale config, and rollback would not restore the previous one. | Restart Asterisk when its mounted config differs from the generated one, as `converge_caddy` does, and assert it in `install/test/08-update.sh`. |
| 6 | 11.6 | The kit's health check lacks panel → database and routines → database rows. Automatic rollback logic in `update.sh` uses that check and can accept a version with routines disconnected. | Have `healthcheck.sh` also read `database` and `routines`, which the panel health route already calculates. |
| 7 | 9.8 | Transcripts of identifiable people are retained indefinitely. There is no deadline, deletion routine, or manual deletion guidance. | Document that retention is not automatic and provide the deletion command. Then add scheduled retention with a configurable period in the panel. |
| 8 | 11.25 | An invalid `DESKVOICE_APPLY_UFW` goes unnoticed and a skipped firewall rule leaves calls silent. `DESKVOICE_VERSION` with `--build` is also ignored without validation. | Validate `DESKVOICE_APPLY_UFW` against `yes` only and reject `DESKVOICE_VERSION` with `--build`, naming the cause. |
| 9 | 8.10 | An incorrect or unfunded engine key surfaces only when the first call is refused. An incorrect webhook surfaces on first delivery. The guide does not explain where to get a key. | Add a "testar" button identifying missing engine key requirements and one guide paragraph per provider. |
| 10 | 10.5 | All 25 PRs merged since launch, including installer, security, and updates, used administrator bypass without recorded approval or going through the queue. `GOVERNANCE.md` states otherwise. | Record who reviews in `GOVERNANCE.md`, allowing a distinct review agent and requiring evidence on the PR. Remove `bypass_actors` from the branch rule. |

The next gaps, in order, were:

- **7.8** Public health aggregates lines and keys across organizations.
- **11.12** Only an authenticated session can see the running version.
- **4.5** The panel build downloads Google fonts, including local builds on ARM.
- **5.19** One test still reads wall time. The clock check is in open PR #21.
