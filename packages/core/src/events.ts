import { storableJsonText } from "./storable";
import { CALL_EVENT_KINDS, ORG_EVENT_KINDS, type CallEventKind, type OrgEventKind, type OrgQuery } from "./types";

/**
 * Records an event on the call timeline. On commit, the database trigger sends
 * `organization_id:call_id:id` on `call_events`.
 */
export async function recordEvent(q: OrgQuery, callId: string, kind: CallEventKind, payload: object, at: Date): Promise<void> {
  await recordEventWithId(q, callId, kind, payload, at);
}

/**
 * `recordEvent` with the event ID returned, for callers that attach something later, such as a
 * speech filter flag for a turn from the caller.
 */
export async function recordEventWithId(q: OrgQuery, callId: string, kind: CallEventKind, payload: object, at: Date): Promise<string> {
  if (!CALL_EVENT_KINDS.includes(kind)) throw new Error(`Unknown call event kind: ${JSON.stringify(kind)}`);
  // Use the organization from the call itself so the event always belongs to the call's
  // organization in both `withOrg` and `withSystem`.
  const inserted = await q.one<{ id: string }>(
    "insert into call_events (organization_id, call_id, at, kind, payload) select organization_id, id, $2, $3, $4 from calls where id = $1 returning id::text",
    [callId, at, kind, storableJsonText(payload)],
  );
  if (!inserted) throw new Error(`Call ${callId} not found in this organization: event ${kind} was not recorded`);
  return inserted.id;
}

/**
 * Records an event for the organization outside a call. A null `actorUserId` identifies a routine
 * as the actor.
 */
export async function recordOrgEvent(q: OrgQuery, kind: OrgEventKind, payload: object, at: Date, actorUserId: string | null = null): Promise<void> {
  if (!ORG_EVENT_KINDS.includes(kind)) throw new Error(`Unknown organization event kind: ${JSON.stringify(kind)}`);
  await q.exec("insert into organization_events (organization_id, at, kind, actor_user_id, payload) values ($1, $2, $3, $4, $5)", [
    q.organizationId,
    at,
    kind,
    actorUserId,
    storableJsonText(payload),
  ]);
}

/**
 * Purged analysis as a SQL expression on a `calls` row. It copies only named, closed-vocabulary
 * fields. Unlisted fields such as evidence, objections, strengths and weaknesses, and the next step
 * are omitted. Retention and deletion at the data subject's request use the same shape.
 */
export const PURGED_ANALYSIS_SQL = `jsonb_build_object(
      'rubricVersion', analysis->'rubricVersion',
      'model', analysis->'model',
      'criteria', coalesce(
        (select jsonb_agg(jsonb_build_object('id', criterion->'id', 'status', criterion->'status') order by position)
           from jsonb_array_elements(analysis->'criteria') with ordinality as rubric(criterion, position)),
        '[]'::jsonb),
      'temperature', jsonb_build_object(
        'start', analysis->'temperature'->'start',
        'middle', analysis->'temperature'->'middle',
        'end', analysis->'temperature'->'end'),
      'objectionCount', jsonb_array_length(coalesce(analysis->'objections', '[]'::jsonb)),
      'purged', true)`;

const PURGE_ANALYSIS_SQL = `
  update calls set analysis = ${PURGED_ANALYSIS_SQL}
   where analysis is not null and not (analysis ? 'purged') and started_at < $1`;

/**
 * Replacement for purged speech. The timeline shows that someone spoke without retaining their
 * words.
 */
export const PURGED_TRANSCRIPT = { purged: true } as const;

/**
 * Replacement for the summary of a call whose conversation was removed by retention. The panel
 * shows that a summary existed without retaining its text, just as for speech. This marker is in a
 * text field (`calls.summary`).
 */
export const PURGED_SUMMARY_TEXT = "[resumo apagado pelo prazo de guarda]";

/**
 * Replaces speech text (`transcript_user`, `transcript_agent`) recorded before `before` with the
 * marker and returns the count. One of the two ways to rewrite `call_events`, alongside erasure
 * at the data subject's request (`eraseCaller`). Purged speech no longer has `text`, so repeats
 * do not count it again. Use only inside `withOrg`. The same `update` from a system transaction
 * would reach every organization.
 *
 * `calls.outcome_evidence` quotes the transcript. Clear it for calls started before `before`.
 * Keep the outcome and confidence because they are not anyone's speech.
 *
 * The analysis (`calls.analysis`) also comes from the transcript. Keep only the rubric, criterion
 * statuses, temperature, and objection count in `PurgedCallAnalysis`. Keep `analysis_score`.
 * Do not rewrite an analysis that is already purged.
 *
 * Remove the caller's reason for stopping recording (`calls.recording_pause_reason` and the
 * `reason` of the `recording_paused` event). Keep when it happened and who stopped it.
 *
 * A call summary (`calls.summary`) can contain verbatim caller speech. Replace it with
 * `PURGED_SUMMARY_TEXT` for calls started before `before` and count it with the replaced speech.
 * Keep summaries of calls erased at the data subject's request under their existing marker.
 *
 * The `reason` and `summary` in `agent_handoff` also summarize speech. Remove them from events
 * written before `before`, keep the agents, and include the events in the count.
 */
export async function purgeTranscripts(q: OrgQuery, before: Date): Promise<number> {
  if (q.organizationId === "") throw new Error("purgeTranscripts runs inside withOrg, never withSystem: it would reach every organization");
  await q.exec("update calls set outcome_evidence = null where outcome_evidence is not null and started_at < $1", [before]);
  await q.exec(PURGE_ANALYSIS_SQL, [before]);
  await q.exec("update calls set recording_pause_reason = null where recording_pause_reason is not null and started_at < $1", [before]);
  await q.exec("update call_events set payload = (payload - 'reason') || '{\"reasonPurged\": true}' where kind = 'recording_paused' and payload ? 'reason' and at < $1", [before]);
  const speech = await q.exec("update call_events set payload = $2 where kind in ('transcript_user', 'transcript_agent') and payload ? 'text' and at < $1", [
    before,
    JSON.stringify(PURGED_TRANSCRIPT),
  ]);
  // The model writes the handoff summary and reason from the conversation. Remove them with the
  // speech and keep the agent IDs and names. Count them as with call summaries.
  const handoffs = await q.exec(
    "update call_events set payload = (payload - array['reason', 'summary']) || $2::jsonb where kind = 'agent_handoff' and payload ?| array['reason', 'summary'] and at < $1",
    [before, JSON.stringify(PURGED_TRANSCRIPT)],
  );
  // Keep the call row and replace only the summary text. A second pass neither rewrites nor counts
  // an existing marker.
  const summaries = await q.exec("update calls set summary = $2 where summary is not null and summary <> $2 and erased_at is null and started_at < $1", [
    before,
    PURGED_SUMMARY_TEXT,
  ]);
  return speech + handoffs + summaries;
}
