import { CALLER_NOTES_RETENTION_SETTING, PURGE_CALLER_NOTES_TASK, callerNotesRetention, callerNotesRetentionSchema, enqueueTask, recordOrgEvent } from "@deskvoice/core";
import { z } from "zod";
import { ApiError, handle } from "../../../../../server/context";

const body = z.object({ days: callerNotesRetentionSchema }).strict();

/**
 * Save memory retention (decision 2A, record 0020), from 30 to 365 days and at most the transcript retention
 * period if set. Record who changed it and both values without free text. Null `from` means the factory
 * default. If the organization has notes, run the routine right away and reschedule it daily. Without notes,
 * leave the queue empty.
 */
export const PUT = handle({ body, configure: true }, async ({ q, body, session, deps }) => {
  const now = deps.clock.now();
  const current = await callerNotesRetention(q);
  if (current.transcriptDays !== null && body.days > current.transcriptDays) {
    throw new ApiError(400, "caller_notes_retention_above_transcripts", "The memory retention cannot be longer than the transcript retention.");
  }
  if (current.configured === body.days) return { ...current };

  await q.exec(
    `insert into settings (organization_id, key, value, secret, updated_at) values ($1, $2, $3, false, $4)
     on conflict (organization_id, key) do update set value = excluded.value, updated_at = excluded.updated_at`,
    [q.organizationId, CALLER_NOTES_RETENTION_SETTING, JSON.stringify(body.days), now],
  );
  await recordOrgEvent(q, "caller_notes_retention_changed", { from: current.configured, to: body.days }, now, session.userId);
  // A shorter retention period takes effect immediately. With no notes, skip the routine chain.
  const hasNotes = await q.one("select 1 from caller_notes limit 1");
  if (hasNotes) await enqueueTask(q, { kind: PURGE_CALLER_NOTES_TASK, payload: {}, runAt: now });
  return { ...(await callerNotesRetention(q)) };
});
