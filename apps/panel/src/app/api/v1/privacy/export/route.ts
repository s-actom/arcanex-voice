import { access } from "node:fs/promises";
import { callerSideSql, recordOrgEvent, recordingPath } from "@deskvoice/core";
import { z } from "zod";
import { handle } from "../../../../../server/context";
import { phone } from "../../../../../server/shapes";

// Export all records the organization keeps for a phone number, one row per record. Include calls where the
// number is the other party (caller for inbound, recipient for outbound). Use the same filter as erasure
// (`callerSideSql`) so exporting the company's own number cannot return everyone's calls. Include the
// outcome and supporting speech, analysis before or after retention cleanup, the note, requests to stop
// recording (when, by whom, and why while retained), their events (purged speech uses `{ "purged": true }`),
// the do-not-call entry, open and closed follow-ups with titles, details and closing notes, and agent notes
// about the number (slice 3 of the 13/11 design). Based on the um contribuidor query in PR #66. `withOrg` scopes
// the read to the session's organization, so the export cannot include what the person told another
// organization in the installation. For each call, report whether a recording exists (`recording`). Fetch
// audio separately on the call page. Embedding it as base64 would add about 2,5 MB per minute to the text
// file (record 0016).
const RECORD_SQL = `
  with record as (
    select c.started_at as sort_at, c.id as call_id, 0 as rank, 0::bigint as seq,
           json_build_object(
             'type', 'call', 'call', c.id, 'direction', c.direction, 'from', c.from_e164, 'to', c.to_e164,
             'status', c.status, 'endReason', c.end_reason, 'engine', c.engine, 'startedAt', c.started_at,
             'answeredAt', c.answered_at, 'endedAt', c.ended_at, 'costCents', c.cost_cents, 'summary', c.summary,
             'outcome', c.outcome, 'outcomeConfidence', c.outcome_confidence, 'outcomeEvidence', c.outcome_evidence,
             'analysis', c.analysis, 'analysisScore', c.analysis_score,
             'recordingPausedAt', c.recording_paused_at, 'recordingPausedBy', c.recording_paused_by,
             'recordingPauseReason', c.recording_pause_reason
           ) as line
      from calls c
     where ${callerSideSql("c.")}
    union all
    select c.started_at, c.id, 1, e.id,
           json_build_object('type', 'event', 'call', e.call_id, 'at', e.at, 'kind', e.kind, 'payload', e.payload)
      from call_events e join calls c on c.id = e.call_id and c.organization_id = e.organization_id
     where ${callerSideSql("c.")}
    union all
    select d.created_at, null, 2, 0, json_build_object('type', 'do_not_call', 'phone', d.e164, 'reason', d.reason, 'since', d.created_at)
      from do_not_call d
     where d.e164 = $1
    union all
    select f.created_at, f.call_id, 3, 0,
           json_build_object(
             'type', 'follow_up', 'followUp', f.id, 'call', f.call_id, 'phone', f.caller_e164, 'title', f.title,
             'details', f.details, 'status', f.status, 'dueAt', f.due_at, 'createdAt', f.created_at,
             'closedAt', f.closed_at, 'closingNote', f.closing_note
           )
      from follow_ups f
     where f.caller_e164 = $1
    union all
    select n.created_at, n.call_id, 4, 0,
           json_build_object('type', 'note', 'note', n.id, 'call', n.call_id, 'phone', n.caller_e164, 'text', n.text, 'createdAt', n.created_at)
      from caller_notes n
     where n.caller_e164 = $1
  )
  select line from record order by sort_at, call_id nulls last, rank, seq`;

type Line = { type: "call" | "event" | "do_not_call" | "follow_up" | "note" } & Record<string, unknown>;

/**
 * Export a phone number's records as NDJSON. Record who exported which number and when, even if the lookup
 * found nothing, because the query itself accesses personal data. Keep the number out of process logs and
 * write it only to the organization log, which only owners and admins can read.
 */
export const POST = handle({ body: z.object({ phone }), configure: true }, async ({ q, body, session, deps }) => {
  const now = deps.clock.now();
  const lines = (await q.many<{ line: Line }>(RECORD_SQL, [body.phone])).map((row) => row.line);
  // Check the file on disk. Retention may have deleted it even when the call was recorded.
  for (const line of lines) {
    if (line.type === "call") line.recording = await access(recordingPath(deps.recordingsDir, q.organizationId, String(line.call))).then(() => true, () => false);
  }
  const count = (type: Line["type"]): number => lines.filter((line) => line.type === type).length;
  const counts = { calls: count("call"), events: count("event"), doNotCall: count("do_not_call") > 0, followUps: count("follow_up"), notes: count("note") };
  await recordOrgEvent(q, "caller_data_exported", { phone: body.phone, ...counts }, now, session.userId);
  return { phone: body.phone, exportedAt: now, counts, content: lines.map((line) => `${JSON.stringify(line)}\n`).join("") };
});
