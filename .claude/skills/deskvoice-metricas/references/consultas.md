# Read-only aggregate queries by organization

Before running a query, read the [data access rules](acesso-e-lgpd.md) and
[metric definitions](regua-e-armadilhas.md).

## Run the queries

Set the `psql` variables `org` to the ID from C0, and `de` and `ate` to the inclusive start and
end dates in `YYYY-MM-DD`. Use the organization's time zone, as the Costs screen does.

Put each query in a `.sql` file inside this envelope. Keep every line.

```sql
begin read only;
set local role deskvoice_app;
select set_config('app.organization_id', :'org', true);

-- a consulta aqui

rollback;
```

- `begin read only` rejects writes in the transaction.
- `set local role deskvoice_app` and `app.organization_id` apply the same organization isolation
  as `withOrg`. They protect against accidentally missing the query filter.
- Keep `organization_id = :'org'` on every table. This filter also protects against running
  the query outside the envelope.
- Finish with `rollback` to close the transaction.

The time zone is `outbound_policy.timezone`, falling back to `America/Sao_Paulo` without a
policy, as in `/api/v1/system/costs`.

The PR that introduced these queries records the test database output. Run new queries on a
test database before running them on an installation.

## C0. Find the organization ID

Open a call for the organization and use its ID, the last part of `/calls/<id>`.

```sql
select organization_id from calls where id = :'chamada';
```

This query discovers the organization ID. Run it outside the envelope because `org` is still
unknown, with `begin read only;` before it and `rollback;` after. It returns only the ID.

## Baseline queries

Run these before investigating a symptom.

### C1. Calls by day, direction, and channel

```sql
with z as (select coalesce((select timezone from outbound_policy where organization_id = :'org'), 'America/Sao_Paulo') as zone)
select to_char((c.started_at at time zone z.zone)::date, 'YYYY-MM-DD') as dia,
       c.direction as direcao, c.channel as canal,
       count(*) as ligacoes,
       count(*) filter (where c.answered_at is not null) as atendidas,
       count(*) filter (where c.status = 'refused') as recusadas,
       count(*) filter (where c.status = 'transferred') as transferidas,
       count(*) filter (where c.status = 'failed') as falharam,
       round((percentile_cont(0.5) within group (order by extract(epoch from (c.ended_at - c.answered_at)))
              filter (where c.answered_at is not null and c.ended_at is not null))::numeric) as segundos_atendida_p50
  from calls c cross join z
 where c.organization_id = :'org'
   and (c.started_at at time zone z.zone)::date between :'de'::date and :'ate'::date
 group by 1, 2, 3 order by 1, 2, 3;
```

Calls count on the day they start. `canal` separates `phone`, `whatsapp`, `web` (talk in the
panel), and `simulated` (from Calls). Keep `web` and `simulated` separate as team tests.
Median duration includes only answered and completed calls.

### C2. Inbound calls by day of week and hour

```sql
with z as (select coalesce((select timezone from outbound_policy where organization_id = :'org'), 'America/Sao_Paulo') as zone)
select extract(isodow from (c.started_at at time zone z.zone))::int as dia_semana,
       extract(hour from (c.started_at at time zone z.zone))::int as hora,
       count(*) as ligacoes,
       count(*) filter (where c.answered_at is null) as sem_atender
  from calls c cross join z
 where c.organization_id = :'org' and c.direction = 'inbound' and c.channel in ('phone', 'whatsapp')
   and (c.started_at at time zone z.zone)::date between :'de'::date and :'ate'::date
 group by 1, 2 order by 1, 2;
```

Includes inbound `phone` and `whatsapp` only. `dia_semana` is 1 for Monday through 7 for Sunday.

### C3. Call end reasons

```sql
with z as (select coalesce((select timezone from outbound_policy where organization_id = :'org'), 'America/Sao_Paulo') as zone)
select c.status,
       case when c.end_reason is null then '(sem motivo)'
            when c.end_reason ~ '^[a-z]+(_[a-z]+)*$' then c.end_reason
            else '(frase livre)' end as motivo,
       count(*) as ligacoes
  from calls c cross join z
 where c.organization_id = :'org'
   and (c.started_at at time zone z.zone)::date between :'de'::date and :'ate'::date
 group by 1, 2 order by 3 desc;
```

`end_reason` is a code. `end_call` records `end_call` as the code. The agent's explanation stays
in the `tool_called` arguments. `call-end-reasons-have-a-sentence` checks that every code appears
in the dictionary at `apps/panel/src/i18n/en/timeline.ts`. The query returns `(frase livre)` for other
values to keep free text in the database.

### C4. Call outcomes

```sql
with z as (select coalesce((select timezone from outbound_policy where organization_id = :'org'), 'America/Sao_Paulo') as zone)
select coalesce(c.outcome, '(sem desfecho)') as desfecho,
       count(*) as ligacoes,
       count(*) filter (where c.answered_at is not null) as atendidas,
       round(avg(c.outcome_confidence), 2) as confianca_media
  from calls c cross join z
 where c.organization_id = :'org'
   and (c.started_at at time zone z.zone)::date between :'de'::date and :'ate'::date
 group by 1 order by 2 desc;
```

Includes every call in the period. `(sem desfecho)` covers unanswered calls (compare `ligacoes`
and `atendidas`), disabled classification, and classification failure. C9 isolates failures.
Use `atendidas` as the denominator for outcome rates.

### C5. Cost by engine and model

Use Costs for totals by day, agent, and engine. This query adds the model breakdown.
See section 5 of `deskvoice-operar` for the panel.

```sql
with z as (select coalesce((select timezone from outbound_policy where organization_id = :'org'), 'America/Sao_Paulo') as zone)
select l.engine as motor, coalesce(l.model, '(sem modelo)') as modelo,
       count(*) as linhas_do_extrato,
       count(distinct l.call_id) as ligacoes,
       round(sum(l.cost_microcents) / 1000000.0, 4) as centavos_de_dolar,
       count(*) filter (where not l.cost_measured) as sem_custo_medido,
       count(*) filter (where l.cost_estimated) as com_custo_estimado
  from usage_ledger l cross join z
 where l.organization_id = :'org'
   and (l.at at time zone z.zone)::date between :'de'::date and :'ate'::date
 group by 1, 2 order by 5 desc nulls last;
```

The day comes from `usage_ledger.at`, as in the panel. Amounts are in US cents and one cent is
1,000,000 microcents. If `sem_custo_medido` is positive, zero on those rows is unmeasured.
If `com_custo_estimado` is positive, the total includes estimates.

### C6. Cost by outcome

```sql
with z as (select coalesce((select timezone from outbound_policy where organization_id = :'org'), 'America/Sao_Paulo') as zone),
     custo as (select l.call_id, sum(l.cost_microcents) as micro,
                      bool_or(not l.cost_measured) as falta_medir
                 from usage_ledger l where l.organization_id = :'org' group by 1)
select coalesce(c.outcome, '(sem desfecho)') as desfecho,
       count(*) as ligacoes,
       count(*) filter (where c.answered_at is not null) as atendidas,
       round(sum(coalesce(k.micro, 0)) / 1000000.0, 2) as centavos_de_dolar,
       round(sum(coalesce(k.micro, 0)) / 1000000.0 / nullif(count(*), 0), 2) as centavos_por_ligacao,
       count(*) filter (where k.falta_medir) as ligacoes_com_custo_nao_medido
  from calls c cross join z left join custo k on k.call_id = c.id
 where c.organization_id = :'org'
   and (c.started_at at time zone z.zone)::date between :'de'::date and :'ate'::date
 group by 1 order by 2 desc;
```

The query attributes the full cost to the day the call started. Classification can run the
following day, so the total can differ from Costs, which uses the ledger date. State the
definition beside the number.

## Symptom queries

### C7. Analysis score by agent and criterion

```sql
with z as (select coalesce((select timezone from outbound_policy where organization_id = :'org'), 'America/Sao_Paulo') as zone)
select coalesce(a.name, '(agente apagado)') as agente,
       count(*) filter (where c.answered_at is not null) as atendidas,
       count(*) filter (where c.analysis_score is not null) as analisadas,
       round(avg(c.analysis_score), 1) as nota_media,
       percentile_cont(0.5) within group (order by c.analysis_score) filter (where c.analysis_score is not null) as nota_p50
  from calls c cross join z
  left join agents a on a.id = c.agent_id and a.organization_id = :'org'
 where c.organization_id = :'org'
   and (c.started_at at time zone z.zone)::date between :'de'::date and :'ate'::date
 group by 1 order by 2 desc;
```

```sql
with z as (select coalesce((select timezone from outbound_policy where organization_id = :'org'), 'America/Sao_Paulo') as zone)
select cr->>'id' as criterio, cr->>'status' as situacao, count(*) as ligacoes
  from calls c cross join z
 cross join lateral jsonb_array_elements(case when jsonb_typeof(c.analysis->'criteria') = 'array' then c.analysis->'criteria' else '[]'::jsonb end) cr
 where c.organization_id = :'org' and c.analysis is not null
   and (c.started_at at time zone z.zone)::date between :'de'::date and :'ate'::date
 group by 1, 2 order by 1, 2;
```

`RUBRIC` in `packages/core/src/analysis.ts` defines five two-point criteria and a score from 0 to
10. Read only the `id` and `status` of each criterion. `evidence` is a quote, and `strengths`,
`weaknesses`, `objections`, and `nextStep` are free text. Keep them in the database. Use the
call screen for an individual score.

### C8. Transfers, agent hand-offs, and approvals

```sql
with z as (select coalesce((select timezone from outbound_policy where organization_id = :'org'), 'America/Sao_Paulo') as zone)
select e.kind as evento, count(*) as eventos, count(distinct e.call_id) as ligacoes
  from call_events e cross join z
 where e.organization_id = :'org'
   and e.kind in ('transfer_started', 'transfer_completed', 'agent_handoff', 'approval_requested', 'approval_decided', 'human_notified')
   and (e.at at time zone z.zone)::date between :'de'::date and :'ate'::date
 group by 1 order by 1;
```

```sql
with z as (select coalesce((select timezone from outbound_policy where organization_id = :'org'), 'America/Sao_Paulo') as zone)
select p.status as situacao, count(*) as pedidos,
       round((percentile_cont(0.5) within group (order by extract(epoch from (p.decided_at - r.at)) / 60)
              filter (where p.decided_at is not null))::numeric, 1) as minutos_ate_decidir_p50
  from approvals p
  join lateral (select min(e.at) as at from call_events e
                 where e.organization_id = :'org' and e.call_id = p.call_id and e.kind = 'approval_requested'
                   and e.payload->>'approvalId' = p.id::text) r on true
  cross join z
 where p.organization_id = :'org'
   and (r.at at time zone z.zone)::date between :'de'::date and :'ate'::date
 group by 1 order by 2 desc;
```

Events count on the event day. Approvals count on the request day. `expired` means the request
timed out without a decision and its default applied. Keep `question` and `context` in the
database.

### C9. Missing outcomes, analyses, and transcriptions

```sql
with z as (select coalesce((select timezone from outbound_policy where organization_id = :'org'), 'America/Sao_Paulo') as zone)
select e.kind as evento, coalesce(e.payload->>'reason', '(sem motivo)') as motivo, count(*) as eventos
  from call_events e cross join z
 where e.organization_id = :'org'
   and e.kind in ('outcome_not_classified', 'analysis_not_done', 'transcription_failed')
   and (e.at at time zone z.zone)::date between :'de'::date and :'ate'::date
 group by 1, 2 order by 1, 3 desc;
```

`reason` is a code for these events, such as `no_credit`, `brain_unavailable`, or `cost_ceiling`.
Use the timeline dictionary for the corresponding copy.

### C10. Failures the caller experienced

```sql
with z as (select coalesce((select timezone from outbound_policy where organization_id = :'org'), 'America/Sao_Paulo') as zone)
select e.kind as evento,
       case when e.kind = 'call_refused' then coalesce(e.payload->>'reason', '(sem motivo)')
            when e.kind = 'engine_failed' then coalesce(e.payload->>'engine', '(sem motor)')
            when e.kind = 'tool_result' then coalesce(e.payload->>'name', '(sem nome)')
            else '' end as detalhe,
       count(*) as eventos, count(distinct e.call_id) as ligacoes
  from call_events e cross join z
 where e.organization_id = :'org'
   and (e.kind in ('engine_failed', 'call_refused', 'cost_ceiling_reached', 'voicemail_failed', 'recording_failed', 'caller_unanswered')
        or (e.kind = 'tool_result' and e.payload->>'ok' = 'false'))
   and (e.at at time zone z.zone)::date between :'de'::date and :'ate'::date
 group by 1, 2 order by 3 desc;
```

Includes failed `tool_result` events, grouped by the tool's name. Error fields such as `error`,
`message`, and `detail` can contain caller speech or an external service response, so keep them
in the database. The operator can open the call in the panel to review a failure.

### C11. Queued work and follow-ups

```sql
with z as (select coalesce((select timezone from outbound_policy where organization_id = :'org'), 'America/Sao_Paulo') as zone)
select t.kind as tarefa, t.status as situacao, count(*) as tarefas,
       max(t.attempts) as tentativas_max,
       count(*) filter (where t.status = 'queued' and t.run_at < now() - interval '15 minutes') as atrasadas_agora
  from tasks t cross join z
 where t.organization_id = :'org'
   and (t.created_at at time zone z.zone)::date between :'de'::date and :'ate'::date
 group by 1, 2 order by 1, 2;
```

```sql
with z as (select coalesce((select timezone from outbound_policy where organization_id = :'org'), 'America/Sao_Paulo') as zone)
select f.status as situacao, count(*) as pendencias,
       count(*) filter (where f.status = 'open' and f.due_at < now()) as vencidas_agora,
       count(*) filter (where f.owner_user_id is null) as sem_responsavel,
       round((percentile_cont(0.5) within group (order by extract(epoch from (f.closed_at - f.created_at)) / 3600)
              filter (where f.closed_at is not null))::numeric, 1) as horas_ate_fechar_p50
  from follow_ups f cross join z
 where f.organization_id = :'org'
   and (f.created_at at time zone z.zone)::date between :'de'::date and :'ate'::date
 group by 1 order by 2 desc;
```

Tasks and follow-ups count on the day they were created. Record the measurement time for
`atrasadas_agora` and `vencidas_agora`, which depend on the current time. Keep `last_error`,
follow-up titles, descriptions, and closing notes in the database.

### C12. Outbound calls against the daily ceiling

```sql
with z as (select coalesce((select timezone from outbound_policy where organization_id = :'org'), 'America/Sao_Paulo') as zone),
     p as (select daily_cap_per_line, enabled from outbound_policy where organization_id = :'org')
select to_char((c.started_at at time zone z.zone)::date, 'YYYY-MM-DD') as dia,
       count(*) as tentativas,
       count(*) filter (where c.answered_at is not null) as atendidas,
       count(*) filter (where c.status = 'refused') as recusadas,
       count(distinct c.from_e164) as linhas_usadas,
       (select daily_cap_per_line from p) as teto_por_linha,
       (select enabled from p) as ligadas_hoje
  from calls c cross join z
 where c.organization_id = :'org' and c.direction = 'outbound'
   and (c.started_at at time zone z.zone)::date between :'de'::date and :'ate'::date
 group by 1 order by 1;
```

The ceiling is per line per day in the policy time zone. `linhas_usadas` counts lines without
listing numbers. C10 shows `call_refused` reasons. `ligadas_hoje` is the current enabled state.
