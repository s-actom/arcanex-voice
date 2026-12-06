<a name="deskvoice-desenho-da-fundação"></a>

# Foundation design

> November 10, 2026. Historical design record. The original owner approved items marked
> **[owner]** in conversation. The author chose items marked **[builder]**. Later decisions and
> repository policy can supersede them.

<a name="intenção"></a>

## Purpose

The project began as an open source phone system run by AI agents on the operator's VPS. An
agent answers calls, runs tools during the conversation, alerts someone or asks for approval,
transfers a call when needed, and queues work that continues after hang-up.

The project shares technical history with DeskcommCRM. It reused its skill-guided contribution
workflow, CI, fragment-based releases, and installer structure, while addressing earlier
operational problems.

<a name="por-que-agora"></a>

## Motivation

DeskcommCRM already supported AI telephony as a module. It did not return the call outcome to
other parts of the system, configuring a trunk required an SSH file edit, and calls did not
count toward its spending limit. Users asked for those capabilities in a standalone system.

<a name="decisões-do-dono"></a>

## Owner decisions

1. **Project boundary [owner].** Build a standalone system. Keep DeskcommCRM's calls module and
   later turn it into a thin connector to the new system.
2. **Voice engine [owner].** Use Asterisk at the telephony edge and the AudioSocket bridge
   tested in DeskcommCRM. Put direct voice models behind one interface. Prefer models with good
   Brazilian Portuguese speech.
3. **Repository [owner].** The original project used the DeskLabs Open Source organization.
   See [Governance](../../GOVERNANCE.md) for current ownership and [provenance](../../CREDITS.md)
   for the source.
4. **Database [owner].** Run Postgres on the VPS by default. Keep Supabase as a documented option.
5. **Outbound agent calls [owner].** Ship outbound calling disabled. The installation owner
   enables it after declaring a purpose. Enforce the daily cap, do-not-call list, calling
   window, and recording notice.

<a name="objetivos-da-fundação"></a>

## Foundation goals

- An operator installs on an Ubuntu VPS with one command and no manual environment edits.
- An agent configured in the panel answers an inbound call.
- A call can invoke tools, notify a person, ask for approval, or transfer.
- The call timeline records activity and cost.
- After hang-up, a task can write a summary, notify people, or call a webhook.
- Repository skills guide a first-time contributor through a valid PR. CI identifies when a
  failure belongs to the contribution.

<a name="fora-do-escopo-desta-fundação"></a>

## Outside the foundation scope

- Website guides or training course.
- WhatsApp calling, which lacked a stable self-hosted path at the time.
- Visual flow builder.
- STT, LLM, and TTS pipeline. The engine interface permits it as a contribution.
- Multiple businesses in one panel. The database already uses `organization_id` from day one.
- Audio recording. The foundation keeps transcripts. Audio needs a retention decision.

<a name="antiobjetivos"></a>

## Non-goals

| Failure to avoid | Verification |
|---|---|
| The agent goes silent without telling the operator | [`call-session.db.test.ts`](../../apps/voice/src/call-session.db.test.ts) covers the engine dropping during a call, missing voice key, and provider timeout. Failures produce an event, a panel alert, and a signal for the caller |
| Enabling a feature requires SSH | [`env-vars-have-defaults`](../../fences/env-vars-have-defaults.test.ts) rejects a variable with no default or installer-generated value. Review the panel control using [`AGENTS.md`](../../AGENTS.md) |
| Installation reports ready despite silent calls | [`07-healthcheck.sh`](../../install/test/07-healthcheck.sh) covers mismatched RTP ranges. Health checks cannot prove sound reached the caller. A real trunk call is manual verification outside CI |
| The call omits cost or exceeds the budget | [`call-session.db.test.ts`](../../apps/voice/src/call-session.db.test.ts) covers limits. [`simulated-call.db.test.ts`](../../apps/voice/src/simulated-call.db.test.ts) covers the end-to-end timeline and ledger. Review cost display in the panel |
| The system makes bulk calls easier | [`outbound-policy.db.test.ts`](../../apps/voice/src/outbound-policy.db.test.ts) covers default disablement, do-not-call, hours, daily cap, and attempts. [`outbound-requires-policy`](../../fences/outbound-requires-policy.test.ts) checks that origination paths call `checkOutboundAllowed`. Review protects against list import and relaxed caps |

Update this table if you remove or rename a guard. The link check catches missing files, so
review referenced test names separately.

<a name="arquitetura"></a>

## Architecture

```text
          SIP trunk (carrier)
                 │ SIP + RTP (UDP)
          ┌──────▼──────┐
          │  Asterisk   │  telephony edge, with no public HTTP interface
          └──┬───────┬──┘
     ARI (WS)│       │AudioSocket (TCP, PCM16 at 8 kHz)
          ┌──▼───────▼──┐        ┌─────────────────┐
          │  apps/voice │◄──────►│ Voice engine    │ Gemini Live / OpenAI Realtime / simulated
          │             │        └─────────────────┘
          │  Tools      │──► human notification, approval, transfer, webhook, WhatsApp
          └──────┬──────┘
                 │ Events and tasks
          ┌──────▼──────┐    LISTEN/NOTIFY   ┌──────────────┐
          │  Postgres   │◄─────────────────►│ apps/routines │ Post-call tasks
          └──────▲──────┘                   └──────────────┘
                 │
          ┌──────┴──────┐
          │  apps/panel │  Next.js panel and API, served through Caddy
          └─────────────┘
```

- **One schema path.** Installation applies timestamped migrations in order. No separate
  baseline or sequential migration numbers.
- **One file per component.** The system discovers tools, engines, routines, and interface
  dictionaries by directory.
- **One write path per entity and one authorization layer.** Use `withOrg` and generate
  isolation tests for every table.
- **Notification-based queue.** Avoid short-interval polling.
- **Operator settings in the panel.** `.env` stores values generated by the installer.
- **Event logging.** `call_events` drives the call timeline and the panel.

<a name="peças-e-responsabilidades"></a>

## Components and responsibilities

| Component | Responsibility |
|---|---|
| `packages/core` | Database connection, migration runner, `withOrg`, event recording, task queue, secret encryption, and configuration |
| `packages/voice-engine` | `VoiceEngine`, the simulated, Gemini Live, and OpenAI Realtime engines, and audio conversion |
| `packages/tools` | `Tool`, directory discovery, and the original built-in tools |
| `apps/voice` | ARI, AudioSocket, call lifecycle, outbound policy, and cost tracking |
| `apps/routines` | Queue consumer for call summaries, notices, webhooks, and approval expiry |
| `apps/panel` | Panel and API for sign-in, agents, lines, live calls, timelines, approvals, outbound calls, and cost |
| `deploy/` | Compose, Caddy, and Asterisk configuration templates |
| `install/` | `install.sh`, `update.sh`, `healthcheck.sh`, `backup.sh`, and `restore.sh` |
| `.agents/skills` | Bundled skills, mirrored to `.claude/skills` by the generator |
| `.github/` | CI, welcome, release, images, issues, and PR templates |

<a name="contratos"></a>

## Contracts

See [Shared contracts](../plans/2026-11-10-fundacao.md#contratos-compartilhados) for tables,
interfaces, events, routes, and variables.

<a name="erros-do-deskcomm-que-esta-fundação-fecha"></a>

## Failures carried forward from DeskcommCRM

| Observed failure | Foundation response |
|---|---|
| CI queue filled under the personal account limit | The original repository used an organization. New PR runs cancel earlier runs |
| Passing PRs went red for unrelated reasons | PR checks measure the diff and `main` checks measure cumulative state. Tests avoid the host clock, fixed ports, and host time zone |
| Migration and index file collisions | Timestamp migrations, use one file per component, and use the merge queue |
| Schema baseline diverged from migrations | Use one schema path and test updating from the previous release |
| Updater went untested | CI migrates a populated database from the previous version. `update.sh` has simulated Docker tests. End-to-end updates on real Docker were deferred |
| Dependency on hosted Supabase | Keep Postgres on the VPS and use a notification queue |
| Data leaked across organizations | Use `organization_id`, shared access controls, and generated isolation tests |
| Features required hand-edited environment variables | Configure in the panel and check for variables without defaults |
| Backup and restore reported success before checks | `restore.sh` compares counts. CI covers this with simulated Docker, and manual tests used a real Postgres database |
| An agent deleted the main checkout | Use disposable worktrees and verify absolute targets for destructive commands |
| The owner became a bottleneck | Apply the product rules in `GOVERNANCE.md` and specify what happens without a decision reply |
| Secrets or real personal data committed to the repository | Scan for secrets in CI and the Git hook |
| A restriction outlasted its purpose | Record the owner, reason, and review date for each repository check |
| Third-party code arrived without attribution | Record source and licensing in `CREDITS.md` |

<a name="decisões-do-construtor"></a>

## Builder decisions

- **Language [builder].** The original repository used English identifiers, Brazilian Portuguese
  source documentation, and English and Spanish translations. The panel used dictionaries in all
  three languages. The current [repository rules](../../AGENTS.md) set English as the official source language.
- **pnpm monorepo [builder].** Three processes and three packages, each package with two consumers
  from the start.
- **Local authentication [builder].** Store users and sessions in the VPS's Postgres database.
  Hash passwords with scrypt.
- **Panel design [builder].** Use Atkinson Hyperlegible, IBM Plex Mono, Phosphor icons, and a
  dedicated accent color. See the [panel design guide](../design/direcao-do-painel.md).
- **License [builder].** MIT.
- **Telemetry [builder].** None.

<a name="o-que-fica-para-quem-constrói"></a>

## Implementation decisions

Function names, panel component organization, calm and professional interface wording, and
small library choices can be decided during implementation within these rules.
