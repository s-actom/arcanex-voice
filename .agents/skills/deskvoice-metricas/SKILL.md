---
name: deskvoice-metricas
description: "Report Arcanex Voice operation with clearly defined periods, time zones, and exclusions. Measure call volume, outcomes, analysis scores, costs, transfers, approvals, failures, queues, and limits. Use the dashboard first and organization-scoped read-only aggregate SQL where needed."
---

# Measure an installation

Record when a call counts, which time zone applies, and whether a null value means data was
never measured. Use the same definition for the numbers you compare.

## Measurement rules

- Start by identifying the organization, time period, comparison, and definition.
- Ask the user to read what the panel already displays. Use the database for totals the panel
  does not provide.
- Use only aggregates such as counts, medians, rates, and codes. Keep transcripts, summaries,
  names, numbers, notes, and complete event payloads out of the report. See the
  [data access rules](references/acesso-e-lgpd.md).
- Read only the requested organization's data. Use the [read-only SQL envelope](references/consultas.md),
  including `begin read only` and the `organization_id` filter.
- State the period, time zone, table, filters, and exclusions beside each number. Use the
  organization's `outbound_policy` time zone, as the Costs screen does. Call out test channels,
  unmeasured costs, and calls without an outcome where applicable.
- Keep null and zero distinct. Unmeasured cost may still incur a charge.
- Give each finding a hypothesis and a next step, such as measuring the same period again in two
  weeks.

## Step 0. Read the sources in order

1. Health (`/health`, API `/api/v1/system/health`). Check the installation first. A failed
   trunk can explain fewer calls, and a failed routines entry can explain a stalled queue.
2. Costs (`/costs`, API `/api/v1/system/costs`). Read totals by day, agent, and engine.
   Keep the unmeasured and estimated labels. See section 5 of `deskvoice-operar` for cost analysis.
3. Calls (`/calls`, API `/api/v1/calls`). Shows the 200 most recent calls with status, outcome,
   and score. Use this list for inspection only.
4. Call details (`/calls/<id>`). The user can read the timeline and analysis for an individual call.
5. Database aggregates for totals absent from the panel. Use the
   [query reference](references/consultas.md) and [data access rules](references/acesso-e-lgpd.md).

Routes require a signed-in session. Ask what the user sees on the screen. Never request a session
cookie or a password.

## Step 1. Clarify the request

Ask one question at a time. Identify the organization (C0), period, and problem. The default period
is the last 30 days against the preceding 30 days, as on Costs. Record the measurement definition
before running any queries.

## Step 2. Establish the baseline

Run C1 through C6 in the [query reference](references/consultas.md). Cover volume by day,
direction, and channel, peak hour, end reasons, outcomes, cost by engine and model, and cost by
outcome. Use a table for each group with its definition below. Read the
[measurement rules and pitfalls](references/regua-e-armadilhas.md) before interpreting results.

## Step 3. Investigate the issue

| Symptom | Queries | What to check | Next step |
|---|---|---|---|
| Missed calls or few answered | C1, C2, C3, C10 | `inbound_limit_reached`, `agent_disabled`, `engine_not_configured`, `no_agent`, or a peak outside staffed hours | Sections 1 and 2 of `deskvoice-operar` for lines and agents. `deskvoice-instalar` for the trunk |
| Low resolution or poor agent replies | C4, C7, C9 | High `missed` for a criterion or missing outcome due to missing keys or credit (C9) | Use `deskvoice-agente-de-voz` to diagnose from analysis and the timeline. Obtain approval before editing instructions, then compare before and after |
| Too many transfers | C8 | Instructions encourage transfer, or nobody decides an approval before it becomes `expired` | See transfer and approval failures in section 4 of `deskvoice-operar` |
| High cost | Costs, C5, C6 | Expensive outcome or analysis model, long calls, or charges hidden by `sem_custo_medido` | Section 5 of `deskvoice-operar` |
| Calls fail or drop | C10 | `engine_failed` concentrated in one engine or `tool_result` with `ok: false` for an unconfigured tool | Check Health and section 4 of `deskvoice-operar`. See `deskvoice-ferramenta` for the tool |
| Stalled queue or missing summaries | Routines entry on Health, C11 | Stopped routines or tasks with `failed` status | Section 7 of `deskvoice-operar` (`bash install/healthcheck.sh`) |
| Follow-ups piling up | C11, second query | Unassigned or overdue follow-ups | Follow-ups (`/follow-ups`) |
| Outbound calls refused | C12, C10 (`call_refused`) | Daily cap, calling window, do-not-call list, or outbound disabled | Outbound calls screen and the [outbound policy](../../../docs/doctrine/ligacoes-de-saida.md). Leave cap changes to the panel |

Report the number, definition, comparison, hypothesis, and next step for each finding.

## Step 4. Report the results

```markdown
# {Organization}, {start} through {end}, {time zone}, compared with {prior period}
## One-sentence summary
## What is working (up to three numbers with their definitions)
## Problems, hypotheses, and next steps
## Cost (total from Costs, by model and outcome, and count of unmeasured rows)
## What you could not measure and why
```

Put numbers in tables and keep the prose short. Record the measurement time for figures that
depend on the current time.

## Limits

- Never read transcripts, summaries, notes, outcome sentences, analysis text, caller names, or
  phone numbers.
- Never run `select *`, read a full `payload`, copy call rows to a file, or write to the database.
- Keep the read-only envelope in place. Never use `commit`, `set role`, `reset role`, or
  `set … read_only` inside it. The `deskvoice` role is a superuser, so this envelope protects
  against mistakes only.
- Filter by `organization_id` inside the envelope. C0 is the sole exception and returns one ID.
- State any differences in definition when comparing panel and SQL figures.
- A week of observations is insufficient to establish a trend.
