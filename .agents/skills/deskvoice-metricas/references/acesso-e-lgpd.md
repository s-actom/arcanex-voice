# Access metrics without exposing personal data

## Start with the panel

Panel routes under `/api/v1/` use the signed-in session and have no API token. Ask the operator
to read the panel.

| Screen | Route | Shows |
|---|---|---|
| Health (`/health`) | `/api/v1/system/health` | Panel, database, voice, phone, routines, and engine status |
| Costs (`/costs`) | `/api/v1/system/costs?from=YYYY-MM-DD&to=YYYY-MM-DD` | Cost by day, agent, and engine, with unmeasured and estimated labels |
| Calls (`/calls`) | `/api/v1/calls` | The 200 most recent calls, with status, outcome, and score |
| Call details (`/calls/<id>`) | `/api/v1/calls/<id>` | The call timeline and analysis |

The installer and `install/healthcheck.sh` use the health route. It is the only one available
without a session and then shows only component status. Use
`curl -sS https://<panel address>/api/v1/system/health`.

Never ask for the session cookie or panel password. The response from `/api/v1/calls` contains
phone numbers (`from`, `to`), a summary, and the text supporting the outcome. The operator reads it
in the panel and keeps it out of chat.

## Use the database for missing aggregates

Postgres runs on the VPS in the `postgres` container in `deploy/docker-compose.yml`. The database
and its owner are both named `deskvoice`. Run the following in the project directory on the VPS.

```bash
docker compose -f deploy/docker-compose.yml exec -T \
  -e PGOPTIONS='-c default_transaction_read_only=on' postgres \
  psql -U deskvoice -d deskvoice -v ON_ERROR_STOP=1 \
  -v org=<id da organização> -v de=2026-10-01 -v ate=2026-10-31 < consulta.sql
```

- `PGOPTIONS` makes every transaction in the session read-only. The
  [query envelope](consultas.md) repeats this with `begin read only`.
- The schema owner, `deskvoice`, bypasses organization isolation. The envelope restores it
  with `set local role deskvoice_app` and `app.organization_id`, and each query also filters
  `organization_id`.
- `psql` runs inside the container and needs neither the database password nor `.env`.
- Confirm the organization first, as one installation can host several. Use C0 in the
  [query reference](consultas.md).

Terminal metrics are a diagnostic, like `install/diagnose.sh`. With no VPS access, use the panel
and report what could not be measured.

## Data allowed in the report

Follow the data boundaries in `packages/core/src/erasures.ts`. Fields that erasure deletes or
anonymizes stay in the database. IDs, dates, status, and values it preserves can be aggregated.

| Allowed as aggregates | Keep in the database |
|---|---|
| Counts, medians, means, and rates. `calls.from_e164` only for `direction = 'outbound'` within `count(distinct …)`, never on its own in a selection or grouping | `calls.from_e164` outside that exception, `calls.to_e164`, `calls.summary`, `calls.outcome_evidence` |
| `calls.status`, `direction`, `channel`, `outcome`, `outcome_confidence`, `analysis_score`, `voicemail`. From analysis, only `criteria[].id` and `criteria[].status` | Other parts of `calls.analysis`, including `evidence`, strengths, weaknesses, objections, and next step |
| `calls.end_reason` when it matches the code format `^[a-z]+(_[a-z]+)*$` | Any `calls.end_reason` outside the code format. `call-end-reasons-have-a-sentence` checks codes in the product. Queries replace non-code input with `(frase livre)` |
| `call_events.kind`, `at`, and these payload fields. `reason` on `call_refused`, `outcome_not_classified`, `analysis_not_done`, and `transcription_failed`. `engine` on `engine_failed`. `name` and `ok` on `tool_result`. `approvalId` on `approval_requested` and `approval_decided`, for joins only | Other payload fields, including transcription `text`, `tool_called` arguments, `message`, `error`, `detail`, `summary`, `question`, `context`, `from`, `to`, `dialed`, and `digits` |
| `usage_ledger.*` (engine, model, seconds, tokens, cost, `cost_measured`, `cost_estimated`) | `caller_notes.*` (notes and caller numbers) |
| `tasks.kind`, `status`, `attempts`, and dates | `tasks.payload`, `tasks.last_error` |
| `follow_ups.status`, dates, and whether someone is assigned | `follow_ups.caller_e164`, `title`, `details`, `closing_note` |
| `approvals.status`, `default_on_timeout`, and dates | `approvals.question`, `approvals.context` |
| `agents.name` for the agent, and the agent's limits | `users.*`, `sessions.*`, `invites.*`, `do_not_call.*`, and `notifications.target`, `body`, and `error` |
| `outbound_policy.*` (cap, window, time zone, attempts) | `settings.value` (keys and secrets), `trunks.*` |

Select only permitted fields. Never use `select *` or read a full event payload. An erased call
with `calls.erased_at` set can still count. When a question requires reading the conversation,
the operator opens the call screen and reviews one call at a time.

## Handle query files and results

- Let the operator inspect the `.sql` file before running it. Put only aggregate results in the
  report.
- Never `\copy`, run `pg_dump`, or redirect call rows into a file.
- Remove temporary `.sql` files after the session.
