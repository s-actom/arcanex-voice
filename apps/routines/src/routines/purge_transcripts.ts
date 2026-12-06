import { PURGE_TRANSCRIPTS_TASK, purgeCallerNotes, TRANSCRIPT_RETENTION_SETTING, enqueueTask, purgeFollowUps, purgeRecordings, purgeTranscripts, recordOrgEvent, transcriptRetentionOf, withOrg } from "@deskvoice/core";
import type { Routine } from "../types";

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Applies transcript retention for ONE organization. It replaces expired utterance and call summary
 * text with their retention markers, deletes expired audio and agent notes, and deletes follow-ups
 * closed longer ago than the retention period based on their close time. Open follow-ups stay. It
 * records counts for removed utterances and summaries. The daily task reschedules itself in the
 * queue (`run_at`). Saving a period in the dashboard starts the chain. Without a saved period, the
 * chain stops and transcripts are kept indefinitely.
 */
const routine: Routine = {
  kind: PURGE_TRANSCRIPTS_TASK,
  async run(task, deps) {
    const now = deps.clock.now();
    // Queues the next pass before purging in a separate transaction, so tomorrow's purge stays
    // scheduled even if today's exhausts its retries. If a pass is already queued, such as the
    // immediate job queued on save from the dashboard, skip creating another. Each organization has
    // one chain.
    const days = await withOrg(deps.db, task.organizationId, async (q) => {
      const stored = await q.one<{ value: unknown }>("select value from settings where key = $1", [TRANSCRIPT_RETENTION_SETTING]);
      const retention = transcriptRetentionOf(stored?.value);
      if (retention === null) return null;
      const queued = await q.one("select 1 from tasks where kind = $1 and status = 'queued'", [PURGE_TRANSCRIPTS_TASK]);
      if (!queued) await enqueueTask(q, { kind: PURGE_TRANSCRIPTS_TASK, payload: {}, runAt: new Date(now.getTime() + DAY_MS) });
      return retention;
    });
    if (days === null) return;

    const before = new Date(now.getTime() - days * DAY_MS);
    // The recording contains the same conversation as the transcript, so it shares the transcript's
    // retention period.
    const recordings = deps.recordingsDir ? await purgeRecordings(deps.recordingsDir, task.organizationId, before) : 0;
    await withOrg(deps.db, task.organizationId, async (q) => {
      const count = await purgeTranscripts(q, before);
      // A closed follow-up can contain caller text. Apply the same retention period and delete its
      // bell notification with it.
      const followUps = await purgeFollowUps(q, before);
      // An agent note records what the caller said, and cannot outlast the transcript. The memory
      // retention period can be shorter and is enforced by `purge_caller_notes` .
      const notes = await purgeCallerNotes(q, before);
      // A pass with nothing to purge emits no event. The event accounts for what was deleted.
      if (count > 0 || recordings > 0 || followUps > 0 || notes > 0) {
        await recordOrgEvent(
          q,
          "transcripts_purged",
          { count, ...(recordings > 0 && { recordings }), ...(followUps > 0 && { followUps }), ...(notes > 0 && { notes }), retentionDays: days, before: before.toISOString() },
          now,
        );
      }
    });
  },
};

export default routine;
