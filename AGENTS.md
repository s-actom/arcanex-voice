# AGENTS.md

> This file governs every coding assistant in this repository, including Claude Code, Codex,
> Cursor, and Antigravity. `CLAUDE.md` imports this file. If another document gives conflicting
> guidance about writing code, follow this file and open an issue for the discrepancy.

<a name="visão-em-um-parágrafo"></a>

## Project overview

Arcanex Voice is an open source phone system run by AI agents on the operator's VPS. An agent answers
calls, uses tools during the conversation, alerts a person or requests approval, transfers calls
when needed, and starts tasks that continue after hang-up. Arcanex Voice is MIT-licensed, has no paid
edition, and is a sibling project of ARCANEX CRM. See the [project vision](VISION.md).

Arcanex Voice ships as source code, and operators install it on their own VPS. A change that works
locally but fails on a fresh install is a product defect. Operators must be able to use features
without editing files by hand on the VPS.

<a name="se-a-pessoa-quer-instalar-ou-usar-e-não-contribuir"></a>

## Installing or using Arcanex Voice

Many people paste the repository URL into a coding assistant and ask for help installing. For
those requests, follow the installation skill at [`.agents/skills/arcanex-voice-install/SKILL.md`](.agents/skills/arcanex-voice-install/SKILL.md).
Start with these steps:

1. Ask whether the person already has a server (VPS).
2. If they need one, explain that a VPS with Ubuntu 22.04 or newer and 10 GB of free disk space
   is sufficient. Debian 12+, AlmaLinux 9+, and Rocky Linux 9+ are also supported. See the
   [operating system test results](install/README.md#supported-operating-systems).
   The upstream 0.3.0 release was installed on a VPS with 8 GB of RAM and 4 vCPUs. At idle it used
   about 380 MiB of RAM and 2.7 GB of disk with WhatsApp disabled. Arcanex Voice's minimum server
   size is unmeasured. Published release images can be pulled from the project registry.
   If the checkout has no published release, or the operator requests `--build`, the installer
   builds from source.
3. If they already have a VPS, continue with installation.

For a command-line introduction, run `install/start.sh` on your own computer. It prints the
requirements and the next command.

## Stack

Node 22, strict TypeScript, pnpm, Next.js with React and Tailwind for the panel, Postgres 17 on the
VPS, Asterisk 20 with AudioSocket, Gemini Live and OpenAI Realtime direct voice engines, a
simulated voice engine, `pg`, `ws`, `zod`, Vitest, ESLint, Docker Compose, and Caddy.

Use `package.json` for exact dependency versions. Leave minor versions out of prose.

<a name="mapa-de-pastas"></a>

## Repository layout

| Directory | Contents |
|---|---|
| `packages/core` | Database connection, migration runner, `withOrg`, event recording, task queue, secret encryption, E.164 phone numbers, and configuration |
| `packages/voice-engine` | `VoiceEngine` interface, one engine per file in `src/engines/`, pricing, and audio conversion |
| `packages/tools` | `Tool` interface and one tool per file in `src/tools/` |
| `apps/voice` | Asterisk control (ARI), AudioSocket server, call lifecycle, outbound policy, and cost tracking |
| `apps/routines` | Queue consumer and one routine per file in `src/routines/` |
| `apps/panel` | Next.js panel and API. Interface dictionaries live in `src/i18n/` |
| `db/migrations` | The single source of schema changes |
| `fences` | Tests that enforce repository conventions |
| `deploy` | Compose, Caddy, and Asterisk configuration templates |
| `install` | Pre-installation entry point, installation, updates, health checks, backup, and restore |
| `.agents/skills` | Bundled skills. `.claude/skills` is a generated mirror. Change the source files only |
| `.changes` | Release note fragments |
| `docs/doctrine`, `docs/decisions`, `docs/guides` | Project rules, decisions, and guides |

See the [architecture and call flow](ARCHITECTURE.md). The [Shared contracts](docs/plans/2026-11-10-fundacao.md#contratos-compartilhados)
section of the foundation plan defines tables, interfaces, events, routes, and variables.
Update that section first when changing a contract.

<a name="comandos"></a>

## Commands

| Command | Purpose |
|---|---|
| `pnpm verify` | Lint, type checks, repository checks, and tests. Run it before opening a PR |
| `pnpm test` | Unit tests |
| `pnpm test:db` | Tests with a real Postgres database. Requires Docker |
| `pnpm test:e2e` | Interface tests that drive Chromium against a running panel (`DESKVOICE_E2E_URL`, `DESKVOICE_E2E_EMAIL`, `DESKVOICE_E2E_PASSWORD`). Tests live in `apps/panel/test/e2e`. Use a test installation because the suite creates invitations, simulated calls, and do-not-call entries |
| `pnpm fences` | Repository checks only. They are fast and are the most frequent source of PR check failures |
| `pnpm typecheck` | Type checks |
| `pnpm lint` | ESLint |
| `pnpm skills:sync` | Regenerate `.claude/skills` from `.agents/skills` |
| `pnpm demo` | Run an entire call with the simulated engine, without an API key or a SIP trunk |

<a name="convenções-críticas"></a>

## Critical conventions

These are the conventions established in the foundation design. A repository check or test
covers each one.

1. **One schema path.** Add each database change as a new `<YYYYMMDDTHHMMSS>_<slug>.sql` file
   in `db/migrations`. Migrations only move forward. Leave published migrations untouched and
   keep migrations as the sole source of schema. Use the actual UTC time when you create the
   file (`date -u +%Y%m%dT%H%M%S`). The runner applies migrations in filename order, so a future
   timestamp can break `install.sh` by putting a migration out of order on a fresh install.
   See the [schema rule](docs/doctrine/um-caminho-de-schema.md).
2. **One file per component.** The system discovers tools, voice engines, routines, and interface
   dictionaries by directory. Adding one does not require a change to a central list. See the
   [component rule](docs/doctrine/um-arquivo-por-peca.md).
3. **Every table has `organization_id uuid not null`**, except `organizations` and
   `schema_migrations`.
4. **Access product data through `withOrg`.** A check rejects direct Postgres connections
   outside `packages/core`. Use `withSystem` across organizations only in files listed with a
   reason in `fences/system-access-allowlist.ts`. See the [isolation rule](docs/doctrine/isolamento.md).
5. **One write path per entity.** Use `recordEvent` for call events and `enqueueTask` for tasks.
   All writes to their tables go through those functions.
6. **Wake queue consumers by notification.** Listen with `listenTasks` and claim with `claimTask`.
   Avoid short-interval polling.
7. **Put operator settings in the panel.** New environment variables need a default or a value
   supplied by the installer. Operators enable features in the panel.
8. **Record what happens.** Record call activity in `call_events` with an event type from the
   vocabulary in `packages/core`. Add any new type to the vocabulary.
9. **Put visible interface text in dictionaries.** Keep translations for English, Brazilian
   Portuguese, and Spanish under `apps/panel/src/i18n/`.
10. **Keep tests independent of clock time, fixed ports, and the host time zone.** Inject a
    `Clock` and bind to port `0`. Product code does not call `new Date()` directly.
11. **Avoid `any`, `@ts-ignore`, and empty `catch` blocks.**
12. **Encrypt operator secrets at rest.** Use `encryptSecret` for trunk passwords and AI keys.
    Keep plaintext out of the database, logs, and events.
13. **Compare phone numbers in E.164.** Normalize with `toE164` before writing or checking the
    do-not-call list.
14. **Outbound calls are disabled by default.** Call `checkOutboundAllowed` on every path that
    originates a call. See the [outbound call rule](docs/doctrine/ligacoes-de-saida.md).
15. **English is the official source language.** Use English for identifiers, code comments,
    internal and technical text, logs, errors, documentation, release notes, and new GitHub
    contributions. Write Conventional Commits in English. Author new interface copy in English
    and provide Brazilian Portuguese and Spanish translations in the dictionaries.
16. **Validate external input with `zod`.** This covers request bodies, tool arguments from the
    model, and provider responses.

<a name="antipadrões"></a>

## Antipatterns

The first 14 rules come from observed failures in ARCANEX CRM.

| No. | Avoid | What prompted the rule |
|---|---|---|
| 1 | Numbering migrations sequentially or registering components in an index file | Parallel PRs collided on the same number or list. Arcanex Voice uses timestamps, one file per component, and reviewed pull requests |
| 2 | Keeping a separate schema snapshot or baseline | The baseline diverged from the migrations, leaving new and updated installations with different databases. Arcanex Voice uses one path and tests updates from the last release |
| 3 | Depending on actual time, fixed ports, the host time zone, or accumulated repository state in a test | Passing PRs went red for unrelated reasons. PR checks here measure the diff, and `main` checks measure cumulative state |
| 4 | Querying product data without the organization layer or applying `organization_id` filters by hand | Some queries missed the filter and exposed data across organizations. Use `withOrg`; the isolation test covers every table |
| 5 | Enabling a feature through an environment variable or a file edited on the VPS | Connecting a trunk required an SSH file edit. Here, use the panel. A check rejects variables without defaults |
| 6 | Depending on a cloud service at startup or polling the queue in a tight loop | Cloud database quotas and latency were the most common operations complaints. Use Postgres on the VPS and a notification-based queue |
| 7 | Reporting success before checking the result | Backup and restore reported success without comparing results. Restore here checks counts, and the health check reports individual results |
| 8 | Changing the updater without running it against a populated database | The ARCANEX CRM updater went untested. CI here applies new migrations to a database from the previous release, with data, and tests the update script with simulated Docker. End-to-end updates on a real installation still run outside CI |
| 9 | Working in the main checkout or running destructive commands with relative paths | An agent deleted the main checkout. Use a disposable worktree and verify absolute paths. See the [agent operations rule](docs/doctrine/operacao-de-agentes.md) |
| 10 | Putting secrets or real personal data in the repository, tests, examples, or logs | This happened before. CI and the hook scan for secrets from the first commit. Use invented data |
| 11 | Creating checks, constraints, or exceptions without an owner, reason, and review date | Constraints outlived their purpose. See the [repository check rule](docs/doctrine/cercas.md) |
| 12 | Bringing in code without credit | Third-party code arrived without attribution. Update [`CREDITS.md`](CREDITS.md) in the same change |
| 13 | Leaving a product decision pending without specifying a default | The owner became a bottleneck. Use [`GOVERNANCE.md`](GOVERNANCE.md) and give a default with every decision request |
| 14 | Shipping a feature that never returns a result to the rest of the system | The ARCANEX CRM voice agent did not return the call outcome or include the call in the spending limit. Every Arcanex Voice component has a caller and a consumer, and tracks cost. See the [system integration rule](docs/doctrine/sistema-vivo.md) |

Two more rules come from the [foundation non-goals](docs/specs/2026-11-10-fundacao-design.md#antiobjetivos),
which state who enforces them:

| No. | Avoid | Why |
|---|---|---|
| 15 | Leaving the caller in silence when something fails | Callers cannot see the error on a screen. Every failure gives the caller an audible response and the panel an event |
| 16 | Facilitating mass dialing through list imports, higher caps, or do-not-call bypasses | Mass dialing can get the operator's line blocked and harms recipients. Those capabilities are out of scope |

<a name="situação--skill"></a>

## Skills by task

Skills live in `.agents/skills/`. Describe what you are doing or invoke a skill by name.

| Task | Skill |
|---|---|
| Open a PR or diagnose a failing CI check | `deskvoice-contribuir` |
| Find out whether a change is allowed and why a rule exists | `deskvoice-doutrina` |
| Continue existing invocations of the installation workflow | `deskvoice-instalar` |
| Install Arcanex Voice with or without a server, or diagnose an installation failure | `arcanex-voice-install` |
| Create or change a tool used by an agent during a call | `deskvoice-ferramenta` |
| Add or change a voice engine | `deskvoice-motor-de-voz` |
| Update, back up, or diagnose a running installation | `deskvoice-operar` |
| Inspect calls, outcomes, costs, failures, and queued tasks | `deskvoice-metricas` |
| Improve AI responses by adjusting an agent's instructions or vocabulary | `deskvoice-agente-de-voz` |
| Add an integrated component and complete the PR checklist | `deskvoice-sistema-vivo` |

After editing a skill, run `pnpm skills:sync`. CI rejects an out-of-sync mirror.

## Definition of Done

Verify the automated checks locally, then cover the items that need human review.

<a name="o-que-o-ci-reprova"></a>

### Automated checks

Run `pnpm verify`. If you changed the database, run `pnpm test:db` as well. The checks cover:

- Lint, types, and unit tests.
- Tables missing `organization_id`.
- Invalid or repeated migration timestamps.
- Environment variables without defaults.
- Raw SQL outside `packages/core`.
- Interface text outside dictionaries.
- Merge conflict markers.
- Workflows without explicit permissions.
- Out-of-sync skill mirrors.
- Broken documentation paths.
- Repository checks missing an owner, reason, or review date.
- Image URLs repeated outside `deploy/images.env`, and channels used where a version number is required.
- Third-party images without a pinned digest in production Compose, a `Dockerfile` base image, or a CI job.
- External fonts imported by `next/font/google` or through a font service URL in CSS or interface code. Version fonts in the repository.
- Literal color values (`#fff`, `rgb(`, `hsl(`, `oklch(`) in panel `.ts` and `.tsx` files. Use `apps/panel/src/design/tokens.css`. See the [panel design guide](docs/design/direcao-do-painel.md).
- Invalid release fragments.
- End or refusal reasons without corresponding timeline copy.
- Fresh installation and updates from the previous release.
- The end-to-end simulated call.
- First-use browser flows against a real test installation: sign in, configure, simulate a call,
  invite someone, and check confirmation before revoking an invitation or removing a number from the do-not-call list.
- Image and installer builds.
- Secrets in the diff.

<a name="o-que-o-ci-não-vê"></a>

### Human review

Use an independent Codex reviewer. CodeRabbit is available on demand with the maintainer's explicit
authorization. Keep automatic review disabled in `.coderabbit.yaml`.

- **Does the component have a caller and a consumer?** Every feature needs an entry point and
  a destination for its result.
- **Is the activity visible in the timeline?** Record an event and make it readable in the panel.
- **What does the caller hear, and what does the panel show, if it fails?** Give callers an
  audible response on every error path.
- **Can the operator use it from the panel?** A feature that still requires SSH is incomplete.
- **Do you measure usage and enforce the cap?** This applies to every feature that incurs provider costs.
- **Is the tool description written for the model?** State when to use the tool and when to skip it.
- **Does a destructive action ask for confirmation and name the target?** See the
  [confirmation rule](docs/doctrine/destrutivo-pede-confirmacao.md).
- **Is the code specific to one industry?** Keep it out of the core.
- **Is the wording calm and professional?** Avoid exclamation marks and filler adjectives.
- **Does an existing installation need an action?** State it in the PR. See the
  [versioning rule](docs/doctrine/versionamento.md).
- **Did you use outside material?** Give credit in [`CREDITS.md`](CREDITS.md).
- **Did someone else verify the work?** The implementer and verifier must be different people.

<a name="regra-final-não-invente"></a>

## Verify what you claim

- **Check the contract.** Verify function, route, event, and table names against the plan or code.
- **Check the result.** Run the relevant check and read its output before claiming that something
  works, passed, or is fixed.
- **Check decision authority.** Use [`GOVERNANCE.md`](GOVERNANCE.md). If a rule is missing, file
  a decision request with the default that applies without a reply, and continue unaffected work.
- **Check external facts.** Provider prices, Anatel rules, and carrier behavior change. Cite a
  source and date, or state that you have not checked.
- **Choose the smaller valid change** and explain the scope in the PR.
