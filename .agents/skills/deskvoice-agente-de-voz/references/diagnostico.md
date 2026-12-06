# Diagnose voice agent behavior without exporting call contents

The operator keeps transcripts, summaries, analysis commentary and quotes, caller names, and phone
numbers in the panel. Ask for criterion, status, event, and reason codes and for counts.

Run these aggregate queries inside the full read-only envelope in the
[query reference](../../deskvoice-metricas/references/consultas.md). Keep `begin read only`, the
organization guard, and the `organization_id` filter. Follow the
[data access rules](../../deskvoice-metricas/references/acesso-e-lgpd.md).

In addition to `org` from C0 in `deskvoice-metricas`, set:

- `agente` to the agent ID from `/agents/<id>`.
- `mudanca` to the time the operator saved the new text, including the time zone, for example
  `2026-11-20 14:30-03`.
- `dias` to the duration of each window in days, defaulting to 14.

## 1. Check that analysis is running

Scores and criteria require call analysis. Find its switch in the outcome, analysis, and transcription
settings. Analysis sends the transcript to the provider once per call, costs money, and counts
toward the agent's cost ceiling. Get approval from whoever pays the bill before enabling it.

When enabled, the analysis section of `/calls/<id>` shows the score and five criteria or a reason
that analysis did not run (`analysis_not_done`).

| `reason` | What to check |
|---|---|
| `no_speech` | The call contained no speech |
| `engine_cannot_analyze` | The engine cannot analyze, for example the simulated engine. Select a brain in analysis settings or use an engine that supports it |
| `no_key`, `rejected`, `model_unavailable`, `no_credit`, `region_unavailable` | Key, model access, or credit for the engine provider in Settings → Artificial intelligence |
| `brain_unavailable`, `brain_no_key`, `rejected_brain`, `brain_unmeasured_without_ceiling` | The brain selected under Settings → Brains and the agent's cost ceiling |
| `cost_ceiling` | The call already hit the agent's cost ceiling |
| `rate_limited`, `unreachable`, `unexpected_response` | The provider. Use C9 in `deskvoice-metricas` to check repeated failures |
| `rejected_endpoint`, `endpoint_refused`, `endpoint_key_missing` | Classification endpoint in Settings → Artificial intelligence |

Until analysis runs, use timeline events from section 3 and the operator's observations.
For the before-and-after measurement, use events and end reasons from the third query in section 6.

## 2. Read criteria

`RUBRIC` version 1 in `packages/core/src/analysis.ts` has five criteria worth two points each,
for a score from 0 to 10. Each returns `met` (2), `partial` (1), or `missed` (0).

| `id` | Criterion | Earns points | Loses points | What to check first |
|---|---|---|---|---|
| `opening` | Opening | Identifies the agent and understands the reason for the call | Omits identity or proceeds without understanding | Greeting and opening instructions |
| `discovery` | Understanding | Asks and confirms before answering | Guesses or pushes an offer | Instructions to ask first, one question at a time |
| `objections` | Objections | Answers each objection with information | Ignores, insists, or pressures | Instructions for common objections |
| `accuracy` | Accuracy | States known facts and uses the tool | Invents, promises without a basis, or skips the tool | Instructions for uncertainty and enabled tools |
| `closing` | Closing | Agrees on a clear next step | Ends without agreement | Closing instructions, `create_task`, and `end_call` |

Count criterion results for the agent and period.

```sql
select cr->>'id' as criterio, cr->>'status' as situacao, count(*) as ligacoes
  from calls c
 cross join lateral jsonb_array_elements(case when jsonb_typeof(c.analysis->'criteria') = 'array' then c.analysis->'criteria' else '[]'::jsonb end) cr
 where c.organization_id = :'org' and c.agent_id = :'agente' and c.analysis is not null
   and c.channel in ('phone', 'whatsapp')
   and c.started_at >= now() - make_interval(days => :'dias'::int)
 group by 1, 2 order by 1, 2;
```

The query reads only the criterion's `id` and `status`. Its `evidence` field contains a call
quote and stays in the database. Start with the criterion that has the most `missed`. The user
can read two or three such calls in the panel and summarize the pattern in their own words.

## 3. Read the timeline

The operator sees call events in order on the call screen, which reads
`/api/v1/calls/<id>/events`. Check the following signals.

| Event | Possible meaning |
|---|---|
| `transcript_user`, `transcript_agent` | Provider transcription of each side. The transcription may spell a name incorrectly even when the response shows the agent understood |
| Missing `tool_called` | Disabled tool or missing instructions for when to use it |
| Failed `tool_result` | Check whether the agent offered another route, explained the failure, or went quiet |
| `transfer_started` | Check the time and turn count. Repeated early transfers may come from overly broad instructions |
| `caller_unanswered` | The caller spoke and the silence guard asked them to repeat. Check noise and turn detection |
| `engine_failed` | The voice engine failed |
| `call_refused` with `pipeline_piece_unpriced` | The pipeline could not open because a component (`piece`, with its `model`) has no known cost. Choose a priced model |
| `call_refused` with `pipeline_piece_unconfirmed` | A component (`piece`, `pieceId`) sends call data off-server and the operator has not confirmed that transfer. For `piece: "synthesizer"`, confirm voice with the key in Settings → Voice. For `piece: "transcriber"`, confirm the provider that receives caller audio in the agent's Pipeline block |
| `call_refused` with `pipeline_piece_test_only` | A transcription or voice component (`piece`, `pieceId`) is simulated and for tests only. The `agents.pipeline` value was written outside the panel. Choose a real component in the agent's Pipeline block |
| `cost_ceiling_reached`, `call_ended` with `max_duration` | Long call |
| `analysis_not_done` | Analysis did not run. See section 1 |

Count the same signals for the agent and period without reading free-text payloads.

```sql
select e.kind as evento,
       case when e.kind = 'tool_result' then coalesce(e.payload->>'name', '(sem nome)') else '' end as ferramenta,
       count(*) as eventos, count(distinct e.call_id) as ligacoes
  from call_events e
  join calls c on c.id = e.call_id and c.organization_id = :'org'
 where e.organization_id = :'org' and c.agent_id = :'agente'
   and c.channel in ('phone', 'whatsapp')
   and c.started_at >= now() - make_interval(days => :'dias'::int)
   and (e.kind in ('transfer_started', 'agent_handoff', 'caller_unanswered', 'engine_failed', 'cost_ceiling_reached', 'analysis_not_done')
        or (e.kind = 'tool_result' and e.payload->>'ok' = 'false'))
 group by 1, 2 order by 3 desc;
```

## 4. Check agent configuration

On `/agents/<id>`, the operator checks the voice engine, language, environment, enabled tools,
transfer number, hand-off targets, maximum duration, and cost ceiling. Ask them to copy the
Instructions and Greeting for Step 2 of the skill as directed there.

On the same screen, Names and terms holds vocabulary one term per line and shows a count out of
50. Ask the operator to copy the current list from there.

## 5. Review vocabulary

Change vocabulary only in Names and terms on the agent screen. Do not have the operator use the
browser console. Pasted code runs with the owner's or administrator's permissions and can delete
agents.

Vocabulary lists expected names and terms in their written form, such as "Clínica Bem Viver" or
"Dra. Taís Quirino". Arcanex Voice adds them to model instructions using
`instructionsWithVocabulary` in `packages/voice-engine/src/vocabulary.ts`. If the transcription
provider has a vocabulary field, the engine also sends them there. See the opening comments in
`packages/voice-engine/src/engines/`. The provider may ignore hints. Neither provider publishes
a limit, and the product sets the 50 and 60 limits in `packages/core/src/vocabulary.ts).
Write any pronunciation guidance separately in the instructions.

`checkVocabulary` in `packages/core/src/vocabulary.ts` allows 50 terms of up to 60 characters
each. It rejects line breaks, control characters, angle brackets, and case-insensitive duplicates.
It trims surrounding whitespace.

1. Show the complete current and proposed lists and explain each term. The proposed list
   replaces the current list. See Step 2 of the skill.
2. After approval of that exact list, the operator saves it in Names and terms. If rejected,
   read the field's line number and reason, make any corrections together, and show the new
   list again before approval. Keep the prior list for rollback and record the time of saving.
3. If needed, revise the pronunciation instructions through the same before-and-after and
   approval process. See the [instruction antipatterns](anatomia-e-antipadroes.md).

## 6. Compare before and after the edit

Wait for calls on both sides of `mudanca`, the save time. Use equal windows of `dias` days.
Count actual `phone` and `whatsapp` calls. Exclude simulations and `web` calls made by the team
using Talk to the agent.

### Volume and score by window

```sql
with b as (
  select c.analysis_score, c.answered_at,
         case when c.started_at < :'mudanca'::timestamptz then '1 antes' else '2 depois' end as lado
    from calls c
   where c.organization_id = :'org' and c.agent_id = :'agente'
     and c.channel in ('phone', 'whatsapp')
     and c.started_at >= :'mudanca'::timestamptz - make_interval(days => :'dias'::int)
     and c.started_at <  :'mudanca'::timestamptz + make_interval(days => :'dias'::int)
)
select lado, count(*) as ligacoes,
       count(*) filter (where answered_at is not null) as atendidas,
       count(*) filter (where analysis_score is not null) as analisadas,
       round(avg(analysis_score), 1) as nota_media
  from b group by 1 order by 1;
```

### Criteria by window

```sql
with b as (
  select c.analysis,
         case when c.started_at < :'mudanca'::timestamptz then '1 antes' else '2 depois' end as lado
    from calls c
   where c.organization_id = :'org' and c.agent_id = :'agente' and c.analysis is not null
     and c.channel in ('phone', 'whatsapp')
     and c.started_at >= :'mudanca'::timestamptz - make_interval(days => :'dias'::int)
     and c.started_at <  :'mudanca'::timestamptz + make_interval(days => :'dias'::int)
)
select cr->>'id' as criterio, lado, b.analysis->>'rubricVersion' as regua,
       count(*) filter (where cr->>'status' = 'met') as cumpriu,
       count(*) filter (where cr->>'status' = 'partial') as em_parte,
       count(*) filter (where cr->>'status' = 'missed') as nao_cumpriu
  from b
 cross join lateral jsonb_array_elements(case when jsonb_typeof(b.analysis->'criteria') = 'array' then b.analysis->'criteria' else '[]'::jsonb end) cr
 group by 1, 2, 3 order by 1, 2;
```

### Timeline signals and end reasons by window

Use this query even when analysis is disabled.

```sql
with b as (
  select c.id, c.end_reason,
         case when c.started_at < :'mudanca'::timestamptz then '1 antes' else '2 depois' end as lado
    from calls c
   where c.organization_id = :'org' and c.agent_id = :'agente'
     and c.channel in ('phone', 'whatsapp')
     and c.started_at >= :'mudanca'::timestamptz - make_interval(days => :'dias'::int)
     and c.started_at <  :'mudanca'::timestamptz + make_interval(days => :'dias'::int)
)
select lado,
       'fim: ' || case when end_reason is null then '(sem motivo)'
                       when end_reason ~ '^[a-z]+(_[a-z]+)*$' then end_reason
                       else '(frase livre)' end as sinal,
       count(*) as ligacoes
  from b group by 1, 2
union all
select b.lado, e.kind, count(distinct e.call_id)
  from b join call_events e on e.call_id = b.id and e.organization_id = :'org'
 where e.kind in ('transfer_started', 'agent_handoff', 'caller_unanswered', 'engine_failed', 'cost_ceiling_reached')
    or (e.kind = 'tool_result' and e.payload->>'ok' = 'false')
 group by 1, 2
 order by 2, 1;
```

Report the date range, total calls, analyzed calls, calls without analysis, and rubric version
for each side. When either side has fewer than 20 analyzed calls, report insufficient evidence
and schedule the next measurement. Multiple values in `regua` mean the rubric changed and the
windows cannot be compared.

Mention what else could account for the difference, including changes in callers, campaigns,
seasons, hours, tools, engine, or voice. The model that analyzes the call can also err. Report
the observed numbers without attributing them to the edit.

| Criterion | Before (met / partial / missed) | After | Related instruction change |
|---|---|---|---|
