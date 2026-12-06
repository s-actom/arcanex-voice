---
name: deskvoice-doutrina
description: "Apply Arcanex Voice engineering rules before writing or reviewing code. Covers migrations, component discovery, organization isolation, the notification queue, dashboard settings, event logging, and injected clocks. See docs/doctrine/ for the full rules."
---

# Arcanex Voice engineering checklist

Follow the root [AGENTS.md](../../../AGENTS.md) and the detailed rules in `docs/doctrine/`.
Keep the source code open while checking a change.

## 1. One schema definition

- Add schema changes as new `db/migrations/AAAAMMDDTHHMMSS_slug.sql` files.
  Use `date -u +%Y%m%dT%H%M%S` to obtain the UTC timestamp.
- Preserve published migration contents and names. The runner verifies the recorded hash.
  Correct a migration with a later migration.
- A fresh install applies each migration in order. Keep a single migration chain.
- Test against a database with existing rows. Fix incompatible data before adding constraints.
- The migration timestamp check and the CI database job cover fresh installs and upgrades.
  See [the schema rule](../../../docs/doctrine/um-caminho-de-schema.md).

## 2. One file per component

- Use the existing discovery directory for tools (`packages/tools/src/tools/`), voice engines
  (`packages/voice-engine/src/engines/`), routines (`apps/routines/src/routines/`), and dashboard
  dictionaries (`apps/panel/src/i18n/`).
- Put each component in its own file. Discovery takes place by directory and requires no
  central registry or `index.ts`.
- See [the one component per file rule](../../../docs/doctrine/um-arquivo-por-peca.md) and
  the `one-file-per-piece` check.

## 3. Organization isolation

- All tables except `organizations` and `schema_migrations` require
  `organization_id uuid not null`.
- Access product data through `withOrg(db, organizationId, async (q) => ...)` from
  `@deskvoice/core`. Inside the callback, use `q.many`, `q.one`, and `q.exec`. A tool's
  `ctx.q` already carries the call's organization.
- Keep `pg` imports and raw `.query(` inside `packages/core`. Use `withSystem` there for
  cross-organization work such as sign-in, queues, and call routing.
- Rely on the organization-scoped data layer to enforce isolation. See
  [the isolation rule](../../../docs/doctrine/isolamento.md); repository checks and
  generated database tests cover the table and access rules.

## 4. Notification-driven queues

- Queue work that continues after a call with
  `enqueueTask(q, { kind, payload, callId, runAt })`.
- Consumers wake through `listenTasks` and claim work through `claimTask`, which uses
  `for update skip locked`. Keep consumers event-driven.
- Make routines idempotent. `failTask` reschedules failures up to `MAX_TASK_ATTEMPTS`.

## 5. Operator settings belong in the dashboard

- The installer generates `.env`. Define a default in `loadConfig` for each new setting.
- Store operator choices, including AI credentials, trunk configuration, and outbound calling
  policy, in the database with a dashboard control.
- Encrypt operator credentials at rest with `encryptSecret`. Keep them out of logs and events.
- See `env-vars-have-defaults` and `fences/env-allowlist.ts`.

## 6. Record call events

- Record call activity using `recordEvent(q, callId, kind, payload, at)`. The dashboard timeline
  reads those events.
- Add event types to `CALL_EVENT_KINDS` in `packages/core/src/types.ts`.
- A call failure needs a spoken message for the caller and an event for the dashboard.
  Product code uses the project event paths and logging conventions.
- See [the living system rule](../../../docs/doctrine/sistema-vivo.md)
  and use `deskvoice-sistema-vivo` when adding a component.

## 7. Inject the clock

- Pass a `Clock` (`{ now(): Date }`) to product code and use `systemClock` in production.
- In tests, use a fixed clock, request port `0`, and make time-zone assumptions explicit.

## Related rules

| Topic | Rule |
| --- | --- |
| Automatic outbound calls, the do-not-call list, and daily limits | [Outbound calls](../../../docs/doctrine/ligacoes-de-saida.md) |
| Deletion or overwriting | [Confirm destructive actions](../../../docs/doctrine/destrutivo-pede-confirmacao.md) |
| Creating, renewing, or removing repository checks | [Repository checks](../../../docs/doctrine/cercas.md) |
| Versioning and release fragments | [Versioning](../../../docs/doctrine/versionamento.md) |
| Coding agents working in the repository | [Agent operations](../../../docs/doctrine/operacao-de-agentes.md) |

## Verification

```bash
pnpm fences     # Repository checks
pnpm verify     # Lint, type checks, repository checks, and tests
```

If a rule is missing, submit a decision request using the format in
[GOVERNANCE.md](../../../GOVERNANCE.md) and include the default that applies while the decision is pending.
