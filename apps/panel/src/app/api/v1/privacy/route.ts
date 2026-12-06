import { CALL_RECORDING_SETTING, CALLER_MEMORY_AGENT_SETTING, callerMemoryAgentOf, DEFAULT_CALLER_NOTES_RETENTION_DAYS, MAX_CALLER_NOTES_RETENTION_DAYS, MIN_CALLER_NOTES_RETENTION_DAYS, callerNotesRetention, MAX_TRANSCRIPT_RETENTION_DAYS, MIN_TRANSCRIPT_RETENTION_DAYS, ORG_EVENT_KINDS, TRANSCRIPT_RETENTION_SETTING, callRecordingOf, transcriptRetentionOf } from "@deskvoice/core";
import { handle } from "../../../../server/context";

const HISTORY_LIMIT = 50;

// Owners and admins only because the log reveals which phone numbers were exported.
export const GET = handle({ configure: true }, async ({ q }) => {
  const stored = await q.one<{ value: unknown }>("select value from settings where key = $1", [TRANSCRIPT_RETENTION_SETTING]);
  const recording = await q.one<{ value: unknown }>("select value from settings where key = $1", [CALL_RECORDING_SETTING]);
  const history = await q.many(
    `select e.id, e.at, e.kind, e.payload, u.name as "actorName"
       from organization_events e left join users u on u.id = e.actor_user_id
      where e.kind = any($1) order by e.at desc, e.id desc limit $2`,
    [ORG_EVENT_KINDS, HISTORY_LIMIT],
  );
  const notes = await callerNotesRetention(q);
  const memory = await q.one<{ value: unknown }>("select value from settings where key = $1", [CALLER_MEMORY_AGENT_SETTING]);
  return {
    retentionDays: transcriptRetentionOf(stored?.value),
    recording: callRecordingOf(recording?.value),
    minDays: MIN_TRANSCRIPT_RETENTION_DAYS,
    maxDays: MAX_TRANSCRIPT_RETENTION_DAYS,
    // Memory retention (2A): saved setting, default, panel limits, and effective value.
    notesRetention: {
      configured: notes.configured,
      days: notes.days,
      effective: notes.effective,
      defaultDays: DEFAULT_CALLER_NOTES_RETENTION_DAYS,
      minDays: MIN_CALLER_NOTES_RETENTION_DAYS,
      maxDays: MAX_CALLER_NOTES_RETENTION_DAYS,
    },
    // Agent memory for this number (4B, #272) is off by default in both directions.
    callerMemoryAgent: callerMemoryAgentOf(memory?.value),
    history,
  };
});
