# Metric definitions and common pitfalls

Checked against the code on `origin/main` on November 16, 2026, Brasília time. Use
`db/migrations/` for current table and column names.

## Period

Costs takes inclusive `from` and `to` dates in `YYYY-MM-DD` and defaults to the last 30 days
through today. The queries use `between :'de'::date and :'ate'::date`. State both the reported
and comparison periods.

## Time zone

Use `outbound_policy.timezone`, with `America/Sao_Paulo` as the fallback when the organization
has no outbound policy. This matches `/api/v1/system/costs`. Queries convert timestamps with
`at time zone`. Comparisons to UTC server dates can move calls across day boundaries.

## Timestamp used for each metric

| Metric | Timestamp | Definition |
|---|---|---|
| Calls (C1 to C4, C6, C7, C12) | `calls.started_at` | Day the call started |
| Cost by day, agent, and engine in the panel | `usage_ledger.at` | Outcome classification can run the day after a call |
| Minutes by engine in the panel | `calls.ended_at` | The whole call counts on its end date |
| Events (C8 to C10) | `call_events.at` | Day the event occurred |
| Tasks and follow-ups (C11) | `created_at` | Day the record was created |

C6 attributes the full cost to the call start date, so it can differ from the Costs screen for
the same period. State the definition you used.

## Cost

- `usage_ledger` stores US microcents, with 1,000,000 microcents per cent, because call
  classification can cost less than a cent. Sum microcents and round once at the end.
  `usage_ledger.cost_cents` and `calls.cost_cents` are already rounded integers.
- `cost_measured = false` means pricing or measured usage was unavailable. Always show the
  number of unmeasured rows alongside the total.
- `cost_estimated = true` means an estimate was used and is above the actual amount.
- The panel estimates provider cost from published pricing. Use the provider invoice for actual
  charges. Carrier minutes and VPS costs are separate. See section 5 of `deskvoice-operar` or
  `docs/guides/custos.md`.
- The ledger attributes a row to `coalesce(l.agent_id, c.agent_id)`. A hand-off can attribute
  part of the call to each agent, so summed agent call counts can exceed the number of calls.

## Test channels

`calls.channel` distinguishes `phone`, `whatsapp`, `web` (the call in the browser), and
`simulated` (the Calls screen button). Exclude `web` and `simulated` from live answer rates.

## Code vocabularies

- Database checks limit `calls.status`, `direction`, `channel`, `outcome`,
  `approvals.status`, `tasks.status`, `follow_ups.status`, and the notification channel and status.
- Code defines `call_events.kind` in `CALL_EVENT_KINDS` in `packages/core/src/types.ts`.
- `call-end-reasons-have-a-sentence` requires a dictionary entry for codes written into
  `calls.end_reason`. The database has no matching constraint, so C3 masks non-code text as
  `(frase livre)`.
- `tasks.kind` and `usage_ledger.engine` and `model` have open vocabularies. Keep new groupings
  as they appear.
- End, refusal, and failure copy lives in `apps/panel/src/i18n/en/timeline.ts`.

## Null values

- Null `outcome` means the call went unanswered, classification was disabled, or classification
  failed. See C9 for the failure reason. Keep these out of the count of bad outcomes.
- Null `analysis_score` means analysis did not run. Average only analyzed calls and include the
  count.
- A null median in C1 means the group had no answered and completed calls.

## Rubric version

`RUBRIC` and `RUBRIC_VERSION` in `packages/core/src/analysis.ts` define the score.
`analysis->>'rubricVersion'` records the version for each analysis. Check that the versions
match before comparing periods.

## Panel call limit

`/api/v1/calls` returns the 200 most recent calls. Use an aggregate query to count more than 200.

## Time-sensitive measurements

`atrasadas_agora` and `vencidas_agora` in C11 and `ligadas_hoje` in C12 depend on the
measurement time. Record it in the report. Before concluding that a task is broken, check
the routines entry on Health for `routines_late` and `routines_stuck`.

## Small samples

A week or a few dozen calls cannot establish a trend. State the limitation and the next
measurement date.
